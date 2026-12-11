-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 020:
-- FIX `claim_active_session` PL/pgSQL `FOUND` SHADOWING BUG
-- (`SELECT count(*)` sets `FOUND := true`, so use explicit `v_existing.id IS NOT NULL`)
-- ============================================================================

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
  v_has_existing    boolean := false;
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

  v_has_existing := FOUND AND v_existing.id IS NOT NULL;

  IF v_has_existing AND v_existing.revoked_at IS NULL AND v_existing.auth_user_id = v_actor_id THEN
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
  IF v_has_existing THEN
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
