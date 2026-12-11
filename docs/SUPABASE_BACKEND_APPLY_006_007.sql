-- ============================================================================
-- JM MAKER SPORTSWEAR — COMBINED SUPABASE BACKEND ROLLOUT (MIGRATIONS 006 & 007)
-- Target Project: sarlozgvoktmwrksxnst (PostgreSQL 17)
-- Safe & idempotent: preserves all existing orders, inventory, payments, and staff.
-- ============================================================================

-- ============================================================================
-- MIGRATION 006: ADVISER OVERHAUL â€” 2FA OTP SETTINGS, STAFF ATTENDANCE &
--                EDITABLE FULFILLMENT HISTORY
-- Target: Supabase PostgreSQL 15+
-- Non-destructive migration preserving all existing tables and records.
-- Adds:
--   1. owner_profiles 2FA OTP fields (mobile_number, preferred_2fa_method,
--      two_factor_enabled) with Philippine +63 mobile format CHECK
--   2. custom_orders.fulfillment_edit_history jsonb column for editable
--      fulfillment modification logs
--   3. public.staff_attendance table with RLS & unique daily staff attendance
--      constraint (makes attendance monitoring primary in Staff Monitoring)
--   4. Updated reset_owner_store_data() covering staff_attendance
-- ============================================================================

-- 1. Owner 2FA OTP Configuration on owner_profiles
ALTER TABLE public.owner_profiles
  ADD COLUMN IF NOT EXISTS mobile_number        text    NULL,
  ADD COLUMN IF NOT EXISTS preferred_2fa_method text    NOT NULL DEFAULT 'gmail',
  ADD COLUMN IF NOT EXISTS two_factor_enabled   boolean NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_owner_profiles_preferred_2fa'
  ) THEN
    ALTER TABLE public.owner_profiles
      ADD CONSTRAINT chk_owner_profiles_preferred_2fa
      CHECK (preferred_2fa_method IN ('gmail', 'mobile'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chk_owner_profiles_ph_mobile'
  ) THEN
    ALTER TABLE public.owner_profiles
      ADD CONSTRAINT chk_owner_profiles_ph_mobile
      CHECK (
        mobile_number IS NULL
        OR trim(mobile_number) = ''
        OR mobile_number ~ '^\+639[0-9]{9}$'
      );
  END IF;
END;
$$;

-- 2. Editable Order Fulfillment Modification History on custom_orders
ALTER TABLE public.custom_orders
  ADD COLUMN IF NOT EXISTS fulfillment_edit_history jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 3. Staff Attendance Monitoring Table (1:N from owner_profiles & staff_members)
CREATE TABLE IF NOT EXISTS public.staff_attendance (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        uuid        NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  staff_member_id uuid        NOT NULL REFERENCES public.staff_members(id) ON DELETE CASCADE,
  attendance_date date        NOT NULL DEFAULT CURRENT_DATE,
  status          text        NOT NULL CHECK (status IN ('Present', 'Late', 'Half Day', 'Absent', 'On Leave')),
  time_in         text        NOT NULL DEFAULT '',
  time_out        text        NOT NULL DEFAULT '',
  remarks         text        NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT uq_staff_attendance_owner_staff_date UNIQUE (owner_id, staff_member_id, attendance_date)
);

DROP TRIGGER IF EXISTS trg_staff_attendance_updated_at ON public.staff_attendance;
CREATE TRIGGER trg_staff_attendance_updated_at
  BEFORE UPDATE ON public.staff_attendance
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE INDEX IF NOT EXISTS idx_staff_attendance_owner_date
  ON public.staff_attendance (owner_id, attendance_date DESC);

CREATE INDEX IF NOT EXISTS idx_staff_attendance_staff_date
  ON public.staff_attendance (staff_member_id, attendance_date DESC);

-- Least-privilege grants & strict RLS for staff_attendance
REVOKE ALL ON public.staff_attendance FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_attendance TO authenticated;

ALTER TABLE public.staff_attendance ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "staff_attendance_select_own" ON public.staff_attendance;
CREATE POLICY "staff_attendance_select_own"
  ON public.staff_attendance FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "staff_attendance_insert_own" ON public.staff_attendance;
CREATE POLICY "staff_attendance_insert_own"
  ON public.staff_attendance FOR INSERT TO authenticated
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_member_id AND sm.owner_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "staff_attendance_update_own" ON public.staff_attendance;
CREATE POLICY "staff_attendance_update_own"
  ON public.staff_attendance FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_member_id AND sm.owner_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "staff_attendance_delete_own" ON public.staff_attendance;
CREATE POLICY "staff_attendance_delete_own"
  ON public.staff_attendance FOR DELETE TO authenticated
  USING (owner_id = (SELECT auth.uid()));

-- 4. Update reset_owner_store_data() to also clear staff_attendance for the signed-in owner
CREATE OR REPLACE FUNCTION public.reset_owner_store_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
  DELETE FROM public.sales_logbook              WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_proof_submissions  WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_verification_links WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_attendance           WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_tasks                WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_items            WHERE owner_id = v_owner_id;
  DELETE FROM public.custom_orders              WHERE owner_id = v_owner_id;
  DELETE FROM public.customers                  WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_members              WHERE owner_id = v_owner_id;

  UPDATE public.owner_profiles
     SET last_backup_at = NULL
   WHERE id = v_owner_id;
END;
$$;


-- ============================================================================
-- MIGRATION 007: MASTER SYSTEM OVERHAUL â€” STAFF SALARY MONITORING,
--                XXL SURCHARGE REMOVAL, & HARDENED PAYMENT VERIFICATION
-- Target: Supabase PostgreSQL 15+
-- Non-destructive & fully idempotent migration preserving all existing data.
-- Adds / Updates:
--   1. staff_members.salary_rate & staff_members.salary_period (Daily/Weekly/Monthly)
--   2. public.staff_salary_records table with automatic balance/status trigger & RLS
--   3. public.staff_salary_payments immutable history table with RLS & indexes
--   4. order_size_items.surcharge_per_piece DEFAULT 0 (removes â‚±50 XXL charge)
--   5. Hardened approve_payment_proof() RPC (duplicate reference/proof protection
--      & accurate partial payment classification)
--   6. Atomic record_staff_salary_payment() RPC for transactional payouts
--   7. Updated reset_owner_store_data() including salary tables
-- ============================================================================

-- 1. Staff Default Salary Rate & Period on staff_members
ALTER TABLE public.staff_members
  ADD COLUMN IF NOT EXISTS salary_rate   numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS salary_period text          NOT NULL DEFAULT 'Daily';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_members_salary_rate_nonneg'
  ) THEN
    ALTER TABLE public.staff_members
      ADD CONSTRAINT chk_staff_members_salary_rate_nonneg
      CHECK (salary_rate >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_members_salary_period'
  ) THEN
    ALTER TABLE public.staff_members
      ADD CONSTRAINT chk_staff_members_salary_period
      CHECK (salary_period IN ('Daily', 'Weekly', 'Monthly'));
  END IF;
END;
$$;

-- 2. Remove default XXL â‚±50 surcharge on order_size_items (preserves historical rows)
ALTER TABLE public.order_size_items
  ALTER COLUMN surcharge_per_piece SET DEFAULT 0;

-- 3. Staff Salary Records Table (1:N from owner_profiles & staff_members)
CREATE TABLE IF NOT EXISTS public.staff_salary_records (
  id                uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          uuid          NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  staff_member_id   uuid          NOT NULL REFERENCES public.staff_members(id) ON DELETE CASCADE,
  record_code       text          NOT NULL,
  salary_rate       numeric(12,2) NOT NULL DEFAULT 0 CHECK (salary_rate >= 0),
  salary_period     text          NOT NULL DEFAULT 'Daily' CHECK (salary_period IN ('Daily', 'Weekly', 'Monthly')),
  period_label      text          NOT NULL,
  units_worked      numeric(8,2)  NOT NULL DEFAULT 1 CHECK (units_worked > 0),
  total_earned      numeric(12,2) NOT NULL DEFAULT 0 CHECK (total_earned >= 0),
  amount_paid       numeric(12,2) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
  remaining_balance numeric(12,2) NOT NULL DEFAULT 0 CHECK (remaining_balance >= 0),
  status            text          NOT NULL DEFAULT 'Unpaid' CHECK (status IN ('Paid', 'Partially Paid', 'Unpaid')),
  last_payment_date date          NULL,
  notes             text          NOT NULL DEFAULT '',
  created_at        timestamptz   NOT NULL DEFAULT now(),
  updated_at        timestamptz   NOT NULL DEFAULT now(),

  CONSTRAINT uq_staff_salary_records_owner_code UNIQUE (owner_id, record_code),
  CONSTRAINT chk_staff_salary_paid_lte_earned CHECK (amount_paid <= total_earned)
);

-- Server-side trigger enforcing exact Remaining Salary = Total Earned - Amount Paid
CREATE OR REPLACE FUNCTION public.compute_staff_salary_record_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.total_earned := ROUND(GREATEST(0, COALESCE(NEW.total_earned, 0)), 2);
  NEW.amount_paid := ROUND(GREATEST(0, COALESCE(NEW.amount_paid, 0)), 2);
  NEW.salary_rate := ROUND(GREATEST(0, COALESCE(NEW.salary_rate, 0)), 2);
  NEW.remaining_balance := ROUND(GREATEST(0, NEW.total_earned - NEW.amount_paid), 2);
  NEW.status := CASE
    WHEN NEW.amount_paid <= 0 THEN 'Unpaid'
    WHEN NEW.total_earned > 0 AND NEW.amount_paid >= NEW.total_earned THEN 'Paid'
    ELSE 'Partially Paid'
  END;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_staff_salary_records_compute ON public.staff_salary_records;
CREATE TRIGGER trg_staff_salary_records_compute
  BEFORE INSERT OR UPDATE ON public.staff_salary_records
  FOR EACH ROW EXECUTE FUNCTION public.compute_staff_salary_record_fields();

DROP TRIGGER IF EXISTS trg_staff_salary_records_updated_at ON public.staff_salary_records;
CREATE TRIGGER trg_staff_salary_records_updated_at
  BEFORE UPDATE ON public.staff_salary_records
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE INDEX IF NOT EXISTS idx_staff_salary_records_owner_staff
  ON public.staff_salary_records (owner_id, staff_member_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_salary_records_owner_status
  ON public.staff_salary_records (owner_id, status, salary_period);

CREATE INDEX IF NOT EXISTS idx_staff_salary_records_staff_member_id
  ON public.staff_salary_records (staff_member_id);

-- 4. Staff Salary Payments History Table (1:N from staff_salary_records)
CREATE TABLE IF NOT EXISTS public.staff_salary_payments (
  id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         uuid          NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  salary_record_id uuid          NOT NULL REFERENCES public.staff_salary_records(id) ON DELETE CASCADE,
  staff_member_id  uuid          NOT NULL REFERENCES public.staff_members(id) ON DELETE CASCADE,
  payment_code     text          NOT NULL,
  salary_period    text          NOT NULL DEFAULT 'Daily' CHECK (salary_period IN ('Daily', 'Weekly', 'Monthly')),
  period_label     text          NOT NULL,
  amount_paid      numeric(12,2) NOT NULL CHECK (amount_paid > 0),
  remaining_after  numeric(12,2) NOT NULL DEFAULT 0 CHECK (remaining_after >= 0),
  payment_date     date          NOT NULL DEFAULT CURRENT_DATE,
  payment_method   text          NOT NULL DEFAULT 'Cash' CHECK (payment_method IN ('Cash', 'GCash', 'Bank Transfer', 'Maya')),
  notes            text          NOT NULL DEFAULT '',
  recorded_at      timestamptz   NOT NULL DEFAULT now(),
  created_at       timestamptz   NOT NULL DEFAULT now(),

  CONSTRAINT uq_staff_salary_payments_owner_code UNIQUE (owner_id, payment_code)
);

CREATE INDEX IF NOT EXISTS idx_staff_salary_payments_owner_date
  ON public.staff_salary_payments (owner_id, payment_date DESC, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_salary_payments_record
  ON public.staff_salary_payments (salary_record_id, payment_date DESC);

CREATE INDEX IF NOT EXISTS idx_staff_salary_payments_staff_member_id
  ON public.staff_salary_payments (staff_member_id);

-- 5. Least-Privilege Grants & Strict Owner-Only RLS on Salary Tables
REVOKE ALL ON public.staff_salary_records FROM anon;
REVOKE ALL ON public.staff_salary_payments FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_salary_records TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_salary_payments TO authenticated;

ALTER TABLE public.staff_salary_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_salary_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "staff_salary_records_select_own" ON public.staff_salary_records;
CREATE POLICY "staff_salary_records_select_own"
  ON public.staff_salary_records FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "staff_salary_records_insert_own" ON public.staff_salary_records;
CREATE POLICY "staff_salary_records_insert_own"
  ON public.staff_salary_records FOR INSERT TO authenticated
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_member_id AND sm.owner_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "staff_salary_records_update_own" ON public.staff_salary_records;
CREATE POLICY "staff_salary_records_update_own"
  ON public.staff_salary_records FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_member_id AND sm.owner_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "staff_salary_records_delete_own" ON public.staff_salary_records;
CREATE POLICY "staff_salary_records_delete_own"
  ON public.staff_salary_records FOR DELETE TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "staff_salary_payments_select_own" ON public.staff_salary_payments;
CREATE POLICY "staff_salary_payments_select_own"
  ON public.staff_salary_payments FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "staff_salary_payments_insert_own" ON public.staff_salary_payments;
CREATE POLICY "staff_salary_payments_insert_own"
  ON public.staff_salary_payments FOR INSERT TO authenticated
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_salary_records sr
       WHERE sr.id = salary_record_id AND sr.owner_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "staff_salary_payments_update_own" ON public.staff_salary_payments;
CREATE POLICY "staff_salary_payments_update_own"
  ON public.staff_salary_payments FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "staff_salary_payments_delete_own" ON public.staff_salary_payments;
CREATE POLICY "staff_salary_payments_delete_own"
  ON public.staff_salary_payments FOR DELETE TO authenticated
  USING (owner_id = (SELECT auth.uid()));

-- 6. Hardened approve_payment_proof() RPC (Part 6.4 Duplicate & Partial Safeguards)
CREATE OR REPLACE FUNCTION public.approve_payment_proof(p_submission_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner_id    uuid := auth.uid();
  v_owner_name  text;
  v_sub         public.payment_proof_submissions%ROWTYPE;
  v_order       public.custom_orders%ROWTYPE;
  v_has_order   boolean := false;
  v_prev_paid   numeric(12,2) := 0;
  v_new_paid    numeric(12,2) := 0;
  v_balance     numeric(12,2) := 0;
  v_qty         integer := 1;
  v_unit_price  numeric(10,2);
  v_particulars text;
  v_pay_type    text := 'Full Payment';
  v_next_txn    integer;
  v_log_no      text;
  v_or_number   text;
  v_dup_exists  boolean := false;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  -- Lock submission row to prevent concurrent duplicate confirmations
  SELECT *
    INTO v_sub
    FROM public.payment_proof_submissions
   WHERE id = p_submission_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment submission record not found.');
  END IF;

  IF v_sub.status = 'Approved' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment proof has already been verified and credited.');
  END IF;

  -- Prevent duplicate verification in sales_logbook by proof ID or reference number
  SELECT EXISTS (
    SELECT 1
      FROM public.sales_logbook sl
     WHERE sl.owner_id = v_owner_id
       AND (
         sl.payment_proof_id = v_sub.id
         OR (
           COALESCE(trim(v_sub.reference_number), '') <> ''
           AND upper(COALESCE(sl.reference_number, '')) = upper(trim(v_sub.reference_number))
         )
       )
  ) INTO v_dup_exists;

  IF v_dup_exists THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Duplicate transaction detected: this payment proof or reference number has already been verified and recorded.'
    );
  END IF;

  UPDATE public.payment_proof_submissions
     SET status = 'Approved',
         rejection_reason = NULL,
         verified_by_id = v_owner_id,
         verified_by_name = v_owner_name,
         verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  UPDATE public.payment_verification_links
     SET status = 'Submitted'
   WHERE id = v_sub.verification_link_id;

  v_unit_price := v_sub.amount;
  v_particulars := format('Verified Buyer Payment â€” Order #%s', v_sub.order_code);

  IF v_sub.order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.custom_orders WHERE id = v_sub.order_id AND owner_id = v_owner_id FOR UPDATE;
    IF FOUND THEN
      v_has_order := true;
      v_prev_paid := ROUND(v_order.amount_paid, 2);
      v_new_paid := ROUND(LEAST(v_order.total_amount, v_prev_paid + v_sub.amount), 2);
      v_balance := ROUND(GREATEST(0, v_order.total_amount - v_new_paid), 2);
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
       WHERE id = v_order.id;
    END IF;
  END IF;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_logbook WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-%s-%s', v_sub.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_logbook (
    owner_id,
    order_id,
    payment_proof_id,
    log_no,
    or_number,
    order_reference,
    transaction_date,
    client_name,
    particulars,
    qty,
    unit_price,
    payment_type,
    payment_method,
    reference_number,
    payment_proof_image_url,
    amount_paid,
    balance_remaining,
    remarks
  ) VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_sub.id,
    v_log_no,
    v_or_number,
    '#' || v_sub.order_code,
    v_sub.payment_date,
    CASE WHEN v_has_order THEN v_order.client_name ELSE v_sub.buyer_name END,
    v_particulars,
    v_qty,
    v_unit_price,
    v_pay_type,
    v_sub.payment_method,
    v_sub.reference_number,
    v_sub.proof_image_url,
    ROUND(v_sub.amount, 2),
    v_balance,
    format('Verified payment proof %s by %s', v_sub.submission_code, v_owner_name)
  )
  ON CONFLICT (payment_proof_id) DO NOTHING;

  INSERT INTO public.notifications (
    owner_id, linked_order_id, linked_payment_proof_id,
    title, message, category, severity, target_page
  ) VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_sub.id,
    format('Payment Verified â€” %s', v_sub.submission_code),
    format('Verified payment from %s (%s) and updated Sales History.', v_sub.buyer_name, v_sub.order_label),
    'Orders & Payments',
    'success',
    'sales-logbook'
  );

  INSERT INTO public.audit_logs (owner_id, related_order_id, module, action)
  VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    'Payment Verification',
    format('Verified payment proof %s (Ref: %s) for %s.', v_sub.submission_code, v_sub.reference_number, v_sub.order_label)
  );

  RETURN jsonb_build_object(
    'success', true,
    'submissionId', v_sub.id,
    'submissionCode', v_sub.submission_code,
    'status', v_sub.status,
    'amount', v_sub.amount,
    'balanceRemaining', v_balance
  );
END;
$$;

-- 7. Atomic Staff Salary Payment RPC (Owner-Only, ACID)
CREATE OR REPLACE FUNCTION public.record_staff_salary_payment(
  p_salary_record_id uuid,
  p_amount           numeric,
  p_payment_date     date DEFAULT CURRENT_DATE,
  p_payment_method   text DEFAULT 'Cash',
  p_notes            text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner_id   uuid := auth.uid();
  v_rec        public.staff_salary_records%ROWTYPE;
  v_amt        numeric(12,2) := ROUND(COALESCE(p_amount, 0), 2);
  v_new_paid   numeric(12,2);
  v_rem_after  numeric(12,2);
  v_next_seq   integer;
  v_pay_code   text;
  v_payment_id uuid;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF v_amt <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than 0.');
  END IF;

  SELECT *
    INTO v_rec
    FROM public.staff_salary_records
   WHERE id = p_salary_record_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Salary record not found.');
  END IF;

  IF v_amt > v_rec.remaining_balance THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Payment exceeds remaining salary balance (%s).', v_rec.remaining_balance)
    );
  END IF;

  v_new_paid := ROUND(v_rec.amount_paid + v_amt, 2);
  v_rem_after := ROUND(GREATEST(0, v_rec.total_earned - v_new_paid), 2);

  SELECT COUNT(*) + 1 INTO v_next_seq
    FROM public.staff_salary_payments
   WHERE owner_id = v_owner_id;

  v_pay_code := format('SPAY-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_seq::text, 4, '0'));

  INSERT INTO public.staff_salary_payments (
    owner_id,
    salary_record_id,
    staff_member_id,
    payment_code,
    salary_period,
    period_label,
    amount_paid,
    remaining_after,
    payment_date,
    payment_method,
    notes
  ) VALUES (
    v_owner_id,
    v_rec.id,
    v_rec.staff_member_id,
    v_pay_code,
    v_rec.salary_period,
    v_rec.period_label,
    v_amt,
    v_rem_after,
    COALESCE(p_payment_date, CURRENT_DATE),
    COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash'),
    trim(COALESCE(p_notes, ''))
  )
  RETURNING id INTO v_payment_id;

  UPDATE public.staff_salary_records
     SET amount_paid = v_new_paid,
         last_payment_date = COALESCE(p_payment_date, CURRENT_DATE)
   WHERE id = v_rec.id
   RETURNING * INTO v_rec;

  RETURN jsonb_build_object(
    'success', true,
    'paymentId', v_payment_id,
    'paymentCode', v_pay_code,
    'amountPaid', v_rec.amount_paid,
    'remainingBalance', v_rec.remaining_balance,
    'status', v_rec.status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_staff_salary_payment(uuid, numeric, date, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_staff_salary_payment(uuid, numeric, date, text, text) TO authenticated;

-- 8. Update reset_owner_store_data() to clear salary tables safely too
CREATE OR REPLACE FUNCTION public.reset_owner_store_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
  DELETE FROM public.sales_logbook              WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_proof_submissions  WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_verification_links WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_salary_payments      WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_salary_records       WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_attendance           WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_tasks                WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_items            WHERE owner_id = v_owner_id;
  DELETE FROM public.custom_orders              WHERE owner_id = v_owner_id;
  DELETE FROM public.customers                  WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_members              WHERE owner_id = v_owner_id;

  UPDATE public.owner_profiles
     SET last_backup_at = NULL
   WHERE id = v_owner_id;
END;
$$;

