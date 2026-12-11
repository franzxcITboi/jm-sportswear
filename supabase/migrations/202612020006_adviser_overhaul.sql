-- ============================================================================
-- MIGRATION 006: ADVISER OVERHAUL — 2FA OTP SETTINGS, STAFF ATTENDANCE &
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
