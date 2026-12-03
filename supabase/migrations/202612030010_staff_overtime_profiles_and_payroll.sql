-- ============================================================================
-- MIGRATION 010: STAFF PROFILES, OVERTIME (₱100/HR), WEEKLY PAYROLL &
--                MONTHLY SALARY SUMMARY ARCHITECTURE
-- Target: Supabase PostgreSQL 15+
-- 100% non-destructive, purely additive & idempotent migration preserving ALL
-- existing staff, attendance, salary, and business records.
-- ============================================================================

-- 1. Additional Staff Information on public.staff_members
ALTER TABLE public.staff_members
  ADD COLUMN IF NOT EXISTS age             integer NULL,
  ADD COLUMN IF NOT EXISTS address         text    NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS registered_date date    NULL,
  ADD COLUMN IF NOT EXISTS pay_basis       text    NOT NULL DEFAULT 'Daily Rate';

UPDATE public.staff_members
   SET registered_date = COALESCE((created_at AT TIME ZONE 'Asia/Manila')::date, CURRENT_DATE)
 WHERE registered_date IS NULL;

UPDATE public.staff_members
   SET pay_basis = CASE
     WHEN salary_period = 'Weekly' THEN 'Fixed Weekly'
     ELSE 'Daily Rate'
   END
 WHERE pay_basis = 'Daily Rate' AND salary_period = 'Weekly';

ALTER TABLE public.staff_members
  ALTER COLUMN registered_date SET DEFAULT CURRENT_DATE,
  ALTER COLUMN registered_date SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_members_age_valid'
  ) THEN
    ALTER TABLE public.staff_members
      ADD CONSTRAINT chk_staff_members_age_valid
      CHECK (age IS NULL OR (age >= 15 AND age <= 100));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_members_pay_basis'
  ) THEN
    ALTER TABLE public.staff_members
      ADD CONSTRAINT chk_staff_members_pay_basis
      CHECK (pay_basis IN ('Daily Rate', 'Fixed Weekly', 'Hourly Rate'));
  END IF;
END;
$$;

-- 2. Enhance public.staff_salary_records (Weekly Breakdown, Cross-Month Attribution & Snapshot Integrity)
ALTER TABLE public.staff_salary_records
  ADD COLUMN IF NOT EXISTS period_start       date          NULL,
  ADD COLUMN IF NOT EXISTS period_end         date          NULL,
  ADD COLUMN IF NOT EXISTS attribution_month  text          NULL,
  ADD COLUMN IF NOT EXISTS pay_basis          text          NOT NULL DEFAULT 'Daily Rate',
  ADD COLUMN IF NOT EXISTS present_days       numeric(6,2)  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS absent_days        integer       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS regular_salary     numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overtime_hours     numeric(6,2)  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overtime_pay       numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS adjustments        numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allow_paid_absence boolean       NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_finalized       boolean       NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS edit_history       jsonb         NOT NULL DEFAULT '[]'::jsonb;

UPDATE public.staff_salary_records
   SET regular_salary = total_earned
 WHERE regular_salary = 0 AND overtime_pay = 0 AND adjustments = 0 AND total_earned > 0;

UPDATE public.staff_salary_records
   SET attribution_month = CASE
     WHEN period_end IS NOT NULL THEN to_char(period_end, 'YYYY-MM')
     WHEN period_label ~ '^\d{4}-\d{2}' THEN substring(period_label from 1 for 7)
     ELSE to_char(created_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM')
   END
 WHERE attribution_month IS NULL OR trim(attribution_month) = '';

UPDATE public.staff_salary_records
   SET is_finalized = true
 WHERE status = 'Paid' AND is_finalized = false;

ALTER TABLE public.staff_salary_records
  ALTER COLUMN attribution_month SET DEFAULT to_char(CURRENT_DATE, 'YYYY-MM'),
  ALTER COLUMN attribution_month SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_salary_records_pay_basis'
  ) THEN
    ALTER TABLE public.staff_salary_records
      ADD CONSTRAINT chk_staff_salary_records_pay_basis
      CHECK (pay_basis IN ('Daily Rate', 'Fixed Weekly', 'Hourly Rate'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_salary_records_attr_month'
  ) THEN
    ALTER TABLE public.staff_salary_records
      ADD CONSTRAINT chk_staff_salary_records_attr_month
      CHECK (attribution_month ~ '^\d{4}-(0[1-9]|1[0-2])$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_staff_salary_records_nonneg_parts'
  ) THEN
    ALTER TABLE public.staff_salary_records
      ADD CONSTRAINT chk_staff_salary_records_nonneg_parts
      CHECK (
        present_days >= 0
        AND absent_days >= 0
        AND regular_salary >= 0
        AND overtime_hours >= 0
        AND overtime_pay >= 0
      );
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_salary_records_weekly_period
  ON public.staff_salary_records (owner_id, staff_member_id, period_start, period_end)
  WHERE salary_period = 'Weekly' AND period_start IS NOT NULL AND period_end IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_staff_salary_records_owner_month
  ON public.staff_salary_records (owner_id, attribution_month, staff_member_id);

CREATE OR REPLACE FUNCTION public.compute_staff_salary_record_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.salary_rate := ROUND(GREATEST(0, COALESCE(NEW.salary_rate, 0)), 2);
  NEW.overtime_hours := ROUND(GREATEST(0, COALESCE(NEW.overtime_hours, 0)), 2);
  NEW.overtime_pay := ROUND(NEW.overtime_hours * 100.00, 2);
  NEW.adjustments := ROUND(COALESCE(NEW.adjustments, 0), 2);
  NEW.regular_salary := ROUND(GREATEST(0, COALESCE(NEW.regular_salary, 0)), 2);

  IF NEW.regular_salary = 0 AND NEW.overtime_hours = 0 AND NEW.adjustments = 0 AND COALESCE(NEW.total_earned, 0) > 0 THEN
    NEW.total_earned := ROUND(GREATEST(0, NEW.total_earned), 2);
    NEW.regular_salary := NEW.total_earned;
  ELSE
    NEW.total_earned := ROUND(GREATEST(0, NEW.regular_salary + NEW.overtime_pay + NEW.adjustments), 2);
  END IF;

  NEW.amount_paid := ROUND(GREATEST(0, COALESCE(NEW.amount_paid, 0)), 2);
  NEW.remaining_balance := ROUND(GREATEST(0, NEW.total_earned - NEW.amount_paid), 2);
  NEW.status := CASE
    WHEN NEW.amount_paid <= 0 THEN 'Unpaid'
    WHEN NEW.total_earned > 0 AND NEW.amount_paid >= NEW.total_earned THEN 'Paid'
    ELSE 'Partially Paid'
  END;

  IF NEW.period_end IS NOT NULL THEN
    NEW.attribution_month := to_char(NEW.period_end, 'YYYY-MM');
  ELSIF NEW.attribution_month IS NULL OR trim(NEW.attribution_month) = '' THEN
    IF COALESCE(NEW.period_label, '') ~ '^\d{4}-\d{2}' THEN
      NEW.attribution_month := substring(NEW.period_label from 1 for 7);
    ELSE
      NEW.attribution_month := to_char(CURRENT_DATE, 'YYYY-MM');
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 3. Staff Overtime Records Table (Fixed ₱100/hour, Owner Approval & Duplicate Guard)
-- Note: ON DELETE CASCADE from staff_members automatically cleans overtime on store reset.
CREATE TABLE IF NOT EXISTS public.staff_overtime_records (
  id                uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          uuid          NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  staff_member_id   uuid          NOT NULL REFERENCES public.staff_members(id) ON DELETE CASCADE,
  attendance_id     uuid          NULL REFERENCES public.staff_attendance(id) ON DELETE SET NULL,
  salary_record_id  uuid          NULL REFERENCES public.staff_salary_records(id) ON DELETE SET NULL,
  overtime_code     text          NOT NULL,
  overtime_date     date          NOT NULL,
  overtime_hours    numeric(6,2)  NOT NULL CHECK (overtime_hours > 0 AND overtime_hours <= 16),
  hourly_rate       numeric(10,2) NOT NULL DEFAULT 100.00 CHECK (hourly_rate = 100.00),
  overtime_pay      numeric(12,2) NOT NULL DEFAULT 0 CHECK (overtime_pay >= 0),
  approval_status   text          NOT NULL DEFAULT 'Pending' CHECK (approval_status IN ('Pending', 'Approved', 'Rejected')),
  approved_by_id    uuid          NULL REFERENCES public.owner_profiles(id) ON DELETE SET NULL,
  approved_at       timestamptz   NULL,
  reason            text          NOT NULL DEFAULT '',
  edit_history      jsonb         NOT NULL DEFAULT '[]'::jsonb,
  created_at        timestamptz   NOT NULL DEFAULT now(),
  updated_at        timestamptz   NOT NULL DEFAULT now(),

  CONSTRAINT uq_staff_overtime_owner_code UNIQUE (owner_id, overtime_code),
  CONSTRAINT uq_staff_overtime_staff_date UNIQUE (owner_id, staff_member_id, overtime_date)
);

CREATE OR REPLACE FUNCTION public.compute_staff_overtime_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.hourly_rate := 100.00;
  NEW.overtime_hours := ROUND(GREATEST(0.25, LEAST(16, COALESCE(NEW.overtime_hours, 0))), 2);
  NEW.overtime_pay := ROUND(NEW.overtime_hours * 100.00, 2);

  IF NEW.approval_status = 'Approved' THEN
    IF TG_OP = 'INSERT' OR COALESCE(OLD.approval_status, '') <> 'Approved' THEN
      NEW.approved_at := COALESCE(NEW.approved_at, now());
      NEW.approved_by_id := COALESCE(NEW.approved_by_id, auth.uid(), NEW.owner_id);
    END IF;
  ELSE
    NEW.approved_at := NULL;
    NEW.approved_by_id := NULL;
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_staff_overtime_records_compute'
  ) THEN
    CREATE TRIGGER trg_staff_overtime_records_compute
      BEFORE INSERT OR UPDATE ON public.staff_overtime_records
      FOR EACH ROW EXECUTE FUNCTION public.compute_staff_overtime_fields();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_staff_overtime_records_updated_at'
  ) THEN
    CREATE TRIGGER trg_staff_overtime_records_updated_at
      BEFORE UPDATE ON public.staff_overtime_records
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_staff_overtime_owner_date
  ON public.staff_overtime_records (owner_id, overtime_date DESC);

CREATE INDEX IF NOT EXISTS idx_staff_overtime_staff_date
  ON public.staff_overtime_records (staff_member_id, overtime_date DESC);

CREATE INDEX IF NOT EXISTS idx_staff_overtime_salary_record_id
  ON public.staff_overtime_records (salary_record_id);

CREATE INDEX IF NOT EXISTS idx_staff_overtime_attendance_id
  ON public.staff_overtime_records (attendance_id);

CREATE INDEX IF NOT EXISTS idx_staff_overtime_approved_by_id
  ON public.staff_overtime_records (approved_by_id);

REVOKE ALL ON public.staff_overtime_records FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_overtime_records TO authenticated;

ALTER TABLE public.staff_overtime_records ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'staff_overtime_records' AND policyname = 'staff_overtime_records_select_own'
  ) THEN
    CREATE POLICY "staff_overtime_records_select_own"
      ON public.staff_overtime_records FOR SELECT TO authenticated
      USING (owner_id = (SELECT auth.uid()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'staff_overtime_records' AND policyname = 'staff_overtime_records_insert_own'
  ) THEN
    CREATE POLICY "staff_overtime_records_insert_own"
      ON public.staff_overtime_records FOR INSERT TO authenticated
      WITH CHECK (
        owner_id = (SELECT auth.uid())
        AND EXISTS (
          SELECT 1 FROM public.staff_members sm
           WHERE sm.id = staff_member_id AND sm.owner_id = (SELECT auth.uid())
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'staff_overtime_records' AND policyname = 'staff_overtime_records_update_own'
  ) THEN
    CREATE POLICY "staff_overtime_records_update_own"
      ON public.staff_overtime_records FOR UPDATE TO authenticated
      USING (owner_id = (SELECT auth.uid()))
      WITH CHECK (
        owner_id = (SELECT auth.uid())
        AND EXISTS (
          SELECT 1 FROM public.staff_members sm
           WHERE sm.id = staff_member_id AND sm.owner_id = (SELECT auth.uid())
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'staff_overtime_records' AND policyname = 'staff_overtime_records_delete_own'
  ) THEN
    CREATE POLICY "staff_overtime_records_delete_own"
      ON public.staff_overtime_records FOR DELETE TO authenticated
      USING (owner_id = (SELECT auth.uid()));
  END IF;
END;
$$;

-- 4. Duplicate-Payment Protection on public.staff_salary_payments
ALTER TABLE public.staff_salary_payments
  ADD COLUMN IF NOT EXISTS reference_note  text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS idempotency_key text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_salary_payments_idempotency
  ON public.staff_salary_payments (owner_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 5. Transactional Owner-Only Overtime Approval RPC
CREATE OR REPLACE FUNCTION public.approve_staff_overtime(
  p_overtime_id     uuid,
  p_approval_status text,
  p_note            text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id   uuid := auth.uid();
  v_owner_name text;
  v_ot         public.staff_overtime_records%ROWTYPE;
  v_locked     boolean := false;
  v_prev       text;
  v_entry      jsonb;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_approval_status NOT IN ('Pending', 'Approved', 'Rejected') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid approval status.');
  END IF;

  SELECT *
    INTO v_ot
    FROM public.staff_overtime_records
   WHERE id = p_overtime_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Overtime record not found.');
  END IF;

  IF v_ot.salary_record_id IS NOT NULL THEN
    SELECT (is_finalized OR status = 'Paid')
      INTO v_locked
      FROM public.staff_salary_records
     WHERE id = v_ot.salary_record_id
       AND owner_id = v_owner_id;

    IF COALESCE(v_locked, false) THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'This overtime record is already locked inside a paid weekly payroll period and cannot be altered.'
      );
    END IF;
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');
  v_prev := v_ot.approval_status;

  v_entry := jsonb_build_object(
    'timestamp', now(),
    'field', 'approval_status',
    'previousValue', v_prev,
    'updatedValue', p_approval_status,
    'note', COALESCE(trim(p_note), ''),
    'editedBy', v_owner_name
  );

  UPDATE public.staff_overtime_records
     SET approval_status = p_approval_status,
         approved_by_id = CASE WHEN p_approval_status = 'Approved' THEN v_owner_id ELSE NULL END,
         approved_at = CASE WHEN p_approval_status = 'Approved' THEN now() ELSE NULL END,
         edit_history = COALESCE(edit_history, '[]'::jsonb) || jsonb_build_array(v_entry)
   WHERE id = v_ot.id
   RETURNING * INTO v_ot;

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_ot.staff_member_id,
    v_owner_name,
    'owner_manager',
    'staff_admin',
    'Staff Overtime',
    v_ot.overtime_code,
    v_prev,
    p_approval_status,
    format('Updated overtime %s (%s hrs = ₱%s) status from %s to %s.', v_ot.overtime_code, v_ot.overtime_hours, v_ot.overtime_pay, v_prev, p_approval_status)
  );

  RETURN jsonb_build_object(
    'success', true,
    'overtimeId', v_ot.id,
    'overtimeCode', v_ot.overtime_code,
    'approvalStatus', v_ot.approval_status,
    'overtimePay', v_ot.overtime_pay
  );
END;
$$;

REVOKE ALL ON FUNCTION public.approve_staff_overtime(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.approve_staff_overtime(uuid, text, text) TO authenticated;

-- 6. Transactional Weekly Payroll Calculation & Save RPC
CREATE OR REPLACE FUNCTION public.calculate_and_save_weekly_payroll(
  p_staff_member_id    uuid,
  p_period_start       date,
  p_period_end         date,
  p_adjustments        numeric DEFAULT 0,
  p_allow_paid_absence boolean DEFAULT false,
  p_notes              text    DEFAULT '',
  p_finalize           boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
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
  FROM public.staff_attendance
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
$$;

REVOKE ALL ON FUNCTION public.calculate_and_save_weekly_payroll(uuid, date, date, numeric, boolean, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.calculate_and_save_weekly_payroll(uuid, date, date, numeric, boolean, text, boolean) TO authenticated;

-- 7. Idempotent Staff Salary Payment RPC (Zero duplicate payouts + auto-finalization when paid in full)
CREATE OR REPLACE FUNCTION public.record_staff_salary_payment_v2(
  p_salary_record_id uuid,
  p_amount           numeric,
  p_payment_date     date DEFAULT CURRENT_DATE,
  p_payment_method   text DEFAULT 'Cash',
  p_notes            text DEFAULT '',
  p_idempotency_key  text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id   uuid := auth.uid();
  v_owner_name text;
  v_rec        public.staff_salary_records%ROWTYPE;
  v_amt        numeric(12,2) := ROUND(COALESCE(p_amount, 0), 2);
  v_new_paid   numeric(12,2);
  v_rem_after  numeric(12,2);
  v_next_seq   integer;
  v_pay_code   text;
  v_payment_id uuid;
  v_clean_key  text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_existing_p public.staff_salary_payments%ROWTYPE;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF v_amt <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than 0.');
  END IF;

  IF v_clean_key IS NOT NULL THEN
    SELECT *
      INTO v_existing_p
      FROM public.staff_salary_payments
     WHERE owner_id = v_owner_id
       AND idempotency_key = v_clean_key;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Duplicate payment prevented: payment %s was already recorded.', v_existing_p.payment_code)
      );
    END IF;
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
      'error', format('Payment exceeds remaining salary balance (₱%s).', v_rec.remaining_balance)
    );
  END IF;

  v_new_paid := ROUND(v_rec.amount_paid + v_amt, 2);
  v_rem_after := ROUND(GREATEST(0, v_rec.total_earned - v_new_paid), 2);

  SELECT COUNT(*) + 1 INTO v_next_seq
    FROM public.staff_salary_payments
   WHERE owner_id = v_owner_id;

  v_pay_code := format('SPAY-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  WHILE EXISTS (
    SELECT 1 FROM public.staff_salary_payments WHERE owner_id = v_owner_id AND payment_code = v_pay_code
  ) LOOP
    v_next_seq := v_next_seq + 1;
    v_pay_code := format('SPAY-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  END LOOP;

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
    notes,
    reference_note,
    idempotency_key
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
    trim(COALESCE(p_notes, '')),
    trim(COALESCE(p_notes, '')),
    v_clean_key
  )
  RETURNING id INTO v_payment_id;

  UPDATE public.staff_salary_records
     SET amount_paid = v_new_paid,
         last_payment_date = COALESCE(p_payment_date, CURRENT_DATE),
         is_finalized = CASE WHEN v_rem_after = 0 THEN true ELSE is_finalized END
   WHERE id = v_rec.id
   RETURNING * INTO v_rec;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, updated_value, action
  ) VALUES (
    v_owner_id,
    v_rec.staff_member_id,
    v_owner_name,
    'owner_manager',
    'payment',
    'Staff Payroll',
    v_pay_code,
    format('₱%s', v_amt),
    format('Recorded salary payment %s of ₱%s (%s) for %s. Remaining balance: ₱%s (%s).',
      v_pay_code, v_amt, COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash'), v_rec.period_label, v_rec.remaining_balance, v_rec.status)
  );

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

REVOKE ALL ON FUNCTION public.record_staff_salary_payment_v2(uuid, numeric, date, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_staff_salary_payment_v2(uuid, numeric, date, text, text, text) TO authenticated;

-- Keep legacy 5-arg RPC delegating cleanly to v2
CREATE OR REPLACE FUNCTION public.record_staff_salary_payment(
  p_salary_record_id uuid,
  p_amount           numeric,
  p_payment_date     date DEFAULT CURRENT_DATE,
  p_payment_method   text DEFAULT 'Cash',
  p_notes            text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  RETURN public.record_staff_salary_payment_v2(
    p_salary_record_id,
    p_amount,
    p_payment_date,
    p_payment_method,
    p_notes,
    NULL
  );
END;
$$;

-- 8. Security-Invoker Monthly Salary Summary View (Respects Owner RLS automatically)
CREATE OR REPLACE VIEW public.v_staff_monthly_salary_summary
WITH (security_invoker = true)
AS
SELECT
  sr.owner_id,
  sr.staff_member_id,
  sm.staff_code,
  sm.full_name,
  sr.attribution_month AS month_key,
  COUNT(*)::integer AS payroll_records_count,
  ROUND(COALESCE(SUM(sr.regular_salary), 0), 2) AS total_regular_salary,
  ROUND(COALESCE(SUM(sr.overtime_hours), 0), 2) AS total_overtime_hours,
  ROUND(COALESCE(SUM(sr.overtime_pay), 0), 2) AS total_overtime_pay,
  ROUND(COALESCE(SUM(sr.adjustments), 0), 2) AS total_adjustments,
  ROUND(COALESCE(SUM(sr.total_earned), 0), 2) AS total_salary_earned,
  ROUND(COALESCE(SUM(sr.amount_paid), 0), 2) AS total_salary_paid,
  ROUND(GREATEST(0, COALESCE(SUM(sr.total_earned), 0) - COALESCE(SUM(sr.amount_paid), 0)), 2) AS remaining_unpaid_salary
FROM public.staff_salary_records sr
JOIN public.staff_members sm ON sm.id = sr.staff_member_id
GROUP BY sr.owner_id, sr.staff_member_id, sm.staff_code, sm.full_name, sr.attribution_month;

REVOKE ALL ON public.v_staff_monthly_salary_summary FROM anon;
GRANT SELECT ON public.v_staff_monthly_salary_summary TO authenticated;
