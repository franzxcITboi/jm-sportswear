-- MIGRATION 024: SEPARATE DAILY-RATE AND OVERTIME PAYMENTS
-- Adds auditable payment categories and category-specific remaining balances.

ALTER TABLE public.staff_salary_records
  ADD COLUMN IF NOT EXISTS daily_paid numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overtime_paid numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.staff_salary_payments
  ADD COLUMN IF NOT EXISTS payment_category text NOT NULL DEFAULT 'Salary';

UPDATE public.staff_salary_records
SET daily_paid = LEAST(amount_paid, regular_salary),
    overtime_paid = LEAST(
      GREATEST(0, amount_paid - regular_salary),
      overtime_pay
    )
WHERE daily_paid = 0
  AND overtime_paid = 0
  AND amount_paid > 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_staff_salary_payments_category'
      AND conrelid = 'public.staff_salary_payments'::regclass
  ) THEN
    ALTER TABLE public.staff_salary_payments
      ADD CONSTRAINT chk_staff_salary_payments_category
      CHECK (payment_category IN ('Daily Rate', 'Overtime', 'Salary'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_staff_salary_payments_owner_category_date
  ON public.staff_salary_payments (owner_id, payment_category, payment_date DESC);

CREATE OR REPLACE FUNCTION public.record_staff_salary_payment_category(
  p_salary_record_id uuid,
  p_payment_category text,
  p_amount numeric,
  p_payment_date date DEFAULT CURRENT_DATE,
  p_payment_method text DEFAULT 'Cash',
  p_notes text DEFAULT '',
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid := auth.uid();
  v_owner_id uuid;
  v_record public.staff_salary_records%ROWTYPE;
  v_category text := trim(COALESCE(p_payment_category, ''));
  v_amount numeric := round(COALESCE(p_amount, 0), 2);
  v_clean_key text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_existing public.staff_salary_payments%ROWTYPE;
  v_category_remaining numeric;
  v_total_paid numeric;
  v_remaining numeric;
  v_pay_code text;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Owner sign-in required.';
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_category NOT IN ('Daily Rate', 'Overtime') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment category.');
  END IF;
  IF v_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than zero.');
  END IF;

  IF v_clean_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.staff_salary_payments
    WHERE owner_id = v_owner_id
      AND idempotency_key = v_clean_key
    LIMIT 1;
    IF v_existing.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'paymentCode', v_existing.payment_code,
        'amountPaid', v_existing.amount_paid,
        'remainingBalance', v_existing.remaining_after,
        'status', 'Already Recorded'
      );
    END IF;
  END IF;

  SELECT * INTO v_record
  FROM public.staff_salary_records
  WHERE id = p_salary_record_id
    AND owner_id = v_owner_id
  FOR UPDATE;

  IF v_record.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payroll record was not found.');
  END IF;

  IF v_category = 'Daily Rate' THEN
    v_category_remaining := round(greatest(0, v_record.regular_salary - coalesce(v_record.daily_paid, 0)), 2);
  ELSE
    v_category_remaining := round(greatest(0, v_record.overtime_pay - coalesce(v_record.overtime_paid, 0)), 2);
  END IF;

  IF v_amount > v_category_remaining THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('%s remaining balance is %s.', v_category, to_char(v_category_remaining, 'FM999999990.00'))
    );
  END IF;

  IF v_category = 'Daily Rate' THEN
    UPDATE public.staff_salary_records
    SET daily_paid = round(coalesce(daily_paid, 0) + v_amount, 2),
        updated_at = now()
    WHERE id = v_record.id;
  ELSE
    UPDATE public.staff_salary_records
    SET overtime_paid = round(coalesce(overtime_paid, 0) + v_amount, 2),
        updated_at = now()
    WHERE id = v_record.id;
  END IF;

  SELECT round(coalesce(daily_paid, 0) + coalesce(overtime_paid, 0), 2)
  INTO v_total_paid
  FROM public.staff_salary_records
  WHERE id = v_record.id;

  v_remaining := round(greatest(0, v_record.total_earned - v_total_paid), 2);
  UPDATE public.staff_salary_records
  SET amount_paid = v_total_paid,
      remaining_balance = v_remaining,
      status = CASE
        WHEN v_remaining <= 0 THEN 'Paid'
        WHEN v_total_paid > 0 THEN 'Partially Paid'
        ELSE 'Unpaid'
      END,
      is_finalized = (v_remaining <= 0),
      last_payment_date = p_payment_date,
      updated_at = now()
  WHERE id = v_record.id;

  v_pay_code := format(
    'SPAY-%s-%s',
    to_char(current_date, 'YYYY'),
    upper(substr(gen_random_uuid()::text, 1, 8))
  );

  INSERT INTO public.staff_salary_payments (
    owner_id, salary_record_id, staff_member_id, payment_code, salary_period,
    period_label, amount_paid, remaining_after, payment_date, payment_method,
    notes, reference_note, idempotency_key, payment_category
  )
  VALUES (
    v_owner_id, v_record.id, v_record.staff_member_id, v_pay_code, v_record.salary_period,
    v_record.period_label, v_amount, v_remaining, p_payment_date,
    CASE WHEN p_payment_method IN ('Cash','GCash','Bank Transfer','Maya') THEN p_payment_method ELSE 'Cash' END,
    coalesce(p_notes, ''),
    coalesce(p_notes, ''),
    v_clean_key,
    v_category
  );

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  )
  VALUES (
    v_owner_id, v_record.staff_member_id, 'JM Maker Owner/Manager',
    'owner_manager', 'payment', 'Staff Payroll', v_pay_code, '0',
    to_char(v_amount, 'FM999999990.00'),
    format('Paid %s compensation of %s for %s.', v_category, to_char(v_amount, 'FM999999990.00'), v_record.staff_member_id)
  );

  RETURN jsonb_build_object(
    'success', true,
    'paymentCode', v_pay_code,
    'amountPaid', v_total_paid,
    'remainingBalance', v_remaining,
    'status', CASE WHEN v_remaining <= 0 THEN 'Paid' ELSE 'Partially Paid' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_staff_salary_payment_category(uuid, text, numeric, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_staff_salary_payment_category(uuid, text, numeric, date, text, text, text) TO authenticated;
