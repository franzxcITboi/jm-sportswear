-- ============================================================================
-- Migration 0014: Standardize PostgreSQL Plural snake_case Table Naming
-- Renames the 2 non-plural table outliers to match all 20 other plural tables:
--   1. public.sales_logbook    -> public.sales_transactions
--   2. public.staff_attendance -> public.staff_attendance_records
-- Also renames associated constraints, indexes, RLS policies, and triggers,
-- updates all 6 referencing PL/pgSQL RPCs, and reloads the PostgREST schema.
-- ============================================================================

-- 1. Rename tables (preserves all live rows, FKs, views, RLS state & Realtime)
ALTER TABLE public.sales_logbook RENAME TO sales_transactions;
ALTER TABLE public.staff_attendance RENAME TO staff_attendance_records;

-- 2. Rename constraints on sales_transactions
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_pkey TO sales_transactions_pkey;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT uq_sales_logbook_owner_log_no TO uq_sales_transactions_owner_log_no;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_payment_proof_id_key TO sales_transactions_payment_proof_id_key;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT chk_sales_logbook_payment_type TO chk_sales_transactions_payment_type;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT chk_sales_logbook_sales_category TO chk_sales_transactions_sales_category;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_owner_id_fkey TO sales_transactions_owner_id_fkey;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_customer_id_fkey TO sales_transactions_customer_id_fkey;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_order_id_fkey TO sales_transactions_order_id_fkey;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_inventory_item_id_fkey TO sales_transactions_inventory_item_id_fkey;
ALTER TABLE public.sales_transactions RENAME CONSTRAINT sales_logbook_payment_proof_id_fkey TO sales_transactions_payment_proof_id_fkey;

-- 3. Rename non-constraint indexes on sales_transactions
ALTER INDEX public.idx_sales_logbook_customer_id RENAME TO idx_sales_transactions_customer_id;
ALTER INDEX public.idx_sales_logbook_inventory_item_id RENAME TO idx_sales_transactions_inventory_item_id;
ALTER INDEX public.idx_sales_logbook_order_id RENAME TO idx_sales_transactions_order_id;
ALTER INDEX public.idx_sales_logbook_owner_category_date RENAME TO idx_sales_transactions_owner_category_date;
ALTER INDEX public.idx_sales_logbook_owner_tx_date RENAME TO idx_sales_transactions_owner_tx_date;
ALTER INDEX public.uidx_sales_logbook_owner_ref RENAME TO uidx_sales_transactions_owner_ref;

-- 4. Rename RLS policies on sales_transactions
ALTER POLICY sales_logbook_select_own ON public.sales_transactions RENAME TO sales_transactions_select_own;
ALTER POLICY sales_logbook_insert_own ON public.sales_transactions RENAME TO sales_transactions_insert_own;
ALTER POLICY sales_logbook_update_own ON public.sales_transactions RENAME TO sales_transactions_update_own;
ALTER POLICY sales_logbook_delete_own ON public.sales_transactions RENAME TO sales_transactions_delete_own;

-- 5. Rename constraints, indexes, policies & trigger on staff_attendance_records
ALTER TABLE public.staff_attendance_records RENAME CONSTRAINT staff_attendance_pkey TO staff_attendance_records_pkey;
ALTER TABLE public.staff_attendance_records RENAME CONSTRAINT uq_staff_attendance_owner_staff_date TO uq_staff_attendance_records_owner_staff_date;
ALTER TABLE public.staff_attendance_records RENAME CONSTRAINT staff_attendance_owner_id_fkey TO staff_attendance_records_owner_id_fkey;
ALTER TABLE public.staff_attendance_records RENAME CONSTRAINT staff_attendance_staff_member_id_fkey TO staff_attendance_records_staff_member_id_fkey;
ALTER TABLE public.staff_attendance_records RENAME CONSTRAINT staff_attendance_status_check TO staff_attendance_records_status_check;

ALTER INDEX public.idx_staff_attendance_owner_date RENAME TO idx_staff_attendance_records_owner_date;
ALTER INDEX public.idx_staff_attendance_staff_date RENAME TO idx_staff_attendance_records_staff_date;

ALTER POLICY staff_attendance_select_own ON public.staff_attendance_records RENAME TO staff_attendance_records_select_own;
ALTER POLICY staff_attendance_insert_own ON public.staff_attendance_records RENAME TO staff_attendance_records_insert_own;
ALTER POLICY staff_attendance_update_own ON public.staff_attendance_records RENAME TO staff_attendance_records_update_own;
ALTER POLICY staff_attendance_delete_own ON public.staff_attendance_records RENAME TO staff_attendance_records_delete_own;

ALTER TRIGGER trg_staff_attendance_updated_at ON public.staff_attendance_records RENAME TO trg_staff_attendance_records_updated_at;

-- ============================================================================
-- 6. Update all 6 PL/pgSQL functions referencing sales_logbook / staff_attendance
-- ============================================================================

CREATE OR REPLACE FUNCTION public.approve_payment_proof(p_submission_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id     uuid := auth.uid();
  v_owner_name   text;
  v_sub          public.payment_proof_submissions%ROWTYPE;
  v_order        public.custom_orders%ROWTYPE;
  v_has_order    boolean := false;
  v_prev_paid    numeric(12,2) := 0;
  v_remaining    numeric(12,2) := 0;
  v_new_paid     numeric(12,2) := 0;
  v_balance      numeric(12,2) := 0;
  v_pay_status   text := 'Fully Paid';
  v_qty          integer := 1;
  v_unit_price   numeric(10,2);
  v_particulars  text;
  v_pay_type     text := 'Full Payment';
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
  v_existing_log uuid;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT * INTO v_sub
    FROM public.payment_proof_submissions
   WHERE id = p_submission_id AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment submission record not found.');
  END IF;

  IF v_sub.status = 'Approved' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment proof has already been verified and credited.');
  END IF;

  SELECT id INTO v_existing_log
    FROM public.sales_transactions
   WHERE owner_id = v_owner_id
     AND (
       payment_proof_id = v_sub.id
       OR (
         v_sub.reference_number IS NOT NULL
         AND trim(v_sub.reference_number) <> ''
         AND upper(trim(reference_number)) = upper(trim(v_sub.reference_number))
       )
     )
   LIMIT 1;

  IF v_existing_log IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Duplicate payment detected: this submission or reference number has already been verified.');
  END IF;

  v_unit_price := v_sub.amount;
  v_particulars := format('Verified Buyer Payment — Order #%s', v_sub.order_code);

  IF v_sub.order_id IS NOT NULL THEN
    SELECT * INTO v_order
      FROM public.custom_orders
     WHERE id = v_sub.order_id AND owner_id = v_owner_id
     FOR UPDATE;

    IF FOUND THEN
      v_has_order := true;
      IF v_order.stage = 'Cancelled' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Cannot verify payment for a cancelled order.');
      END IF;

      v_prev_paid := GREATEST(0, round(COALESCE(v_order.amount_paid, 0), 2));
      v_remaining := GREATEST(0, round(v_order.total_amount - v_prev_paid, 2));

      IF v_remaining <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', format('Order #%s is already fully PAID with no remaining balance.', v_order.order_code));
      END IF;

      IF round(v_sub.amount, 2) > v_remaining THEN
        RETURN jsonb_build_object(
          'success', false,
          'error', format('Submitted payment amount (₱%s) exceeds the current remaining balance (₱%s) of Order #%s.', to_char(v_sub.amount, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00'), v_order.order_code)
        );
      END IF;

      v_new_paid := LEAST(v_order.total_amount, round(v_prev_paid + v_sub.amount, 2));
      v_balance := GREATEST(0, round(v_order.total_amount - v_new_paid, 2));
      v_pay_status := CASE
        WHEN v_new_paid <= 0 THEN 'Unpaid'
        WHEN v_balance <= 0 THEN 'Fully Paid'
        ELSE 'Partially Paid'
      END;
      v_qty := GREATEST(1, v_order.total_qty);
      v_unit_price := v_order.unit_price;
      v_particulars := format('%s (Verified Proof %s)', v_order.sublimation_type, v_sub.submission_code);
      v_pay_type := CASE
        WHEN v_balance = 0 AND v_prev_paid = 0 THEN 'Full Payment'
        WHEN v_balance = 0 THEN 'Balance Settlement'
        WHEN v_prev_paid = 0 THEN 'Downpayment'
        ELSE 'Partial Payment'
      END;

      UPDATE public.custom_orders
         SET amount_paid = v_new_paid
       WHERE id = v_order.id
       RETURNING * INTO v_order;

      IF v_balance <= 0 THEN
        UPDATE public.payment_verification_links
           SET status = 'Revoked'
         WHERE order_id = v_order.id AND owner_id = v_owner_id AND id <> v_sub.verification_link_id AND status = 'Active';
      ELSE
        UPDATE public.payment_verification_links
           SET expected_amount = v_balance
         WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
      END IF;
    END IF;
  END IF;

  UPDATE public.payment_proof_submissions
     SET status = 'Approved', rejection_reason = NULL, verified_by_id = v_owner_id, verified_by_name = v_owner_name, verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  UPDATE public.payment_verification_links SET status = 'Submitted' WHERE id = v_sub.verification_link_id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-%s-%s', v_sub.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, order_id, payment_proof_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, payment_proof_image_url, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, CASE WHEN v_has_order THEN v_order.id ELSE NULL END, v_sub.id,
    v_log_no, v_or_number, '#' || v_sub.order_code, v_sub.payment_date,
    CASE WHEN v_has_order THEN v_order.client_name ELSE v_sub.buyer_name END,
    v_particulars, v_qty, v_unit_price, v_pay_type, v_sub.payment_method,
    'custom_orders', true, now(), v_sub.reference_number, v_sub.proof_image_url,
    v_sub.amount, v_balance, format('Approved payment proof %s by %s', v_sub.submission_code, v_owner_name)
  )
  ON CONFLICT (payment_proof_id) DO NOTHING;

  INSERT INTO public.notifications (
    owner_id, linked_order_id, linked_payment_proof_id, title, message, category, severity, target_page
  ) VALUES (
    v_owner_id, CASE WHEN v_has_order THEN v_order.id ELSE NULL END, v_sub.id,
    format('Payment Verified — %s', v_sub.submission_code),
    format('Verified %s payment (₱%s) for Order #%s. Status: %s.', v_sub.payment_method, to_char(v_sub.amount, 'FM999999990.00'), v_sub.order_code, CASE WHEN v_balance <= 0 THEN 'PAID' ELSE 'PARTIALLY PAID' END),
    'Orders & Payments', 'success', 'pos-specs'
  );

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id, CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_owner_name, 'owner_manager', 'payment', 'Payment Verification',
    format('Order #%s', v_sub.order_code),
    format('Paid: ₱%s | Bal: ₱%s', to_char(v_prev_paid, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00')),
    format('Paid: ₱%s | Bal: ₱%s (%s)', to_char(v_new_paid, 'FM999999990.00'), to_char(v_balance, 'FM999999990.00'), v_pay_status),
    format('Verified payment proof %s (₱%s via %s, Ref: %s) for Order #%s.', v_sub.submission_code, to_char(v_sub.amount, 'FM999999990.00'), v_sub.payment_method, v_sub.reference_number, v_sub.order_code)
  );

  RETURN jsonb_build_object(
    'success', true,
    'submissionId', v_sub.id,
    'submissionCode', v_sub.submission_code,
    'orderId', CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    'orderCode', v_sub.order_code,
    'amount', v_sub.amount,
    'newAmountPaid', v_new_paid,
    'remainingBalance', v_balance,
    'paymentStatus', v_pay_status,
    'logNo', v_log_no,
    'orNumber', v_or_number
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_and_save_weekly_payroll(
  p_staff_member_id uuid,
  p_period_start date,
  p_period_end date,
  p_adjustments numeric DEFAULT 0,
  p_allow_paid_absence boolean DEFAULT false,
  p_notes text DEFAULT ''::text,
  p_finalize boolean DEFAULT false
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id      uuid := auth.uid();
  v_owner_name    text;
  v_staff         public.staff_members%ROWTYPE;
  v_existing      public.staff_salary_records%ROWTYPE;
  v_has_existing  boolean := false;
  v_present_days  numeric(6,2) := 0;
  v_absent_days   integer := 0;
  v_logged_hours  numeric(8,2) := 0;
  v_regular_pay   numeric(12,2) := 0;
  v_ot_hours      numeric(6,2) := 0;
  v_ot_pay        numeric(12,2) := 0;
  v_adj           numeric(12,2) := ROUND(COALESCE(p_adjustments, 0), 2);
  v_total_earned  numeric(12,2) := 0;
  v_units         numeric(8,2) := 1;
  v_attr_month    text;
  v_period_label  text;
  v_next_seq      integer;
  v_rec_code      text;
  v_saved         public.staff_salary_records%ROWTYPE;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_period_start IS NULL OR p_period_end IS NULL OR p_period_end < p_period_start THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payroll week date range.');
  END IF;

  SELECT *
    INTO v_staff
    FROM public.staff_members
   WHERE id = p_staff_member_id
     AND owner_id = v_owner_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Staff member not found.');
  END IF;

  SELECT *
    INTO v_existing
    FROM public.staff_salary_records
   WHERE owner_id = v_owner_id
     AND staff_member_id = v_staff.id
     AND salary_period = 'Weekly'
     AND period_start = p_period_start
     AND period_end = p_period_end
   FOR UPDATE;

  IF FOUND THEN
    v_has_existing := true;
    IF v_existing.is_finalized OR v_existing.status = 'Paid' THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Weekly payroll %s (%s to %s) is already finalized/paid and protected from silent recalculation.', v_existing.record_code, p_period_start, p_period_end)
      );
    END IF;
  END IF;

  SELECT
    COALESCE(SUM(
      CASE
        WHEN status IN ('Present', 'Late') THEN 1.0
        WHEN status = 'Half Day' THEN 0.5
        WHEN status IN ('Absent', 'On Leave') AND p_allow_paid_absence THEN 1.0
        ELSE 0.0
      END
    ), 0),
    COALESCE(SUM(CASE WHEN status = 'Absent' THEN 1 ELSE 0 END), 0),
    COALESCE(SUM(
      CASE
        WHEN status IN ('Present', 'Late', 'Half Day')
             AND time_in ~ '^\d{2}:\d{2}' AND time_out ~ '^\d{2}:\d{2}'
        THEN GREATEST(
          0,
          (
            EXTRACT(EPOCH FROM (time_out::time - time_in::time)) / 3600.0
          ) - CASE
                WHEN (EXTRACT(EPOCH FROM (time_out::time - time_in::time)) / 3600.0) >= 6 THEN 1.0
                ELSE 0.0
              END
        )
        WHEN status IN ('Present', 'Late') THEN 8.0
        WHEN status = 'Half Day' THEN 4.0
        ELSE 0.0
      END
    ), 0)
  INTO v_present_days, v_absent_days, v_logged_hours
  FROM public.staff_attendance_records
  WHERE owner_id = v_owner_id
    AND staff_member_id = v_staff.id
    AND attendance_date BETWEEN p_period_start AND p_period_end;

  IF v_staff.pay_basis = 'Fixed Weekly' THEN
    IF v_absent_days > 0 AND NOT p_allow_paid_absence THEN
      v_regular_pay := ROUND(GREATEST(0, v_staff.salary_rate * GREATEST(0, (6.0 - v_absent_days) / 6.0)), 2);
    ELSE
      v_regular_pay := ROUND(GREATEST(0, v_staff.salary_rate), 2);
    END IF;
    v_units := 1;
  ELSIF v_staff.pay_basis = 'Hourly Rate' THEN
    v_regular_pay := ROUND(GREATEST(0, v_logged_hours * v_staff.salary_rate), 2);
    v_units := GREATEST(0.5, ROUND(v_logged_hours, 2));
  ELSE
    v_regular_pay := ROUND(GREATEST(0, v_present_days * v_staff.salary_rate), 2);
    v_units := GREATEST(0.5, v_present_days);
  END IF;

  SELECT COALESCE(SUM(overtime_hours), 0)
    INTO v_ot_hours
    FROM public.staff_overtime_records
   WHERE owner_id = v_owner_id
     AND staff_member_id = v_staff.id
     AND approval_status = 'Approved'
     AND overtime_date BETWEEN p_period_start AND p_period_end
     AND (salary_record_id IS NULL OR (v_has_existing AND salary_record_id = v_existing.id));

  v_ot_hours := ROUND(GREATEST(0, v_ot_hours), 2);
  v_ot_pay := ROUND(v_ot_hours * 100.00, 2);
  v_total_earned := ROUND(GREATEST(0, v_regular_pay + v_ot_pay + v_adj), 2);
  v_attr_month := to_char(p_period_end, 'YYYY-MM');
  v_period_label := format('%s to %s', to_char(p_period_start, 'YYYY-MM-DD'), to_char(p_period_end, 'YYYY-MM-DD'));

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  IF v_has_existing THEN
    IF v_total_earned < v_existing.amount_paid THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Recalculated weekly total (₱%s) cannot be lower than amount already paid (₱%s).', v_total_earned, v_existing.amount_paid)
      );
    END IF;

    UPDATE public.staff_salary_records
       SET salary_rate = v_staff.salary_rate,
           pay_basis = v_staff.pay_basis,
           period_label = v_period_label,
           attribution_month = v_attr_month,
           units_worked = v_units,
           present_days = v_present_days,
           absent_days = v_absent_days,
           regular_salary = v_regular_pay,
           overtime_hours = v_ot_hours,
           overtime_pay = v_ot_pay,
           adjustments = v_adj,
           total_earned = v_total_earned,
           allow_paid_absence = p_allow_paid_absence,
           is_finalized = COALESCE(p_finalize, false),
           notes = COALESCE(trim(p_notes), ''),
           edit_history = COALESCE(edit_history, '[]'::jsonb) || jsonb_build_array(
             jsonb_build_object(
               'timestamp', now(),
               'field', 'weekly_payroll',
               'previousValue', format('₱%s', v_existing.total_earned),
               'updatedValue', format('₱%s', v_total_earned),
               'note', COALESCE(trim(p_notes), 'Recalculated weekly payroll'),
               'editedBy', v_owner_name
             )
           )
     WHERE id = v_existing.id
     RETURNING * INTO v_saved;
  ELSE
    SELECT COUNT(*) + 1 INTO v_next_seq
      FROM public.staff_salary_records
     WHERE owner_id = v_owner_id;

    v_rec_code := format('SAL-%s-%s', to_char(p_period_end, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
    WHILE EXISTS (
      SELECT 1 FROM public.staff_salary_records WHERE owner_id = v_owner_id AND record_code = v_rec_code
    ) LOOP
      v_next_seq := v_next_seq + 1;
      v_rec_code := format('SAL-%s-%s', to_char(p_period_end, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
    END LOOP;

    INSERT INTO public.staff_salary_records (
      owner_id, staff_member_id, record_code,
      salary_rate, salary_period, pay_basis,
      period_start, period_end, attribution_month, period_label,
      units_worked, present_days, absent_days,
      regular_salary, overtime_hours, overtime_pay, adjustments,
      total_earned, amount_paid, allow_paid_absence, is_finalized, notes
    ) VALUES (
      v_owner_id, v_staff.id, v_rec_code,
      v_staff.salary_rate, 'Weekly', v_staff.pay_basis,
      p_period_start, p_period_end, v_attr_month, v_period_label,
      v_units, v_present_days, v_absent_days,
      v_regular_pay, v_ot_hours, v_ot_pay, v_adj,
      v_total_earned, 0, p_allow_paid_absence, COALESCE(p_finalize, false), COALESCE(trim(p_notes), '')
    )
    RETURNING * INTO v_saved;
  END IF;

  UPDATE public.staff_overtime_records
     SET salary_record_id = v_saved.id
   WHERE owner_id = v_owner_id
     AND staff_member_id = v_staff.id
     AND approval_status = 'Approved'
     AND overtime_date BETWEEN p_period_start AND p_period_end
     AND (salary_record_id IS NULL OR salary_record_id = v_saved.id);

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, updated_value, action
  ) VALUES (
    v_owner_id,
    v_staff.id,
    v_owner_name,
    'owner_manager',
    'staff_admin',
    'Staff Payroll',
    v_saved.record_code,
    format('₱%s', v_saved.total_earned),
    format('Calculated weekly payroll %s for %s (%s): Regular ₱%s + Approved OT %sh (₱%s) + Adj ₱%s = ₱%s.',
      v_saved.record_code, v_staff.full_name, v_period_label, v_regular_pay, v_ot_hours, v_ot_pay, v_adj, v_total_earned)
  );

  RETURN jsonb_build_object(
    'success', true,
    'recordId', v_saved.id,
    'recordCode', v_saved.record_code,
    'regularSalary', v_saved.regular_salary,
    'overtimeHours', v_saved.overtime_hours,
    'overtimePay', v_saved.overtime_pay,
    'adjustments', v_saved.adjustments,
    'totalEarned', v_saved.total_earned,
    'remainingBalance', v_saved.remaining_balance,
    'status', v_saved.status,
    'attributionMonth', v_saved.attribution_month
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.recalculate_order_payment_status(p_order_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id uuid := auth.uid();
  v_order    public.custom_orders%ROWTYPE;
  v_verified numeric(12,2);
  v_new_paid numeric(12,2);
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  SELECT * INTO v_order FROM public.custom_orders WHERE id = p_order_id AND owner_id = v_owner_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order not found.');
  END IF;

  SELECT COALESCE(SUM(amount_paid), 0) INTO v_verified
    FROM public.sales_transactions
   WHERE owner_id = v_owner_id AND order_id = v_order.id AND is_verified = true;

  v_new_paid := LEAST(v_order.total_amount, GREATEST(0, round(v_verified, 2)));

  UPDATE public.custom_orders SET amount_paid = v_new_paid WHERE id = v_order.id RETURNING * INTO v_order;

  RETURN jsonb_build_object(
    'success', true, 'orderId', v_order.id, 'orderCode', v_order.order_code,
    'totalAmount', v_order.total_amount, 'amountPaid', v_order.amount_paid,
    'remainingBalance', v_order.remaining_balance, 'paymentStatus', v_order.payment_status
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id uuid,
  p_amount numeric,
  p_payment_method text DEFAULT 'Cash'::text,
  p_reference_number text DEFAULT NULL::text,
  p_payment_date date DEFAULT CURRENT_DATE,
  p_remarks text DEFAULT ''::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id     uuid := auth.uid();
  v_owner_name   text;
  v_order        public.custom_orders%ROWTYPE;
  v_remaining    numeric(12,2);
  v_new_paid     numeric(12,2);
  v_new_balance  numeric(12,2);
  v_clean_method text := COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash');
  v_norm_ref     text := NULL;
  v_pay_type     text;
  v_pay_status   text;
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
  v_entry_id     uuid;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than zero.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT * INTO v_order
    FROM public.custom_orders
   WHERE id = p_order_id AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Custom order not found.');
  END IF;

  IF v_order.stage = 'Cancelled' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot record payment for a cancelled order.');
  END IF;

  v_remaining := GREATEST(0, round(v_order.total_amount - v_order.amount_paid, 2));
  IF v_remaining <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'This order is already fully paid.');
  END IF;

  IF round(p_amount, 2) > v_remaining THEN
    RETURN jsonb_build_object('success', false, 'error', format('Payment amount (₱%s) exceeds remaining balance (₱%s).', to_char(p_amount, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00')));
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
    v_norm_ref := upper(regexp_replace(regexp_replace(trim(p_reference_number), '\s+', '-', 'g'), '[^A-Za-z0-9\-_]', '', 'g'));
    IF char_length(v_norm_ref) < 4 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Payment reference number must be at least 4 characters.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND reference_number IS NOT NULL AND upper(trim(reference_number)) = v_norm_ref) THEN
      RETURN jsonb_build_object('success', false, 'error', format('Duplicate payment reference number "%s" has already been recorded.', v_norm_ref));
    END IF;
  ELSIF v_clean_method = 'GCash' THEN
    RETURN jsonb_build_object('success', false, 'error', 'GCash reference number is required (at least 4 characters).');
  END IF;

  v_new_paid := LEAST(v_order.total_amount, round(v_order.amount_paid + p_amount, 2));
  v_new_balance := GREATEST(0, round(v_order.total_amount - v_new_paid, 2));

  v_pay_type := CASE
    WHEN v_new_balance = 0 AND v_order.amount_paid = 0 THEN 'Full Payment'
    WHEN v_new_balance = 0 THEN 'Balance Settlement'
    WHEN v_order.amount_paid = 0 THEN 'Downpayment'
    ELSE 'Partial Payment'
  END;

  v_pay_status := CASE
    WHEN v_new_paid <= 0 THEN 'Unpaid'
    WHEN v_new_balance <= 0 THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

  UPDATE public.custom_orders SET amount_paid = v_new_paid WHERE id = v_order.id;

  IF v_new_balance <= 0 THEN
    UPDATE public.payment_verification_links SET status = 'Revoked'
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  ELSE
    UPDATE public.payment_verification_links SET expected_amount = v_new_balance
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  END IF;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-%s-%s', v_order.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, order_id, customer_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, v_order.id, v_order.customer_id, v_log_no, v_or_number, '#' || v_order.order_code,
    COALESCE(p_payment_date, CURRENT_DATE), v_order.client_name,
    format('%s (%s)', v_order.sublimation_type, v_pay_type),
    GREATEST(1, v_order.total_qty), v_order.unit_price,
    v_pay_type, v_clean_method, 'custom_orders', true, now(),
    v_norm_ref, round(p_amount, 2), v_new_balance,
    COALESCE(NULLIF(trim(p_remarks), ''), format('%s via %s', v_pay_type, v_clean_method))
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id, v_order.id, v_owner_name, 'owner_manager', 'payment',
    'POS & Billing', format('Order #%s', v_order.order_code),
    format('Paid: ₱%s | Bal: ₱%s', to_char(v_order.amount_paid, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00')),
    format('Paid: ₱%s | Bal: ₱%s (%s)', to_char(v_new_paid, 'FM999999990.00'), to_char(v_new_balance, 'FM999999990.00'), v_pay_status),
    format('Recorded %s of ₱%s via %s for Order #%s.', v_pay_type, to_char(p_amount, 'FM999999990.00'), v_clean_method, v_order.order_code)
  );

  RETURN jsonb_build_object(
    'success', true,
    'entryId', v_entry_id,
    'logNo', v_log_no,
    'orNumber', v_or_number,
    'orderId', v_order.id,
    'orderCode', v_order.order_code,
    'newAmountPaid', v_new_paid,
    'remainingBalance', v_new_balance,
    'paymentStatus', v_pay_status
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_walk_in_stock_sale(
  p_inventory_item_id uuid,
  p_client_name text,
  p_qty integer,
  p_payment_method text DEFAULT 'Cash'::text,
  p_reference_number text DEFAULT NULL::text,
  p_payment_proof_image_url text DEFAULT NULL::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id     uuid := auth.uid();
  v_owner_name   text;
  v_item         public.inventory_items%ROWTYPE;
  v_new_qty      integer;
  v_new_status   text;
  v_total_amount numeric(12,2);
  v_clean_method text := COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash');
  v_norm_ref     text := NULL;
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
  v_entry_id     uuid;
  v_mov_seq      integer;
  v_mov_code     text;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Quantity sold must be at least 1.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT * INTO v_item FROM public.inventory_items WHERE id = p_inventory_item_id AND owner_id = v_owner_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Finished goods item not found.');
  END IF;

  IF v_item.category <> 'Stock Apparel' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only Finished Goods (Stock Apparel) items can be sold as finished goods sales.');
  END IF;

  IF v_item.qty < p_qty THEN
    RETURN jsonb_build_object('success', false, 'error', format('Insufficient stock for "%s": only %s pcs available.', v_item.item_name, v_item.qty));
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
    v_norm_ref := upper(regexp_replace(regexp_replace(trim(p_reference_number), '\s+', '-', 'g'), '[^A-Za-z0-9\-_]', '', 'g'));
    IF char_length(v_norm_ref) < 4 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Payment reference number must be at least 4 characters.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND reference_number IS NOT NULL AND upper(trim(reference_number)) = v_norm_ref) THEN
      RETURN jsonb_build_object('success', false, 'error', format('Duplicate payment reference number "%s" already exists.', v_norm_ref));
    END IF;
  ELSIF v_clean_method = 'GCash' THEN
    RETURN jsonb_build_object('success', false, 'error', 'GCash reference number is required (at least 4 characters).');
  END IF;

  v_new_qty := v_item.qty - p_qty;
  v_new_status := CASE
    WHEN v_new_qty <= 0 THEN 'Out of Stock'
    WHEN v_new_qty <= COALESCE(v_item.low_stock_threshold, 10) THEN 'Low Stock'
    ELSE 'In Stock'
  END;
  v_total_amount := round(p_qty * COALESCE(v_item.unit_price, 0), 2);

  UPDATE public.inventory_items SET qty = v_new_qty, status = v_new_status WHERE id = v_item.id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-STOCK-%s', lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, inventory_item_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, payment_proof_image_url, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, v_item.id, v_log_no, v_or_number, 'STOCK',
    CURRENT_DATE, COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'),
    format('%s (%s)', v_item.item_name, COALESCE(NULLIF(v_item.size_info, ''), 'Assorted')),
    p_qty, COALESCE(v_item.unit_price, 0),
    'Walk-In Stock Sale', v_clean_method, 'finished_goods', true, now(),
    v_norm_ref, NULLIF(trim(COALESCE(p_payment_proof_image_url, '')), ''),
    v_total_amount, 0, format('Finished Goods Sale via %s (%s pcs)', v_clean_method, p_qty)
  )
  RETURNING id INTO v_entry_id;

  SELECT COUNT(*) + 1 INTO v_mov_seq FROM public.inventory_movements WHERE owner_id = v_owner_id;
  v_mov_code := format('MOV-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_mov_seq::text, 4, '0'));

  INSERT INTO public.inventory_movements (
    owner_id, inventory_item_id, movement_code, item_name, movement_type,
    qty_change, previous_qty, new_qty, reference_code, reason, actor_name
  ) VALUES (
    v_owner_id, v_item.id, v_mov_code, v_item.item_name, 'Walk-In Sale',
    -p_qty, v_item.qty, v_new_qty, v_log_no,
    format('Finished goods sale to %s (%s)', COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'), v_clean_method),
    v_owner_name
  );

  IF v_new_status IN ('Low Stock', 'Out of Stock') THEN
    INSERT INTO public.notifications (
      owner_id, linked_inventory_item_id, title, message, category, severity, target_page
    ) VALUES (
      v_owner_id, v_item.id,
      CASE WHEN v_new_status = 'Out of Stock' THEN format('Out of Stock — %s', v_item.item_name) ELSE format('Low Stock Alert — %s', v_item.item_name) END,
      format('%s now has %s pcs remaining after finished goods sale (%s).', v_item.item_name, v_new_qty, v_log_no),
      'Inventory', CASE WHEN v_new_status = 'Out of Stock' THEN 'urgent' ELSE 'warning' END, 'inventory'
    );
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module, record_affected,
    previous_value, updated_value, action
  ) VALUES (
    v_owner_id, v_owner_name, 'owner_manager', 'payment', 'Finished Goods Sales', v_item.item_name,
    format('Qty: %s', v_item.qty), format('Qty: %s | Sold: %s (₱%s)', v_new_qty, p_qty, to_char(v_total_amount, 'FM999999990.00')),
    format('Recorded finished goods sale %s: %s × %s pcs (₱%s via %s).', v_log_no, v_item.item_name, p_qty, to_char(v_total_amount, 'FM999999990.00'), v_clean_method)
  );

  RETURN jsonb_build_object(
    'success', true, 'entryId', v_entry_id, 'logNo', v_log_no, 'orNumber', v_or_number,
    'totalAmount', v_total_amount, 'remainingQty', v_new_qty, 'stockStatus', v_new_status,
    'salesCategory', 'finished_goods'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.reset_owner_store_data()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id uuid := auth.uid();
BEGIN
  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: Owner sign-in required.';
  END IF;

  PERFORM set_config('jm.allow_store_reset', 'on', true);

  DELETE FROM public.notifications              WHERE owner_id = v_owner_id;
  DELETE FROM public.audit_logs                 WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_movements        WHERE owner_id = v_owner_id;
  DELETE FROM public.sales_transactions         WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_proof_submissions  WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_verification_links WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_tasks                WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_items            WHERE owner_id = v_owner_id;
  DELETE FROM public.custom_orders              WHERE owner_id = v_owner_id;
  DELETE FROM public.customers                  WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_members              WHERE owner_id = v_owner_id;

  UPDATE public.owner_profiles
     SET last_backup_at = NULL
   WHERE id = v_owner_id;
END;
$function$;

-- 7. Reload PostgREST schema cache so REST API immediately sees renamed tables
NOTIFY pgrst, 'reload schema';
