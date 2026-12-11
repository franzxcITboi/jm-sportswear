-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 018:
-- 1. CONCURRENT ACTIVE USER SESSION LIMITING (DEFAULT MAX 3, CONFIGURABLE)
-- 2. FINISHED GOODS SIZE-SPECIFIC INVENTORY (`inventory_item_sizes` + ATOMIC RPC)
-- 3. PAYMENT CONFIRMATION HARDENING (DROP STALE CHECK + CLEAR DUPLICATE ERRORS)
-- 4. APPROVED DATABASE CLEANUP (DROP OBSOLETE 0-ROW `auth_handoff_requests`
--    + 6 UNUSED RPCs, `staff_tasks`, DUPLICATE INDEX, FIX `reset_owner_store_data`)
--
-- 100% safe, transactional, idempotent, preserves ALL active production records.
-- ============================================================================

-- ============================================================================
-- PART 1: CONCURRENT ACTIVE USER SESSION LIMITING (DEFAULT MAX 3, CONFIGURABLE)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.app_security_settings (
  owner_id                   uuid PRIMARY KEY REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  max_concurrent_sessions    integer NOT NULL DEFAULT 3 CHECK (max_concurrent_sessions BETWEEN 1 AND 10),
  session_inactivity_minutes integer NOT NULL DEFAULT 15 CHECK (session_inactivity_minutes BETWEEN 2 AND 120),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.app_security_settings IS
  'Workspace-level security configuration controlling concurrent authenticated user session limits (default 3) and inactivity timeout (default 15 min).';

ALTER TABLE public.app_security_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "app_security_settings_admin_select" ON public.app_security_settings;
CREATE POLICY "app_security_settings_admin_select"
  ON public.app_security_settings
  FOR SELECT
  TO authenticated
  USING (public.is_authorized_store_admin());

DROP TRIGGER IF EXISTS trg_app_security_settings_updated_at ON public.app_security_settings;
CREATE TRIGGER trg_app_security_settings_updated_at
  BEFORE UPDATE ON public.app_security_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- Seed default configuration (max 3 simultaneous active users, 15 min inactivity)
INSERT INTO public.app_security_settings (owner_id, max_concurrent_sessions, session_inactivity_minutes)
SELECT public.get_store_workspace_owner_id(), 3, 15
WHERE public.get_store_workspace_owner_id() IS NOT NULL
ON CONFLICT (owner_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.active_user_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_owner_id uuid NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  auth_user_id       uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  user_email         text NOT NULL CHECK (char_length(trim(user_email)) >= 3),
  user_display_name  text NOT NULL DEFAULT 'JM Maker Owner/Manager',
  session_key        text NOT NULL UNIQUE CHECK (char_length(trim(session_key)) >= 16),
  device_label       text NOT NULL DEFAULT 'Web Browser',
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_heartbeat_at  timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoked_reason     text,
  CONSTRAINT chk_active_sessions_expiry_after_create CHECK (expires_at > created_at)
);

COMMENT ON TABLE public.active_user_sessions IS
  'Database-backed concurrent active session tracker (stores opaque client session_key and timestamps only; never stores passwords, JWTs, or auth tokens).';

CREATE INDEX IF NOT EXISTS idx_active_user_sessions_workspace_active
  ON public.active_user_sessions (workspace_owner_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_active_user_sessions_auth_user
  ON public.active_user_sessions (auth_user_id);

ALTER TABLE public.active_user_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "active_user_sessions_admin_select" ON public.active_user_sessions;
CREATE POLICY "active_user_sessions_admin_select"
  ON public.active_user_sessions
  FOR SELECT
  TO authenticated
  USING (public.is_authorized_store_admin());

-- Direct client INSERT/UPDATE/DELETE are intentionally denied; all mutations
-- flow through atomic SECURITY DEFINER RPCs protected by advisory locks.
REVOKE INSERT, UPDATE, DELETE ON public.active_user_sessions FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.app_security_settings FROM anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'active_user_sessions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.active_user_sessions;
  END IF;
END $$;

-- Atomic claim/reuse of an active user session slot (race-condition safe)
CREATE OR REPLACE FUNCTION public.claim_active_session(
  p_session_key  text,
  p_device_label text DEFAULT 'Web Browser'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id        uuid := auth.uid();
  v_workspace_id    uuid;
  v_clean_key       text := trim(COALESCE(p_session_key, ''));
  v_clean_device    text := left(COALESCE(NULLIF(trim(p_device_label), ''), 'Web Browser'), 120);
  v_max_sessions    integer := 3;
  v_inactivity_mins integer := 15;
  v_user_email      text;
  v_display_name    text;
  v_existing        public.active_user_sessions%ROWTYPE;
  v_active_count    integer := 0;
  v_new_expiry      timestamptz;
  v_session_id      uuid;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'error', 'Unauthorized: Owner sign-in required.'
    );
  END IF;

  IF char_length(v_clean_key) < 16 THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'error', 'Invalid session identifier.'
    );
  END IF;

  v_workspace_id := public.get_store_workspace_owner_id();
  IF v_workspace_id IS NULL THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'error', 'Workspace owner profile not initialized.'
    );
  END IF;

  -- Transaction-scoped advisory lock prevents concurrent-login race conditions
  PERFORM pg_advisory_xact_lock(hashtext('jm_active_sessions:' || v_workspace_id::text));

  INSERT INTO public.app_security_settings (owner_id, max_concurrent_sessions, session_inactivity_minutes)
  VALUES (v_workspace_id, 3, 15)
  ON CONFLICT (owner_id) DO NOTHING;

  SELECT max_concurrent_sessions, session_inactivity_minutes
    INTO v_max_sessions, v_inactivity_mins
    FROM public.app_security_settings
   WHERE owner_id = v_workspace_id;

  v_max_sessions := GREATEST(1, COALESCE(v_max_sessions, 3));
  v_inactivity_mins := GREATEST(2, COALESCE(v_inactivity_mins, 15));
  v_new_expiry := now() + make_interval(mins => v_inactivity_mins);

  -- 1. Prune expired or abandoned sessions atomically
  UPDATE public.active_user_sessions
     SET revoked_at = now(),
         revoked_reason = 'expired_inactivity'
   WHERE workspace_owner_id = v_workspace_id
     AND revoked_at IS NULL
     AND (
       expires_at <= now()
       OR last_heartbeat_at <= now() - make_interval(mins => v_inactivity_mins)
     );

  -- Purge very old revoked session rows (> 30 days) to prevent bloat
  DELETE FROM public.active_user_sessions
   WHERE workspace_owner_id = v_workspace_id
     AND revoked_at IS NOT NULL
     AND revoked_at < now() - interval '30 days';

  SELECT COALESCE(p.email, u.email, 'owner@jmsportswear.com'),
         COALESCE(NULLIF(trim(p.owner_name), ''), 'JM Maker Owner/Manager')
    INTO v_user_email, v_display_name
    FROM auth.users u
    LEFT JOIN public.owner_profiles p ON p.id = u.id
   WHERE u.id = v_actor_id;

  -- 2. Reuse existing active slot for the SAME browser session_key (multi-tab / refresh safe)
  SELECT *
    INTO v_existing
    FROM public.active_user_sessions
   WHERE session_key = v_clean_key
     AND workspace_owner_id = v_workspace_id
   FOR UPDATE;

  IF FOUND AND v_existing.revoked_at IS NULL AND v_existing.auth_user_id = v_actor_id THEN
    UPDATE public.active_user_sessions
       SET last_heartbeat_at = now(),
           expires_at = v_new_expiry,
           device_label = v_clean_device,
           user_display_name = v_display_name
     WHERE id = v_existing.id;

    SELECT count(*) INTO v_active_count
      FROM public.active_user_sessions
     WHERE workspace_owner_id = v_workspace_id
       AND revoked_at IS NULL
       AND expires_at > now();

    RETURN jsonb_build_object(
      'allowed', true,
      'reused', true,
      'sessionId', v_existing.id,
      'activeCount', v_active_count,
      'maxAllowed', v_max_sessions,
      'inactivityMinutes', v_inactivity_mins,
      'expiresAt', v_new_expiry
    );
  END IF;

  -- 3. Enforce concurrent limit strictly for any new session slot
  SELECT count(*) INTO v_active_count
    FROM public.active_user_sessions
   WHERE workspace_owner_id = v_workspace_id
     AND revoked_at IS NULL
     AND expires_at > now();

  IF v_active_count >= v_max_sessions THEN
    INSERT INTO public.audit_logs (
      owner_id, actor_name, actor_role, action_type, module, record_affected, action
    ) VALUES (
      v_workspace_id,
      v_display_name,
      'owner_manager',
      'security',
      'Concurrent Session Limit',
      v_user_email,
      format('Blocked sign-in for %s (%s): maximum simultaneous active sessions reached (%s/%s).', v_user_email, v_clean_device, v_active_count, v_max_sessions)
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'activeCount', v_active_count,
      'maxAllowed', v_max_sessions,
      'inactivityMinutes', v_inactivity_mins,
      'error', format('Maximum simultaneous active users reached (%s/%s sessions active). Please wait for another user to sign out or for an inactive session to expire (%s min timeout).', v_active_count, v_max_sessions, v_inactivity_mins)
    );
  END IF;

  -- 4. Claim slot cleanly (recycle revoked row if same key was previously logged out)
  IF FOUND THEN
    UPDATE public.active_user_sessions
       SET auth_user_id = v_actor_id,
           user_email = v_user_email,
           user_display_name = v_display_name,
           device_label = v_clean_device,
           created_at = now(),
           last_heartbeat_at = now(),
           expires_at = v_new_expiry,
           revoked_at = NULL,
           revoked_reason = NULL
     WHERE id = v_existing.id
     RETURNING id INTO v_session_id;
  ELSE
    INSERT INTO public.active_user_sessions (
      workspace_owner_id, auth_user_id, user_email, user_display_name,
      session_key, device_label, last_heartbeat_at, expires_at
    ) VALUES (
      v_workspace_id, v_actor_id, v_user_email, v_display_name,
      v_clean_key, v_clean_device, now(), v_new_expiry
    )
    RETURNING id INTO v_session_id;
  END IF;

  RETURN jsonb_build_object(
    'allowed', true,
    'reused', false,
    'sessionId', v_session_id,
    'activeCount', v_active_count + 1,
    'maxAllowed', v_max_sessions,
    'inactivityMinutes', v_inactivity_mins,
    'expiresAt', v_new_expiry
  );
END;
$$;

-- Heartbeat keeps active slot alive and detects revocation/inactivity expiration
CREATE OR REPLACE FUNCTION public.heartbeat_active_session(
  p_session_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id        uuid := auth.uid();
  v_workspace_id    uuid;
  v_clean_key       text := trim(COALESCE(p_session_key, ''));
  v_max_sessions    integer := 3;
  v_inactivity_mins integer := 15;
  v_new_expiry      timestamptz;
  v_row             public.active_user_sessions%ROWTYPE;
  v_active_count    integer := 0;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('active', false, 'reason', 'unauthorized');
  END IF;

  v_workspace_id := public.get_store_workspace_owner_id();
  SELECT COALESCE(max_concurrent_sessions, 3), COALESCE(session_inactivity_minutes, 15)
    INTO v_max_sessions, v_inactivity_mins
    FROM public.app_security_settings
   WHERE owner_id = v_workspace_id;

  v_max_sessions := GREATEST(1, COALESCE(v_max_sessions, 3));
  v_inactivity_mins := GREATEST(2, COALESCE(v_inactivity_mins, 15));

  -- Prune expired/abandoned sessions first
  UPDATE public.active_user_sessions
     SET revoked_at = now(),
         revoked_reason = 'expired_inactivity'
   WHERE workspace_owner_id = v_workspace_id
     AND revoked_at IS NULL
     AND (
       expires_at <= now()
       OR last_heartbeat_at <= now() - make_interval(mins => v_inactivity_mins)
     );

  SELECT *
    INTO v_row
    FROM public.active_user_sessions
   WHERE session_key = v_clean_key
     AND workspace_owner_id = v_workspace_id
     AND auth_user_id = v_actor_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('active', false, 'reason', 'not_registered');
  END IF;

  IF v_row.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'active', false,
      'reason', COALESCE(v_row.revoked_reason, 'revoked')
    );
  END IF;

  v_new_expiry := now() + make_interval(mins => v_inactivity_mins);

  UPDATE public.active_user_sessions
     SET last_heartbeat_at = now(),
         expires_at = v_new_expiry
   WHERE id = v_row.id;

  SELECT count(*) INTO v_active_count
    FROM public.active_user_sessions
   WHERE workspace_owner_id = v_workspace_id
     AND revoked_at IS NULL
     AND expires_at > now();

  RETURN jsonb_build_object(
    'active', true,
    'activeCount', v_active_count,
    'maxAllowed', v_max_sessions,
    'inactivityMinutes', v_inactivity_mins,
    'expiresAt', v_new_expiry
  );
END;
$$;

-- Release session slot cleanly on logout or session teardown
CREATE OR REPLACE FUNCTION public.release_active_session(
  p_session_key text,
  p_reason      text DEFAULT 'logout'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id  uuid := auth.uid();
  v_clean_key text := trim(COALESCE(p_session_key, ''));
  v_released  integer := 0;
BEGIN
  IF v_actor_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  UPDATE public.active_user_sessions
     SET revoked_at = now(),
         revoked_reason = COALESCE(NULLIF(trim(p_reason), ''), 'logout')
   WHERE session_key = v_clean_key
     AND auth_user_id = v_actor_id
     AND revoked_at IS NULL;

  GET DIAGNOSTICS v_released = ROW_COUNT;
  RETURN jsonb_build_object('success', true, 'released', v_released);
END;
$$;

-- Inspect live active sessions & configurable policy
CREATE OR REPLACE FUNCTION public.get_concurrent_session_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id        uuid := auth.uid();
  v_workspace_id    uuid;
  v_max_sessions    integer := 3;
  v_inactivity_mins integer := 15;
  v_sessions        jsonb := '[]'::jsonb;
  v_active_count    integer := 0;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  v_workspace_id := public.get_store_workspace_owner_id();
  SELECT COALESCE(max_concurrent_sessions, 3), COALESCE(session_inactivity_minutes, 15)
    INTO v_max_sessions, v_inactivity_mins
    FROM public.app_security_settings
   WHERE owner_id = v_workspace_id;

  v_max_sessions := GREATEST(1, COALESCE(v_max_sessions, 3));
  v_inactivity_mins := GREATEST(2, COALESCE(v_inactivity_mins, 15));

  UPDATE public.active_user_sessions
     SET revoked_at = now(),
         revoked_reason = 'expired_inactivity'
   WHERE workspace_owner_id = v_workspace_id
     AND revoked_at IS NULL
     AND (
       expires_at <= now()
       OR last_heartbeat_at <= now() - make_interval(mins => v_inactivity_mins)
     );

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', s.id,
               'userEmail', s.user_email,
               'userDisplayName', s.user_display_name,
               'deviceLabel', s.device_label,
               'createdAt', s.created_at,
               'lastHeartbeatAt', s.last_heartbeat_at,
               'expiresAt', s.expires_at,
               'isCurrentUser', (s.auth_user_id = v_actor_id)
             )
             ORDER BY s.last_heartbeat_at DESC
           ),
           '[]'::jsonb
         ),
         count(*)
    INTO v_sessions, v_active_count
    FROM public.active_user_sessions s
   WHERE s.workspace_owner_id = v_workspace_id
     AND s.revoked_at IS NULL
     AND s.expires_at > now();

  RETURN jsonb_build_object(
    'success', true,
    'activeCount', v_active_count,
    'maxAllowed', v_max_sessions,
    'inactivityMinutes', v_inactivity_mins,
    'sessions', v_sessions
  );
END;
$$;

-- Owner-configurable concurrent session cap (1..10, default 3) & inactivity timeout
CREATE OR REPLACE FUNCTION public.update_concurrent_session_config(
  p_max_sessions       integer,
  p_inactivity_minutes integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_workspace_id uuid;
  v_owner_name   text;
  v_max          integer := p_max_sessions;
  v_timeout      integer;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF v_max IS NULL OR v_max < 1 OR v_max > 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Maximum simultaneous sessions must be between 1 and 10 (recommended: 2–3).');
  END IF;

  IF p_inactivity_minutes IS NOT NULL AND (p_inactivity_minutes < 2 OR p_inactivity_minutes > 120) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Inactivity timeout must be between 2 and 120 minutes.');
  END IF;

  v_workspace_id := public.get_store_workspace_owner_id();
  SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
    INTO v_owner_name
    FROM public.owner_profiles
   WHERE id = v_actor_id;

  INSERT INTO public.app_security_settings (owner_id, max_concurrent_sessions, session_inactivity_minutes)
  VALUES (v_workspace_id, v_max, COALESCE(p_inactivity_minutes, 15))
  ON CONFLICT (owner_id) DO UPDATE
    SET max_concurrent_sessions = EXCLUDED.max_concurrent_sessions,
        session_inactivity_minutes = COALESCE(p_inactivity_minutes, public.app_security_settings.session_inactivity_minutes),
        updated_at = now()
  RETURNING session_inactivity_minutes INTO v_timeout;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module, record_affected, updated_value, action
  ) VALUES (
    v_workspace_id, v_owner_name, 'owner_manager', 'security',
    'Concurrent Session Limit', 'Workspace Session Policy',
    format('Max %s active sessions • %s min inactivity timeout', v_max, v_timeout),
    format('Updated simultaneous active user limit to %s session(s) (%s min inactivity timeout).', v_max, v_timeout)
  );

  RETURN jsonb_build_object(
    'success', true,
    'maxAllowed', v_max,
    'inactivityMinutes', v_timeout
  );
END;
$$;

-- Owner ability to revoke a disconnected/stuck session slot remotely
CREATE OR REPLACE FUNCTION public.revoke_active_session_by_id(
  p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_workspace_id uuid;
  v_owner_name   text;
  v_target       public.active_user_sessions%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  v_workspace_id := public.get_store_workspace_owner_id();
  SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
    INTO v_owner_name
    FROM public.owner_profiles
   WHERE id = v_actor_id;

  UPDATE public.active_user_sessions
     SET revoked_at = now(),
         revoked_reason = 'revoked_by_admin'
   WHERE id = p_session_id
     AND workspace_owner_id = v_workspace_id
     AND revoked_at IS NULL
   RETURNING * INTO v_target;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Active session not found or already closed.');
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module, record_affected, action
  ) VALUES (
    v_workspace_id, v_owner_name, 'owner_manager', 'security',
    'Concurrent Session Limit', v_target.user_email,
    format('Manually revoked active session for %s (%s).', v_target.user_email, v_target.device_label)
  );

  RETURN jsonb_build_object('success', true, 'revokedId', v_target.id);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_active_session(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.heartbeat_active_session(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.release_active_session(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_concurrent_session_status() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_concurrent_session_config(integer, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.revoke_active_session_by_id(uuid) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.claim_active_session(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.heartbeat_active_session(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_active_session(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_concurrent_session_status() TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_concurrent_session_config(integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_active_session_by_id(uuid) TO authenticated;


-- ============================================================================
-- PART 2: FINISHED GOODS SIZE-SPECIFIC INVENTORY (`inventory_item_sizes`)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.inventory_item_sizes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          uuid NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  inventory_item_id uuid NOT NULL REFERENCES public.inventory_items(id) ON DELETE CASCADE,
  size_code         text NOT NULL CHECK (char_length(trim(size_code)) BETWEEN 1 AND 24),
  qty               integer NOT NULL DEFAULT 0 CHECK (qty >= 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_inventory_item_sizes_item_size UNIQUE (inventory_item_id, size_code)
);

COMMENT ON TABLE public.inventory_item_sizes IS
  'Per-size stock breakdown (XS, S, M, L, XL, XXL, and custom sizes) for Finished Goods inventory items, mirroring order_size_items.';

CREATE INDEX IF NOT EXISTS idx_inventory_item_sizes_owner
  ON public.inventory_item_sizes (owner_id);

CREATE INDEX IF NOT EXISTS idx_inventory_item_sizes_item
  ON public.inventory_item_sizes (inventory_item_id);

ALTER TABLE public.inventory_item_sizes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "inventory_item_sizes_admin_all" ON public.inventory_item_sizes;
CREATE POLICY "inventory_item_sizes_admin_all"
  ON public.inventory_item_sizes
  FOR ALL
  TO authenticated
  USING (public.is_authorized_store_admin())
  WITH CHECK (public.is_authorized_store_admin());

DROP TRIGGER IF EXISTS trg_inventory_item_sizes_updated_at ON public.inventory_item_sizes;
CREATE TRIGGER trg_inventory_item_sizes_updated_at
  BEFORE UPDATE ON public.inventory_item_sizes
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'inventory_item_sizes'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.inventory_item_sizes;
  END IF;
END $$;

-- Idempotency protection on inventory_movements to prevent duplicate restocks
ALTER TABLE public.inventory_movements
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_movements_owner_idempotency
  ON public.inventory_movements (owner_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Backfill single-size Stock Apparel items safely (multi-size legacy items stay clean until owner restocks by size)
INSERT INTO public.inventory_item_sizes (owner_id, inventory_item_id, size_code, qty)
SELECT i.owner_id, i.id, upper(trim(i.size_options[1])), GREATEST(0, i.qty)
  FROM public.inventory_items i
 WHERE i.category = 'Stock Apparel'
   AND array_length(i.size_options, 1) = 1
ON CONFLICT (inventory_item_id, size_code) DO NOTHING;

-- Atomic size-specific restock / stock-set RPC
CREATE OR REPLACE FUNCTION public.restock_inventory_item_by_size(
  p_inventory_item_id   uuid,
  p_size_quantities     jsonb,
  p_mode                text DEFAULT 'add',
  p_unit_price          numeric DEFAULT NULL,
  p_low_stock_threshold integer DEFAULT NULL,
  p_reason              text DEFAULT '',
  p_idempotency_key     text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id       uuid := auth.uid();
  v_owner_id       uuid;
  v_owner_name     text;
  v_ph_today       date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_item           public.inventory_items%ROWTYPE;
  v_mode           text := lower(COALESCE(NULLIF(trim(p_mode), ''), 'add'));
  v_clean_idem     text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_kv             record;
  v_size_code      text;
  v_size_qty       integer;
  v_delta_sum      integer := 0;
  v_new_total      integer := 0;
  v_delta_parts    text[] := '{}'::text[];
  v_active_sizes   text[] := '{}'::text[];
  v_new_size_info  text;
  v_new_status     text;
  v_new_price      numeric(12,2);
  v_new_threshold  integer;
  v_mov_seq        integer;
  v_mov_code       text;
  v_mov_type       text;
  v_sizes_json     jsonb := '{}'::jsonb;
  v_order_rank     text[] := ARRAY['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', 'XXXXL'];
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF v_mode NOT IN ('add', 'set') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid restock mode (must be add or set).');
  END IF;

  IF p_size_quantities IS NULL OR jsonb_typeof(p_size_quantities) <> 'object' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Size quantities payload must be a valid JSON object.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
    INTO v_owner_name
    FROM public.owner_profiles
   WHERE id = v_actor_id;

  -- Duplicate submission safeguard via idempotency key
  IF v_clean_idem IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.inventory_movements
     WHERE owner_id = v_owner_id AND idempotency_key = v_clean_idem
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Duplicate restock prevented: this restock operation was already processed.');
  END IF;

  SELECT *
    INTO v_item
    FROM public.inventory_items
   WHERE id = p_inventory_item_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Finished goods product not found.');
  END IF;

  -- Validate every size entry independently
  FOR v_kv IN SELECT key, value FROM jsonb_each_text(p_size_quantities) LOOP
    v_size_code := upper(trim(v_kv.key));
    IF v_size_code = '' OR char_length(v_size_code) > 24 THEN
      RETURN jsonb_build_object('success', false, 'error', format('Invalid size label "%s".', v_kv.key));
    END IF;
    IF v_kv.value !~ '^\d+$' THEN
      RETURN jsonb_build_object('success', false, 'error', format('Invalid quantity for size %s: must be a whole number 0 or greater.', v_size_code));
    END IF;
    v_size_qty := v_kv.value::integer;
    IF v_size_qty < 0 OR v_size_qty > 100000 THEN
      RETURN jsonb_build_object('success', false, 'error', format('Quantity for size %s is out of range.', v_size_code));
    END IF;

    IF v_mode = 'add' THEN
      IF v_size_qty > 0 THEN
        v_delta_sum := v_delta_sum + v_size_qty;
        v_delta_parts := array_append(v_delta_parts, format('%s:+%s', v_size_code, v_size_qty));
        INSERT INTO public.inventory_item_sizes (owner_id, inventory_item_id, size_code, qty)
        VALUES (v_owner_id, v_item.id, v_size_code, v_size_qty)
        ON CONFLICT (inventory_item_id, size_code) DO UPDATE
          SET qty = public.inventory_item_sizes.qty + EXCLUDED.qty,
              updated_at = now();
      END IF;
    ELSE
      IF v_size_qty > 0 THEN
        v_delta_parts := array_append(v_delta_parts, format('%s:%s', v_size_code, v_size_qty));
        INSERT INTO public.inventory_item_sizes (owner_id, inventory_item_id, size_code, qty)
        VALUES (v_owner_id, v_item.id, v_size_code, v_size_qty)
        ON CONFLICT (inventory_item_id, size_code) DO UPDATE
          SET qty = EXCLUDED.qty,
              updated_at = now();
      ELSE
        UPDATE public.inventory_item_sizes
           SET qty = 0, updated_at = now()
         WHERE inventory_item_id = v_item.id
           AND size_code = v_size_code;
      END IF;
    END IF;
  END LOOP;

  IF v_mode = 'add' AND v_delta_sum <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Enter at least 1 piece in one or more sizes to restock.');
  END IF;

  -- Recompute authoritative total & size list from inventory_item_sizes
  SELECT COALESCE(SUM(s.qty), 0),
         COALESCE(jsonb_object_agg(s.size_code, s.qty) FILTER (WHERE s.qty > 0), '{}'::jsonb),
         COALESCE(
           array_agg(s.size_code ORDER BY COALESCE(array_position(v_order_rank, s.size_code), 99), s.size_code)
           FILTER (WHERE s.qty > 0),
           '{}'::text[]
         )
    INTO v_new_total, v_sizes_json, v_active_sizes
    FROM public.inventory_item_sizes s
   WHERE s.inventory_item_id = v_item.id;

  -- If adding to a legacy item that had existing unallocated stock prior to size tracking,
  -- preserve total consistency so stock never accidentally drops.
  IF v_mode = 'add' AND v_new_total < (v_item.qty + v_delta_sum) THEN
    v_new_total := v_item.qty + v_delta_sum;
  END IF;

  v_new_price := COALESCE(p_unit_price, v_item.unit_price);
  v_new_threshold := GREATEST(1, COALESCE(p_low_stock_threshold, v_item.low_stock_threshold, 10));
  v_new_size_info := CASE
    WHEN array_length(v_active_sizes, 1) > 0 THEN array_to_string(v_active_sizes, ', ')
    ELSE COALESCE(NULLIF(trim(v_item.size_info), ''), 'Assorted')
  END;
  v_new_status := CASE
    WHEN v_new_total <= 0 THEN 'Out of Stock'
    WHEN v_new_total <= v_new_threshold THEN 'Low Stock'
    ELSE 'In Stock'
  END;

  UPDATE public.inventory_items
     SET qty = v_new_total,
         size_info = v_new_size_info,
         unit_price = v_new_price,
         low_stock_threshold = v_new_threshold,
         status = v_new_status
   WHERE id = v_item.id;

  IF v_new_total <> v_item.qty OR v_mode = 'add' THEN
    SELECT COUNT(*) + 1 INTO v_mov_seq FROM public.inventory_movements WHERE owner_id = v_owner_id;
    v_mov_code := format('MOV-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_mov_seq::text, 4, '0'));
    WHILE EXISTS (SELECT 1 FROM public.inventory_movements WHERE owner_id = v_owner_id AND movement_code = v_mov_code) LOOP
      v_mov_seq := v_mov_seq + 1;
      v_mov_code := format('MOV-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_mov_seq::text, 4, '0'));
    END LOOP;

    v_mov_type := CASE
      WHEN v_mode = 'add' THEN 'Restock'
      WHEN v_item.qty = 0 AND v_new_total > 0 THEN 'Initial Stock'
      ELSE 'Manual Adjustment'
    END;

    INSERT INTO public.inventory_movements (
      owner_id, inventory_item_id, movement_code, item_name, movement_type,
      qty_change, previous_qty, new_qty, reference_code, reason, actor_name, idempotency_key
    ) VALUES (
      v_owner_id, v_item.id, v_mov_code, v_item.item_name, v_mov_type,
      (v_new_total - v_item.qty), v_item.qty, v_new_total, v_item.sku_code,
      trim(COALESCE(NULLIF(trim(p_reason), ''), CASE WHEN v_mode = 'add' THEN 'Restocked by size' ELSE 'Updated size stock breakdown' END)
        || CASE WHEN array_length(v_delta_parts, 1) > 0 THEN ' (' || array_to_string(v_delta_parts, ', ') || ')' ELSE '' END),
      v_owner_name, v_clean_idem
    );
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module, record_affected,
    previous_value, updated_value, action
  ) VALUES (
    v_owner_id, v_owner_name, 'owner_manager', 'inventory',
    'Finished Goods Inventory', v_item.item_name,
    format('Qty: %s', v_item.qty),
    format('Qty: %s (%s)', v_new_total, COALESCE(NULLIF(array_to_string(v_delta_parts, ', '), ''), v_new_size_info)),
    format('%s %s by size: %s → %s pcs (%s).',
      CASE WHEN v_mode = 'add' THEN 'Restocked' ELSE 'Updated stock for' END,
      v_item.item_name, v_item.qty, v_new_total,
      COALESCE(NULLIF(array_to_string(v_delta_parts, ', '), ''), 'no size delta'))
  );

  RETURN jsonb_build_object(
    'success', true,
    'itemId', v_item.id,
    'previousQty', v_item.qty,
    'newQty', v_new_total,
    'delta', (v_new_total - v_item.qty),
    'sizeInfo', v_new_size_info,
    'sizeBreakdown', v_sizes_json,
    'status', v_new_status,
    'movementCode', v_mov_code
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restock_inventory_item_by_size(uuid, jsonb, text, numeric, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restock_inventory_item_by_size(uuid, jsonb, text, numeric, integer, text, text) TO authenticated;

-- Extend walk-in stock sale RPC with optional p_size_code (backward-compatible default NULL)
DROP FUNCTION IF EXISTS public.record_walk_in_stock_sale(uuid, text, integer, text, text, text);
CREATE OR REPLACE FUNCTION public.record_walk_in_stock_sale(
  p_inventory_item_id       uuid,
  p_client_name             text,
  p_qty                     integer,
  p_payment_method          text DEFAULT 'Cash',
  p_reference_number        text DEFAULT NULL,
  p_payment_proof_image_url text DEFAULT NULL,
  p_size_code               text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_owner_id     uuid;
  v_owner_name   text;
  v_ph_today     date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_item         public.inventory_items%ROWTYPE;
  v_size_row     public.inventory_item_sizes%ROWTYPE;
  v_clean_size   text := upper(NULLIF(trim(COALESCE(p_size_code, '')), ''));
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
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Quantity sold must be at least 1.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
    INTO v_owner_name
    FROM public.owner_profiles
   WHERE id = v_actor_id;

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

  -- If a specific size was selected and tracked in inventory_item_sizes, validate & deduct atomically
  IF v_clean_size IS NOT NULL THEN
    SELECT * INTO v_size_row
      FROM public.inventory_item_sizes
     WHERE inventory_item_id = v_item.id AND size_code = v_clean_size
     FOR UPDATE;
    IF FOUND THEN
      IF v_size_row.qty < p_qty THEN
        RETURN jsonb_build_object('success', false, 'error', format('Insufficient stock for %s size %s: only %s pcs available.', v_item.item_name, v_clean_size, v_size_row.qty));
      END IF;
      UPDATE public.inventory_item_sizes
         SET qty = qty - p_qty, updated_at = now()
       WHERE id = v_size_row.id;
    END IF;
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
  v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  WHILE EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND log_no = v_log_no) LOOP
    v_next_txn := v_next_txn + 1;
    v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  END LOOP;
  v_or_number := format('INV-STOCK-%s', lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, inventory_item_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, payment_proof_image_url, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, v_item.id, v_log_no, v_or_number, 'STOCK',
    v_ph_today, COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'),
    format('%s (%s)', v_item.item_name, COALESCE(v_clean_size, NULLIF(v_item.size_info, ''), 'Assorted')),
    p_qty, COALESCE(v_item.unit_price, 0),
    'Walk-In Stock Sale', v_clean_method, 'finished_goods', true, now(),
    v_norm_ref, NULLIF(trim(COALESCE(p_payment_proof_image_url, '')), ''),
    v_total_amount, 0, format('Finished Goods Sale via %s (%s pcs%s)', v_clean_method, p_qty, CASE WHEN v_clean_size IS NOT NULL THEN ', Size ' || v_clean_size ELSE '' END)
  )
  RETURNING id INTO v_entry_id;

  SELECT COUNT(*) + 1 INTO v_mov_seq FROM public.inventory_movements WHERE owner_id = v_owner_id;
  v_mov_code := format('MOV-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_mov_seq::text, 4, '0'));
  WHILE EXISTS (SELECT 1 FROM public.inventory_movements WHERE owner_id = v_owner_id AND movement_code = v_mov_code) LOOP
    v_mov_seq := v_mov_seq + 1;
    v_mov_code := format('MOV-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_mov_seq::text, 4, '0'));
  END LOOP;

  INSERT INTO public.inventory_movements (
    owner_id, inventory_item_id, movement_code, item_name, movement_type,
    qty_change, previous_qty, new_qty, reference_code, reason, actor_name
  ) VALUES (
    v_owner_id, v_item.id, v_mov_code, v_item.item_name, 'Walk-In Sale',
    -p_qty, v_item.qty, v_new_qty, v_log_no,
    format('Finished goods sale to %s (%s%s)', COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'), v_clean_method, CASE WHEN v_clean_size IS NOT NULL THEN ', Size ' || v_clean_size ELSE '' END),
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
$$;

REVOKE ALL ON FUNCTION public.record_walk_in_stock_sale(uuid, text, integer, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_walk_in_stock_sale(uuid, text, integer, text, text, text, text) TO authenticated;


-- ============================================================================
-- PART 3: PAYMENT CONFIRMATION HARDENING
-- ============================================================================

-- Remove obsolete pre-overhaul constraint that blocked 'Partial Payment' inserts
ALTER TABLE public.sales_transactions
  DROP CONSTRAINT IF EXISTS sales_logbook_payment_type_check;

-- Upgrade approve_payment_proof with crystal-clear duplicate reference diagnostics
CREATE OR REPLACE FUNCTION public.approve_payment_proof(p_submission_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id       uuid := auth.uid();
  v_owner_id       uuid;
  v_owner_name     text;
  v_ph_today       date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_sub            public.payment_proof_submissions%ROWTYPE;
  v_order          public.custom_orders%ROWTYPE;
  v_has_order      boolean := false;
  v_existing_log   record;
  v_prev_paid      numeric(12,2) := 0;
  v_remaining      numeric(12,2) := 0;
  v_new_paid       numeric(12,2) := 0;
  v_balance        numeric(12,2) := 0;
  v_qty            integer := 1;
  v_unit_price     numeric(12,2) := 0;
  v_particulars    text;
  v_pay_type       text := 'Full Payment';
  v_pay_status     text := 'Fully Paid';
  v_next_txn       integer;
  v_log_no         text;
  v_or_number      text;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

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

  IF v_sub.status = 'Rejected' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment proof was already rejected. Ask the buyer to submit a new proof via their payment link.');
  END IF;

  SELECT id, log_no, order_reference, amount_paid, payment_type
    INTO v_existing_log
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

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'DUPLICATE_REFERENCE',
      'conflictingLogNo', v_existing_log.log_no,
      'error', format(
        'Duplicate payment reference "%s" was already verified on %s (%s, ₱%s %s). Reject this proof if the buyer reused an old reference number and ask them to upload the new payment reference.',
        COALESCE(v_sub.reference_number, '—'),
        v_existing_log.log_no,
        v_existing_log.order_reference,
        to_char(v_existing_log.amount_paid, 'FM999999990.00'),
        v_existing_log.payment_type
      )
    );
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
           SET status = 'Verified'
         WHERE order_id = v_order.id
           AND owner_id = v_owner_id
           AND id <> v_sub.verification_link_id
           AND status = 'Active';
      ELSE
        UPDATE public.payment_verification_links
           SET expected_amount = v_balance
         WHERE order_id = v_order.id
           AND owner_id = v_owner_id
           AND status = 'Active';
      END IF;
    END IF;
  END IF;

  UPDATE public.payment_proof_submissions
     SET status = 'Approved',
         rejection_reason = NULL,
         verified_by_id = v_actor_id,
         verified_by_name = v_owner_name,
         verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  UPDATE public.payment_verification_links
     SET status = 'Verified'
   WHERE id = v_sub.verification_link_id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  WHILE EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND log_no = v_log_no) LOOP
    v_next_txn := v_next_txn + 1;
    v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  END LOOP;
  v_or_number := format('INV-%s-%s', v_sub.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, order_id, payment_proof_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, payment_proof_image_url, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, CASE WHEN v_has_order THEN v_order.id ELSE NULL END, v_sub.id,
    v_log_no, v_or_number, '#' || v_sub.order_code, COALESCE(v_sub.payment_date, v_ph_today),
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
    format('Verified %s payment (₱%s) for Order #%s. Status: %s / VERIFIED.', v_sub.payment_method, to_char(v_sub.amount, 'FM999999990.00'), v_sub.order_code, CASE WHEN v_balance <= 0 THEN 'PAID' ELSE 'PARTIALLY PAID' END),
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
    format('Paid: ₱%s | Bal: ₱%s (%s / VERIFIED)', to_char(v_new_paid, 'FM999999990.00'), to_char(v_balance, 'FM999999990.00'), v_pay_status),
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
    'linkStatus', 'Verified',
    'logNo', v_log_no,
    'orNumber', v_or_number
  );
END;
$$;

-- Also block already-recorded sales_transactions reference numbers at buyer upload time
CREATE OR REPLACE FUNCTION public.submit_tokenized_payment_proof(
  p_token                 text,
  p_reference_number      text,
  p_proof_image_url       text,
  p_proof_file_name       text,
  p_proof_mime_type       text,
  p_proof_file_size_bytes integer,
  p_buyer_notes           text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_token text := trim(COALESCE(p_token, ''));
  v_ph_today    date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_norm_ref    text;
  v_link        public.payment_verification_links%ROWTYPE;
  v_active_sub  public.payment_proof_submissions%ROWTYPE;
  v_dup_sub     public.payment_proof_submissions%ROWTYPE;
  v_dup_txn     text;
  v_next_seq    integer;
  v_sub_code    text;
  v_inserted    public.payment_proof_submissions%ROWTYPE;
BEGIN
  SELECT *
    INTO v_link
    FROM public.payment_verification_links
   WHERE token = v_clean_token
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment verification link. Please request a valid link from JM Maker.');
  END IF;

  IF v_link.status = 'Revoked' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment verification link has been revoked by JM Maker and can no longer be used.');
  END IF;

  IF v_link.status = 'Verified' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment has already been verified and marked PAID by JM Maker.');
  END IF;

  IF v_link.status = 'Expired' OR now() > v_link.expires_at THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment verification link has expired. Please contact JM Maker for a new link.');
  END IF;

  SELECT *
    INTO v_active_sub
    FROM public.payment_proof_submissions
   WHERE verification_link_id = v_link.id
     AND status <> 'Rejected'
   LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', CASE
        WHEN v_active_sub.status = 'Approved'
          THEN 'This payment has already been verified and approved by JM Maker.'
        ELSE 'A payment proof for this link has already been submitted and is pending owner verification.'
      END
    );
  END IF;

  IF p_proof_mime_type NOT IN ('image/jpeg', 'image/png', 'image/webp') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid file type. Only JPG, JPEG, PNG, and WEBP screenshots are allowed.');
  END IF;

  IF p_proof_file_size_bytes IS NULL OR p_proof_file_size_bytes <= 0 OR p_proof_file_size_bytes > 5242880 THEN
    RETURN jsonb_build_object('success', false, 'error', 'File size must be between 1 byte and 5 MB.');
  END IF;

  IF trim(COALESCE(p_proof_image_url, '')) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please upload your payment receipt or transaction screenshot.');
  END IF;

  v_norm_ref := upper(regexp_replace(
    regexp_replace(trim(COALESCE(p_reference_number, '')), '\s+', '-', 'g'),
    '[^A-Za-z0-9\-_]', '', 'g'
  ));

  IF char_length(v_norm_ref) < 4 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please enter a valid transaction reference number (at least 4 characters).');
  END IF;

  SELECT *
    INTO v_dup_sub
    FROM public.payment_proof_submissions
   WHERE owner_id = v_link.owner_id
     AND status <> 'Rejected'
     AND upper(reference_number) = v_norm_ref
   LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Transaction reference number "%s" has already been submitted (%s). Please enter the unique reference number of your new payment.', v_norm_ref, v_dup_sub.status)
    );
  END IF;

  SELECT log_no INTO v_dup_txn
    FROM public.sales_transactions
   WHERE owner_id = v_link.owner_id
     AND reference_number IS NOT NULL
     AND trim(reference_number) <> ''
     AND upper(trim(reference_number)) = v_norm_ref
   LIMIT 1;

  IF v_dup_txn IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Transaction reference number "%s" was already verified on an earlier payment (%s). Please enter the reference number from your new payment receipt.', v_norm_ref, v_dup_txn)
    );
  END IF;

  SELECT COUNT(*) + 1
    INTO v_next_seq
    FROM public.payment_proof_submissions
   WHERE owner_id = v_link.owner_id;

  v_sub_code := format('PAY-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  WHILE EXISTS (
    SELECT 1 FROM public.payment_proof_submissions
     WHERE owner_id = v_link.owner_id AND submission_code = v_sub_code
  ) LOOP
    v_next_seq := v_next_seq + 1;
    v_sub_code := format('PAY-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  END LOOP;

  INSERT INTO public.payment_proof_submissions (
    owner_id, verification_link_id, order_id, submission_code,
    order_code, order_label, buyer_name, buyer_email, payment_method,
    reference_number, amount, payment_date, proof_image_url,
    proof_file_name, proof_mime_type, proof_file_size_bytes, buyer_notes, status
  ) VALUES (
    v_link.owner_id, v_link.id, v_link.order_id, v_sub_code,
    v_link.order_code, v_link.order_label, v_link.buyer_name, '', 'GCash',
    v_norm_ref, v_link.expected_amount, v_ph_today, p_proof_image_url,
    trim(p_proof_file_name), p_proof_mime_type, p_proof_file_size_bytes,
    trim(COALESCE(p_buyer_notes, '')), 'Pending Verification'
  )
  RETURNING * INTO v_inserted;

  UPDATE public.payment_verification_links
     SET status = 'Submitted'
   WHERE id = v_link.id;

  INSERT INTO public.notifications (
    owner_id, linked_order_id, linked_payment_proof_id,
    title, message, category, severity, target_page
  ) VALUES (
    v_link.owner_id, v_link.order_id, v_inserted.id,
    format('New Payment Proof Submitted — %s', v_sub_code),
    format('%s uploaded a payment screenshot (Ref: %s) for %s.', v_link.buyer_name, v_norm_ref, v_link.order_label),
    'Orders & Payments', 'urgent', 'payment-proofs'
  );

  INSERT INTO public.audit_logs (owner_id, related_order_id, module, action)
  VALUES (
    v_link.owner_id, v_link.order_id, 'Payment Proofs',
    format('Received payment proof %s via link for %s (Ref: %s).', v_sub_code, v_link.order_label, v_norm_ref)
  );

  RETURN jsonb_build_object(
    'success', true,
    'data', jsonb_build_object(
      'id', v_inserted.id,
      'submissionCode', v_inserted.submission_code,
      'linkToken', v_link.token,
      'orderId', v_inserted.order_code,
      'orderLabel', v_inserted.order_label,
      'buyerName', v_inserted.buyer_name,
      'buyerEmail', v_inserted.buyer_email,
      'paymentMethod', v_inserted.payment_method,
      'referenceNumber', v_inserted.reference_number,
      'amount', v_inserted.amount,
      'paymentDate', v_inserted.payment_date,
      'proofImageDataUrl', v_inserted.proof_image_url,
      'proofFileName', v_inserted.proof_file_name,
      'proofMimeType', v_inserted.proof_mime_type,
      'proofFileSizeBytes', v_inserted.proof_file_size_bytes,
      'buyerNotes', v_inserted.buyer_notes,
      'status', v_inserted.status,
      'submittedAt', to_char(v_inserted.submitted_at, 'Mon DD, YYYY HH12:MI AM')
    )
  );
END;
$$;


-- ============================================================================
-- PART 4: APPROVED SAFE DATABASE CLEANUP (EXPLICITLY APPROVED BY OWNER)
-- ============================================================================

-- 4a. Drop 6 obsolete auth_handoff_requests SECURITY DEFINER RPCs
DROP FUNCTION IF EXISTS public.create_auth_handoff_request(text, text, text);
DROP FUNCTION IF EXISTS public.poll_auth_handoff_status(uuid, text);
DROP FUNCTION IF EXISTS public.claim_auth_handoff_on_origin(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.approve_auth_handoff_from_device(uuid);
DROP FUNCTION IF EXISTS public.complete_same_device_handoff(uuid, text);
DROP FUNCTION IF EXISTS public.cancel_auth_handoff_request(uuid, text);

-- 4b. Drop obsolete 0-row auth_handoff_requests table
DROP TABLE IF EXISTS public.auth_handoff_requests;

-- 4c. Remove obsolete 0-row staff_tasks from Realtime, detach NULL FK on audit_logs, and drop staff_tasks
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'staff_tasks'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.staff_tasks;
  END IF;
END $$;

ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_related_task_id_fkey;

ALTER TABLE public.audit_logs
  DROP COLUMN IF EXISTS related_task_id;

DROP VIEW IF EXISTS public.v_staff_performance_summary;
DROP TABLE IF EXISTS public.staff_tasks;

-- 4d. Remove duplicate index on customers (identical to idx_customers_owner_name)
DROP INDEX IF EXISTS public.idx_customers_owner_lower_name;

-- 4e. Repair reset_owner_store_data() to use shared workspace owner & current table names
CREATE OR REPLACE FUNCTION public.reset_owner_store_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid := auth.uid();
  v_owner_id uuid;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Owner sign-in required.';
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  PERFORM set_config('jm.allow_store_reset', 'on', true);

  DELETE FROM public.notifications               WHERE owner_id = v_owner_id;
  DELETE FROM public.audit_logs                  WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_movements         WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_item_sizes        WHERE owner_id = v_owner_id;
  DELETE FROM public.sales_transactions          WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_proof_submissions   WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_verification_links  WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_items             WHERE owner_id = v_owner_id;
  DELETE FROM public.custom_orders               WHERE owner_id = v_owner_id;
  DELETE FROM public.customers                   WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_salary_payments       WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_salary_records        WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_overtime_records      WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_attendance_records    WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_members               WHERE owner_id = v_owner_id;

  UPDATE public.owner_profiles
     SET last_backup_at = NULL
   WHERE id = v_owner_id;
END;
$$;
