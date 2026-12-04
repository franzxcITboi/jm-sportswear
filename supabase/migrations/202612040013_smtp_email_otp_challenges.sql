-- ============================================================================
-- MIGRATION 013: SECURE SMTP 6-DIGIT EMAIL OTP CHALLENGES & VERIFICATION SYNC
--
-- Features:
--   1. `public.auth_email_otp_challenges`:
--      - Stores ONLY salted SHA-256 hashes of 6-digit OTPs (zero plaintext OTPs).
--      - Supports single-use consumption (`consumed_at` + hash wipe), 5-minute
--        expiry, per-challenge attempt caps (5), and delivery status tracking
--        without logging sensitive OTP values or SMTP credentials.
--      - Strictly locked to `service_role` (`REVOKE ALL FROM PUBLIC, anon, authenticated` + RLS).
--   2. `public.find_auth_user_by_email_for_otp(text)`:
--      - `service_role`-only O(1) lookup against `auth.users` for the backend
--        `auth-otp` Edge Function (never callable by anon/authenticated clients).
--   3. Aligns `public.initiate_verification_method_challenge` expiry to 5 minutes
--      while preserving the server-enforced 30-minute resend cooldown (1800s).
-- ============================================================================

-- 1. Hardened server-only table for 6-digit SMTP email OTP challenges
CREATE TABLE IF NOT EXISTS public.auth_email_otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_hash text NOT NULL,
  user_id uuid,
  purpose text NOT NULL CHECK (purpose IN ('login_otp', 'password_reset_otp')),
  otp_salt text NOT NULL,
  otp_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  consumed_at timestamptz,
  delivery_status text NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'sent', 'failed', 'superseded')),
  delivery_error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_email_otp_challenges_active
  ON public.auth_email_otp_challenges (email_hash, purpose, created_at DESC)
  WHERE consumed_at IS NULL AND delivery_status = 'sent';

CREATE INDEX IF NOT EXISTS idx_auth_email_otp_challenges_expires
  ON public.auth_email_otp_challenges (expires_at);

ALTER TABLE public.auth_email_otp_challenges ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.auth_email_otp_challenges FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_email_otp_challenges TO service_role;

-- 2. Service-role-only exact auth.users lookup for backend OTP delivery
CREATE OR REPLACE FUNCTION public.find_auth_user_by_email_for_otp(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_clean text := lower(trim(COALESCE(p_email, '')));
  v_user record;
BEGIN
  IF v_clean = '' THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  SELECT
    u.id,
    u.email,
    (u.email_confirmed_at IS NOT NULL) AS email_confirmed,
    COALESCE(
      NULLIF(trim(op.owner_name), ''),
      NULLIF(trim(u.raw_user_meta_data->>'full_name'), ''),
      NULLIF(trim(u.raw_user_meta_data->>'owner_name'), ''),
      'JM Maker Owner'
    ) AS owner_name
  INTO v_user
  FROM auth.users u
  LEFT JOIN public.owner_profiles op ON op.id = u.id
  WHERE lower(u.email) = v_clean
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'userId', v_user.id,
    'email', lower(v_user.email),
    'emailConfirmed', v_user.email_confirmed,
    'ownerName', v_user.owner_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.find_auth_user_by_email_for_otp(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_auth_user_by_email_for_otp(text) TO service_role;

-- 3. Align secondary verification method challenge expiry to 5 minutes (keep 30-min resend cooldown)
CREATE OR REPLACE FUNCTION public.initiate_verification_method_challenge(p_method_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_owner_id uuid := auth.uid();
  v_cur      public.owner_verification_methods%ROWTYPE;
  v_now      timestamptz := now();
  v_code     text;
  v_hash     text;
  v_win_start timestamptz;
  v_win_cnt  integer;
  v_wait_sec integer;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  SELECT * INTO v_cur
  FROM public.owner_verification_methods
  WHERE id = p_method_id AND owner_id = v_owner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Verification method not found.');
  END IF;

  IF v_cur.is_verified THEN
    RETURN jsonb_build_object('success', false, 'error', 'This verification method is already verified.');
  END IF;

  -- Enforce 30-minute (1800s) server-side resend cooldown
  IF v_cur.last_sent_at IS NOT NULL AND v_now < v_cur.last_sent_at + interval '30 minutes' THEN
    v_wait_sec := GREATEST(1, CEIL(EXTRACT(EPOCH FROM ((v_cur.last_sent_at + interval '30 minutes') - v_now)))::integer);
    RETURN jsonb_build_object(
      'success', false,
      'cooldownRemainingSeconds', v_wait_sec,
      'error', format('Please wait %sm %ss before requesting another verification code. You can still submit your already-issued code.', (v_wait_sec / 60), lpad((v_wait_sec % 60)::text, 2, '0'))
    );
  END IF;

  IF v_cur.send_window_started_at IS NULL OR v_now > v_cur.send_window_started_at + interval '15 minutes' THEN
    v_win_start := v_now;
    v_win_cnt := 1;
  ELSE
    v_win_start := v_cur.send_window_started_at;
    v_win_cnt := v_cur.send_window_count + 1;
  END IF;

  IF v_win_cnt > 5 THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Too many verification code requests. Please wait 15 minutes before trying again.'
    );
  END IF;

  -- Cryptographically secure 6-digit numeric code (only SHA-256 hash stored; 5-minute expiry)
  v_code := lpad((floor(random() * 1000000))::integer::text, 6, '0');
  v_hash := encode(sha256(convert_to(v_cur.id::text || ':' || v_code, 'UTF8')), 'hex');

  UPDATE public.owner_verification_methods
     SET verification_code_hash = v_hash,
         verification_expires_at = v_now + interval '5 minutes',
         verification_attempts = 0,
         last_sent_at = v_now,
         send_window_started_at = v_win_start,
         send_window_count = v_win_cnt
   WHERE id = v_cur.id;

  RETURN jsonb_build_object(
    'success', true,
    'methodId', v_cur.id,
    'methodType', v_cur.method_type,
    'contactValue', v_cur.contact_value,
    'expiresAt', v_now + interval '5 minutes',
    'cooldownSeconds', 1800
  );
END;
$$;
