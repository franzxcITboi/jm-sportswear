-- ============================================================================
-- Migration 0023: Harden Session Grants, Proof Storage Policy & Payroll Sync
-- Safe, non-destructive migration preserving 100% of existing business records:
--   1. Revokes residual anon privileges on active_user_sessions &
--      app_security_settings and grants clean SELECT access to authenticated.
--   2. Removes legacy jm_store_media_anon_proof_upload policy from public
--      jm-store-media and allows both anon and authenticated sessions to upload
--      buyer payment proofs into private jm-store-proofs/proofs/*.
--   3. Hardens calculate_and_save_weekly_payroll so Daily Rate staff default
--      to ₱650.00 when rate is unset and changing attendance to Absent (₱0
--      unpaid unfinalized week) cleanly removes the empty weekly row.
--   4. Backfills uncovered attendance weeks into staff_salary_records without
--      modifying any existing or paid payroll records.
-- ============================================================================

BEGIN;

-- 1. Harden table grants on session-limit tables
REVOKE ALL ON TABLE public.active_user_sessions, public.app_security_settings FROM anon;
REVOKE ALL ON TABLE public.active_user_sessions, public.app_security_settings FROM authenticated;
GRANT SELECT ON TABLE public.active_user_sessions, public.app_security_settings TO authenticated;

ALTER TABLE public.active_user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_security_settings ENABLE ROW LEVEL SECURITY;

-- 2. Harden Supabase Storage proof upload policies
DROP POLICY IF EXISTS jm_store_media_anon_proof_upload ON storage.objects;

DROP POLICY IF EXISTS jm_store_proofs_anon_upload ON storage.objects;
CREATE POLICY jm_store_proofs_anon_upload
  ON storage.objects
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    bucket_id = 'jm-store-proofs'
    AND (storage.foldername(name))[1] = 'proofs'
  );

-- 3. Harden calculate_and_save_weekly_payroll (₱650 fallback + ₱0 unpaid cleanup)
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
  v_actor_id       uuid := auth.uid();
  v_owner_id       uuid;
  v_owner_name     text;
  v_staff          public.staff_members%ROWTYPE;
  v_existing       public.staff_salary_records%ROWTYPE;
  v_has_existing   boolean := false;
  v_effective_rate numeric(12,2) := 0;
  v_present_days   numeric(6,2) := 0;
  v_absent_days    integer := 0;
  v_logged_hours   numeric(8,2) := 0;
  v_regular_pay    numeric(12,2) := 0;
  v_ot_hours       numeric(6,2) := 0;
  v_ot_pay         numeric(12,2) := 0;
  v_adj            numeric(12,2) := ROUND(COALESCE(p_adjustments, 0), 2);
  v_total_earned   numeric(12,2) := 0;
  v_units          numeric(8,2) := 1;
  v_attr_month     text;
  v_period_label   text;
  v_next_seq       integer;
  v_rec_code       text;
  v_saved          public.staff_salary_records%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_period_start IS NULL OR p_period_end IS NULL OR p_period_end < p_period_start THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payroll week date range.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT *
    INTO v_staff
    FROM public.staff_members
   WHERE id = p_staff_member_id
     AND owner_id = v_owner_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Staff member not found.');
  END IF;

  v_effective_rate := CASE
    WHEN v_staff.pay_basis = 'Daily Rate' AND COALESCE(v_staff.salary_rate, 0) <= 0 THEN 650.00
    ELSE GREATEST(0, ROUND(COALESCE(v_staff.salary_rate, 0), 2))
  END;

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
          (EXTRACT(EPOCH FROM (time_out::time - time_in::time)) / 3600.0)
          - CASE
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
    IF v_present_days <= 0 AND v_absent_days > 0 AND NOT p_allow_paid_absence THEN
      v_regular_pay := 0;
    ELSIF v_absent_days > 0 AND NOT p_allow_paid_absence THEN
      v_regular_pay := ROUND(GREATEST(0, v_effective_rate * GREATEST(0, (6.0 - v_absent_days) / 6.0)), 2);
    ELSIF v_present_days > 0 OR p_allow_paid_absence THEN
      v_regular_pay := v_effective_rate;
    ELSE
      v_regular_pay := 0;
    END IF;
    v_units := 1;
  ELSIF v_staff.pay_basis = 'Hourly Rate' THEN
    v_regular_pay := ROUND(GREATEST(0, v_logged_hours * v_effective_rate), 2);
    v_units := GREATEST(0.5, ROUND(v_logged_hours, 2));
  ELSE
    v_regular_pay := ROUND(GREATEST(0, v_present_days * v_effective_rate), 2);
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

  -- Clean removal when all attendance in an unpaid, unfinalized week is set to Absent/Leave (₱0 earned)
  IF v_total_earned <= 0 AND NOT COALESCE(p_finalize, false) THEN
    IF v_has_existing THEN
      IF v_existing.amount_paid > 0 THEN
        RETURN jsonb_build_object(
          'success', false,
          'error', format('Recalculated weekly total (₱0.00) cannot be lower than amount already paid (₱%s).', v_existing.amount_paid)
        );
      END IF;
      UPDATE public.staff_overtime_records
         SET salary_record_id = NULL
       WHERE owner_id = v_owner_id
         AND salary_record_id = v_existing.id;
      DELETE FROM public.staff_salary_records
       WHERE id = v_existing.id;
      RETURN jsonb_build_object(
        'success', true,
        'deletedZeroRecord', true,
        'recordId', v_existing.id,
        'recordCode', v_existing.record_code,
        'regularSalary', 0,
        'overtimeHours', 0,
        'overtimePay', 0,
        'adjustments', 0,
        'totalEarned', 0,
        'remainingBalance', 0,
        'status', 'Unpaid',
        'attributionMonth', v_attr_month
      );
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'deletedZeroRecord', true,
      'regularSalary', 0,
      'overtimeHours', 0,
      'overtimePay', 0,
      'adjustments', 0,
      'totalEarned', 0,
      'remainingBalance', 0,
      'status', 'Unpaid',
      'attributionMonth', v_attr_month
    );
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  IF v_has_existing THEN
    IF v_total_earned < v_existing.amount_paid THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Recalculated weekly total (₱%s) cannot be lower than amount already paid (₱%s).', v_total_earned, v_existing.amount_paid)
      );
    END IF;

    UPDATE public.staff_salary_records
       SET salary_rate = v_effective_rate,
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
               'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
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
      v_effective_rate, 'Weekly', v_staff.pay_basis,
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

-- 4. Safely backfill uncovered attendance weeks into staff_salary_records
DO $$
DECLARE
  r RECORD;
  v_present_days  numeric(6,2);
  v_absent_days   integer;
  v_logged_hours  numeric(8,2);
  v_rate          numeric(12,2);
  v_regular_pay   numeric(12,2);
  v_ot_hours      numeric(6,2);
  v_ot_pay        numeric(12,2);
  v_total_earned  numeric(12,2);
  v_units         numeric(8,2);
  v_next_seq      integer;
  v_rec_code      text;
  v_new_id        uuid;
BEGIN
  FOR r IN
    SELECT DISTINCT
      sa.owner_id,
      sa.staff_member_id,
      sm.pay_basis,
      sm.salary_rate,
      date_trunc('week', sa.attendance_date)::date AS period_start,
      (date_trunc('week', sa.attendance_date)::date + 6) AS period_end
    FROM public.staff_attendance_records sa
    JOIN public.staff_members sm
      ON sm.id = sa.staff_member_id
     AND sm.owner_id = sa.owner_id
    WHERE sa.status IN ('Present', 'Late', 'Half Day')
    ORDER BY period_start, sa.staff_member_id
  LOOP
    -- Skip if any existing salary record already covers this week
    IF EXISTS (
      SELECT 1
      FROM public.staff_salary_records sr
      WHERE sr.owner_id = r.owner_id
        AND sr.staff_member_id = r.staff_member_id
        AND (
          (sr.period_start IS NOT NULL AND sr.period_end IS NOT NULL
            AND sr.period_start <= r.period_end AND sr.period_end >= r.period_start)
          OR (sr.period_start IS NULL AND sr.period_label ~ '^\d{4}-\d{2}-\d{2}$'
            AND sr.period_label::date BETWEEN r.period_start AND r.period_end)
        )
    ) THEN
      CONTINUE;
    END IF;

    v_rate := CASE
      WHEN r.pay_basis = 'Daily Rate' AND COALESCE(r.salary_rate, 0) <= 0 THEN 650.00
      ELSE GREATEST(0, ROUND(COALESCE(r.salary_rate, 0), 2))
    END;

    SELECT
      COALESCE(SUM(
        CASE
          WHEN status IN ('Present', 'Late') THEN 1.0
          WHEN status = 'Half Day' THEN 0.5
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
            (EXTRACT(EPOCH FROM (time_out::time - time_in::time)) / 3600.0)
            - CASE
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
    WHERE owner_id = r.owner_id
      AND staff_member_id = r.staff_member_id
      AND attendance_date BETWEEN r.period_start AND r.period_end;

    IF r.pay_basis = 'Fixed Weekly' THEN
      IF v_absent_days > 0 THEN
        v_regular_pay := ROUND(GREATEST(0, v_rate * GREATEST(0, (6.0 - v_absent_days) / 6.0)), 2);
      ELSE
        v_regular_pay := v_rate;
      END IF;
      v_units := 1;
    ELSIF r.pay_basis = 'Hourly Rate' THEN
      v_regular_pay := ROUND(GREATEST(0, v_logged_hours * v_rate), 2);
      v_units := GREATEST(0.5, ROUND(v_logged_hours, 2));
    ELSE
      v_regular_pay := ROUND(GREATEST(0, v_present_days * v_rate), 2);
      v_units := GREATEST(0.5, v_present_days);
    END IF;

    SELECT COALESCE(SUM(overtime_hours), 0)
      INTO v_ot_hours
      FROM public.staff_overtime_records
     WHERE owner_id = r.owner_id
       AND staff_member_id = r.staff_member_id
       AND approval_status = 'Approved'
       AND overtime_date BETWEEN r.period_start AND r.period_end
       AND salary_record_id IS NULL;

    v_ot_hours := ROUND(GREATEST(0, v_ot_hours), 2);
    v_ot_pay := ROUND(v_ot_hours * 100.00, 2);
    v_total_earned := ROUND(GREATEST(0, v_regular_pay + v_ot_pay), 2);

    IF v_total_earned <= 0 THEN
      CONTINUE;
    END IF;

    SELECT COUNT(*) + 1 INTO v_next_seq
      FROM public.staff_salary_records
     WHERE owner_id = r.owner_id;

    v_rec_code := format('SAL-%s-%s', to_char(r.period_end, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
    WHILE EXISTS (
      SELECT 1 FROM public.staff_salary_records
      WHERE owner_id = r.owner_id AND record_code = v_rec_code
    ) LOOP
      v_next_seq := v_next_seq + 1;
      v_rec_code := format('SAL-%s-%s', to_char(r.period_end, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
    END LOOP;

    INSERT INTO public.staff_salary_records (
      owner_id, staff_member_id, record_code,
      salary_rate, salary_period, pay_basis,
      period_start, period_end, attribution_month, period_label,
      units_worked, present_days, absent_days,
      regular_salary, overtime_hours, overtime_pay, adjustments,
      total_earned, amount_paid, allow_paid_absence, is_finalized, notes
    ) VALUES (
      r.owner_id, r.staff_member_id, v_rec_code,
      v_rate, 'Weekly', r.pay_basis,
      r.period_start, r.period_end,
      to_char(r.period_end, 'YYYY-MM'),
      format('%s to %s', to_char(r.period_start, 'YYYY-MM-DD'), to_char(r.period_end, 'YYYY-MM-DD')),
      v_units, v_present_days, v_absent_days,
      v_regular_pay, v_ot_hours, v_ot_pay, 0,
      v_total_earned, 0, false, false, 'Auto-synced from daily attendance'
    )
    RETURNING id INTO v_new_id;

    UPDATE public.staff_overtime_records
       SET salary_record_id = v_new_id
     WHERE owner_id = r.owner_id
       AND staff_member_id = r.staff_member_id
       AND approval_status = 'Approved'
       AND overtime_date BETWEEN r.period_start AND r.period_end
       AND salary_record_id IS NULL;
  END LOOP;
END;
$$;

COMMIT;
