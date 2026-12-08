-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 015
-- 1. Shared Store Workspace Synchronization across all authorized admin accounts
--    - Helper functions: is_authorized_store_admin(), get_store_workspace_owner_id()
--    - Safe, collision-free consolidation of existing store records onto the
--      canonical shared store workspace (zero data loss, zero hardcoded UUIDs)
--    - In-place ALTER POLICY updates across all 16 shared operational tables
--      (personal owner_profiles & owner_verification_methods stay per-user)
--    - Update all transactional RPCs to authorize via is_authorized_store_admin(),
--      operate on get_store_workspace_owner_id(), use Asia/Manila dates, and
--      guard sequence codes against collisions
--    - Enable Supabase Realtime across all shared operational tables
-- 2. Progressive OTP Expiration & 5-Request / 10-Minute Cooldown Enforcement
--    - Max 5 OTP requests -> 10-minute (600s) server-side cooldown, auto-reset after cooldown
--    - Progressive server-enforced expiration: 1st = 3 min, 2nd = 5 min, 3rd+ = 8 min
--    - Cannot be bypassed via page refreshes or multiple browser sessions
-- ============================================================================

-- ============================================================================
-- 1. SHARED STORE WORKSPACE AUTHORIZATION HELPERS
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_authorized_store_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM public.owner_profiles op
       WHERE op.id = auth.uid()
    );
$$;

CREATE OR REPLACE FUNCTION public.get_store_workspace_owner_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT op.id
    FROM public.owner_profiles op
   ORDER BY (lower(op.email) = 'jmmakersportswear16@gmail.com') DESC,
            op.created_at ASC
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.is_authorized_store_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_store_workspace_owner_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_authorized_store_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_store_workspace_owner_id() TO authenticated;

-- ============================================================================
-- 2. COLLISION-FREE CONSOLIDATION OF EXISTING RECORDS ONTO SHARED WORKSPACE
--    Preserves 100% of existing customers, staff, orders, payments, sales,
--    attendance, overtime, payroll, inventory, and notifications.
-- ============================================================================

DO $$
DECLARE
  v_target         uuid;
  r_cust           record;
  r_staff          record;
  r_ord            record;
  r_inv            record;
  r_mov            record;
  r_proof          record;
  r_txn            record;
  r_sal            record;
  r_ot             record;
  r_spay           record;
  r_task           record;
  v_seq            integer;
  v_new_code       text;
  v_new_ref        text;
  v_year           text;
  v_clean_email    text;
BEGIN
  v_target := public.get_store_workspace_owner_id();
  IF v_target IS NULL THEN
    RETURN;
  END IF;

  -- 2a. Consolidate customers
  FOR r_cust IN
    SELECT id, customer_code
      FROM public.customers
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_cust.customer_code;
    IF EXISTS (
      SELECT 1 FROM public.customers
       WHERE owner_id = v_target AND customer_code = v_new_code
    ) THEN
      SELECT COALESCE(MAX((regexp_replace(customer_code, '\D', '', 'g'))::integer), 0) + 1
        INTO v_seq
        FROM public.customers
       WHERE customer_code ~ '\d';
      v_new_code := 'CUST-' || lpad(v_seq::text, 3, '0');
      WHILE EXISTS (
        SELECT 1 FROM public.customers WHERE customer_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := 'CUST-' || lpad(v_seq::text, 3, '0');
      END LOOP;
    END IF;

    UPDATE public.customers
       SET customer_code = v_new_code,
           owner_id = v_target
     WHERE id = r_cust.id;
  END LOOP;

  -- 2b. Consolidate staff_members
  FOR r_staff IN
    SELECT id, staff_code, email
      FROM public.staff_members
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_staff.staff_code;
    IF EXISTS (
      SELECT 1 FROM public.staff_members
       WHERE owner_id = v_target AND staff_code = v_new_code
    ) THEN
      SELECT COALESCE(MAX((regexp_replace(staff_code, '\D', '', 'g'))::integer), 0) + 1
        INTO v_seq
        FROM public.staff_members
       WHERE staff_code ~ '\d';
      v_new_code := 'STF-' || lpad(v_seq::text, 3, '0');
      WHILE EXISTS (
        SELECT 1 FROM public.staff_members WHERE staff_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := 'STF-' || lpad(v_seq::text, 3, '0');
      END LOOP;
    END IF;

    v_clean_email := r_staff.email;
    IF v_clean_email IS NOT NULL AND trim(v_clean_email) <> '' AND EXISTS (
      SELECT 1 FROM public.staff_members
       WHERE owner_id = v_target
         AND lower(email) = lower(v_clean_email)
    ) THEN
      v_clean_email := NULL;
    END IF;

    UPDATE public.staff_members
       SET staff_code = v_new_code,
           email = v_clean_email,
           owner_id = v_target
     WHERE id = r_staff.id;
  END LOOP;

  -- 2c. Consolidate custom_orders (and propagate renumbered order_code to linked rows)
  FOR r_ord IN
    SELECT id, order_code
      FROM public.custom_orders
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_ord.order_code;
    IF EXISTS (
      SELECT 1 FROM public.custom_orders
       WHERE owner_id = v_target AND order_code = v_new_code
    ) THEN
      SELECT GREATEST(
               1001,
               COALESCE(MAX((regexp_replace(order_code, '\D', '', 'g'))::integer), 1000) + 1
             )
        INTO v_seq
        FROM public.custom_orders
       WHERE order_code ~ '^\d+$';
      v_new_code := v_seq::text;
      WHILE EXISTS (
        SELECT 1 FROM public.custom_orders WHERE order_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := v_seq::text;
      END LOOP;

      UPDATE public.payment_verification_links
         SET order_code = v_new_code
       WHERE order_id = r_ord.id;

      UPDATE public.payment_proof_submissions
         SET order_code = v_new_code
       WHERE order_id = r_ord.id;

      UPDATE public.sales_transactions
         SET order_reference = '#' || v_new_code
       WHERE order_id = r_ord.id;

      UPDATE public.inventory_items
         SET sku_code = 'INV-C-' || v_new_code
       WHERE linked_order_id = r_ord.id
         AND NOT EXISTS (
           SELECT 1 FROM public.inventory_items
            WHERE sku_code = 'INV-C-' || v_new_code
              AND linked_order_id IS DISTINCT FROM r_ord.id
         );
    END IF;

    UPDATE public.custom_orders
       SET order_code = v_new_code,
           owner_id = v_target
     WHERE id = r_ord.id;
  END LOOP;

  -- 2d. Child tables keyed by order_id
  UPDATE public.order_size_items
     SET owner_id = v_target
   WHERE owner_id <> v_target;

  UPDATE public.order_fulfillment_checklists
     SET owner_id = v_target
   WHERE owner_id <> v_target;

  -- 2e. Consolidate inventory_items
  FOR r_inv IN
    SELECT id, sku_code
      FROM public.inventory_items
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_inv.sku_code;
    v_seq := 1;
    WHILE EXISTS (
      SELECT 1 FROM public.inventory_items
       WHERE owner_id = v_target AND sku_code = v_new_code
    ) LOOP
      v_seq := v_seq + 1;
      v_new_code := r_inv.sku_code || '-' || v_seq::text;
    END LOOP;

    UPDATE public.inventory_items
       SET sku_code = v_new_code,
           owner_id = v_target
     WHERE id = r_inv.id;
  END LOOP;

  -- 2f. Consolidate inventory_movements
  FOR r_mov IN
    SELECT id, movement_code, created_at
      FROM public.inventory_movements
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_mov.movement_code;
    IF EXISTS (
      SELECT 1 FROM public.inventory_movements
       WHERE owner_id = v_target AND movement_code = v_new_code
    ) THEN
      v_year := to_char(COALESCE(r_mov.created_at, now()) AT TIME ZONE 'Asia/Manila', 'YYYY');
      SELECT COUNT(*) + 1 INTO v_seq FROM public.inventory_movements WHERE owner_id = v_target;
      v_new_code := format('MOV-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      WHILE EXISTS (
        SELECT 1 FROM public.inventory_movements WHERE owner_id = v_target AND movement_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := format('MOV-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      END LOOP;
    END IF;

    UPDATE public.inventory_movements
       SET movement_code = v_new_code,
           owner_id = v_target
     WHERE id = r_mov.id;
  END LOOP;

  -- 2g. Consolidate payment_verification_links (token is globally unique)
  UPDATE public.payment_verification_links
     SET owner_id = v_target
   WHERE owner_id <> v_target;

  -- 2h. Consolidate payment_proof_submissions
  FOR r_proof IN
    SELECT id, submission_code, reference_number, status, submitted_at
      FROM public.payment_proof_submissions
     WHERE owner_id <> v_target
     ORDER BY submitted_at ASC, id ASC
  LOOP
    v_new_code := r_proof.submission_code;
    IF EXISTS (
      SELECT 1 FROM public.payment_proof_submissions
       WHERE owner_id = v_target AND submission_code = v_new_code
    ) THEN
      v_year := to_char(COALESCE(r_proof.submitted_at, now()) AT TIME ZONE 'Asia/Manila', 'YYYY');
      SELECT COUNT(*) + 1 INTO v_seq FROM public.payment_proof_submissions WHERE owner_id = v_target;
      v_new_code := format('PAY-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      WHILE EXISTS (
        SELECT 1 FROM public.payment_proof_submissions WHERE owner_id = v_target AND submission_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := format('PAY-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      END LOOP;
    END IF;

    v_new_ref := r_proof.reference_number;
    IF r_proof.status <> 'Rejected' AND EXISTS (
      SELECT 1 FROM public.payment_proof_submissions
       WHERE owner_id = v_target
         AND status <> 'Rejected'
         AND upper(reference_number) = upper(v_new_ref)
    ) THEN
      v_new_ref := v_new_ref || '-' || v_new_code;
    END IF;

    UPDATE public.payment_proof_submissions
       SET submission_code = v_new_code,
           reference_number = v_new_ref,
           owner_id = v_target
     WHERE id = r_proof.id;
  END LOOP;

  -- 2i. Consolidate sales_transactions
  FOR r_txn IN
    SELECT id, log_no, reference_number, transaction_date
      FROM public.sales_transactions
     WHERE owner_id <> v_target
     ORDER BY recorded_at ASC, id ASC
  LOOP
    v_new_code := r_txn.log_no;
    IF EXISTS (
      SELECT 1 FROM public.sales_transactions
       WHERE owner_id = v_target AND log_no = v_new_code
    ) THEN
      v_year := to_char(COALESCE(r_txn.transaction_date, (now() AT TIME ZONE 'Asia/Manila')::date), 'YYYY');
      SELECT COUNT(*) + 1 INTO v_seq FROM public.sales_transactions WHERE owner_id = v_target;
      v_new_code := format('TXN-%s-%s', v_year, lpad(v_seq::text, 3, '0'));
      WHILE EXISTS (
        SELECT 1 FROM public.sales_transactions WHERE owner_id = v_target AND log_no = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := format('TXN-%s-%s', v_year, lpad(v_seq::text, 3, '0'));
      END LOOP;
    END IF;

    v_new_ref := r_txn.reference_number;
    IF v_new_ref IS NOT NULL AND trim(v_new_ref) <> '' AND EXISTS (
      SELECT 1 FROM public.sales_transactions
       WHERE owner_id = v_target
         AND reference_number IS NOT NULL
         AND trim(reference_number) <> ''
         AND upper(trim(reference_number)) = upper(trim(v_new_ref))
    ) THEN
      v_new_ref := trim(v_new_ref) || '-' || v_new_code;
    END IF;

    UPDATE public.sales_transactions
       SET log_no = v_new_code,
           reference_number = v_new_ref,
           owner_id = v_target
     WHERE id = r_txn.id;
  END LOOP;

  -- 2j. Consolidate staff_attendance_records
  UPDATE public.staff_attendance_records
     SET owner_id = v_target
   WHERE owner_id <> v_target;

  -- 2k. Consolidate staff_salary_records
  FOR r_sal IN
    SELECT id, record_code, created_at
      FROM public.staff_salary_records
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_sal.record_code;
    IF EXISTS (
      SELECT 1 FROM public.staff_salary_records
       WHERE owner_id = v_target AND record_code = v_new_code
    ) THEN
      v_year := to_char(COALESCE(r_sal.created_at, now()) AT TIME ZONE 'Asia/Manila', 'YYYY');
      SELECT COUNT(*) + 1 INTO v_seq FROM public.staff_salary_records WHERE owner_id = v_target;
      v_new_code := format('SAL-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      WHILE EXISTS (
        SELECT 1 FROM public.staff_salary_records WHERE owner_id = v_target AND record_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := format('SAL-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      END LOOP;
    END IF;

    UPDATE public.staff_salary_records
       SET record_code = v_new_code,
           owner_id = v_target
     WHERE id = r_sal.id;
  END LOOP;

  -- 2l. Consolidate staff_overtime_records
  FOR r_ot IN
    SELECT id, overtime_code, overtime_date
      FROM public.staff_overtime_records
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_ot.overtime_code;
    IF EXISTS (
      SELECT 1 FROM public.staff_overtime_records
       WHERE owner_id = v_target AND overtime_code = v_new_code
    ) THEN
      v_year := to_char(COALESCE(r_ot.overtime_date, (now() AT TIME ZONE 'Asia/Manila')::date), 'YYYY');
      SELECT COUNT(*) + 1 INTO v_seq FROM public.staff_overtime_records WHERE owner_id = v_target;
      v_new_code := format('OT-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      WHILE EXISTS (
        SELECT 1 FROM public.staff_overtime_records WHERE owner_id = v_target AND overtime_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := format('OT-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      END LOOP;
    END IF;

    UPDATE public.staff_overtime_records
       SET overtime_code = v_new_code,
           owner_id = v_target
     WHERE id = r_ot.id;
  END LOOP;

  -- 2m. Consolidate staff_salary_payments
  FOR r_spay IN
    SELECT id, payment_code, payment_date
      FROM public.staff_salary_payments
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_spay.payment_code;
    IF EXISTS (
      SELECT 1 FROM public.staff_salary_payments
       WHERE owner_id = v_target AND payment_code = v_new_code
    ) THEN
      v_year := to_char(COALESCE(r_spay.payment_date, (now() AT TIME ZONE 'Asia/Manila')::date), 'YYYY');
      SELECT COUNT(*) + 1 INTO v_seq FROM public.staff_salary_payments WHERE owner_id = v_target;
      v_new_code := format('SPAY-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      WHILE EXISTS (
        SELECT 1 FROM public.staff_salary_payments WHERE owner_id = v_target AND payment_code = v_new_code
      ) LOOP
        v_seq := v_seq + 1;
        v_new_code := format('SPAY-%s-%s', v_year, lpad(v_seq::text, 4, '0'));
      END LOOP;
    END IF;

    UPDATE public.staff_salary_payments
       SET payment_code = v_new_code,
           owner_id = v_target
     WHERE id = r_spay.id;
  END LOOP;

  -- 2n. Consolidate staff_tasks
  FOR r_task IN
    SELECT id, task_code
      FROM public.staff_tasks
     WHERE owner_id <> v_target
     ORDER BY created_at ASC, id ASC
  LOOP
    v_new_code := r_task.task_code;
    v_seq := 1;
    WHILE EXISTS (
      SELECT 1 FROM public.staff_tasks
       WHERE owner_id = v_target AND task_code = v_new_code
    ) LOOP
      v_seq := v_seq + 1;
      v_new_code := r_task.task_code || '-' || v_seq::text;
    END LOOP;

    UPDATE public.staff_tasks
       SET task_code = v_new_code,
           owner_id = v_target
     WHERE id = r_task.id;
  END LOOP;

  -- 2o. Consolidate notifications
  UPDATE public.notifications
     SET owner_id = v_target
   WHERE owner_id <> v_target;
END $$;

-- ============================================================================
-- 3. SHARED-WORKSPACE RLS POLICIES (IN-PLACE ALTER POLICY — ZERO DROPS)
--    All registered store admins in owner_profiles share live operational data.
--    Personal owner_profiles & owner_verification_methods remain private per user.
-- ============================================================================

-- audit_logs (immutable historical rows remain readable by all authorized admins)
ALTER POLICY audit_logs_select_own ON public.audit_logs
  USING (public.is_authorized_store_admin());
ALTER POLICY audit_logs_insert_own ON public.audit_logs
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- customers
ALTER POLICY customers_select_own ON public.customers
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY customers_insert_own ON public.customers
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY customers_update_own ON public.customers
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY customers_delete_own ON public.customers
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- custom_orders
ALTER POLICY custom_orders_select_own ON public.custom_orders
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY custom_orders_insert_own ON public.custom_orders
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY custom_orders_update_own ON public.custom_orders
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY custom_orders_delete_own ON public.custom_orders
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- order_size_items
ALTER POLICY order_size_items_select_own ON public.order_size_items
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY order_size_items_insert_own ON public.order_size_items
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
       WHERE o.id = order_size_items.order_id
         AND o.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY order_size_items_update_own ON public.order_size_items
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
       WHERE o.id = order_size_items.order_id
         AND o.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY order_size_items_delete_own ON public.order_size_items
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- order_fulfillment_checklists
ALTER POLICY order_checklists_select_own ON public.order_fulfillment_checklists
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY order_checklists_insert_own ON public.order_fulfillment_checklists
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
       WHERE o.id = order_fulfillment_checklists.order_id
         AND o.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY order_checklists_update_own ON public.order_fulfillment_checklists
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.custom_orders o
       WHERE o.id = order_fulfillment_checklists.order_id
         AND o.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY order_checklists_delete_own ON public.order_fulfillment_checklists
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- inventory_items
ALTER POLICY inventory_items_select_own ON public.inventory_items
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY inventory_items_insert_own ON public.inventory_items
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND (
      linked_order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
         WHERE o.id = inventory_items.linked_order_id
           AND o.owner_id = public.get_store_workspace_owner_id()
      )
    )
  );
ALTER POLICY inventory_items_update_own ON public.inventory_items
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND (
      linked_order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
         WHERE o.id = inventory_items.linked_order_id
           AND o.owner_id = public.get_store_workspace_owner_id()
      )
    )
  );
ALTER POLICY inventory_items_delete_own ON public.inventory_items
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- inventory_movements
ALTER POLICY inventory_movements_select_own ON public.inventory_movements
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY inventory_movements_insert_own ON public.inventory_movements
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- payment_verification_links
ALTER POLICY payment_links_select_own ON public.payment_verification_links
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY payment_links_insert_own ON public.payment_verification_links
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND (
      order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
         WHERE o.id = payment_verification_links.order_id
           AND o.owner_id = public.get_store_workspace_owner_id()
      )
    )
  );
ALTER POLICY payment_links_update_own ON public.payment_verification_links
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND (
      order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
         WHERE o.id = payment_verification_links.order_id
           AND o.owner_id = public.get_store_workspace_owner_id()
      )
    )
  );
ALTER POLICY payment_links_delete_own ON public.payment_verification_links
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- payment_proof_submissions
ALTER POLICY payment_proofs_select_own ON public.payment_proof_submissions
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY payment_proofs_insert_own ON public.payment_proof_submissions
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.payment_verification_links l
       WHERE l.id = payment_proof_submissions.verification_link_id
         AND l.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY payment_proofs_update_own ON public.payment_proof_submissions
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY payment_proofs_delete_own ON public.payment_proof_submissions
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- sales_transactions
ALTER POLICY sales_transactions_select_own ON public.sales_transactions
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY sales_transactions_insert_own ON public.sales_transactions
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND (
      order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
         WHERE o.id = sales_transactions.order_id
           AND o.owner_id = public.get_store_workspace_owner_id()
      )
    )
    AND (
      inventory_item_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.inventory_items i
         WHERE i.id = sales_transactions.inventory_item_id
           AND i.owner_id = public.get_store_workspace_owner_id()
      )
    )
  );
ALTER POLICY sales_transactions_update_own ON public.sales_transactions
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY sales_transactions_delete_own ON public.sales_transactions
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- notifications
ALTER POLICY notifications_select_own ON public.notifications
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY notifications_insert_own ON public.notifications
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY notifications_update_own ON public.notifications
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY notifications_delete_own ON public.notifications
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- staff_members
ALTER POLICY staff_members_select_own ON public.staff_members
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_members_insert_own ON public.staff_members
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_members_update_own ON public.staff_members
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_members_delete_own ON public.staff_members
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- staff_attendance_records
ALTER POLICY staff_attendance_records_select_own ON public.staff_attendance_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_attendance_records_insert_own ON public.staff_attendance_records
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_attendance_records.staff_member_id
         AND sm.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_attendance_records_update_own ON public.staff_attendance_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_attendance_records.staff_member_id
         AND sm.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_attendance_records_delete_own ON public.staff_attendance_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- staff_overtime_records
ALTER POLICY staff_overtime_records_select_own ON public.staff_overtime_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_overtime_records_insert_own ON public.staff_overtime_records
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_overtime_records.staff_member_id
         AND sm.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_overtime_records_update_own ON public.staff_overtime_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_overtime_records.staff_member_id
         AND sm.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_overtime_records_delete_own ON public.staff_overtime_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- staff_salary_records
ALTER POLICY staff_salary_records_select_own ON public.staff_salary_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_salary_records_insert_own ON public.staff_salary_records
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_salary_records.staff_member_id
         AND sm.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_salary_records_update_own ON public.staff_salary_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members sm
       WHERE sm.id = staff_salary_records.staff_member_id
         AND sm.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_salary_records_delete_own ON public.staff_salary_records
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- staff_salary_payments
ALTER POLICY staff_salary_payments_select_own ON public.staff_salary_payments
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_salary_payments_insert_own ON public.staff_salary_payments
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_salary_records sr
       WHERE sr.id = staff_salary_payments.salary_record_id
         AND sr.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_salary_payments_update_own ON public.staff_salary_payments
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_salary_payments_delete_own ON public.staff_salary_payments
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- staff_tasks
ALTER POLICY staff_tasks_select_own ON public.staff_tasks
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());
ALTER POLICY staff_tasks_insert_own ON public.staff_tasks
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members s
       WHERE s.id = staff_tasks.staff_member_id
         AND s.owner_id = public.get_store_workspace_owner_id()
    )
    AND (
      linked_order_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.custom_orders o
         WHERE o.id = staff_tasks.linked_order_id
           AND o.owner_id = public.get_store_workspace_owner_id()
      )
    )
    AND (
      linked_inventory_item_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.inventory_items i
         WHERE i.id = staff_tasks.linked_inventory_item_id
           AND i.owner_id = public.get_store_workspace_owner_id()
      )
    )
  );
ALTER POLICY staff_tasks_update_own ON public.staff_tasks
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id())
  WITH CHECK (
    public.is_authorized_store_admin()
    AND owner_id = public.get_store_workspace_owner_id()
    AND EXISTS (
      SELECT 1 FROM public.staff_members s
       WHERE s.id = staff_tasks.staff_member_id
         AND s.owner_id = public.get_store_workspace_owner_id()
    )
  );
ALTER POLICY staff_tasks_delete_own ON public.staff_tasks
  USING (public.is_authorized_store_admin() AND owner_id = public.get_store_workspace_owner_id());

-- ============================================================================
-- 4. UPDATE TRANSACTIONAL RPCS FOR SHARED WORKSPACE + ASIA/MANILA DATES
-- ============================================================================

CREATE OR REPLACE FUNCTION public.approve_payment_proof(p_submission_id uuid)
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
  v_sub          public.payment_proof_submissions%ROWTYPE;
  v_order        public.custom_orders%ROWTYPE;
  v_has_order    boolean := false;
  v_prev_paid    numeric(12,2) := 0;
  v_remaining    numeric(12,2) := 0;
  v_new_paid     numeric(12,2) := 0;
  v_balance      numeric(12,2) := 0;
  v_pay_status   text := 'Fully Paid';
  v_qty          integer := 1;
  v_unit_price   numeric(10,2);
  v_particulars  text;
  v_pay_type     text := 'Full Payment';
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
  v_existing_log uuid;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT * INTO v_sub
    FROM public.payment_proof_submissions
   WHERE id = p_submission_id AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment submission record not found.');
  END IF;

  IF v_sub.status = 'Approved' THEN
    RETURN jsonb_build_object('success', false, 'error', 'This payment proof has already been verified and credited.');
  END IF;

  SELECT id INTO v_existing_log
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

  IF v_existing_log IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Duplicate payment detected: this submission or reference number has already been verified.');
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
           SET status = 'Revoked'
         WHERE order_id = v_order.id AND owner_id = v_owner_id AND id <> v_sub.verification_link_id AND status = 'Active';
      ELSE
        UPDATE public.payment_verification_links
           SET expected_amount = v_balance
         WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
      END IF;
    END IF;
  END IF;

  UPDATE public.payment_proof_submissions
     SET status = 'Approved', rejection_reason = NULL, verified_by_id = v_actor_id, verified_by_name = v_owner_name, verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  UPDATE public.payment_verification_links SET status = 'Submitted' WHERE id = v_sub.verification_link_id;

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
    format('Verified %s payment (₱%s) for Order #%s. Status: %s.', v_sub.payment_method, to_char(v_sub.amount, 'FM999999990.00'), v_sub.order_code, CASE WHEN v_balance <= 0 THEN 'PAID' ELSE 'PARTIALLY PAID' END),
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
    format('Paid: ₱%s | Bal: ₱%s (%s)', to_char(v_new_paid, 'FM999999990.00'), to_char(v_balance, 'FM999999990.00'), v_pay_status),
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
    'logNo', v_log_no,
    'orNumber', v_or_number
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_payment_proof(p_submission_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id   uuid := auth.uid();
  v_owner_id   uuid;
  v_owner_name text;
  v_reason     text := trim(COALESCE(p_reason, ''));
  v_sub        public.payment_proof_submissions%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF char_length(v_reason) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please provide a clear rejection reason (at least 5 characters).');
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
    RETURN jsonb_build_object('success', false, 'error', 'Approved payment proofs cannot be rejected.');
  END IF;

  UPDATE public.payment_proof_submissions
     SET status = 'Rejected',
         rejection_reason = v_reason,
         verified_by_id = v_actor_id,
         verified_by_name = v_owner_name,
         verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  UPDATE public.payment_verification_links
     SET status = 'Active'
   WHERE id = v_sub.verification_link_id
     AND status <> 'Revoked';

  INSERT INTO public.notifications (
    owner_id, linked_order_id, linked_payment_proof_id,
    title, message, category, severity, target_page
  ) VALUES (
    v_owner_id,
    v_sub.order_id,
    v_sub.id,
    format('Payment Proof Rejected — %s', v_sub.submission_code),
    format('Rejected payment proof from %s (%s). Reason: %s', v_sub.buyer_name, v_sub.order_label, v_reason),
    'Orders & Payments',
    'warning',
    'payment-proofs'
  );

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_sub.order_id,
    v_owner_name,
    'owner_manager',
    'payment',
    'Payment Verification',
    v_sub.submission_code,
    'Pending Verification',
    'Rejected',
    format('Rejected payment proof %s for Order #%s. Reason: %s', v_sub.submission_code, v_sub.order_code, v_reason)
  );

  RETURN jsonb_build_object(
    'success', true,
    'submissionId', v_sub.id,
    'submissionCode', v_sub.submission_code
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id         uuid,
  p_amount           numeric,
  p_payment_method   text DEFAULT 'Cash',
  p_reference_number text DEFAULT NULL,
  p_payment_date     date DEFAULT NULL,
  p_remarks          text DEFAULT ''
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
  v_effective_dt date := COALESCE(p_payment_date, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_order        public.custom_orders%ROWTYPE;
  v_remaining    numeric(12,2);
  v_new_paid     numeric(12,2);
  v_new_balance  numeric(12,2);
  v_clean_method text := COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash');
  v_norm_ref     text := NULL;
  v_pay_type     text;
  v_pay_status   text;
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
  v_entry_id     uuid;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than zero.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT * INTO v_order
    FROM public.custom_orders
   WHERE id = p_order_id AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Custom order not found.');
  END IF;

  IF v_order.stage = 'Cancelled' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot record payment for a cancelled order.');
  END IF;

  v_remaining := GREATEST(0, round(v_order.total_amount - v_order.amount_paid, 2));
  IF v_remaining <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'This order is already fully paid.');
  END IF;

  IF round(p_amount, 2) > v_remaining THEN
    RETURN jsonb_build_object('success', false, 'error', format('Payment amount (₱%s) exceeds remaining balance (₱%s).', to_char(p_amount, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00')));
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
    v_norm_ref := upper(regexp_replace(regexp_replace(trim(p_reference_number), '\s+', '-', 'g'), '[^A-Za-z0-9\-_]', '', 'g'));
    IF char_length(v_norm_ref) < 4 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Payment reference number must be at least 4 characters.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND reference_number IS NOT NULL AND upper(trim(reference_number)) = v_norm_ref) THEN
      RETURN jsonb_build_object('success', false, 'error', format('Duplicate payment reference number "%s" has already been recorded.', v_norm_ref));
    END IF;
  ELSIF v_clean_method = 'GCash' THEN
    RETURN jsonb_build_object('success', false, 'error', 'GCash reference number is required (at least 4 characters).');
  END IF;

  v_new_paid := LEAST(v_order.total_amount, round(v_order.amount_paid + p_amount, 2));
  v_new_balance := GREATEST(0, round(v_order.total_amount - v_new_paid, 2));

  v_pay_type := CASE
    WHEN v_new_balance = 0 AND v_order.amount_paid = 0 THEN 'Full Payment'
    WHEN v_new_balance = 0 THEN 'Balance Settlement'
    WHEN v_order.amount_paid = 0 THEN 'Downpayment'
    ELSE 'Partial Payment'
  END;

  v_pay_status := CASE
    WHEN v_new_paid <= 0 THEN 'Unpaid'
    WHEN v_new_balance <= 0 THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

  UPDATE public.custom_orders SET amount_paid = v_new_paid WHERE id = v_order.id;

  IF v_new_balance <= 0 THEN
    UPDATE public.payment_verification_links SET status = 'Revoked'
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  ELSE
    UPDATE public.payment_verification_links SET expected_amount = v_new_balance
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  END IF;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  WHILE EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND log_no = v_log_no) LOOP
    v_next_txn := v_next_txn + 1;
    v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  END LOOP;
  v_or_number := format('INV-%s-%s', v_order.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, order_id, customer_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, v_order.id, v_order.customer_id, v_log_no, v_or_number, '#' || v_order.order_code,
    v_effective_dt, v_order.client_name,
    format('%s (%s)', v_order.sublimation_type, v_pay_type),
    GREATEST(1, v_order.total_qty), v_order.unit_price,
    v_pay_type, v_clean_method, 'custom_orders', true, now(),
    v_norm_ref, round(p_amount, 2), v_new_balance,
    COALESCE(NULLIF(trim(p_remarks), ''), format('%s via %s', v_pay_type, v_clean_method))
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id, v_order.id, v_owner_name, 'owner_manager', 'payment',
    'POS & Billing', format('Order #%s', v_order.order_code),
    format('Paid: ₱%s | Bal: ₱%s', to_char(v_order.amount_paid, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00')),
    format('Paid: ₱%s | Bal: ₱%s (%s)', to_char(v_new_paid, 'FM999999990.00'), to_char(v_new_balance, 'FM999999990.00'), v_pay_status),
    format('Recorded %s of ₱%s via %s for Order #%s.', v_pay_type, to_char(p_amount, 'FM999999990.00'), v_clean_method, v_order.order_code)
  );

  RETURN jsonb_build_object(
    'success', true,
    'entryId', v_entry_id,
    'logNo', v_log_no,
    'orNumber', v_or_number,
    'orderId', v_order.id,
    'orderCode', v_order.order_code,
    'newAmountPaid', v_new_paid,
    'remainingBalance', v_new_balance,
    'paymentStatus', v_pay_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_walk_in_stock_sale(
  p_inventory_item_id       uuid,
  p_client_name             text,
  p_qty                     integer,
  p_payment_method          text DEFAULT 'Cash',
  p_reference_number        text DEFAULT NULL,
  p_payment_proof_image_url text DEFAULT NULL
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
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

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
    format('%s (%s)', v_item.item_name, COALESCE(NULLIF(v_item.size_info, ''), 'Assorted')),
    p_qty, COALESCE(v_item.unit_price, 0),
    'Walk-In Stock Sale', v_clean_method, 'finished_goods', true, now(),
    v_norm_ref, NULLIF(trim(COALESCE(p_payment_proof_image_url, '')), ''),
    v_total_amount, 0, format('Finished Goods Sale via %s (%s pcs)', v_clean_method, p_qty)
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
    format('Finished goods sale to %s (%s)', COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'), v_clean_method),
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

CREATE OR REPLACE FUNCTION public.recalculate_order_payment_status(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_owner_id uuid;
  v_order    public.custom_orders%ROWTYPE;
  v_verified numeric(12,2);
  v_new_paid numeric(12,2);
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT * INTO v_order FROM public.custom_orders WHERE id = p_order_id AND owner_id = v_owner_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order not found.');
  END IF;

  SELECT COALESCE(SUM(amount_paid), 0) INTO v_verified
    FROM public.sales_transactions
   WHERE owner_id = v_owner_id AND order_id = v_order.id AND is_verified = true;

  v_new_paid := LEAST(v_order.total_amount, GREATEST(0, round(v_verified, 2)));

  UPDATE public.custom_orders SET amount_paid = v_new_paid WHERE id = v_order.id RETURNING * INTO v_order;

  RETURN jsonb_build_object(
    'success', true, 'orderId', v_order.id, 'orderCode', v_order.order_code,
    'totalAmount', v_order.total_amount, 'amountPaid', v_order.amount_paid,
    'remainingBalance', v_order.remaining_balance, 'paymentStatus', v_order.payment_status
  );
END;
$$;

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
  v_actor_id      uuid := auth.uid();
  v_owner_id      uuid;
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
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_approval_status NOT IN ('Pending', 'Approved', 'Rejected') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid overtime approval status.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT * INTO v_ot
    FROM public.staff_overtime_records
   WHERE id = p_overtime_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Overtime record not found.');
  END IF;

  v_prev_status := v_ot.approval_status;
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  UPDATE public.staff_overtime_records
     SET approval_status = p_approval_status,
         approved_by_id = CASE WHEN p_approval_status = 'Approved' THEN v_actor_id ELSE NULL END,
         approved_at = CASE WHEN p_approval_status = 'Approved' THEN now() ELSE NULL END,
         salary_record_id = CASE WHEN p_approval_status <> 'Approved' THEN NULL ELSE salary_record_id END,
         edit_history = COALESCE(v_ot.edit_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object(
             'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
             'field', 'approvalStatus',
             'previousValue', v_prev_status,
             'updatedValue', p_approval_status,
             'note', COALESCE(NULLIF(trim(p_note), ''), format('Owner marked overtime as %s', p_approval_status)),
             'editedBy', v_owner_name
           )
         )
   WHERE id = v_ot.id
   RETURNING * INTO v_ot;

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

CREATE OR REPLACE FUNCTION public.calculate_and_save_weekly_payroll(
  p_staff_member_id    uuid,
  p_period_start       date,
  p_period_end         date,
  p_adjustments        numeric DEFAULT 0,
  p_allow_paid_absence boolean DEFAULT false,
  p_notes              text DEFAULT '',
  p_finalize           boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_actor_id      uuid := auth.uid();
  v_owner_id      uuid;
  v_owner_name    text;
  v_staff         public.staff_members%ROWTYPE;
  v_existing      public.staff_salary_records%ROWTYPE;
  v_has_existing  boolean := false;
  v_present_days  numeric(6,2) := 0;
  v_absent_days   integer := 0;
  v_logged_hours  numeric(8,2) := 0;
  v_regular_pay   numeric(12,2) := 0;
  v_ot_hours      numeric(6,2) := 0;
  v_ot_pay        numeric(12,2) := 0;
  v_adj           numeric(12,2) := ROUND(COALESCE(p_adjustments, 0), 2);
  v_total_earned  numeric(12,2) := 0;
  v_units         numeric(8,2) := 1;
  v_attr_month    text;
  v_period_label  text;
  v_next_seq      integer;
  v_rec_code      text;
  v_saved         public.staff_salary_records%ROWTYPE;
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
    IF v_absent_days > 0 AND NOT p_allow_paid_absence THEN
      v_regular_pay := ROUND(GREATEST(0, v_staff.salary_rate * GREATEST(0, (6.0 - v_absent_days) / 6.0)), 2);
    ELSE
      v_regular_pay := ROUND(GREATEST(0, v_staff.salary_rate), 2);
    END IF;
    v_units := 1;
  ELSIF v_staff.pay_basis = 'Hourly Rate' THEN
    v_regular_pay := ROUND(GREATEST(0, v_logged_hours * v_staff.salary_rate), 2);
    v_units := GREATEST(0.5, ROUND(v_logged_hours, 2));
  ELSE
    v_regular_pay := ROUND(GREATEST(0, v_present_days * v_staff.salary_rate), 2);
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
       SET salary_rate = v_staff.salary_rate,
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
      v_staff.salary_rate, 'Weekly', v_staff.pay_basis,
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
$$;

CREATE OR REPLACE FUNCTION public.record_staff_salary_payment_v2(
  p_salary_record_id uuid,
  p_amount           numeric,
  p_payment_date     date DEFAULT NULL,
  p_payment_method   text DEFAULT 'Cash',
  p_notes            text DEFAULT '',
  p_idempotency_key  text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_actor_id   uuid := auth.uid();
  v_owner_id   uuid;
  v_owner_name text;
  v_ph_today   date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_pay_date   date := COALESCE(p_payment_date, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_rec        public.staff_salary_records%ROWTYPE;
  v_amt        numeric(12,2) := ROUND(COALESCE(p_amount, 0), 2);
  v_new_paid   numeric(12,2);
  v_rem_after  numeric(12,2);
  v_next_seq   integer;
  v_pay_code   text;
  v_payment_id uuid;
  v_clean_key  text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_existing_p public.staff_salary_payments%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF v_amt <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than 0.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_clean_key IS NOT NULL THEN
    SELECT *
      INTO v_existing_p
      FROM public.staff_salary_payments
     WHERE owner_id = v_owner_id
       AND idempotency_key = v_clean_key;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Duplicate payment prevented: payment %s was already recorded.', v_existing_p.payment_code)
      );
    END IF;
  END IF;

  SELECT *
    INTO v_rec
    FROM public.staff_salary_records
   WHERE id = p_salary_record_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Salary record not found.');
  END IF;

  IF v_amt > v_rec.remaining_balance THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Payment exceeds remaining salary balance (₱%s).', v_rec.remaining_balance)
    );
  END IF;

  v_new_paid := ROUND(v_rec.amount_paid + v_amt, 2);
  v_rem_after := ROUND(GREATEST(0, v_rec.total_earned - v_new_paid), 2);

  SELECT COUNT(*) + 1 INTO v_next_seq
    FROM public.staff_salary_payments
   WHERE owner_id = v_owner_id;

  v_pay_code := format('SPAY-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  WHILE EXISTS (
    SELECT 1 FROM public.staff_salary_payments WHERE owner_id = v_owner_id AND payment_code = v_pay_code
  ) LOOP
    v_next_seq := v_next_seq + 1;
    v_pay_code := format('SPAY-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  END LOOP;

  INSERT INTO public.staff_salary_payments (
    owner_id, salary_record_id, staff_member_id, payment_code,
    salary_period, period_label, amount_paid, remaining_after,
    payment_date, payment_method, notes, reference_note, idempotency_key
  ) VALUES (
    v_owner_id, v_rec.id, v_rec.staff_member_id, v_pay_code,
    v_rec.salary_period, v_rec.period_label, v_amt, v_rem_after,
    v_pay_date, COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash'),
    trim(COALESCE(p_notes, '')), trim(COALESCE(p_notes, '')), v_clean_key
  )
  RETURNING id INTO v_payment_id;

  UPDATE public.staff_salary_records
     SET amount_paid = v_new_paid,
         last_payment_date = v_pay_date,
         is_finalized = CASE WHEN v_rem_after = 0 THEN true ELSE is_finalized END
   WHERE id = v_rec.id
   RETURNING * INTO v_rec;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  INSERT INTO public.audit_logs (
    owner_id, staff_member_id, actor_name, actor_role, action_type,
    module, record_affected, updated_value, action
  ) VALUES (
    v_owner_id,
    v_rec.staff_member_id,
    v_owner_name,
    'owner_manager',
    'payment',
    'Staff Payroll',
    v_pay_code,
    format('₱%s', v_amt),
    format('Recorded salary payment %s of ₱%s (%s) for %s. Remaining balance: ₱%s (%s).',
      v_pay_code, v_amt, COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash'), v_rec.period_label, v_rec.remaining_balance, v_rec.status)
  );

  RETURN jsonb_build_object(
    'success', true,
    'paymentId', v_payment_id,
    'paymentCode', v_pay_code,
    'amountPaid', v_rec.amount_paid,
    'remainingBalance', v_rec.remaining_balance,
    'status', v_rec.status
  );
END;
$$;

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
      'error', format('Transaction reference number "%s" has already been submitted (%s).', v_norm_ref, v_dup_sub.status)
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
      'submittedAt', to_char(v_inserted.submitted_at AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM')
    )
  );
END;
$$;

-- ============================================================================
-- 5. ENABLE SUPABASE REALTIME ACROSS ALL SHARED OPERATIONAL TABLES
-- ============================================================================

DO $$
DECLARE
  v_tbl text;
  v_tables text[] := ARRAY[
    'customers',
    'custom_orders',
    'inventory_items',
    'inventory_movements',
    'payment_verification_links',
    'payment_proof_submissions',
    'sales_transactions',
    'staff_members',
    'staff_attendance_records',
    'staff_overtime_records',
    'staff_salary_records',
    'staff_salary_payments',
    'staff_tasks',
    'notifications'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF NOT EXISTS (
      SELECT 1
        FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = v_tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 6. PROGRESSIVE OTP EXPIRATION (3m / 5m / 8m) & 5-REQUEST / 10-MIN COOLDOWN
-- ============================================================================

ALTER TABLE public.auth_rate_limits
  ADD COLUMN IF NOT EXISTS otp_request_count integer NOT NULL DEFAULT 0 CHECK (otp_request_count >= 0),
  ADD COLUMN IF NOT EXISTS otp_window_started_at timestamptz;

ALTER TABLE public.auth_email_otp_challenges
  ADD COLUMN IF NOT EXISTS request_sequence integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS expiry_minutes integer NOT NULL DEFAULT 3;

-- Pure helper: progressive OTP expiration in minutes by request sequence
--   1st request -> 3 minutes
--   2nd request -> 5 minutes
--   3rd+ request -> 8 minutes
CREATE OR REPLACE FUNCTION public.compute_progressive_otp_expiry_minutes(p_request_number integer)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN COALESCE(p_request_number, 1) <= 1 THEN 3
    WHEN p_request_number = 2 THEN 5
    ELSE 8
  END;
$$;

REVOKE ALL ON FUNCTION public.compute_progressive_otp_expiry_minutes(integer) FROM PUBLIC, anon, authenticated;

-- Updated RPC: Read live OTP request count, 10-minute cooldown, progressive expiry & lockout status
CREATE OR REPLACE FUNCTION public.get_auth_limit_status(
  p_identifier text,
  p_purpose    text DEFAULT 'login_otp'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hash              text := public.hash_auth_identifier(p_identifier);
  v_resend_scope      text := 'resend:' || lower(trim(COALESCE(p_purpose, 'login_otp')));
  v_now               timestamptz := now();
  v_max_requests      constant integer := 5;
  v_resend_row        public.auth_rate_limits%ROWTYPE;
  v_signin_row        public.auth_rate_limits%ROWTYPE;
  v_verify_row        public.auth_rate_limits%ROWTYPE;
  v_cooldown_sec      integer := 0;
  v_signin_lock_sec   integer := 0;
  v_verify_lock_sec   integer := 0;
  v_resend_until      timestamptz := NULL;
  v_signin_until      timestamptz := NULL;
  v_verify_until      timestamptz := NULL;
  v_effective_count   integer := 0;
  v_next_req_num      integer := 1;
  v_next_expiry_min   integer := 3;
BEGIN
  IF trim(COALESCE(p_identifier, '')) = '' THEN
    RETURN jsonb_build_object(
      'cooldownRemainingSeconds', 0,
      'otpRequestCount', 0,
      'maxOtpRequests', v_max_requests,
      'otpRequestsRemaining', v_max_requests,
      'nextRequestNumber', 1,
      'nextExpiryMinutes', 3,
      'signinLockedSeconds', 0,
      'verifyLockedSeconds', 0
    );
  END IF;

  SELECT * INTO v_resend_row
    FROM public.auth_rate_limits
   WHERE identifier_hash = v_hash AND scope = v_resend_scope;

  IF FOUND THEN
    IF v_resend_row.resend_available_at IS NOT NULL AND v_resend_row.resend_available_at > v_now THEN
      -- Active 10-minute cooldown after 5 requests
      v_cooldown_sec := CEIL(EXTRACT(EPOCH FROM (v_resend_row.resend_available_at - v_now)));
      v_resend_until := v_resend_row.resend_available_at;
      v_effective_count := GREATEST(v_max_requests, COALESCE(v_resend_row.otp_request_count, v_max_requests));
    ELSIF v_resend_row.resend_available_at IS NOT NULL AND v_resend_row.resend_available_at <= v_now THEN
      -- Cooldown period has ended -> counter resets cleanly for a fresh window
      v_effective_count := 0;
    ELSIF v_resend_row.otp_window_started_at IS NOT NULL AND v_now - v_resend_row.otp_window_started_at > interval '60 minutes' THEN
      -- Stale window expired without reaching limit -> fresh window
      v_effective_count := 0;
    ELSE
      v_effective_count := LEAST(v_max_requests, GREATEST(0, COALESCE(v_resend_row.otp_request_count, 0)));
    END IF;
  END IF;

  v_next_req_num := CASE WHEN v_cooldown_sec > 0 THEN v_max_requests ELSE LEAST(v_max_requests, v_effective_count + 1) END;
  v_next_expiry_min := public.compute_progressive_otp_expiry_minutes(v_next_req_num);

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
    'otpRequestCount', v_effective_count,
    'maxOtpRequests', v_max_requests,
    'otpRequestsRemaining', GREATEST(0, v_max_requests - v_effective_count),
    'nextRequestNumber', v_next_req_num,
    'nextExpiryMinutes', v_next_expiry_min,
    'signinLockedSeconds', GREATEST(0, v_signin_lock_sec),
    'signinLockedUntil', v_signin_until,
    'signinFailedAttempts', COALESCE(v_signin_row.failed_attempts, 0),
    'verifyLockedSeconds', GREATEST(0, v_verify_lock_sec),
    'verifyLockedUntil', v_verify_until,
    'verifyFailedAttempts', COALESCE(v_verify_row.failed_attempts, 0)
  );
END;
$$;

-- Updated RPC: Record a SUCCESSFUL OTP send
--   - Increments request count (1..5)
--   - Resets count automatically if prior 10-minute cooldown finished or window > 60m old
--   - On 5th request, enforces 10-minute (600s) server-side cooldown
--   - Returns progressive expiry minutes (1st=3m, 2nd=5m, 3rd+=8m)
CREATE OR REPLACE FUNCTION public.record_verification_send_success(
  p_identifier text,
  p_purpose    text DEFAULT 'login_otp'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hash          text := public.hash_auth_identifier(p_identifier);
  v_scope         text := 'resend:' || lower(trim(COALESCE(p_purpose, 'login_otp')));
  v_now           timestamptz := now();
  v_max_requests  constant integer := 5;
  v_cooldown_secs constant integer := 600; -- 10 minutes after 5th request
  v_row           public.auth_rate_limits%ROWTYPE;
  v_new_count     integer;
  v_window_start  timestamptz;
  v_available_at  timestamptz := NULL;
  v_expiry_min    integer;
BEGIN
  IF trim(COALESCE(p_identifier, '')) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Missing identifier.');
  END IF;

  SELECT * INTO v_row
    FROM public.auth_rate_limits
   WHERE identifier_hash = v_hash AND scope = v_scope
   FOR UPDATE;

  IF NOT FOUND THEN
    v_new_count := 1;
    v_window_start := v_now;
  ELSIF v_row.resend_available_at IS NOT NULL AND v_row.resend_available_at <= v_now THEN
    -- Previous 10-minute cooldown has elapsed -> reset counter to 1
    v_new_count := 1;
    v_window_start := v_now;
  ELSIF v_row.otp_window_started_at IS NULL OR (v_now - v_row.otp_window_started_at > interval '60 minutes') THEN
    -- Fresh 60-minute counting window
    v_new_count := 1;
    v_window_start := v_now;
  ELSE
    v_new_count := LEAST(v_max_requests, COALESCE(v_row.otp_request_count, 0) + 1);
    v_window_start := v_row.otp_window_started_at;
  END IF;

  IF v_new_count >= v_max_requests THEN
    v_available_at := v_now + make_interval(secs => v_cooldown_secs);
  ELSE
    v_available_at := NULL;
  END IF;

  v_expiry_min := public.compute_progressive_otp_expiry_minutes(v_new_count);

  INSERT INTO public.auth_rate_limits (
    identifier_hash, scope, last_sent_at, resend_available_at,
    otp_request_count, otp_window_started_at, updated_at
  ) VALUES (
    v_hash, v_scope, v_now, v_available_at,
    v_new_count, v_window_start, v_now
  )
  ON CONFLICT (identifier_hash, scope)
  DO UPDATE SET
    last_sent_at = EXCLUDED.last_sent_at,
    resend_available_at = EXCLUDED.resend_available_at,
    otp_request_count = EXCLUDED.otp_request_count,
    otp_window_started_at = EXCLUDED.otp_window_started_at,
    updated_at = EXCLUDED.updated_at;

  RETURN jsonb_build_object(
    'success', true,
    'requestNumber', v_new_count,
    'maxRequests', v_max_requests,
    'requestsRemaining', GREATEST(0, v_max_requests - v_new_count),
    'expiryMinutes', v_expiry_min,
    'cooldownSeconds', CASE WHEN v_available_at IS NOT NULL THEN v_cooldown_secs ELSE 0 END,
    'resendAvailableAt', v_available_at
  );
END;
$$;
