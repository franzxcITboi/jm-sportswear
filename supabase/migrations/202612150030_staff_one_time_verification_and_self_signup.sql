-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 0030:
-- ONE-TIME STAFF ACCOUNT VERIFICATION (1x GMAIL SMTP OTP -> PASSWORD-ONLY)
-- & STAFF SELF-REGISTRATION SUPPORT
-- ============================================================================

BEGIN;

-- 1. Add one-time verification tracking columns to public.staff_members
--    and align age constraint (13..120) with public.customers
ALTER TABLE public.staff_members
  ADD COLUMN IF NOT EXISTS is_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;

ALTER TABLE public.staff_members
  DROP CONSTRAINT IF EXISTS chk_staff_members_age_valid;

ALTER TABLE public.staff_members
  ADD CONSTRAINT chk_staff_members_age_valid
  CHECK (age IS NULL OR (age >= 13 AND age <= 120));

-- Preserve access for any previously Owner-provisioned Staff login accounts
UPDATE public.staff_members
   SET is_verified = true,
       verified_at = COALESCE(verified_at, now())
 WHERE auth_user_id IS NOT NULL
   AND is_verified = false;

-- 2. Require one-time verification (is_verified = true) on active Staff RBAC helpers
CREATE OR REPLACE FUNCTION public.is_active_staff_member()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT (select auth.uid()) IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.owner_profiles op WHERE op.id = (select auth.uid())
    )
    AND EXISTS (
      SELECT 1
        FROM public.staff_members sm
       WHERE sm.auth_user_id = (select auth.uid())
         AND sm.account_status = 'Active'
         AND COALESCE(sm.is_verified, false) = true
    );
$function$;

REVOKE ALL ON FUNCTION public.is_active_staff_member() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_active_staff_member() TO authenticated;

CREATE OR REPLACE FUNCTION public.has_staff_permission(p_perm text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid   uuid := auth.uid();
  v_clean text := lower(trim(COALESCE(p_perm, '')));
  v_staff public.staff_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  IF public.is_authorized_store_admin() THEN
    RETURN true;
  END IF;

  SELECT * INTO v_staff
    FROM public.staff_members
   WHERE auth_user_id = v_uid
     AND account_status = 'Active'
     AND COALESCE(is_verified, false) = true
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  CASE v_clean
    WHEN 'pos' THEN RETURN COALESCE(v_staff.perm_pos, false);
    WHEN 'orders' THEN RETURN COALESCE(v_staff.perm_orders, false);
    WHEN 'inventory' THEN RETURN COALESCE(v_staff.perm_inventory, false);
    WHEN 'payments' THEN RETURN COALESCE(v_staff.perm_payments, false);
    WHEN 'discounts' THEN RETURN COALESCE(v_staff.perm_discounts, false);
    WHEN 'reports' THEN RETURN COALESCE(v_staff.perm_reports, false);
    ELSE RETURN false;
  END CASE;
END;
$function$;

REVOKE ALL ON FUNCTION public.has_staff_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.has_staff_permission(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.touch_staff_last_login()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid   uuid := auth.uid();
  v_staff public.staff_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  UPDATE public.staff_members
     SET last_login_at = now(),
         updated_at    = now()
   WHERE auth_user_id = v_uid
     AND account_status = 'Active'
     AND COALESCE(is_verified, false) = true
  RETURNING * INTO v_staff;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Active verified staff account not found.');
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'staffId', v_staff.id,
    'staffCode', v_staff.staff_code
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.touch_staff_last_login() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.touch_staff_last_login() TO authenticated;

-- 3. Extend one-time OTP verification trigger so BOTH Customer and Staff accounts
--    automatically flip is_verified = true + confirm auth.users.email_confirmed_at
--    on their first successful 6-digit Gmail SMTP OTP verification
CREATE OR REPLACE FUNCTION public.handle_verified_customer_otp_challenge()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_cust  public.customers%ROWTYPE;
  v_staff public.staff_members%ROWTYPE;
BEGIN
  IF OLD.consumed_at IS NULL
     AND NEW.consumed_at IS NOT NULL
     AND NEW.consumed_at <= NEW.expires_at
     AND NEW.delivery_status = 'sent'
     AND COALESCE(NEW.failed_attempts, 0) < COALESCE(NEW.max_attempts, 5)
     AND NEW.user_id IS NOT NULL THEN

    UPDATE public.customers
       SET is_verified = true,
           verified_at = COALESCE(verified_at, now()),
           updated_at  = now()
     WHERE auth_user_id = NEW.user_id
    RETURNING * INTO v_cust;

    IF FOUND THEN
      UPDATE auth.users
         SET email_confirmed_at = COALESCE(email_confirmed_at, now()),
             updated_at         = now()
       WHERE id = NEW.user_id
         AND email_confirmed_at IS NULL;
      RETURN NEW;
    END IF;

    UPDATE public.staff_members
       SET is_verified = true,
           verified_at = COALESCE(verified_at, now()),
           updated_at  = now()
     WHERE auth_user_id = NEW.user_id
    RETURNING * INTO v_staff;

    IF FOUND THEN
      UPDATE auth.users
         SET email_confirmed_at = COALESCE(email_confirmed_at, now()),
             updated_at         = now()
       WHERE id = NEW.user_id
         AND email_confirmed_at IS NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_mark_customer_verified_on_otp ON public.auth_email_otp_challenges;
CREATE TRIGGER trg_mark_customer_verified_on_otp
  AFTER UPDATE OF consumed_at ON public.auth_email_otp_challenges
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_verified_customer_otp_challenge();

REVOKE ALL ON FUNCTION public.handle_verified_customer_otp_challenge() FROM PUBLIC, anon, authenticated;

-- 4. Update pre-login role & one-time verification check RPC so Staff accounts
--    report their actual is_verified status (1x OTP only, password-only thereafter)
CREATE OR REPLACE FUNCTION public.check_account_login_mode(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_clean text := lower(trim(COALESCE(p_email, '')));
  v_rec   record;
BEGIN
  IF v_clean = '' THEN
    RETURN jsonb_build_object('exists', false);
  END IF;

  SELECT
    u.id,
    (op.id IS NOT NULL) AS is_owner,
    (sm.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'staff') AS is_staff,
    COALESCE(sm.account_status, 'Inactive') AS staff_status,
    COALESCE(sm.is_verified, false) AS staff_verified,
    (c.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'customer') AS is_customer,
    COALESCE(c.is_verified, false) AS customer_verified
  INTO v_rec
  FROM auth.users u
  LEFT JOIN public.owner_profiles op ON op.id = u.id
  LEFT JOIN public.staff_members sm ON sm.auth_user_id = u.id
  LEFT JOIN public.customers c ON c.auth_user_id = u.id
  WHERE lower(u.email) = v_clean
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('exists', false);
  END IF;

  IF v_rec.is_owner THEN
    RETURN jsonb_build_object(
      'exists', true,
      'role', 'owner_manager',
      'isVerified', true,
      'requiresOtp', true
    );
  END IF;

  IF v_rec.is_staff THEN
    RETURN jsonb_build_object(
      'exists', true,
      'role', 'staff',
      'isVerified', v_rec.staff_verified,
      'requiresOtp', NOT v_rec.staff_verified,
      'accountStatus', v_rec.staff_status
    );
  END IF;

  RETURN jsonb_build_object(
    'exists', true,
    'role', 'customer',
    'isVerified', v_rec.customer_verified,
    'requiresOtp', NOT v_rec.customer_verified
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.check_account_login_mode(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_account_login_mode(text) TO anon, authenticated;

COMMIT;
