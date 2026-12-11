-- Tie each attendance and overtime payment to its source record and prevent
-- paying the same source more than once.

ALTER TABLE public.staff_salary_payments
  ADD COLUMN IF NOT EXISTS attendance_record_id uuid,
  ADD COLUMN IF NOT EXISTS overtime_record_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_salary_payments_attendance_source
  ON public.staff_salary_payments (owner_id, attendance_record_id)
  WHERE attendance_record_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_salary_payments_overtime_source
  ON public.staff_salary_payments (owner_id, overtime_record_id)
  WHERE overtime_record_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.record_staff_component_payment(
  p_salary_record_id uuid,
  p_payment_category text,
  p_attendance_record_id uuid DEFAULT NULL,
  p_overtime_record_id uuid DEFAULT NULL,
  p_expected_amount numeric DEFAULT NULL,
  p_payment_date date DEFAULT ((now() AT TIME ZONE 'Asia/Manila')::date),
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
  v_attendance public.staff_attendance_records%ROWTYPE;
  v_overtime public.staff_overtime_records%ROWTYPE;
  v_existing public.staff_salary_payments%ROWTYPE;
  v_category text := trim(COALESCE(p_payment_category, ''));
  v_amount numeric(12,2);
  v_total_paid numeric(12,2);
  v_remaining numeric(12,2);
  v_category_paid numeric(12,2);
  v_category_total numeric(12,2);
  v_paid_units numeric(8,2);
  v_rate numeric(12,2);
  v_hours numeric(8,2);
  v_start_minutes integer;
  v_end_minutes integer;
  v_code text;
  v_key text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Owner sign-in required.';
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_category NOT IN ('Daily Rate', 'Overtime') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment category.');
  END IF;
  IF p_expected_amount IS NULL OR p_expected_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than zero.');
  END IF;
  IF p_payment_date IS NULL OR p_payment_date > (now() AT TIME ZONE 'Asia/Manila')::date THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment date cannot be in the future.');
  END IF;
  IF (v_category = 'Daily Rate' AND (p_attendance_record_id IS NULL OR p_overtime_record_id IS NOT NULL))
     OR (v_category = 'Overtime' AND (p_overtime_record_id IS NULL OR p_attendance_record_id IS NOT NULL)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'A matching attendance or overtime source record is required.');
  END IF;

  IF v_key IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.staff_salary_payments
    WHERE owner_id = v_owner_id
      AND idempotency_key = v_key
    LIMIT 1;
    IF v_existing.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'paymentCode', v_existing.payment_code,
        'paymentAmount', v_existing.amount_paid,
        'totalAmountPaid', (
          SELECT amount_paid FROM public.staff_salary_records
          WHERE id = v_existing.salary_record_id
        ),
        'remainingBalance', v_existing.remaining_after,
        'status', 'Already Recorded'
      );
    END IF;
  END IF;

  IF v_category = 'Daily Rate' THEN
    SELECT * INTO v_attendance
    FROM public.staff_attendance_records
    WHERE id = p_attendance_record_id
      AND owner_id = v_owner_id
    FOR UPDATE;

    IF v_attendance.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Attendance record was not found.');
    END IF;
    IF v_attendance.status NOT IN ('Present', 'Late', 'Half Day') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Only present, late, or half-day attendance is payable.');
    END IF;

    SELECT * INTO v_existing
    FROM public.staff_salary_payments
    WHERE owner_id = v_owner_id
      AND attendance_record_id = v_attendance.id
    LIMIT 1;
    IF v_existing.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'paymentCode', v_existing.payment_code,
        'paymentAmount', v_existing.amount_paid,
        'totalAmountPaid', (
          SELECT amount_paid FROM public.staff_salary_records
          WHERE id = v_existing.salary_record_id
        ),
        'remainingBalance', v_existing.remaining_after,
        'status', 'Already Recorded'
      );
    END IF;
  ELSE
    SELECT * INTO v_overtime
    FROM public.staff_overtime_records
    WHERE id = p_overtime_record_id
      AND owner_id = v_owner_id
    FOR UPDATE;

    IF v_overtime.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Overtime record was not found.');
    END IF;
    IF v_overtime.approval_status <> 'Approved' OR v_overtime.overtime_pay <= 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Only approved, unpaid overtime can be paid.');
    END IF;

    SELECT * INTO v_existing
    FROM public.staff_salary_payments
    WHERE owner_id = v_owner_id
      AND overtime_record_id = v_overtime.id
    LIMIT 1;
    IF v_existing.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'paymentCode', v_existing.payment_code,
        'paymentAmount', v_existing.amount_paid,
        'totalAmountPaid', (
          SELECT amount_paid FROM public.staff_salary_records
          WHERE id = v_existing.salary_record_id
        ),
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
  IF v_record.is_finalized OR v_record.status = 'Paid' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payroll record is already fully paid.');
  END IF;

  IF v_category = 'Daily Rate' THEN
    IF v_record.staff_member_id <> v_attendance.staff_member_id
       OR (v_record.period_start IS NOT NULL AND v_attendance.attendance_date < v_record.period_start)
       OR (v_record.period_end IS NOT NULL AND v_attendance.attendance_date > v_record.period_end) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Attendance does not belong to this payroll record.');
    END IF;

    v_rate := GREATEST(0, COALESCE(v_record.salary_rate, 0));
    v_paid_units := CASE WHEN v_attendance.status = 'Half Day' THEN 0.5 ELSE 1 END;
    IF COALESCE(v_record.pay_basis, CASE WHEN v_record.salary_period = 'Weekly' THEN 'Fixed Weekly' ELSE 'Daily Rate' END) = 'Hourly Rate' THEN
      v_hours := NULL;
      IF v_attendance.time_in ~ '^([0-9]{2}):([0-9]{2})'
         AND v_attendance.time_out ~ '^([0-9]{2}):([0-9]{2})' THEN
        v_start_minutes :=
          substring(v_attendance.time_in from 1 for 2)::integer * 60
          + substring(v_attendance.time_in from 4 for 2)::integer;
        v_end_minutes :=
          substring(v_attendance.time_out from 1 for 2)::integer * 60
          + substring(v_attendance.time_out from 4 for 2)::integer;
        IF v_end_minutes > v_start_minutes THEN
          v_hours := round(GREATEST(
            0,
            (v_end_minutes - v_start_minutes)::numeric / 60
              - CASE WHEN v_end_minutes - v_start_minutes >= 360 THEN 1 ELSE 0 END
          ), 2);
        END IF;
      END IF;
      IF v_hours IS NULL THEN
        v_hours := CASE WHEN v_attendance.status = 'Half Day' THEN 4 ELSE 8 END;
      END IF;
      v_amount := round(v_hours * v_rate, 2);
    ELSIF COALESCE(v_record.pay_basis, CASE WHEN v_record.salary_period = 'Weekly' THEN 'Fixed Weekly' ELSE 'Daily Rate' END) = 'Fixed Weekly' THEN
      v_amount := round((v_rate / 6) * v_paid_units, 2);
    ELSE
      v_amount := round(v_rate * v_paid_units, 2);
    END IF;

    v_category_total := GREATEST(0, COALESCE(v_record.regular_salary, 0));
    v_category_paid := GREATEST(0, COALESCE(v_record.daily_paid, 0));
  ELSE
    IF v_record.staff_member_id <> v_overtime.staff_member_id
       OR (v_overtime.salary_record_id IS NOT NULL AND v_overtime.salary_record_id <> v_record.id)
       OR (v_record.period_start IS NOT NULL AND v_overtime.overtime_date < v_record.period_start)
       OR (v_record.period_end IS NOT NULL AND v_overtime.overtime_date > v_record.period_end) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Overtime does not belong to this payroll record.');
    END IF;

    v_amount := round(GREATEST(0, COALESCE(v_overtime.overtime_pay, 0)), 2);
    v_category_total := GREATEST(0, COALESCE(v_record.overtime_pay, 0));
    v_category_paid := GREATEST(0, COALESCE(v_record.overtime_paid, 0));
  END IF;

  IF v_amount <> round(p_expected_amount, 2) THEN
    RETURN jsonb_build_object('success', false, 'error', 'The source amount changed. Review the updated payment before confirming.');
  END IF;
  IF v_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'The source record has no payable amount.');
  END IF;
  IF v_amount > round(GREATEST(0, v_category_total - v_category_paid), 2) THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment exceeds the remaining payroll category balance.');
  END IF;
  IF v_amount > round(GREATEST(0, COALESCE(v_record.remaining_balance, v_record.total_earned - v_record.amount_paid)), 2) THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment exceeds the outstanding payroll balance.');
  END IF;

  IF v_category = 'Overtime' AND v_overtime.salary_record_id IS NULL THEN
    UPDATE public.staff_overtime_records
    SET salary_record_id = v_record.id
    WHERE id = v_overtime.id
      AND owner_id = v_owner_id;
  END IF;

  IF v_category = 'Daily Rate' THEN
    UPDATE public.staff_salary_records
    SET daily_paid = round(COALESCE(daily_paid, 0) + v_amount, 2)
    WHERE id = v_record.id;
  ELSE
    UPDATE public.staff_salary_records
    SET overtime_paid = round(COALESCE(overtime_paid, 0) + v_amount, 2)
    WHERE id = v_record.id;
  END IF;

  v_total_paid := round(COALESCE(v_record.amount_paid, 0) + v_amount, 2);
  v_remaining := round(GREATEST(0, v_record.total_earned - v_total_paid), 2);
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

  v_code := format(
    'SPAY-%s-%s',
    to_char((now() AT TIME ZONE 'Asia/Manila')::date, 'YYYY'),
    upper(substr(gen_random_uuid()::text, 1, 8))
  );

  INSERT INTO public.staff_salary_payments (
    owner_id, salary_record_id, staff_member_id, payment_code, salary_period,
    period_label, amount_paid, remaining_after, payment_date, payment_method,
    notes, reference_note, idempotency_key, payment_category,
    attendance_record_id, overtime_record_id
  )
  VALUES (
    v_owner_id, v_record.id, v_record.staff_member_id, v_code, v_record.salary_period,
    v_record.period_label, v_amount, v_remaining, p_payment_date,
    CASE WHEN p_payment_method IN ('Cash','GCash','Bank Transfer','Maya') THEN p_payment_method ELSE 'Cash' END,
    COALESCE(p_notes, ''),
    COALESCE(p_notes, ''),
    v_key,
    v_category,
    CASE WHEN v_category = 'Daily Rate' THEN v_attendance.id ELSE NULL END,
    CASE WHEN v_category = 'Overtime' THEN v_overtime.id ELSE NULL END
  );

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  )
  VALUES (
    v_owner_id, v_record.staff_member_id, 'JM Maker Owner/Manager',
    'owner_manager', 'payment', 'Staff Payroll', v_code, '0',
    to_char(v_amount, 'FM999999990.00'),
    format('Paid %s compensation of %s for %s.', v_category, to_char(v_amount, 'FM999999990.00'), v_record.staff_member_id)
  );

  RETURN jsonb_build_object(
    'success', true,
    'duplicate', false,
    'paymentCode', v_code,
    'paymentAmount', v_amount,
    'totalAmountPaid', v_total_paid,
    'remainingBalance', v_remaining,
    'status', CASE WHEN v_remaining <= 0 THEN 'Paid' ELSE 'Partially Paid' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_staff_component_payment(uuid, text, uuid, uuid, numeric, date, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_staff_component_payment(uuid, text, uuid, uuid, numeric, date, text, text, text)
  TO authenticated;
