-- Remove audit rows linked to the owner's records before those records are
-- deleted, including legacy rows whose owner_id differs from the workspace.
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

  DELETE FROM public.notifications
   WHERE owner_id = v_owner_id;
  DELETE FROM public.audit_logs AS audit
   WHERE audit.owner_id = v_owner_id
      OR audit.related_order_id IN (
        SELECT id FROM public.custom_orders WHERE owner_id = v_owner_id
      )
      OR audit.staff_member_id IN (
        SELECT id FROM public.staff_members WHERE owner_id = v_owner_id
      );
  DELETE FROM public.inventory_movements
   WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_item_sizes
   WHERE owner_id = v_owner_id;
  DELETE FROM public.sales_transactions
   WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_proof_submissions
   WHERE owner_id = v_owner_id;
  DELETE FROM public.payment_verification_links
   WHERE owner_id = v_owner_id;
  DELETE FROM public.inventory_items
   WHERE owner_id = v_owner_id;
  DELETE FROM public.custom_orders
   WHERE owner_id = v_owner_id;
  DELETE FROM public.customers
   WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_salary_payments
   WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_salary_records
   WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_overtime_records
   WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_attendance_records
   WHERE owner_id = v_owner_id;
  DELETE FROM public.staff_members
   WHERE owner_id = v_owner_id;

  UPDATE public.owner_profiles
     SET last_backup_at = NULL
   WHERE id = v_owner_id;
END;
$$;
