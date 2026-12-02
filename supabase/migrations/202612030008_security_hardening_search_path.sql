-- ============================================================================
-- MIGRATION 008: SUPABASE SECURITY ADVISOR HARDENING
-- Fixes mutable search_path on legacy trigger functions and revokes
-- unnecessary public RPC EXECUTE privilege on the auth user trigger.
-- ============================================================================

ALTER FUNCTION public.set_updated_at() SET search_path = public;
ALTER FUNCTION public.handle_new_custom_order_checklist() SET search_path = public;
ALTER FUNCTION public.prevent_audit_log_mutation() SET search_path = public;

REVOKE EXECUTE ON FUNCTION public.handle_new_owner_user() FROM PUBLIC, anon, authenticated;
