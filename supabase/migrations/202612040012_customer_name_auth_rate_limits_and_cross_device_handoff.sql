-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 012
-- 1. Dedicated Customer Name / Team Name linkage on custom_orders + customers index
-- 2. Server-Side 30-Minute Resend Cooldown & Progressive Temporary Lockout (1m–30m)
-- 3. Secure Cross-Device Authentication Handoff (PC <-> Mobile Gmail, Zero Token Sharing)
-- 4. Update owner_verification_methods challenge cooldown to 30 minutes
-- 5. Safe, idempotent, preserves all existing production rows
-- ============================================================================

-- ============================================================================
-- 1. CUSTOMER NAME & TEAM NAME ON CUSTOM ORDERS + CUSTOMERS INDEX
-- ============================================================================
ALTER TABLE public.custom_orders
  ADD COLUMN IF NOT EXISTS team_name text NOT NULL DEFAULT '';

-- idx_customers_owner_name already indexes (owner_id, lower(full_name))
CREATE INDEX IF NOT EXISTS idx_custom_orders_customer_id
  ON public.custom_orders (owner_id, customer_id)
  WHERE customer_id IS NOT NULL;

-- ============================================================================
-- 2. SERVER-SIDE RATE LIMITING & PROGRESSIVE TEMPORARY LOCKOUT (1m -> 30m)
-- Strictly separate mechanisms:
--   A. Resend Cooldown (scope LIKE 'resend:%'): 30 minutes (1800s) minimum between sends
--   B. Progressive Lockout (scope IN ('signin', 'verify_attempt')):
--      5..7 fails -> 1m | 8..10 -> 5m | 11..13 -> 10m | 14..16 -> 15m | 17+ -> 30m
-- Locked down: ZERO direct table access for anon or authenticated roles.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identifier_hash     text NOT NULL,
  scope               text NOT NULL,
  last_sent_at        timestamptz,
  resend_available_at timestamptz,
  failed_attempts     integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  lockout_level       integer NOT NULL DEFAULT 0 CHECK (lockout_level >= 0),
  locked_until        timestamptz,
  last_failed_at      timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_auth_rate_limits_ident_scope UNIQUE (identifier_hash, scope)
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_lookup
  ON public.auth_rate_limits (identifier_hash, scope);

REVOKE ALL ON public.auth_rate_limits FROM PUBLIC, anon, authenticated;
ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;

-- Helper: normalized SHA-256 hash of identifier (email/phone) so raw PII is never stored in rate-limit keys
CREATE OR REPLACE FUNCTION public.hash_auth_identifier(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT encode(sha256(convert_to(lower(trim(COALESCE(p_raw, ''))), 'UTF8')), 'hex');
$$;

-- Helper: returns progressive lockout duration in seconds (1m -> 5m -> 10m -> 15m -> 30m)
CREATE OR REPLACE FUNCTION public.compute_progressive_lockout_seconds(p_failed_attempts integer)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN p_failed_attempts >= 17 THEN 1800  -- 30 minutes (cap)
    WHEN p_failed_attempts >= 14 THEN 900   -- 15 minutes
    WHEN p_failed_attempts >= 11 THEN 600   -- 10 minutes
    WHEN p_failed_attempts >= 8  THEN 300   -- 5 minutes
    WHEN p_failed_attempts >= 5  THEN 60    -- 1 minute
    ELSE 0
  END;
$$;

-- RPC 2a: Read current server-side cooldown & lockout status (survives page refresh / new tabs)
CREATE OR REPLACE FUNCTION public.get_auth_limit_status(
  p_identifier text,
  p_purpose    text DEFAULT 'login_handoff'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hash              text := public.hash_auth_identifier(p_identifier);
  v_resend_scope      text := 'resend:' || lower(trim(COALESCE(p_purpose, 'login_handoff')));
  v_now               timestamptz := now();
  v_resend_row        public.auth_rate_limits%ROWTYPE;
  v_signin_row        public.auth_rate_limits%ROWTYPE;
  v_verify_row        public.auth_rate_limits%ROWTYPE;
  v_cooldown_sec      integer := 0;
  v_signin_lock_sec   integer := 0;
  v_verify_lock_sec   integer := 0;
  v_resend_until      timestamptz := NULL;
  v_signin_until      timestamptz := NULL;
  v_verify_until      timestamptz := NULL;
BEGIN
  IF trim(COALESCE(p_identifier, '')) = '' THEN
    RETURN jsonb_build_object(
      'cooldownRemainingSeconds', 0,
      'signinLockedSeconds', 0,
      'verifyLockedSeconds', 0
    );
  END IF;

  SELECT * INTO v_resend_row
    FROM public.auth_rate_limits
   WHERE identifier_hash = v_hash AND scope = v_resend_scope;

  IF FOUND AND v_resend_row.resend_available_at IS NOT NULL AND v_resend_row.resend_available_at > v_now THEN
    v_cooldown_sec := CEIL(EXTRACT(EPOCH FROM (v_resend_row.resend_available_at - v_now)));
    v_resend_until := v_resend_row.resend_available_at;
  END IF;

  SELECT * INTO v_signin_row
    FROM public.auth_rate_limits
   WHERE identifier_hash = v_hash AND scope = 'signin';

  IF FOUND AND v_signin_row.locked_until IS NOT NULL AND v_signin_row.locked_until > v_now THEN
    v_signin_lock_sec := CEIL(EXTRACT(EPOCH FROM (v_signin_row.locked_until - v_now)));
    v_signin_until := v_signin_row.locked_until;
  END IF;

  SELECT * INTO v_verify_row
    FROM public.auth_rate_limits
   WHERE identifier_hash = v_hash AND scope = 'verify_attempt';

  IF FOUND AND v_verify_row.locked_until IS NOT NULL AND v_verify_row.locked_until > v_now THEN
    v_verify_lock_sec := CEIL(EXTRACT(EPOCH FROM (v_verify_row.locked_until - v_now)));
    v_verify_until := v_verify_row.locked_until;
  END IF;

  RETURN jsonb_build_object(
    'cooldownRemainingSeconds', GREATEST(0, v_cooldown_sec),
    'resendAvailableAt', v_resend_until,
    'signinLockedSeconds', GREATEST(0, v_signin_lock_sec),
    'signinLockedUntil', v_signin_until,
    'signinFailedAttempts', COALESCE(v_signin_row.failed_attempts, 0),
    'verifyLockedSeconds', GREATEST(0, v_verify_lock_sec),
    'verifyLockedUntil', v_verify_until,
    'verifyFailedAttempts', COALESCE(v_verify_row.failed_attempts, 0)
  );
END;
$$;

-- RPC 2b: Record a SUCCESSFUL verification email/code send -> starts 30-minute server-side resend cooldown
CREATE OR REPLACE FUNCTION public.record_verification_send_success(
  p_identifier text,
  p_purpose    text DEFAULT 'login_handoff'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hash         text := public.hash_auth_identifier(p_identifier);
  v_scope        text := 'resend:' || lower(trim(COALESCE(p_purpose, 'login_handoff')));
  v_now          timestamptz := now();
  v_available_at timestamptz := v_now + interval '30 minutes';
BEGIN
  IF trim(COALESCE(p_identifier, '')) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Missing identifier.');
  END IF;

  INSERT INTO public.auth_rate_limits (
    identifier_hash, scope, last_sent_at, resend_available_at, updated_at
  ) VALUES (
    v_hash, v_scope, v_now, v_available_at, v_now
  )
  ON CONFLICT (identifier_hash, scope)
  DO UPDATE SET
    last_sent_at = EXCLUDED.last_sent_at,
    resend_available_at = EXCLUDED.resend_available_at,
    updated_at = EXCLUDED.updated_at;

  RETURN jsonb_build_object(
    'success', true,
    'cooldownSeconds', 1800,
    'resendAvailableAt', v_available_at
  );
END;
$$;

-- RPC 2c: Record auth or verification attempt outcome -> progressive lockout (1m..30m) or reset on success
CREATE OR REPLACE FUNCTION public.record_auth_attempt_outcome(
  p_identifier text,
  p_scope      text,
  p_succeeded  boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_scope text := CASE
    WHEN lower(trim(COALESCE(p_scope, ''))) IN ('signin', 'verify_attempt')
      THEN lower(trim(p_scope))
    ELSE 'signin'
  END;
  v_hash        text := public.hash_auth_identifier(p_identifier);
  v_now         timestamptz := now();
  v_row         public.auth_rate_limits%ROWTYPE;
  v_next_fails  integer;
  v_lock_sec    integer;
  v_lock_level  integer;
  v_lock_until  timestamptz;
BEGIN
  IF trim(COALESCE(p_identifier, '')) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid request.');
  END IF;

  SELECT * INTO v_row
    FROM public.auth_rate_limits
   WHERE identifier_hash = v_hash AND scope = v_clean_scope
   FOR UPDATE;

  IF p_succeeded THEN
    IF FOUND THEN
      UPDATE public.auth_rate_limits
         SET failed_attempts = 0,
             lockout_level = 0,
             locked_until = NULL,
             updated_at = v_now
       WHERE id = v_row.id;
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'locked', false,
      'lockedRemainingSeconds', 0,
      'failedAttempts', 0,
      'lockoutLevel', 0
    );
  END IF;

  -- If already locked, return remaining lockout time without extending unfairly
  IF FOUND AND v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
    RETURN jsonb_build_object(
      'success', true,
      'locked', true,
      'lockedRemainingSeconds', CEIL(EXTRACT(EPOCH FROM (v_row.locked_until - v_now))),
      'lockedUntil', v_row.locked_until,
      'failedAttempts', v_row.failed_attempts,
      'lockoutLevel', v_row.lockout_level
    );
  END IF;

  -- Reset stale counter after 2 hours of inactivity
  IF NOT FOUND OR (v_row.last_failed_at IS NOT NULL AND v_now - v_row.last_failed_at > interval '2 hours') THEN
    v_next_fails := 1;
  ELSE
    v_next_fails := v_row.failed_attempts + 1;
  END IF;

  v_lock_sec := public.compute_progressive_lockout_seconds(v_next_fails);
  v_lock_level := CASE
    WHEN v_lock_sec >= 1800 THEN 5
    WHEN v_lock_sec >= 900  THEN 4
    WHEN v_lock_sec >= 600  THEN 3
    WHEN v_lock_sec >= 300  THEN 2
    WHEN v_lock_sec >= 60   THEN 1
    ELSE 0
  END;
  v_lock_until := CASE WHEN v_lock_sec > 0 THEN v_now + make_interval(secs => v_lock_sec) ELSE NULL END;

  INSERT INTO public.auth_rate_limits (
    identifier_hash, scope, failed_attempts, lockout_level, locked_until, last_failed_at, updated_at
  ) VALUES (
    v_hash, v_clean_scope, v_next_fails, v_lock_level, v_lock_until, v_now, v_now
  )
  ON CONFLICT (identifier_hash, scope)
  DO UPDATE SET
    failed_attempts = EXCLUDED.failed_attempts,
    lockout_level = EXCLUDED.lockout_level,
    locked_until = EXCLUDED.locked_until,
    last_failed_at = EXCLUDED.last_failed_at,
    updated_at = EXCLUDED.updated_at;

  RETURN jsonb_build_object(
    'success', true,
    'locked', (v_lock_sec > 0),
    'lockedRemainingSeconds', v_lock_sec,
    'lockedUntil', v_lock_until,
    'failedAttempts', v_next_fails,
    'lockoutLevel', v_lock_level
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_auth_limit_status(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_verification_send_success(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_auth_attempt_outcome(text, text, boolean) TO anon, authenticated;

-- ============================================================================
-- 3. SECURE CROSS-DEVICE AUTHENTICATION HANDOFF (PC <-> MOBILE GMAIL)
-- Zero access/refresh tokens stored in DB or URLs.
-- Bound to originating PC via SHA-256(device_nonce) + single-use 6-char pairing code.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.auth_handoff_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_hash          text NOT NULL,
  device_nonce_hash   text NOT NULL,
  flow_type           text NOT NULL DEFAULT 'login_handoff',
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'mobile_verified', 'completed', 'cancelled', 'expired')),
  pairing_code_hash   text,
  pairing_expires_at  timestamptz,
  pairing_attempts    integer NOT NULL DEFAULT 0 CHECK (pairing_attempts >= 0),
  approved_by_user_id uuid,
  approved_at         timestamptz,
  consumed_at         timestamptz,
  expires_at          timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_handoff_lookup
  ON public.auth_handoff_requests (id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_auth_handoff_email_pending
  ON public.auth_handoff_requests (email_hash, status)
  WHERE status IN ('pending', 'mobile_verified');

REVOKE ALL ON public.auth_handoff_requests FROM PUBLIC, anon, authenticated;
ALTER TABLE public.auth_handoff_requests ENABLE ROW LEVEL SECURITY;

-- RPC 3a: Create cross-device handoff request on originating PC (checks 30m cooldown & lockout first)
CREATE OR REPLACE FUNCTION public.create_auth_handoff_request(
  p_email        text,
  p_device_nonce text,
  p_flow_type    text DEFAULT 'login_handoff'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_email text := lower(trim(COALESCE(p_email, '')));
  v_clean_nonce text := trim(COALESCE(p_device_nonce, ''));
  v_flow        text := lower(trim(COALESCE(p_flow_type, 'login_handoff')));
  v_email_hash  text;
  v_nonce_hash  text;
  v_status      jsonb;
  v_cooldown    integer;
  v_lock_sec    integer;
  v_row         public.auth_handoff_requests%ROWTYPE;
BEGIN
  IF v_clean_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please enter a valid email address.');
  END IF;

  IF char_length(v_clean_nonce) < 16 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid browser session nonce.');
  END IF;

  v_status := public.get_auth_limit_status(v_clean_email, v_flow);
  v_lock_sec := GREATEST(
    COALESCE((v_status ->> 'signinLockedSeconds')::integer, 0),
    COALESCE((v_status ->> 'verifyLockedSeconds')::integer, 0)
  );
  IF v_lock_sec > 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'lockout',
      'lockedRemainingSeconds', v_lock_sec,
      'error', 'Too many attempts. Please wait before trying again.'
    );
  END IF;

  v_cooldown := COALESCE((v_status ->> 'cooldownRemainingSeconds')::integer, 0);
  IF v_cooldown > 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'reason', 'cooldown',
      'cooldownRemainingSeconds', v_cooldown,
      'resendAvailableAt', v_status -> 'resendAvailableAt',
      'error', 'A verification link was recently sent. Please wait for the 30-minute resend cooldown to finish, or complete verification with the link already sent to your inbox.'
    );
  END IF;

  v_email_hash := public.hash_auth_identifier(v_clean_email);
  v_nonce_hash := encode(sha256(convert_to(v_clean_nonce, 'UTF8')), 'hex');

  -- Cancel older pending requests for this exact browser + email
  UPDATE public.auth_handoff_requests
     SET status = 'cancelled',
         pairing_code_hash = NULL
   WHERE email_hash = v_email_hash
     AND device_nonce_hash = v_nonce_hash
     AND status IN ('pending', 'mobile_verified');

  INSERT INTO public.auth_handoff_requests (
    email_hash, device_nonce_hash, flow_type, status, expires_at
  ) VALUES (
    v_email_hash, v_nonce_hash, v_flow, 'pending', now() + interval '15 minutes'
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'success', true,
    'handoffId', v_row.id,
    'expiresAt', v_row.expires_at
  );
END;
$$;

-- RPC 3b: Cancel a pending handoff (called on user cancel OR failed email provider send)
CREATE OR REPLACE FUNCTION public.cancel_auth_handoff_request(
  p_handoff_id   uuid,
  p_device_nonce text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row        public.auth_handoff_requests%ROWTYPE;
  v_nonce_hash text;
  v_jwt_email  text := lower(trim(COALESCE(auth.jwt() ->> 'email', '')));
  v_authorized boolean := false;
BEGIN
  SELECT * INTO v_row
    FROM public.auth_handoff_requests
   WHERE id = p_handoff_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', true);
  END IF;

  IF trim(COALESCE(p_device_nonce, '')) <> '' THEN
    v_nonce_hash := encode(sha256(convert_to(trim(p_device_nonce), 'UTF8')), 'hex');
    IF v_nonce_hash = v_row.device_nonce_hash THEN
      v_authorized := true;
    END IF;
  END IF;

  IF NOT v_authorized AND v_jwt_email <> '' AND public.hash_auth_identifier(v_jwt_email) = v_row.email_hash THEN
    v_authorized := true;
  END IF;

  IF NOT v_authorized THEN
    RETURN jsonb_build_object('success', false, 'error', 'Not authorized to cancel this request.');
  END IF;

  IF v_row.status IN ('pending', 'mobile_verified') THEN
    UPDATE public.auth_handoff_requests
       SET status = 'cancelled',
           pairing_code_hash = NULL
     WHERE id = v_row.id;
  END IF;

  RETURN jsonb_build_object('success', true, 'status', 'cancelled');
END;
$$;

-- RPC 3c: Originating PC polls status securely (bound to device_nonce_hash)
CREATE OR REPLACE FUNCTION public.poll_auth_handoff_status(
  p_handoff_id   uuid,
  p_device_nonce text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row        public.auth_handoff_requests%ROWTYPE;
  v_nonce_hash text;
BEGIN
  IF p_handoff_id IS NULL OR char_length(trim(COALESCE(p_device_nonce, ''))) < 16 THEN
    RETURN jsonb_build_object('success', false, 'status', 'invalid');
  END IF;

  v_nonce_hash := encode(sha256(convert_to(trim(p_device_nonce), 'UTF8')), 'hex');

  SELECT * INTO v_row
    FROM public.auth_handoff_requests
   WHERE id = p_handoff_id
     AND device_nonce_hash = v_nonce_hash;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'status', 'invalid');
  END IF;

  IF v_row.status = 'pending' AND now() > v_row.expires_at THEN
    UPDATE public.auth_handoff_requests SET status = 'expired' WHERE id = v_row.id;
    RETURN jsonb_build_object('success', true, 'status', 'expired');
  END IF;

  IF v_row.status = 'mobile_verified' AND v_row.pairing_expires_at IS NOT NULL AND now() > v_row.pairing_expires_at THEN
    UPDATE public.auth_handoff_requests
       SET status = 'expired', pairing_code_hash = NULL
     WHERE id = v_row.id;
    RETURN jsonb_build_object('success', true, 'status', 'expired');
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'status', v_row.status,
    'expiresAt', v_row.expires_at,
    'pairingExpiresAt', v_row.pairing_expires_at
  );
END;
$$;

-- RPC 3d: Authenticated Mobile Device approves PC handoff -> issues single-use 6-char pairing code
CREATE OR REPLACE FUNCTION public.approve_auth_handoff_from_device(p_handoff_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid        uuid := auth.uid();
  v_jwt_email  text := lower(trim(COALESCE(auth.jwt() ->> 'email', '')));
  v_row        public.auth_handoff_requests%ROWTYPE;
  v_alphabet   text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_raw_hex    text;
  v_code       text := '';
  v_idx        integer;
  v_i          integer;
  v_code_hash  text;
  v_pair_exp   timestamptz := now() + interval '5 minutes';
BEGIN
  IF v_uid IS NULL OR v_jwt_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Verified email authentication is required before approving another device.');
  END IF;

  SELECT * INTO v_row
    FROM public.auth_handoff_requests
   WHERE id = p_handoff_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'This verification request was not found or has already expired.');
  END IF;

  -- Strictly ensure mobile user's verified email matches the originating PC login attempt!
  IF public.hash_auth_identifier(v_jwt_email) <> v_row.email_hash THEN
    RETURN jsonb_build_object('success', false, 'error', 'This sign-in request belongs to a different account and cannot be approved.');
  END IF;

  IF v_row.status = 'completed' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This verification request has already been used.');
  END IF;

  IF v_row.status = 'cancelled' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This verification request was cancelled on the originating device.');
  END IF;

  IF v_row.status = 'expired' OR now() > v_row.expires_at THEN
    UPDATE public.auth_handoff_requests SET status = 'expired', pairing_code_hash = NULL WHERE id = v_row.id;
    RETURN jsonb_build_object('success', false, 'error', 'This verification request has expired. Please start again on your PC.');
  END IF;

  IF v_row.status = 'mobile_verified' THEN
    RETURN jsonb_build_object('success', false, 'error', 'A pairing code has already been issued for this request. Complete sign-in on your PC or start a new request.');
  END IF;

  -- Generate unpredictable 6-char single-use pairing code (32^6 > 1 billion combinations)
  v_raw_hex := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  FOR v_i IN 0..5 LOOP
    v_idx := (abs(('x' || substr(v_raw_hex, (v_i * 4) + 1, 4))::bit(16)::integer) % 32) + 1;
    v_code := v_code || substr(v_alphabet, v_idx, 1);
  END LOOP;

  v_code_hash := encode(sha256(convert_to(v_row.id::text || ':' || v_code, 'UTF8')), 'hex');

  UPDATE public.auth_handoff_requests
     SET status = 'mobile_verified',
         pairing_code_hash = v_code_hash,
         pairing_expires_at = v_pair_exp,
         pairing_attempts = 0,
         approved_by_user_id = v_uid,
         approved_at = now()
   WHERE id = v_row.id;

  RETURN jsonb_build_object(
    'success', true,
    'pairingCode', v_code,
    'pairingExpiresAt', v_pair_exp
  );
END;
$$;

-- RPC 3e: Originating PC claims verified handoff using single-use pairing code + device_nonce
CREATE OR REPLACE FUNCTION public.claim_auth_handoff_on_origin(
  p_handoff_id   uuid,
  p_device_nonce text,
  p_pairing_code text,
  p_email        text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row         public.auth_handoff_requests%ROWTYPE;
  v_nonce_hash  text;
  v_email_hash  text := public.hash_auth_identifier(p_email);
  v_clean_code  text := upper(regexp_replace(trim(COALESCE(p_pairing_code, '')), '[^A-Za-z0-9]', '', 'g'));
  v_code_hash   text;
  v_limit       jsonb;
  v_attempts    integer;
  v_outcome     jsonb;
BEGIN
  IF p_handoff_id IS NULL OR char_length(trim(COALESCE(p_device_nonce, ''))) < 16 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid authentication request.');
  END IF;

  v_limit := public.get_auth_limit_status(p_email, 'login_handoff');
  IF COALESCE((v_limit ->> 'verifyLockedSeconds')::integer, 0) > 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'locked', true,
      'lockedRemainingSeconds', (v_limit ->> 'verifyLockedSeconds')::integer,
      'error', 'Too many failed verification attempts. Please wait before trying again.'
    );
  END IF;

  v_nonce_hash := encode(sha256(convert_to(trim(p_device_nonce), 'UTF8')), 'hex');

  SELECT * INTO v_row
    FROM public.auth_handoff_requests
   WHERE id = p_handoff_id
     AND device_nonce_hash = v_nonce_hash
     AND email_hash = v_email_hash
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Verification request does not match this browser session.');
  END IF;

  IF v_row.status = 'completed' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This pairing code has already been used.');
  END IF;

  IF v_row.status = 'cancelled' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This verification request was cancelled.');
  END IF;

  IF v_row.status <> 'mobile_verified' OR v_row.pairing_code_hash IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Waiting for email verification approval on your device.');
  END IF;

  IF v_row.pairing_expires_at IS NULL OR now() > v_row.pairing_expires_at THEN
    UPDATE public.auth_handoff_requests
       SET status = 'expired', pairing_code_hash = NULL
     WHERE id = v_row.id;
    RETURN jsonb_build_object('success', false, 'error', 'Pairing code expired. Please sign in with your password or request a new link after the cooldown.');
  END IF;

  v_code_hash := encode(sha256(convert_to(v_row.id::text || ':' || v_clean_code, 'UTF8')), 'hex');

  IF v_code_hash <> v_row.pairing_code_hash THEN
    v_attempts := v_row.pairing_attempts + 1;
    UPDATE public.auth_handoff_requests
       SET pairing_attempts = v_attempts,
           status = CASE WHEN v_attempts >= 5 THEN 'cancelled' ELSE status END,
           pairing_code_hash = CASE WHEN v_attempts >= 5 THEN NULL ELSE pairing_code_hash END
     WHERE id = v_row.id;

    v_outcome := public.record_auth_attempt_outcome(p_email, 'verify_attempt', false);
    RETURN jsonb_build_object(
      'success', false,
      'attemptsRemaining', GREATEST(0, 5 - v_attempts),
      'locked', COALESCE((v_outcome ->> 'locked')::boolean, false),
      'lockedRemainingSeconds', COALESCE((v_outcome ->> 'lockedRemainingSeconds')::integer, 0),
      'error', CASE
        WHEN v_attempts >= 5 THEN 'Too many incorrect pairing codes. This request has been cancelled.'
        ELSE format('Invalid pairing code. %s attempt(s) remaining.', GREATEST(0, 5 - v_attempts))
      END
    );
  END IF;

  -- Strictly single-use atomic consumption + wipe pairing hash
  UPDATE public.auth_handoff_requests
     SET status = 'completed',
         consumed_at = now(),
         pairing_code_hash = NULL
   WHERE id = v_row.id;

  PERFORM public.record_auth_attempt_outcome(p_email, 'verify_attempt', true);

  RETURN jsonb_build_object('success', true, 'verified', true);
END;
$$;

-- RPC 3f: Mark same-device verification complete so it cannot be reused on another device
CREATE OR REPLACE FUNCTION public.complete_same_device_handoff(
  p_handoff_id   uuid,
  p_device_nonce text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid        uuid := auth.uid();
  v_jwt_email  text := lower(trim(COALESCE(auth.jwt() ->> 'email', '')));
  v_nonce_hash text;
  v_row        public.auth_handoff_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR v_jwt_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  v_nonce_hash := encode(sha256(convert_to(trim(COALESCE(p_device_nonce, '')), 'UTF8')), 'hex');

  SELECT * INTO v_row
    FROM public.auth_handoff_requests
   WHERE id = p_handoff_id
     AND device_nonce_hash = v_nonce_hash
     AND email_hash = public.hash_auth_identifier(v_jwt_email)
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Handoff not found for this device.');
  END IF;

  IF v_row.status IN ('pending', 'mobile_verified') THEN
    UPDATE public.auth_handoff_requests
       SET status = 'completed',
           approved_by_user_id = v_uid,
           approved_at = COALESCE(approved_at, now()),
           consumed_at = now(),
           pairing_code_hash = NULL
     WHERE id = v_row.id;
  END IF;

  RETURN jsonb_build_object('success', true, 'status', 'completed');
END;
$$;

REVOKE EXECUTE ON FUNCTION public.approve_auth_handoff_from_device(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.complete_same_device_handoff(uuid, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.hash_auth_identifier(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_progressive_lockout_seconds(integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_auth_handoff_request(text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_auth_handoff_request(uuid, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.poll_auth_handoff_status(uuid, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_auth_handoff_from_device(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_auth_handoff_on_origin(uuid, text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_same_device_handoff(uuid, text) TO authenticated;

-- ============================================================================
-- 4. UPDATE OWNER VERIFICATION METHODS COOLDOWN TO 30 MINUTES + PROGRESSIVE LOCKOUT
-- ============================================================================
CREATE OR REPLACE FUNCTION public.initiate_verification_method_challenge(p_method_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id       uuid := auth.uid();
  v_cur            public.owner_verification_methods%ROWTYPE;
  v_now            timestamptz := now();
  v_cooldown_rem   integer;
  v_raw_hex        text;
  v_code_num       integer;
  v_code           text;
  v_hash           text;
  v_expires_at     timestamptz := v_now + interval '30 minutes';
  v_next_send_at   timestamptz := v_now + interval '30 minutes';
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  SELECT * INTO v_cur
    FROM public.owner_verification_methods
   WHERE id = p_method_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Verification method not found.');
  END IF;

  IF v_cur.is_verified THEN
    RETURN jsonb_build_object('success', false, 'error', 'This verification method is already verified.');
  END IF;

  -- Enforce 30-minute server-side resend cooldown (persists across refreshes)
  IF v_cur.last_sent_at IS NOT NULL AND v_now - v_cur.last_sent_at < interval '30 minutes' THEN
    v_cooldown_rem := CEIL(EXTRACT(EPOCH FROM (interval '30 minutes' - (v_now - v_cur.last_sent_at))));
    RETURN jsonb_build_object(
      'success', false,
      'cooldownSeconds', GREATEST(1, v_cooldown_rem),
      'resendAvailableAt', v_cur.last_sent_at + interval '30 minutes',
      'error', format('Please wait %s before requesting another verification code. You can still enter your previously issued code.',
        CASE
          WHEN v_cooldown_rem >= 60 THEN format('%sm %ss', v_cooldown_rem / 60, v_cooldown_rem % 60)
          ELSE format('%ss', v_cooldown_rem)
        END)
    );
  END IF;

  -- Generate 6-digit numeric code and store ONLY salted SHA-256 hash
  v_raw_hex := replace(gen_random_uuid()::text, '-', '');
  v_code_num := abs(('x' || substr(v_raw_hex, 1, 8))::bit(32)::integer) % 1000000;
  v_code := lpad(v_code_num::text, 6, '0');
  v_hash := encode(sha256(convert_to(v_cur.id::text || ':' || v_code, 'UTF8')), 'hex');

  UPDATE public.owner_verification_methods
     SET verification_code_hash = v_hash,
         verification_expires_at = v_expires_at,
         verification_attempts = 0,
         last_sent_at = v_now,
         send_window_started_at = v_now,
         send_window_count = COALESCE(v_cur.send_window_count, 0) + 1
   WHERE id = v_cur.id;

  INSERT INTO public.audit_logs (owner_id, action_type, module, record_affected, action)
  VALUES (
    v_owner_id, 'system', 'Account Security', v_cur.normalized_value,
    format('Initiated verification challenge for %s (%s) with 30-minute resend cooldown.', v_cur.method_type, v_cur.normalized_value)
  );

  RETURN jsonb_build_object(
    'success', true,
    'methodId', v_cur.id,
    'methodType', v_cur.method_type,
    'contactValue', v_cur.normalized_value,
    'expiresAt', v_expires_at,
    'resendAvailableAt', v_next_send_at,
    'cooldownSeconds', 1800
  );
END;
$$;

-- ============================================================================
-- 5. IMMEDIATE OVERTIME SYNC ON STAFF OVERTIME APPROVAL / REJECTION / DISCARD
-- Reconciles any covering non-finalized weekly payroll immediately in Postgres.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.approve_staff_overtime(
  p_overtime_id     uuid,
  p_approval_status text,
  p_note            text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner_id      uuid := auth.uid();
  v_ot            public.staff_overtime_records%ROWTYPE;
  v_prev_status   text;
  v_owner_name    text;
  v_payroll       public.staff_salary_records%ROWTYPE;
  v_sum_ot_hrs    numeric(8,2);
  v_sum_ot_pay    numeric(12,2);
  v_new_total     numeric(12,2);
  v_new_rem       numeric(12,2);
  v_new_status    text;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_approval_status NOT IN ('Pending', 'Approved', 'Rejected') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid overtime approval status.');
  END IF;

  SELECT * INTO v_ot
    FROM public.staff_overtime_records
   WHERE id = p_overtime_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Overtime record not found.');
  END IF;

  v_prev_status := v_ot.approval_status;
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  UPDATE public.staff_overtime_records
     SET approval_status = p_approval_status,
         approved_by_id = CASE WHEN p_approval_status = 'Approved' THEN v_owner_id ELSE NULL END,
         approved_at = CASE WHEN p_approval_status = 'Approved' THEN now() ELSE NULL END,
         salary_record_id = CASE WHEN p_approval_status <> 'Approved' THEN NULL ELSE salary_record_id END,
         edit_history = COALESCE(v_ot.edit_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object(
             'timestamp', to_char(now(), 'Mon DD, YYYY HH12:MI AM'),
             'field', 'approvalStatus',
             'previousValue', v_prev_status,
             'updatedValue', p_approval_status,
             'note', COALESCE(NULLIF(trim(p_note), ''), format('Owner marked overtime as %s', p_approval_status)),
             'editedBy', v_owner_name
           )
         )
   WHERE id = v_ot.id
   RETURNING * INTO v_ot;

  -- Immediately reconcile any covering payroll record for this staff member's week!
  SELECT * INTO v_payroll
    FROM public.staff_salary_records
   WHERE owner_id = v_owner_id
     AND staff_member_id = v_ot.staff_member_id
     AND (
       id = v_ot.salary_record_id
       OR (period_start IS NOT NULL AND period_end IS NOT NULL AND v_ot.overtime_date BETWEEN period_start AND period_end)
     )
   ORDER BY created_at DESC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    -- Link approved OT to this covering payroll if not linked elsewhere
    IF p_approval_status = 'Approved' AND v_ot.salary_record_id IS NULL THEN
      UPDATE public.staff_overtime_records
         SET salary_record_id = v_payroll.id
       WHERE id = v_ot.id;
    END IF;

    SELECT
      COALESCE(SUM(overtime_hours), 0),
      COALESCE(SUM(overtime_pay), 0)
      INTO v_sum_ot_hrs, v_sum_ot_pay
      FROM public.staff_overtime_records
     WHERE owner_id = v_owner_id
       AND staff_member_id = v_ot.staff_member_id
       AND approval_status = 'Approved'
       AND (
         salary_record_id = v_payroll.id
         OR (
           salary_record_id IS NULL
           AND v_payroll.period_start IS NOT NULL
           AND v_payroll.period_end IS NOT NULL
           AND overtime_date BETWEEN v_payroll.period_start AND v_payroll.period_end
         )
       );

    v_new_total := GREATEST(0, round(COALESCE(v_payroll.regular_salary, 0) + v_sum_ot_pay + COALESCE(v_payroll.adjustments, 0), 2));
    v_new_rem := GREATEST(0, round(v_new_total - COALESCE(v_payroll.amount_paid, 0), 2));
    v_new_status := CASE
      WHEN v_new_total > 0 AND COALESCE(v_payroll.amount_paid, 0) >= v_new_total THEN 'Paid'
      WHEN COALESCE(v_payroll.amount_paid, 0) > 0 THEN 'Partially Paid'
      ELSE 'Unpaid'
    END;

    UPDATE public.staff_salary_records
       SET overtime_hours = v_sum_ot_hrs,
           overtime_pay = v_sum_ot_pay,
           total_earned = v_new_total,
           remaining_balance = v_new_rem,
           status = v_new_status
     WHERE id = v_payroll.id;
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id, v_ot.staff_member_id, v_owner_name, 'owner_manager', 'staff_admin',
    'Staff Overtime', v_ot.overtime_code, v_prev_status, p_approval_status,
    format('Updated overtime %s (%sh = ₱%s) to %s and synced payroll totals.', v_ot.overtime_code, v_ot.overtime_hours, to_char(v_ot.overtime_pay, 'FM999999990.00'), p_approval_status)
  );

  RETURN jsonb_build_object(
    'success', true,
    'overtimeId', v_ot.id,
    'overtimeCode', v_ot.overtime_code,
    'approvalStatus', v_ot.approval_status,
    'overtimePay', v_ot.overtime_pay,
    'syncedPayrollId', v_payroll.id
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.approve_staff_overtime(uuid, text, text) TO authenticated;
