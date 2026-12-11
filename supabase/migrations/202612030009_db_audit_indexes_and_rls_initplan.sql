-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 009: DATABASE AUDIT PERFORMANCE OPTIMIZATION
-- Non-destructive DDL (preserves 100% of existing business records):
--   1. Adds 9 missing covering indexes on foreign key columns flagged by
--      Supabase Performance Advisor (`unindexed_foreign_keys`).
--   2. Optimizes all 52 legacy Row Level Security (RLS) policies to evaluate
--      `(SELECT auth.uid())` once per query instead of per row, eliminating
--      all `auth_rls_initplan` Advisor warnings across all 17 tables.
-- ============================================================================

-- ============================================================================
-- 1. COVERING FOREIGN KEY INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_audit_logs_related_order_id
  ON public.audit_logs (related_order_id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_related_task_id
  ON public.audit_logs (related_task_id);

CREATE INDEX IF NOT EXISTS idx_inventory_movements_related_order_id
  ON public.inventory_movements (related_order_id);

CREATE INDEX IF NOT EXISTS idx_notifications_linked_inventory_item_id
  ON public.notifications (linked_inventory_item_id);

CREATE INDEX IF NOT EXISTS idx_notifications_linked_order_id
  ON public.notifications (linked_order_id);

CREATE INDEX IF NOT EXISTS idx_notifications_linked_payment_proof_id
  ON public.notifications (linked_payment_proof_id);

CREATE INDEX IF NOT EXISTS idx_payment_proof_submissions_verified_by_id
  ON public.payment_proof_submissions (verified_by_id);

CREATE INDEX IF NOT EXISTS idx_staff_tasks_linked_inventory_item_id
  ON public.staff_tasks (linked_inventory_item_id);

CREATE INDEX IF NOT EXISTS idx_staff_tasks_staff_member_id
  ON public.staff_tasks (staff_member_id);

-- ============================================================================
-- 2. RLS INITPLAN OPTIMIZATION ((SELECT auth.uid()) EVALUATED ONCE PER QUERY)
-- ============================================================================

-- owner_profiles
ALTER POLICY "owner_profiles_select_own" ON public.owner_profiles
  USING (id = (SELECT auth.uid()));
ALTER POLICY "owner_profiles_insert_own" ON public.owner_profiles
  WITH CHECK (id = (SELECT auth.uid()));
ALTER POLICY "owner_profiles_update_own" ON public.owner_profiles
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));
ALTER POLICY "owner_profiles_delete_own" ON public.owner_profiles
  USING (id = (SELECT auth.uid()));

-- custom_orders
ALTER POLICY "custom_orders_select_own" ON public.custom_orders
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "custom_orders_insert_own" ON public.custom_orders
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "custom_orders_update_own" ON public.custom_orders
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "custom_orders_delete_own" ON public.custom_orders
  USING (owner_id = (SELECT auth.uid()));

-- customers
ALTER POLICY "customers_select_own" ON public.customers
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "customers_insert_own" ON public.customers
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "customers_update_own" ON public.customers
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "customers_delete_own" ON public.customers
  USING (owner_id = (SELECT auth.uid()));

-- order_size_items
ALTER POLICY "order_size_items_select_own" ON public.order_size_items
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "order_size_items_insert_own" ON public.order_size_items
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
      WHERE o.id = order_size_items.order_id AND o.owner_id = (SELECT auth.uid())
    )
  );
ALTER POLICY "order_size_items_update_own" ON public.order_size_items
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
      WHERE o.id = order_size_items.order_id AND o.owner_id = (SELECT auth.uid())
    )
  );
ALTER POLICY "order_size_items_delete_own" ON public.order_size_items
  USING (owner_id = (SELECT auth.uid()));

-- order_fulfillment_checklists
ALTER POLICY "order_checklists_select_own" ON public.order_fulfillment_checklists
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "order_checklists_insert_own" ON public.order_fulfillment_checklists
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
      WHERE o.id = order_fulfillment_checklists.order_id AND o.owner_id = (SELECT auth.uid())
    )
  );
ALTER POLICY "order_checklists_update_own" ON public.order_fulfillment_checklists
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
      WHERE o.id = order_fulfillment_checklists.order_id AND o.owner_id = (SELECT auth.uid())
    )
  );
ALTER POLICY "order_checklists_delete_own" ON public.order_fulfillment_checklists
  USING (owner_id = (SELECT auth.uid()));

-- inventory_items
ALTER POLICY "inventory_items_select_own" ON public.inventory_items
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "inventory_items_insert_own" ON public.inventory_items
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND (
      linked_order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
        WHERE o.id = inventory_items.linked_order_id AND o.owner_id = (SELECT auth.uid())
      )
    )
  );
ALTER POLICY "inventory_items_update_own" ON public.inventory_items
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND (
      linked_order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
        WHERE o.id = inventory_items.linked_order_id AND o.owner_id = (SELECT auth.uid())
      )
    )
  );
ALTER POLICY "inventory_items_delete_own" ON public.inventory_items
  USING (owner_id = (SELECT auth.uid()));

-- inventory_movements
ALTER POLICY "inventory_movements_select_own" ON public.inventory_movements
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "inventory_movements_insert_own" ON public.inventory_movements
  WITH CHECK (owner_id = (SELECT auth.uid()));

-- payment_verification_links
ALTER POLICY "payment_links_select_own" ON public.payment_verification_links
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "payment_links_insert_own" ON public.payment_verification_links
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND (
      order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
        WHERE o.id = payment_verification_links.order_id AND o.owner_id = (SELECT auth.uid())
      )
    )
  );
ALTER POLICY "payment_links_update_own" ON public.payment_verification_links
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND (
      order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
        WHERE o.id = payment_verification_links.order_id AND o.owner_id = (SELECT auth.uid())
      )
    )
  );
ALTER POLICY "payment_links_delete_own" ON public.payment_verification_links
  USING (owner_id = (SELECT auth.uid()));

-- payment_proof_submissions
ALTER POLICY "payment_proofs_select_own" ON public.payment_proof_submissions
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "payment_proofs_insert_own" ON public.payment_proof_submissions
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.payment_verification_links l
      WHERE l.id = payment_proof_submissions.verification_link_id AND l.owner_id = (SELECT auth.uid())
    )
  );
ALTER POLICY "payment_proofs_update_own" ON public.payment_proof_submissions
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "payment_proofs_delete_own" ON public.payment_proof_submissions
  USING (owner_id = (SELECT auth.uid()));

-- sales_logbook
ALTER POLICY "sales_logbook_select_own" ON public.sales_logbook
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "sales_logbook_insert_own" ON public.sales_logbook
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND (
      order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
        WHERE o.id = sales_logbook.order_id AND o.owner_id = (SELECT auth.uid())
      )
    )
    AND (
      inventory_item_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.inventory_items i
        WHERE i.id = sales_logbook.inventory_item_id AND i.owner_id = (SELECT auth.uid())
      )
    )
  );
ALTER POLICY "sales_logbook_update_own" ON public.sales_logbook
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "sales_logbook_delete_own" ON public.sales_logbook
  USING (owner_id = (SELECT auth.uid()));

-- notifications
ALTER POLICY "notifications_select_own" ON public.notifications
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "notifications_insert_own" ON public.notifications
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "notifications_update_own" ON public.notifications
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "notifications_delete_own" ON public.notifications
  USING (owner_id = (SELECT auth.uid()));

-- audit_logs
ALTER POLICY "audit_logs_select_own" ON public.audit_logs
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "audit_logs_insert_own" ON public.audit_logs
  WITH CHECK (owner_id = (SELECT auth.uid()));

-- staff_members
ALTER POLICY "staff_members_select_own" ON public.staff_members
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "staff_members_insert_own" ON public.staff_members
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "staff_members_update_own" ON public.staff_members
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
ALTER POLICY "staff_members_delete_own" ON public.staff_members
  USING (owner_id = (SELECT auth.uid()));

-- staff_tasks
ALTER POLICY "staff_tasks_select_own" ON public.staff_tasks
  USING (owner_id = (SELECT auth.uid()));
ALTER POLICY "staff_tasks_insert_own" ON public.staff_tasks
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_members s
      WHERE s.id = staff_tasks.staff_member_id AND s.owner_id = (SELECT auth.uid())
    )
    AND (
      linked_order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
        WHERE o.id = staff_tasks.linked_order_id AND o.owner_id = (SELECT auth.uid())
      )
    )
    AND (
      linked_inventory_item_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.inventory_items i
        WHERE i.id = staff_tasks.linked_inventory_item_id AND i.owner_id = (SELECT auth.uid())
      )
    )
  );
ALTER POLICY "staff_tasks_update_own" ON public.staff_tasks
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.staff_members s
      WHERE s.id = staff_tasks.staff_member_id AND s.owner_id = (SELECT auth.uid())
    )
  );
ALTER POLICY "staff_tasks_delete_own" ON public.staff_tasks
  USING (owner_id = (SELECT auth.uid()));
