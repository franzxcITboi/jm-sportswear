-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 011
-- 1. Sales Category Separation (Finished Goods vs Custom Orders) on sales_logbook
-- 2. Centralized Order Payment Status & Remaining Balance Auto-Sync on custom_orders
-- 3. Hardened Atomic Payment Proof Approval, Manual Order Payment & Walk-In Stock Sale RPCs
-- 4. Owner Email & Phone Verification Method Management (Max 3 Email + Max 3 Phone)
-- 5. Expanded Realtime Publication for Immediate Cross-Module Sync
-- Purely additive & idempotent — preserves 100% of existing production records.
-- ============================================================================

-- ============================================================================
-- 1. CUSTOM ORDERS: CENTRALIZED PAYMENT STATUS & REMAINING BALANCE COLUMNS
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'custom_orders' AND column_name = 'remaining_balance'
  ) THEN
    ALTER TABLE public.custom_orders
      ADD COLUMN remaining_balance numeric(12,2) NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'custom_orders' AND column_name = 'payment_status'
  ) THEN
    ALTER TABLE public.custom_orders
      ADD COLUMN payment_status text NOT NULL DEFAULT 'Unpaid';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_custom_orders_payment_status'
  ) THEN
    ALTER TABLE public.custom_orders
      ADD CONSTRAINT chk_custom_orders_payment_status
      CHECK (payment_status IN ('Unpaid', 'Partially Paid', 'Fully Paid'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_custom_orders_remaining_balance_nonneg'
  ) THEN
    ALTER TABLE public.custom_orders
      ADD CONSTRAINT chk_custom_orders_remaining_balance_nonneg
      CHECK (remaining_balance >= 0);
  END IF;
END;
$$;

-- Backfill existing custom_orders safely
UPDATE public.custom_orders
   SET remaining_balance = GREATEST(0, round(COALESCE(total_amount, 0) - LEAST(COALESCE(total_amount, 0), GREATEST(0, COALESCE(amount_paid, 0))), 2)),
       payment_status = CASE
         WHEN COALESCE(amount_paid, 0) <= 0 THEN 'Unpaid'
         WHEN COALESCE(total_amount, 0) > 0 AND COALESCE(amount_paid, 0) >= COALESCE(total_amount, 0) THEN 'Fully Paid'
         ELSE 'Partially Paid'
       END
 WHERE id IS NOT NULL;

-- Trigger function keeping custom_orders.remaining_balance and payment_status always authoritative
CREATE OR REPLACE FUNCTION public.compute_custom_order_payment_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_total numeric(12,2);
  v_paid  numeric(12,2);
BEGIN
  v_total := GREATEST(0, round(COALESCE(NEW.total_amount, 0), 2));
  v_paid  := LEAST(v_total, GREATEST(0, round(COALESCE(NEW.amount_paid, 0), 2)));

  NEW.total_amount := v_total;
  NEW.amount_paid := v_paid;
  NEW.remaining_balance := GREATEST(0, round(v_total - v_paid, 2));
  NEW.payment_status := CASE
    WHEN v_paid <= 0 THEN 'Unpaid'
    WHEN v_total > 0 AND v_paid >= v_total THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_custom_orders_sync_payment_fields'
  ) THEN
    CREATE TRIGGER trg_custom_orders_sync_payment_fields
      BEFORE INSERT OR UPDATE OF total_amount, amount_paid ON public.custom_orders
      FOR EACH ROW
      EXECUTE FUNCTION public.compute_custom_order_payment_fields();
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_custom_orders_owner_pay_status
  ON public.custom_orders (owner_id, payment_status);

-- ============================================================================
-- 2. SALES LOGBOOK: EXPLICIT SALES CATEGORY (FINISHED GOODS VS CUSTOM ORDERS)
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales_logbook' AND column_name = 'sales_category'
  ) THEN
    ALTER TABLE public.sales_logbook
      ADD COLUMN sales_category text NOT NULL DEFAULT 'custom_orders';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales_logbook' AND column_name = 'is_verified'
  ) THEN
    ALTER TABLE public.sales_logbook
      ADD COLUMN is_verified boolean NOT NULL DEFAULT true;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales_logbook' AND column_name = 'verified_at'
  ) THEN
    ALTER TABLE public.sales_logbook
      ADD COLUMN verified_at timestamptz DEFAULT now();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_sales_logbook_sales_category'
  ) THEN
    ALTER TABLE public.sales_logbook
      ADD CONSTRAINT chk_sales_logbook_sales_category
      CHECK (sales_category IN ('custom_orders', 'finished_goods'));
  END IF;
END;
$$;

-- Backfill existing sales_logbook rows accurately
UPDATE public.sales_logbook
   SET sales_category = CASE
         WHEN payment_type = 'Walk-In Stock Sale'
           OR inventory_item_id IS NOT NULL
           OR upper(COALESCE(order_reference, '')) = 'STOCK'
         THEN 'finished_goods'
         ELSE 'custom_orders'
       END,
       is_verified = true,
       verified_at = COALESCE(verified_at, recorded_at, created_at, now())
 WHERE id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sales_logbook_owner_category_date
  ON public.sales_logbook (owner_id, sales_category, transaction_date DESC);

-- ============================================================================
-- 3. HARDENED ATOMIC PAYMENT & SALES RPCs
-- ============================================================================

-- 3a. Approve Payment Proof (prevents double settlement & immediately syncs order + links)
CREATE OR REPLACE FUNCTION public.approve_payment_proof(p_submission_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner_id    uuid := auth.uid();
  v_owner_name  text;
  v_sub         public.payment_proof_submissions%ROWTYPE;
  v_order       public.custom_orders%ROWTYPE;
  v_has_order   boolean := false;
  v_prev_paid   numeric(12,2) := 0;
  v_remaining   numeric(12,2) := 0;
  v_new_paid    numeric(12,2) := 0;
  v_balance     numeric(12,2) := 0;
  v_pay_status  text := 'Fully Paid';
  v_qty         integer := 1;
  v_unit_price  numeric(10,2);
  v_particulars text;
  v_pay_type    text := 'Full Payment';
  v_next_txn    integer;
  v_log_no      text;
  v_or_number   text;
  v_existing_log uuid;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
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

  -- Check if already logged in sales_logbook (duplicate verification guard)
  SELECT id INTO v_existing_log
    FROM public.sales_logbook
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
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Duplicate payment detected: this submission or reference number has already been verified.'
    );
  END IF;

  v_unit_price := v_sub.amount;
  v_particulars := format('Verified Buyer Payment — Order #%s', v_sub.order_code);

  IF v_sub.order_id IS NOT NULL THEN
    SELECT * INTO v_order
      FROM public.custom_orders
     WHERE id = v_sub.order_id
       AND owner_id = v_owner_id
     FOR UPDATE;

    IF FOUND THEN
      v_has_order := true;
      IF v_order.stage = 'Cancelled' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Cannot verify payment for a cancelled order.');
      END IF;

      v_prev_paid := GREATEST(0, round(COALESCE(v_order.amount_paid, 0), 2));
      v_remaining := GREATEST(0, round(v_order.total_amount - v_prev_paid, 2));

      IF v_remaining <= 0 THEN
        RETURN jsonb_build_object(
          'success', false,
          'error', format('Order #%s is already fully PAID with no remaining balance.', v_order.order_code)
        );
      END IF;

      IF round(v_sub.amount, 2) > v_remaining THEN
        RETURN jsonb_build_object(
          'success', false,
          'error', format(
            'Submitted payment amount (₱%s) exceeds the current remaining balance (₱%s) of Order #%s.',
            to_char(v_sub.amount, 'FM999999990.00'),
            to_char(v_remaining, 'FM999999990.00'),
            v_order.order_code
          )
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

      -- Immediately keep any active payment links synchronized with new remaining balance
      IF v_balance <= 0 THEN
        UPDATE public.payment_verification_links
           SET status = 'Revoked'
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
         verified_by_id = v_owner_id,
         verified_by_name = v_owner_name,
         verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  UPDATE public.payment_verification_links
     SET status = 'Submitted'
   WHERE id = v_sub.verification_link_id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_logbook WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-%s-%s', v_sub.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_logbook (
    owner_id,
    order_id,
    payment_proof_id,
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
    sales_category,
    is_verified,
    verified_at,
    reference_number,
    payment_proof_image_url,
    amount_paid,
    balance_remaining,
    remarks
  ) VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_sub.id,
    v_log_no,
    v_or_number,
    '#' || v_sub.order_code,
    v_sub.payment_date,
    CASE WHEN v_has_order THEN v_order.client_name ELSE v_sub.buyer_name END,
    v_particulars,
    v_qty,
    v_unit_price,
    v_pay_type,
    v_sub.payment_method,
    'custom_orders',
    true,
    now(),
    v_sub.reference_number,
    v_sub.proof_image_url,
    v_sub.amount,
    v_balance,
    format('Approved payment proof %s by %s', v_sub.submission_code, v_owner_name)
  )
  ON CONFLICT (payment_proof_id) DO NOTHING;

  INSERT INTO public.notifications (
    owner_id, linked_order_id, linked_payment_proof_id,
    title, message, category, severity, target_page
  ) VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_sub.id,
    format('Payment Verified — %s', v_sub.submission_code),
    format('Verified %s payment (₱%s) for Order #%s. Status: %s.', v_sub.payment_method, to_char(v_sub.amount, 'FM999999990.00'), v_sub.order_code, CASE WHEN v_balance <= 0 THEN 'PAID' ELSE 'PARTIALLY PAID' END),
    'Orders & Payments',
    'success',
    'pos-specs'
  );

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_owner_name,
    'owner_manager',
    'payment',
    'Payment Verification',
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

-- 3b. Atomic Manual Order Payment RPC (with sales_category='custom_orders' & link sync)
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

  v_remaining := GREATEST(0, round(v_order.total_amount - v_order.amount_paid, 2));
  IF v_remaining <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'This order is already fully paid.');
  END IF;

  IF round(p_amount, 2) > v_remaining THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Payment amount (₱%s) exceeds remaining balance (₱%s).', to_char(p_amount, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00'))
    );
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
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

  UPDATE public.custom_orders
     SET amount_paid = v_new_paid
   WHERE id = v_order.id;

  -- Sync active payment links immediately
  IF v_new_balance <= 0 THEN
    UPDATE public.payment_verification_links
       SET status = 'Revoked'
     WHERE order_id = v_order.id
       AND owner_id = v_owner_id
       AND status = 'Active';
  ELSE
    UPDATE public.payment_verification_links
       SET expected_amount = v_new_balance
     WHERE order_id = v_order.id
       AND owner_id = v_owner_id
       AND status = 'Active';
  END IF;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_logbook WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-%s-%s', v_order.order_code, lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_logbook (
    owner_id, order_id, customer_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, v_order.id, v_order.customer_id, v_log_no, v_or_number, '#' || v_order.order_code,
    COALESCE(p_payment_date, CURRENT_DATE), v_order.client_name,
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

-- 3c. Atomic Walk-In Finished Goods Stock Sale RPC (records sales_category = 'finished_goods')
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
  v_owner_id     uuid := auth.uid();
  v_owner_name   text;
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
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Quantity sold must be at least 1.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_owner_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT * INTO v_item
    FROM public.inventory_items
   WHERE id = p_inventory_item_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Finished goods item not found.');
  END IF;

  IF v_item.category <> 'Stock Apparel' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only Finished Goods (Stock Apparel) items can be sold as finished goods sales.');
  END IF;

  IF v_item.qty < p_qty THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Insufficient stock for "%s": only %s pcs available.', v_item.item_name, v_item.qty)
    );
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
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

  UPDATE public.inventory_items
     SET qty = v_new_qty,
         status = v_new_status
   WHERE id = v_item.id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_logbook WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  v_or_number := format('INV-STOCK-%s', lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_logbook (
    owner_id, inventory_item_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, payment_proof_image_url, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id, v_item.id, v_log_no, v_or_number, 'STOCK',
    CURRENT_DATE, COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'),
    format('%s (%s)', v_item.item_name, COALESCE(NULLIF(v_item.size_info, ''), 'Assorted')),
    p_qty, COALESCE(v_item.unit_price, 0),
    'Walk-In Stock Sale', v_clean_method, 'finished_goods', true, now(),
    v_norm_ref, NULLIF(trim(COALESCE(p_payment_proof_image_url, '')), ''),
    v_total_amount, 0,
    format('Finished Goods Sale via %s (%s pcs)', v_clean_method, p_qty)
  )
  RETURNING id INTO v_entry_id;

  SELECT COUNT(*) + 1 INTO v_mov_seq FROM public.inventory_movements WHERE owner_id = v_owner_id;
  v_mov_code := format('MOV-%s-%s', to_char(CURRENT_DATE, 'YYYY'), lpad(v_mov_seq::text, 4, '0'));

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
      'Inventory',
      CASE WHEN v_new_status = 'Out of Stock' THEN 'urgent' ELSE 'warning' END,
      'inventory'
    );
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module, record_affected,
    previous_value, updated_value, action
  ) VALUES (
    v_owner_id, v_owner_name, 'owner_manager', 'payment',
    'Finished Goods Sales', v_item.item_name,
    format('Qty: %s', v_item.qty),
    format('Qty: %s | Sold: %s (₱%s)', v_new_qty, p_qty, to_char(v_total_amount, 'FM999999990.00')),
    format('Recorded finished goods sale %s: %s × %s pcs (₱%s via %s).', v_log_no, v_item.item_name, p_qty, to_char(v_total_amount, 'FM999999990.00'), v_clean_method)
  );

  RETURN jsonb_build_object(
    'success', true,
    'entryId', v_entry_id,
    'logNo', v_log_no,
    'orNumber', v_or_number,
    'totalAmount', v_total_amount,
    'remainingQty', v_new_qty,
    'stockStatus', v_new_status,
    'salesCategory', 'finished_goods'
  );
END;
$$;

-- 3d. Recalculate & reconcile an order's payment totals from verified sales_logbook rows
CREATE OR REPLACE FUNCTION public.recalculate_order_payment_status(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id    uuid := auth.uid();
  v_order       public.custom_orders%ROWTYPE;
  v_verified    numeric(12,2);
  v_new_paid    numeric(12,2);
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  SELECT * INTO v_order
    FROM public.custom_orders
   WHERE id = p_order_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order not found.');
  END IF;

  SELECT COALESCE(SUM(amount_paid), 0)
    INTO v_verified
    FROM public.sales_logbook
   WHERE owner_id = v_owner_id
     AND order_id = v_order.id
     AND is_verified = true;

  v_new_paid := LEAST(v_order.total_amount, GREATEST(0, round(v_verified, 2)));

  UPDATE public.custom_orders
     SET amount_paid = v_new_paid
   WHERE id = v_order.id
   RETURNING * INTO v_order;

  RETURN jsonb_build_object(
    'success', true,
    'orderId', v_order.id,
    'orderCode', v_order.order_code,
    'totalAmount', v_order.total_amount,
    'amountPaid', v_order.amount_paid,
    'remainingBalance', v_order.remaining_balance,
    'paymentStatus', v_order.payment_status
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.recalculate_order_payment_status(uuid) TO authenticated;

-- ============================================================================
-- 4. OWNER VERIFICATION METHODS TABLE (MAX 3 EMAILS + MAX 3 PHONES)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.owner_verification_methods (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                 uuid NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  method_type              text NOT NULL CHECK (method_type IN ('email', 'phone')),
  contact_value            text NOT NULL,
  normalized_value         text NOT NULL,
  label                    text NOT NULL DEFAULT '',
  is_verified              boolean NOT NULL DEFAULT false,
  is_primary               boolean NOT NULL DEFAULT false,
  verified_at              timestamptz,
  verification_code_hash   text,
  verification_expires_at  timestamptz,
  verification_attempts    integer NOT NULL DEFAULT 0 CHECK (verification_attempts >= 0),
  last_sent_at             timestamptz,
  send_window_started_at   timestamptz,
  send_window_count        integer NOT NULL DEFAULT 0 CHECK (send_window_count >= 0),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_owner_verification_methods_contact UNIQUE (owner_id, method_type, normalized_value)
);

CREATE INDEX IF NOT EXISTS idx_owner_verif_methods_owner_type
  ON public.owner_verification_methods (owner_id, method_type, is_primary DESC, created_at ASC);

-- Updated-at trigger
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_owner_verif_methods_updated_at'
  ) THEN
    CREATE TRIGGER trg_owner_verif_methods_updated_at
      BEFORE UPDATE ON public.owner_verification_methods
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END;
$$;

-- Enforce max 3 email + max 3 phone + preserve at least 1 verified recovery method
CREATE OR REPLACE FUNCTION public.enforce_owner_verification_method_limits()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_type_count     integer;
  v_other_verified integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT COUNT(*)
      INTO v_type_count
      FROM public.owner_verification_methods
     WHERE owner_id = NEW.owner_id
       AND method_type = NEW.method_type;

    IF v_type_count >= 3 THEN
      RAISE EXCEPTION 'Maximum of 3 % verification methods reached for this owner account.', NEW.method_type
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.is_verified THEN
      SELECT COUNT(*)
        INTO v_other_verified
        FROM public.owner_verification_methods
       WHERE owner_id = OLD.owner_id
         AND id <> OLD.id
         AND is_verified = true;

      IF v_other_verified = 0 THEN
        RAISE EXCEPTION 'At least one verified recovery method must remain active on your owner account.'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.is_verified AND NOT NEW.is_verified THEN
      SELECT COUNT(*)
        INTO v_other_verified
        FROM public.owner_verification_methods
       WHERE owner_id = OLD.owner_id
         AND id <> OLD.id
         AND is_verified = true;

      IF v_other_verified = 0 THEN
        RAISE EXCEPTION 'At least one verified recovery method must remain active before modifying your only verified contact.'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_enforce_owner_verif_method_limits'
  ) THEN
    CREATE TRIGGER trg_enforce_owner_verif_method_limits
      BEFORE INSERT OR UPDATE OR DELETE ON public.owner_verification_methods
      FOR EACH ROW EXECUTE FUNCTION public.enforce_owner_verification_method_limits();
  END IF;
END;
$$;

-- RLS & Least Privilege (InitPlan pattern)
REVOKE ALL ON public.owner_verification_methods FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.owner_verification_methods TO authenticated;
ALTER TABLE public.owner_verification_methods ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'owner_verification_methods' AND policyname = 'owner_verif_methods_select_own'
  ) THEN
    CREATE POLICY "owner_verif_methods_select_own"
      ON public.owner_verification_methods FOR SELECT TO authenticated
      USING (owner_id = (SELECT auth.uid()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'owner_verification_methods' AND policyname = 'owner_verif_methods_insert_own'
  ) THEN
    CREATE POLICY "owner_verif_methods_insert_own"
      ON public.owner_verification_methods FOR INSERT TO authenticated
      WITH CHECK (owner_id = (SELECT auth.uid()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'owner_verification_methods' AND policyname = 'owner_verif_methods_update_own'
  ) THEN
    CREATE POLICY "owner_verif_methods_update_own"
      ON public.owner_verification_methods FOR UPDATE TO authenticated
      USING (owner_id = (SELECT auth.uid()))
      WITH CHECK (owner_id = (SELECT auth.uid()));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'owner_verification_methods' AND policyname = 'owner_verif_methods_delete_own'
  ) THEN
    CREATE POLICY "owner_verif_methods_delete_own"
      ON public.owner_verification_methods FOR DELETE TO authenticated
      USING (owner_id = (SELECT auth.uid()));
  END IF;
END;
$$;

-- Idempotently seed each existing owner's primary authenticated Gmail into owner_verification_methods
INSERT INTO public.owner_verification_methods (
  owner_id, method_type, contact_value, normalized_value, label, is_verified, is_primary, verified_at
)
SELECT
  p.id,
  'email',
  lower(trim(p.email)),
  lower(trim(p.email)),
  'Primary Owner Gmail',
  true,
  true,
  COALESCE(p.created_at, now())
FROM public.owner_profiles p
WHERE p.email IS NOT NULL AND trim(p.email) <> ''
ON CONFLICT (owner_id, method_type, normalized_value) DO NOTHING;

-- 4a. Add verification method (ALWAYS starts unverified; enforces max 3 per type & uniqueness)
CREATE OR REPLACE FUNCTION public.add_owner_verification_method(
  p_method_type   text,
  p_contact_value text,
  p_label         text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id   uuid := auth.uid();
  v_type       text := lower(trim(COALESCE(p_method_type, '')));
  v_raw        text := trim(COALESCE(p_contact_value, ''));
  v_norm       text;
  v_digits     text;
  v_count      integer;
  v_inserted   public.owner_verification_methods%ROWTYPE;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner sign-in required.');
  END IF;

  IF v_type NOT IN ('email', 'phone') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Method type must be email or phone.');
  END IF;

  IF v_type = 'email' THEN
    v_norm := lower(v_raw);
    IF v_norm !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' THEN
      RETURN jsonb_build_object('success', false, 'error', 'Please enter a valid email address.');
    END IF;
  ELSE
    v_digits := regexp_replace(v_raw, '\D', '', 'g');
    IF v_digits ~ '^09\d{9}$' THEN
      v_norm := '+63' || substr(v_digits, 2);
    ELSIF v_digits ~ '^639\d{9}$' THEN
      v_norm := '+' || v_digits;
    ELSIF v_digits ~ '^9\d{9}$' THEN
      v_norm := '+63' || v_digits;
    ELSE
      RETURN jsonb_build_object('success', false, 'error', 'Please enter a valid Philippine mobile number (e.g., 09171234567 or +639171234567).');
    END IF;
    v_raw := v_norm;
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM public.owner_verification_methods
   WHERE owner_id = v_owner_id
     AND method_type = v_type;

  IF v_count >= 3 THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', CASE
        WHEN v_type = 'email' THEN 'Maximum of 3 email verification addresses reached. Remove or edit an existing email first.'
        ELSE 'Maximum of 3 phone verification numbers reached. Remove or edit an existing phone number first.'
      END
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.owner_verification_methods
     WHERE owner_id = v_owner_id
       AND method_type = v_type
       AND normalized_value = v_norm
  ) THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('This %s (%s) is already registered.', v_type, v_norm)
    );
  END IF;

  INSERT INTO public.owner_verification_methods (
    owner_id, method_type, contact_value, normalized_value, label, is_verified, is_primary
  ) VALUES (
    v_owner_id, v_type, v_raw, v_norm,
    COALESCE(NULLIF(trim(p_label), ''), CASE WHEN v_type = 'email' THEN 'Email Verification' ELSE 'Phone Verification' END),
    false,
    false
  )
  RETURNING * INTO v_inserted;

  INSERT INTO public.audit_logs (owner_id, action_type, module, record_affected, action)
  VALUES (
    v_owner_id, 'system', 'Account Security', v_norm,
    format('Added %s verification method %s (Unverified).', v_type, v_norm)
  );

  RETURN jsonb_build_object(
    'success', true,
    'method', jsonb_build_object(
      'id', v_inserted.id,
      'methodType', v_inserted.method_type,
      'contactValue', v_inserted.contact_value,
      'normalizedValue', v_inserted.normalized_value,
      'label', v_inserted.label,
      'isVerified', v_inserted.is_verified,
      'isPrimary', v_inserted.is_primary,
      'verifiedAt', v_inserted.verified_at,
      'createdAt', v_inserted.created_at
    )
  );
END;
$$;

-- 4b. Update verification method (resets to Unverified if contact value changes; blocks breaking last verified)
CREATE OR REPLACE FUNCTION public.update_owner_verification_method(
  p_method_id     uuid,
  p_contact_value text,
  p_label         text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id       uuid := auth.uid();
  v_cur            public.owner_verification_methods%ROWTYPE;
  v_raw            text := trim(COALESCE(p_contact_value, ''));
  v_norm           text;
  v_digits         text;
  v_contact_change boolean;
  v_other_verified integer;
  v_updated        public.owner_verification_methods%ROWTYPE;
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

  IF v_cur.method_type = 'email' THEN
    v_norm := lower(v_raw);
    IF v_norm !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' THEN
      RETURN jsonb_build_object('success', false, 'error', 'Please enter a valid email address.');
    END IF;
  ELSE
    v_digits := regexp_replace(v_raw, '\D', '', 'g');
    IF v_digits ~ '^09\d{9}$' THEN
      v_norm := '+63' || substr(v_digits, 2);
    ELSIF v_digits ~ '^639\d{9}$' THEN
      v_norm := '+' || v_digits;
    ELSIF v_digits ~ '^9\d{9}$' THEN
      v_norm := '+63' || v_digits;
    ELSE
      RETURN jsonb_build_object('success', false, 'error', 'Please enter a valid Philippine mobile number.');
    END IF;
    v_raw := v_norm;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.owner_verification_methods
     WHERE owner_id = v_owner_id
       AND method_type = v_cur.method_type
       AND normalized_value = v_norm
       AND id <> v_cur.id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', format('This %s (%s) is already registered.', v_cur.method_type, v_norm));
  END IF;

  v_contact_change := (v_norm <> v_cur.normalized_value);

  IF v_contact_change AND v_cur.is_verified THEN
    SELECT COUNT(*) INTO v_other_verified
      FROM public.owner_verification_methods
     WHERE owner_id = v_owner_id
       AND id <> v_cur.id
       AND is_verified = true;

    IF v_other_verified = 0 THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Cannot change your only verified recovery contact. Add and verify another contact first.'
      );
    END IF;
  END IF;

  UPDATE public.owner_verification_methods
     SET contact_value = v_raw,
         normalized_value = v_norm,
         label = COALESCE(NULLIF(trim(p_label), ''), v_cur.label),
         is_verified = CASE WHEN v_contact_change THEN false ELSE v_cur.is_verified END,
         verified_at = CASE WHEN v_contact_change THEN NULL ELSE v_cur.verified_at END,
         verification_code_hash = CASE WHEN v_contact_change THEN NULL ELSE v_cur.verification_code_hash END,
         verification_expires_at = CASE WHEN v_contact_change THEN NULL ELSE v_cur.verification_expires_at END,
         verification_attempts = CASE WHEN v_contact_change THEN 0 ELSE v_cur.verification_attempts END
   WHERE id = v_cur.id
   RETURNING * INTO v_updated;

  INSERT INTO public.audit_logs (owner_id, action_type, module, record_affected, previous_value, updated_value, action)
  VALUES (
    v_owner_id, 'system', 'Account Security', v_updated.normalized_value,
    v_cur.normalized_value, v_updated.normalized_value,
    format('Updated %s verification method.', v_cur.method_type)
  );

  RETURN jsonb_build_object(
    'success', true,
    'method', jsonb_build_object(
      'id', v_updated.id,
      'methodType', v_updated.method_type,
      'contactValue', v_updated.contact_value,
      'normalizedValue', v_updated.normalized_value,
      'label', v_updated.label,
      'isVerified', v_updated.is_verified,
      'isPrimary', v_updated.is_primary,
      'verifiedAt', v_updated.verified_at,
      'createdAt', v_updated.created_at
    )
  );
END;
$$;

-- 4c. Removal is handled directly via RLS-protected DELETE on owner_verification_methods
-- while enforce_owner_verification_method_limits() BEFORE DELETE guarantees >= 1 verified method remains.

-- 4d. Initiate OTP verification challenge (30s cooldown, 5/15m rate limit, 10m expiry, SHA-256 hash)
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
  v_win_start      timestamptz;
  v_win_count      integer;
  v_raw_hex        text;
  v_code_num       integer;
  v_code           text;
  v_hash           text;
  v_expires_at     timestamptz := v_now + interval '10 minutes';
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

  -- Enforce 30-second resend cooldown
  IF v_cur.last_sent_at IS NOT NULL AND v_now - v_cur.last_sent_at < interval '30 seconds' THEN
    v_cooldown_rem := CEIL(EXTRACT(EPOCH FROM (interval '30 seconds' - (v_now - v_cur.last_sent_at))));
    RETURN jsonb_build_object(
      'success', false,
      'cooldownSeconds', GREATEST(1, v_cooldown_rem),
      'error', format('Please wait %s seconds before requesting another verification code.', GREATEST(1, v_cooldown_rem))
    );
  END IF;

  -- Enforce 5 requests per 15-minute sliding window
  IF v_cur.send_window_started_at IS NULL OR v_now - v_cur.send_window_started_at >= interval '15 minutes' THEN
    v_win_start := v_now;
    v_win_count := 1;
  ELSE
    IF v_cur.send_window_count >= 5 THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Too many verification attempts. Please wait 15 minutes before trying again.'
      );
    END IF;
    v_win_start := v_cur.send_window_started_at;
    v_win_count := v_cur.send_window_count + 1;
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
         send_window_started_at = v_win_start,
         send_window_count = v_win_count
   WHERE id = v_cur.id;

  INSERT INTO public.audit_logs (owner_id, action_type, module, record_affected, action)
  VALUES (
    v_owner_id, 'system', 'Account Security', v_cur.normalized_value,
    format('Initiated verification challenge for %s (%s).', v_cur.method_type, v_cur.normalized_value)
  );

  RETURN jsonb_build_object(
    'success', true,
    'methodId', v_cur.id,
    'methodType', v_cur.method_type,
    'contactValue', v_cur.normalized_value,
    'expiresAt', v_expires_at,
    'cooldownSeconds', 30
  );
END;
$$;

-- 4e. Confirm OTP verification challenge (expiry + max 5 attempts + SHA-256 verification)
CREATE OR REPLACE FUNCTION public.confirm_verification_method_challenge(
  p_method_id uuid,
  p_code      text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id uuid := auth.uid();
  v_cur      public.owner_verification_methods%ROWTYPE;
  v_clean    text := regexp_replace(trim(COALESCE(p_code, '')), '\s+', '', 'g');
  v_hash     text;
  v_attempts integer;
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
    RETURN jsonb_build_object('success', true, 'alreadyVerified', true);
  END IF;

  IF v_cur.verification_code_hash IS NULL OR v_cur.verification_expires_at IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'No active verification challenge. Click "Verify" to request a new code.');
  END IF;

  IF now() > v_cur.verification_expires_at THEN
    UPDATE public.owner_verification_methods
       SET verification_code_hash = NULL,
           verification_expires_at = NULL
     WHERE id = v_cur.id;
    RETURN jsonb_build_object('success', false, 'error', 'Verification code has expired. Please request a new code.');
  END IF;

  IF v_cur.verification_attempts >= 5 THEN
    UPDATE public.owner_verification_methods
       SET verification_code_hash = NULL,
           verification_expires_at = NULL
     WHERE id = v_cur.id;
    RETURN jsonb_build_object('success', false, 'error', 'Maximum verification attempts exceeded. Please request a new code.');
  END IF;

  v_hash := encode(sha256(convert_to(v_cur.id::text || ':' || v_clean, 'UTF8')), 'hex');

  IF v_hash <> v_cur.verification_code_hash THEN
    v_attempts := v_cur.verification_attempts + 1;
    UPDATE public.owner_verification_methods
       SET verification_attempts = v_attempts,
           verification_code_hash = CASE WHEN v_attempts >= 5 THEN NULL ELSE verification_code_hash END
     WHERE id = v_cur.id;

    RETURN jsonb_build_object(
      'success', false,
      'attemptsRemaining', GREATEST(0, 5 - v_attempts),
      'error', format('Invalid verification code. %s attempt(s) remaining.', GREATEST(0, 5 - v_attempts))
    );
  END IF;

  UPDATE public.owner_verification_methods
     SET is_verified = true,
         verified_at = now(),
         verification_code_hash = NULL,
         verification_expires_at = NULL,
         verification_attempts = 0
   WHERE id = v_cur.id;

  INSERT INTO public.audit_logs (owner_id, action_type, module, record_affected, action)
  VALUES (
    v_owner_id, 'system', 'Account Security', v_cur.normalized_value,
    format('Verified %s recovery method %s.', v_cur.method_type, v_cur.normalized_value)
  );

  RETURN jsonb_build_object('success', true, 'methodId', v_cur.id, 'verifiedAt', now());
END;
$$;

-- 4f. Mark owner's authenticated Supabase Auth email as verified using verified JWT email claim
CREATE OR REPLACE FUNCTION public.mark_owner_auth_email_verified(p_method_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_owner_id  uuid := auth.uid();
  v_jwt_email text := lower(trim(COALESCE(auth.jwt() ->> 'email', '')));
  v_cur       public.owner_verification_methods%ROWTYPE;
BEGIN
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized.');
  END IF;

  SELECT * INTO v_cur
    FROM public.owner_verification_methods
   WHERE id = p_method_id
     AND owner_id = v_owner_id
     AND method_type = 'email'
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Email verification method not found.');
  END IF;

  IF v_jwt_email = '' OR v_jwt_email <> v_cur.normalized_value THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'This email does not match your currently authenticated Supabase Auth email.'
    );
  END IF;

  UPDATE public.owner_verification_methods
     SET is_verified = true,
         verified_at = now(),
         verification_code_hash = NULL,
         verification_expires_at = NULL,
         verification_attempts = 0
   WHERE id = v_cur.id;

  RETURN jsonb_build_object('success', true, 'methodId', v_cur.id, 'verifiedAt', now());
END;
$$;

GRANT EXECUTE ON FUNCTION public.add_owner_verification_method(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_owner_verification_method(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.initiate_verification_method_challenge(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_verification_method_challenge(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mark_owner_auth_email_verified(uuid) TO authenticated;

-- ============================================================================
-- 5. REALTIME PUBLICATION EXPANSION (IMMEDIATE CROSS-MODULE SYNC)
-- ============================================================================
DO $$
DECLARE
  v_tbl text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_tbl IN ARRAY ARRAY[
      'custom_orders',
      'sales_logbook',
      'payment_verification_links',
      'owner_verification_methods'
    ] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = v_tbl
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
      END IF;
    END LOOP;
  END IF;
END;
$$;
