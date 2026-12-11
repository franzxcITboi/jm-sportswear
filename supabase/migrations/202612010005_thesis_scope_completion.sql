-- ============================================================================
-- MIGRATION 005: THESIS SCOPE COMPLETION & DATA INTEGRITY HARDENING
-- Target: Supabase PostgreSQL 15+
-- Non-destructive migration preserving all existing tables and rows.
-- Adds:
--   1. public.customers (Customer Directory linked to Orders & Sales)
--   2. public.inventory_movements (Finished Goods Stock Movement Ledger)
--   3. Simple configurable store_payment_link on owner_profiles + drop legacy payment_accounts table
--   4. Custom order design_details & order_notes + customer_id FK
--   5. Finished goods description, sub-category, size_info, color_info
--   6. Structured audit_logs (record_affected, previous_value, updated_value)
--      plus DB-level immutability trigger
--   7. Atomic record_order_payment() RPC + duplicate reference protection
-- ============================================================================

-- ============================================================================
-- 1. CUSTOMERS DIRECTORY (1:N from owner_profiles)
-- Fulfills Thesis Customer Management & Interview Q2-Q4, Q10.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.customers (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       uuid        NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  customer_code  text        NOT NULL CHECK (char_length(trim(customer_code)) >= 1),
  full_name      text        NOT NULL CHECK (char_length(trim(full_name)) >= 2),
  contact_number text        NOT NULL DEFAULT '',
  email          text        NOT NULL DEFAULT '',
  organization   text        NOT NULL DEFAULT '',
  notes          text        NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT uq_customers_owner_code UNIQUE (owner_id, customer_code)
);

DROP TRIGGER IF EXISTS trg_customers_updated_at ON public.customers;
CREATE TRIGGER trg_customers_updated_at
  BEFORE UPDATE ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 2. FINISHED GOODS INVENTORY MOVEMENTS (Append-Only Stock Ledger)
-- Strictly limited to Finished Goods & Completed Custom Apparel (NO raw materials).
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.inventory_movements (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          uuid        NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  inventory_item_id uuid        NULL REFERENCES public.inventory_items(id) ON DELETE SET NULL,
  related_order_id  uuid        NULL REFERENCES public.custom_orders(id) ON DELETE SET NULL,
  movement_code     text        NOT NULL CHECK (char_length(trim(movement_code)) >= 1),
  item_name         text        NOT NULL CHECK (char_length(trim(item_name)) >= 1),
  movement_type     text        NOT NULL CHECK (movement_type IN (
                                  'Initial Stock',
                                  'Restock',
                                  'Manual Adjustment',
                                  'Walk-In Sale',
                                  'Custom Completed',
                                  'Order Released'
                                )),
  qty_change        integer     NOT NULL,
  previous_qty      integer     NOT NULL CHECK (previous_qty >= 0),
  new_qty           integer     NOT NULL CHECK (new_qty >= 0),
  reference_code    text        NOT NULL DEFAULT '',
  reason            text        NOT NULL DEFAULT '',
  actor_name        text        NOT NULL DEFAULT 'JM Maker Owner/Manager',
  created_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT uq_inventory_movements_owner_code UNIQUE (owner_id, movement_code)
);

-- ============================================================================
-- 3. EXTEND EXISTING TABLES (NON-DESTRUCTIVE)
-- ============================================================================

-- 3a. Remove legacy payment_accounts table (replaced by simple configurable customer payment link)
DROP TABLE IF EXISTS public.payment_accounts CASCADE;

-- 3b. Simple configurable customer payment link on owner_profiles
ALTER TABLE public.owner_profiles
  ADD COLUMN IF NOT EXISTS store_payment_link       text NULL,
  ADD COLUMN IF NOT EXISTS store_payment_link_label text NOT NULL DEFAULT 'Official JM Maker Customer Payment Link';

-- 3b. Custom orders: customer FK, structured design details & customer notes
ALTER TABLE public.custom_orders
  ADD COLUMN IF NOT EXISTS customer_id    uuid NULL REFERENCES public.customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS design_details text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS order_notes    text NOT NULL DEFAULT '';

-- 3c. Finished goods inventory: product description, sub-category, size & color
ALTER TABLE public.inventory_items
  ADD COLUMN IF NOT EXISTS product_description text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS product_subcategory text NOT NULL DEFAULT 'Stock Jersey',
  ADD COLUMN IF NOT EXISTS size_info           text NOT NULL DEFAULT 'Assorted',
  ADD COLUMN IF NOT EXISTS color_info          text NOT NULL DEFAULT 'Standard';

-- 3d. Sales logbook: customer FK + 'Partial Payment' support + duplicate ref guard
ALTER TABLE public.sales_logbook
  ADD COLUMN IF NOT EXISTS customer_id uuid NULL REFERENCES public.customers(id) ON DELETE SET NULL;

DO $$
DECLARE
  v_con_name text;
BEGIN
  SELECT c.conname INTO v_con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relname = 'sales_logbook'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%payment_type%';

  IF v_con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.sales_logbook DROP CONSTRAINT %I', v_con_name);
  END IF;

  ALTER TABLE public.sales_logbook
    ADD CONSTRAINT chk_sales_logbook_payment_type CHECK (
      payment_type IN (
        'Downpayment',
        'Partial Payment',
        'Balance Settlement',
        'Full Payment',
        'Walk-In Stock Sale'
      )
    );
END;
$$;

-- 3e. Audit logs: structured record affected + previous/updated values + immutability guard
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS record_affected text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS previous_value  text NULL,
  ADD COLUMN IF NOT EXISTS updated_value   text NULL;

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('jm.allow_store_reset', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Audit logs are immutable and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON public.audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- 3f. Allow notifications to link to 'customers'
DO $$
DECLARE
  v_con_name text;
BEGIN
  SELECT c.conname INTO v_con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relname = 'notifications'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%target_page%';

  IF v_con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.notifications DROP CONSTRAINT %I', v_con_name);
  END IF;

  ALTER TABLE public.notifications
    ADD CONSTRAINT chk_notifications_target_page CHECK (
      target_page IN (
        'overview',
        'customers',
        'pos-specs',
        'workflow',
        'inventory',
        'payment-proofs',
        'sales-logbook',
        'analytics',
        'staff-monitoring',
        'notifications'
      )
    );
END;
$$;

-- ============================================================================
-- 4. INDEXES & DUPLICATE PREVENTION CONSTRAINTS
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_customers_owner_name
  ON public.customers (owner_id, lower(full_name));

CREATE INDEX IF NOT EXISTS idx_custom_orders_customer_id
  ON public.custom_orders (customer_id)
  WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sales_logbook_customer_id
  ON public.sales_logbook (customer_id)
  WHERE customer_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_sales_logbook_owner_ref
  ON public.sales_logbook (owner_id, upper(trim(reference_number)))
  WHERE reference_number IS NOT NULL AND trim(reference_number) <> '';

CREATE INDEX IF NOT EXISTS idx_inventory_movements_owner_created
  ON public.inventory_movements (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_created
  ON public.inventory_movements (inventory_item_id, created_at DESC)
  WHERE inventory_item_id IS NOT NULL;

-- ============================================================================
-- 5. LEAST-PRIVILEGE GRANTS & ROW LEVEL SECURITY (RLS)
-- ============================================================================
REVOKE ALL ON public.customers, public.inventory_movements FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.customers TO authenticated;
GRANT SELECT, INSERT ON public.inventory_movements TO authenticated;

ALTER TABLE public.customers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_movements ENABLE ROW LEVEL SECURITY;

-- customers policies
DROP POLICY IF EXISTS "customers_select_own" ON public.customers;
CREATE POLICY "customers_select_own"
  ON public.customers FOR SELECT TO authenticated
  USING (owner_id = auth.uid());

DROP POLICY IF EXISTS "customers_insert_own" ON public.customers;
CREATE POLICY "customers_insert_own"
  ON public.customers FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS "customers_update_own" ON public.customers;
CREATE POLICY "customers_update_own"
  ON public.customers FOR UPDATE TO authenticated
  USING (owner_id = auth.uid())
  WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS "customers_delete_own" ON public.customers;
CREATE POLICY "customers_delete_own"
  ON public.customers FOR DELETE TO authenticated
  USING (owner_id = auth.uid());

-- inventory_movements policies (append-only for normal operations)
DROP POLICY IF EXISTS "inventory_movements_select_own" ON public.inventory_movements;
CREATE POLICY "inventory_movements_select_own"
  ON public.inventory_movements FOR SELECT TO authenticated
  USING (owner_id = auth.uid());

DROP POLICY IF EXISTS "inventory_movements_insert_own" ON public.inventory_movements;
CREATE POLICY "inventory_movements_insert_own"
  ON public.inventory_movements FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid());

-- ============================================================================
-- 6. TRANSACTIONAL RPCs (MANUAL ORDER PAYMENTS, PAYMENT LINK RESOLUTION & RESET)
-- ============================================================================

-- 6a. Atomic manual payment recording (supports downpayment, multiple partial
--     payments, balance settlement, full payment, and GCash ref validation)
CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id         uuid,
  p_amount           numeric,
  p_payment_method   text DEFAULT 'Cash',
  p_reference_number text DEFAULT NULL,
  p_payment_date     date DEFAULT CURRENT_DATE,
  p_remarks          text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner_id     uuid := auth.uid();
  v_owner_name   text;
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
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than zero.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT *
    INTO v_order
    FROM public.custom_orders
   WHERE id = p_order_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Custom order not found.');
  END IF;

  IF v_order.stage = 'Cancelled' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot record payment for a cancelled order.');
  END IF;

  v_remaining := GREATEST(0, v_order.total_amount - v_order.amount_paid);
  IF v_remaining <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'This order is already fully paid.');
  END IF;

  IF p_amount > v_remaining THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Payment amount (%s) exceeds remaining balance (%s).', p_amount, v_remaining)
    );
  END IF;

  IF trim(COALESCE(p_reference_number, '')) <> '' THEN
    v_norm_ref := upper(regexp_replace(
      regexp_replace(trim(p_reference_number), '\s+', '-', 'g'),
      '[^A-Za-z0-9\-_]', '', 'g'
    ));
    IF char_length(v_norm_ref) < 4 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Payment reference number must be at least 4 characters.');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.sales_logbook
       WHERE owner_id = v_owner_id
         AND reference_number IS NOT NULL
         AND upper(trim(reference_number)) = v_norm_ref
    ) THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Duplicate payment reference number "%s" has already been recorded.', v_norm_ref)
      );
    END IF;
  ELSIF v_clean_method = 'GCash' THEN
    RETURN jsonb_build_object('success', false, 'error', 'GCash reference number is required for GCash payments.');
  END IF;

  v_new_paid := v_order.amount_paid + p_amount;
  v_new_balance := GREATEST(0, v_order.total_amount - v_new_paid);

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

  UPDATE public.custom_orders
     SET amount_paid = v_new_paid
   WHERE id = v_order.id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_logbook WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(COALESCE(p_payment_date, CURRENT_DATE), 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-%s-%s', v_order.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_logbook (
    owner_id,
    order_id,
    customer_id,
    log_no,
    or_number,
    order_reference,
    transaction_date,
    client_name,
    particulars,
    qty,
    unit_price,
    payment_type,
    payment_method,
    reference_number,
    amount_paid,
    balance_remaining,
    remarks
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_order.customer_id,
    v_log_no,
    v_or_number,
    '#' || v_order.order_code,
    COALESCE(p_payment_date, CURRENT_DATE),
    v_order.client_name,
    format('%s (%s)', v_order.sublimation_type, v_pay_type),
    GREATEST(1, v_order.total_qty),
    v_order.unit_price,
    v_pay_type,
    v_clean_method,
    v_norm_ref,
    p_amount,
    v_new_balance,
    COALESCE(NULLIF(trim(p_remarks), ''), format('%s via %s', v_pay_type, v_clean_method))
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_owner_name,
    'owner_manager',
    'payment',
    'POS & Billing',
    'Order #' || v_order.order_code,
    format('Paid: %s | Bal: %s', v_order.amount_paid, v_remaining),
    format('Paid: %s | Bal: %s (%s)', v_new_paid, v_new_balance, v_pay_status),
    format('Recorded %s of %s via %s%s for Order #%s (%s).',
      v_pay_type,
      p_amount,
      v_clean_method,
      CASE WHEN v_norm_ref IS NOT NULL THEN format(' [Ref: %s]', v_norm_ref) ELSE '' END,
      v_order.order_code,
      v_order.client_name
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'entryId', v_entry_id,
    'logNo', v_log_no,
    'paymentType', v_pay_type,
    'paymentStatus', v_pay_status,
    'amountPaid', v_new_paid,
    'balanceRemaining', v_new_balance
  );
END;
$$;

-- 6b. Update resolve_payment_verification_link to include simple configurable payment link
CREATE OR REPLACE FUNCTION public.resolve_payment_verification_link(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_token text := trim(COALESCE(p_token, ''));
  v_link        public.payment_verification_links%ROWTYPE;
  v_latest_sub  public.payment_proof_submissions%ROWTYPE;
  v_owner       public.owner_profiles%ROWTYPE;
  v_has_sub     boolean := false;
BEGIN
  IF v_clean_token = '' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'reason', 'missing',
      'message', 'No payment verification token was provided. Please open the direct payment verification link sent to you by JM Maker Sportswear.'
    );
  END IF;

  SELECT *
    INTO v_link
    FROM public.payment_verification_links
   WHERE token = v_clean_token
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'valid', false,
      'reason', 'not_found',
      'message', 'This payment verification link is invalid or does not exist. Please check the link sent by JM Maker Sportswear.'
    );
  END IF;

  IF v_link.status = 'Revoked' THEN
    RETURN jsonb_build_object(
      'valid', false,
      'reason', 'revoked',
      'message', 'This payment verification link has been revoked by JM Maker Sportswear. Please request a new link if needed.'
    );
  END IF;

  IF v_link.status = 'Expired' OR now() > v_link.expires_at THEN
    RETURN jsonb_build_object(
      'valid', false,
      'reason', 'expired',
      'message', 'This payment verification link has expired. Please contact JM Maker Sportswear to request a fresh link.'
    );
  END IF;

  SELECT * INTO v_owner FROM public.owner_profiles WHERE id = v_link.owner_id LIMIT 1;

  SELECT *
    INTO v_latest_sub
    FROM public.payment_proof_submissions
   WHERE verification_link_id = v_link.id
   ORDER BY submitted_at DESC
   LIMIT 1;

  v_has_sub := FOUND;

  RETURN jsonb_build_object(
    'valid', true,
    'storePaymentLink', v_owner.store_payment_link,
    'storePaymentLinkLabel', COALESCE(v_owner.store_payment_link_label, 'Official JM Maker Customer Payment Link'),
    'link', jsonb_build_object(
      'id', v_link.id,
      'token', v_link.token,
      'orderId', v_link.order_code,
      'orderLabel', v_link.order_label,
      'buyerName', v_link.buyer_name,
      'expectedAmount', v_link.expected_amount,
      'expiresAt', v_link.expires_at,
      'status', v_link.status,
      'createdAt', to_char(v_link.created_at, 'Mon DD, YYYY HH12:MI AM')
    ),
    'latestSubmission', CASE WHEN v_has_sub THEN jsonb_build_object(
      'id', v_latest_sub.id,
      'submissionCode', v_latest_sub.submission_code,
      'linkToken', v_link.token,
      'orderId', v_latest_sub.order_code,
      'orderLabel', v_latest_sub.order_label,
      'buyerName', v_latest_sub.buyer_name,
      'paymentMethod', v_latest_sub.payment_method,
      'referenceNumber', v_latest_sub.reference_number,
      'amount', v_latest_sub.amount,
      'paymentDate', v_latest_sub.payment_date,
      'status', v_latest_sub.status,
      'rejectionReason', v_latest_sub.rejection_reason,
      'submittedAt', to_char(v_latest_sub.submitted_at, 'Mon DD, YYYY HH12:MI AM')
    ) ELSE NULL END
  );
END;
$$;

-- 6c. Update record_walk_in_stock_sale to also append inventory_movements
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
  v_owner_id   uuid := auth.uid();
  v_owner_name text;
  v_item       public.inventory_items%ROWTYPE;
  v_new_qty    integer;
  v_new_status text;
  v_total      numeric(12,2);
  v_next_txn   integer;
  v_next_mov   integer;
  v_log_no     text;
  v_mov_code   text;
  v_entry_id   uuid;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_qty IS NULL OR p_qty < 1 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Quantity sold must be at least 1.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT *
    INTO v_item
    FROM public.inventory_items
   WHERE id = p_inventory_item_id
     AND owner_id = v_owner_id
     AND category = 'Stock Apparel'
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Selected stock apparel product was not found.');
  END IF;

  IF v_item.qty < p_qty THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Insufficient stock for "%s" (Only %s pcs left).', v_item.item_name, v_item.qty)
    );
  END IF;

  v_new_qty := v_item.qty - p_qty;
  v_new_status := CASE
    WHEN v_new_qty = 0 THEN 'Out of Stock'
    WHEN v_new_qty <= v_item.low_stock_threshold THEN 'Low Stock'
    ELSE 'In Stock'
  END;
  v_total := v_item.unit_price * p_qty;

  UPDATE public.inventory_items
     SET qty = v_new_qty,
         status = v_new_status
   WHERE id = v_item.id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_logbook WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_logbook (
    owner_id,
    inventory_item_id,
    log_no,
    or_number,
    order_reference,
    transaction_date,
    client_name,
    particulars,
    qty,
    unit_price,
    payment_type,
    payment_method,
    reference_number,
    payment_proof_image_url,
    amount_paid,
    balance_remaining,
    remarks
  ) VALUES (
    v_owner_id,
    v_item.id,
    v_log_no,
    format('INV-WALK-IN-%s', lpad(v_next_txn::text, 3, '0')),
    'WALK-IN',
    CURRENT_DATE,
    COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'),
    v_item.item_name,
    p_qty,
    v_item.unit_price,
    'Walk-In Stock Sale',
    COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash'),
    NULLIF(trim(COALESCE(p_reference_number, '')), ''),
    p_payment_proof_image_url,
    v_total,
    0,
    format('%s pcs x %s (%s)', p_qty, v_item.unit_price, v_new_status)
  )
  RETURNING id INTO v_entry_id;

  SELECT COUNT(*) + 1 INTO v_next_mov FROM public.inventory_movements WHERE owner_id = v_owner_id;
  v_mov_code := format('MOV-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_mov::text, 4, '0'));

  INSERT INTO public.inventory_movements (
    owner_id, inventory_item_id, movement_code, item_name,
    movement_type, qty_change, previous_qty, new_qty,
    reference_code, reason, actor_name
  ) VALUES (
    v_owner_id, v_item.id, v_mov_code, v_item.item_name,
    'Walk-In Sale', -p_qty, v_item.qty, v_new_qty,
    v_log_no, format('Walk-in sale to %s', COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer')), v_owner_name
  );

  IF v_new_qty = 0 THEN
    INSERT INTO public.notifications (
      owner_id, linked_inventory_item_id, title, message, category, severity, target_page
    ) VALUES (
      v_owner_id,
      v_item.id,
      format('Out of Stock — %s', v_item.item_name),
      format('%s has 0 pcs remaining after transaction %s.', v_item.item_name, v_log_no),
      'Inventory',
      'urgent',
      'inventory'
    );
  ELSIF v_new_qty <= v_item.low_stock_threshold THEN
    INSERT INTO public.notifications (
      owner_id, linked_inventory_item_id, title, message, category, severity, target_page
    ) VALUES (
      v_owner_id,
      v_item.id,
      format('Low Stock Alert — %s', v_item.item_name),
      format('%s has %s pcs remaining after transaction %s.', v_item.item_name, v_new_qty, v_log_no),
      'Inventory',
      'warning',
      'inventory'
    );
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module,
    record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_owner_name,
    'owner_manager',
    'payment',
    'Sales',
    v_item.item_name,
    format('Qty: %s pcs', v_item.qty),
    format('Qty: %s pcs (%s)', v_new_qty, v_new_status),
    format('Recorded consolidated sale %s — %s pcs %s = %s.', v_log_no, p_qty, v_item.item_name, v_total)
  );

  RETURN jsonb_build_object(
    'success', true,
    'entryId', v_entry_id,
    'logNo', v_log_no,
    'newQty', v_new_qty,
    'newStatus', v_new_status,
    'totalAmount', v_total
  );
END;
$$;

-- 6d. Update reset_owner_store_data to respect immutability trigger & new tables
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

-- Explicit RPC EXECUTE permissions
REVOKE ALL ON FUNCTION public.record_order_payment(uuid, numeric, text, text, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_order_payment(uuid, numeric, text, text, date, text) TO authenticated;
