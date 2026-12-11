-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 017:
-- FINISHED GOODS MULTI-SELECT SIZES, SHARED STORAGE RLS, AND PAYMENT STATUS
-- SYNCHRONIZATION (PAID / VERIFIED + EXPLICIT OWNER-ONLY REVOCATION)
--
-- 100% non-destructive, idempotent, backward-compatible migration:
--   1. Adds `size_options text[]` + GIN index on `public.inventory_items`,
--      extends `sync_inventory_multiselect_arrays()` trigger to cover
--      `size_info`, `color_info`, and `product_description`, and backfills
--      existing rows without modifying or removing any inventory records.
--   2. Updates `jm-store-media` storage RLS policy so all authorized store
--      admins (`is_authorized_store_admin()`) can upload & view shared store
--      product photos without cross-admin RLS errors.
--   3. Extends `payment_verification_links.status` CHECK constraint to include
--      `'Verified'`, and backfills links with existing `'Approved'` proofs to
--      `'Verified'` (preserving explicitly `'Revoked'` links).
--   4. Updates `approve_payment_proof` and `record_order_payment` so confirmed
--      and settled payments mark links `'Verified'` (NEVER auto-revoking them).
--   5. Updates `resolve_payment_verification_link` and `submit_tokenized_payment_proof`
--      so verified links stay permanently valid & visible as PAID + VERIFIED
--      even after `expires_at` passes.
--   6. Adds owner-only atomic RPCs:
--      - `revoke_payment_proof_confirmation(p_submission_id, p_reason)`
--      - `revoke_payment_verification_link(p_link_id)`
-- ============================================================================

-- ============================================================================
-- 1. FINISHED GOODS MULTI-SELECT SIZES (`size_options text[]` + TRIGGER + GIN)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.parse_multiselect_text_array(
  p_raw text,
  p_split_regex text DEFAULT '[/,|•]+'
)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_clean text := btrim(coalesce(p_raw, ''));
  v_part  text;
  v_norm  text;
  v_out   text[] := '{}'::text[];
  v_seen  text[] := '{}'::text[];
BEGIN
  IF v_clean = '' OR lower(v_clean) IN ('standard', 'standard colorway', 'assorted', 'none', 'n/a') THEN
    RETURN '{}'::text[];
  END IF;

  FOR v_part IN
    SELECT btrim(regexp_replace(elem, '\s+', ' ', 'g'))
    FROM unnest(regexp_split_to_array(v_clean, p_split_regex)) AS elem
  LOOP
    IF v_part <> '' THEN
      v_norm := lower(v_part);
      IF NOT (v_norm = ANY(v_seen)) THEN
        v_seen := array_append(v_seen, v_norm);
        v_out  := array_append(v_out, v_part);
      END IF;
    END IF;
  END LOOP;

  RETURN v_out;
END;
$$;

ALTER TABLE public.inventory_items
  ADD COLUMN IF NOT EXISTS size_options text[] NOT NULL DEFAULT '{}'::text[];

CREATE OR REPLACE FUNCTION public.sync_inventory_multiselect_arrays()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.size_options := public.parse_multiselect_text_array(NEW.size_info, '[,/|•]+');
  NEW.color_options := public.parse_multiselect_text_array(NEW.color_info, '[/,|•]+');
  NEW.specification_options := public.parse_multiselect_text_array(NEW.product_description, '[,|•]+');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_inventory_items_sync_multiselect_arrays ON public.inventory_items;
CREATE TRIGGER trg_inventory_items_sync_multiselect_arrays
  BEFORE INSERT OR UPDATE OF size_info, color_info, product_description
  ON public.inventory_items
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_inventory_multiselect_arrays();

-- Safe backfill of existing inventory_items rows
UPDATE public.inventory_items
   SET size_options = public.parse_multiselect_text_array(size_info, '[,/|•]+'),
       color_options = public.parse_multiselect_text_array(color_info, '[/,|•]+'),
       specification_options = public.parse_multiselect_text_array(product_description, '[,|•]+');

CREATE INDEX IF NOT EXISTS idx_inventory_items_size_options_gin
  ON public.inventory_items USING gin (size_options);

-- ============================================================================
-- 2. SHARED-WORKSPACE STORAGE RLS ON `jm-store-media`
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'objects'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND policyname = 'jm_store_media_owner_manage'
    ) THEN
      ALTER POLICY "jm_store_media_owner_manage"
        ON storage.objects
        USING (
          bucket_id = 'jm-store-media'
          AND (
            public.is_authorized_store_admin()
            OR (storage.foldername(name))[1] = auth.uid()::text
          )
        )
        WITH CHECK (
          bucket_id = 'jm-store-media'
          AND (
            public.is_authorized_store_admin()
            OR (storage.foldername(name))[1] = auth.uid()::text
          )
        );
    END IF;
  END IF;
END $$;

-- ============================================================================
-- 3. EXTEND `payment_verification_links.status` TO SUPPORT `'Verified'`
--    AND BACKFILL EXISTING CONFIRMED PAYMENT LINKS SAFELY
-- ============================================================================

DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'public.payment_verification_links'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.payment_verification_links DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.payment_verification_links
    ADD CONSTRAINT chk_payment_verification_links_status
    CHECK (status IN ('Active', 'Submitted', 'Verified', 'Revoked', 'Expired'));
END $$;

-- Backfill links that already have an Approved proof (preserving explicitly Revoked links)
UPDATE public.payment_verification_links l
   SET status = 'Verified'
 WHERE l.status IN ('Active', 'Submitted')
   AND EXISTS (
     SELECT 1
       FROM public.payment_proof_submissions s
      WHERE s.verification_link_id = l.id
        AND s.status = 'Approved'
   );

-- Safely repair links that were previously auto-revoked solely by order settlement
-- (only when order is Fully Paid with 0 balance AND no explicit owner revocation log exists)
UPDATE public.payment_verification_links l
   SET status = 'Verified'
 WHERE l.status = 'Revoked'
   AND l.order_id IS NOT NULL
   AND EXISTS (
     SELECT 1
       FROM public.custom_orders o
      WHERE o.id = l.order_id
        AND o.payment_status = 'Fully Paid'
        AND o.remaining_balance <= 0
   )
   AND NOT EXISTS (
     SELECT 1
       FROM public.audit_logs a
      WHERE (a.related_order_id = l.order_id OR a.action ILIKE '%' || l.order_code || '%')
        AND a.action ILIKE '%revoked%'
   );

-- ============================================================================
-- 4. UPDATE `approve_payment_proof` — MARK VERIFIED, NEVER AUTO-REVOKE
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
  v_existing_log uuid;
  v_prev_paid    numeric(12,2) := 0;
  v_remaining    numeric(12,2) := 0;
  v_new_paid     numeric(12,2) := 0;
  v_balance      numeric(12,2) := 0;
  v_qty          integer := 1;
  v_unit_price   numeric(12,2) := 0;
  v_particulars  text;
  v_pay_type     text := 'Full Payment';
  v_pay_status   text := 'Fully Paid';
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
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

      -- Never auto-revoke payment links when balance settles; mark remaining active links Verified.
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

  -- Mark the verified submission's payment link permanently as Verified (PAID + VERIFIED)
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

-- ============================================================================
-- 5. UPDATE `record_order_payment` — MARK LINKS VERIFIED (NEVER AUTO-REVOKE)
-- ============================================================================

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

  -- Synchronize open payment links without auto-revoking them when order settles
  IF v_new_balance <= 0 THEN
    UPDATE public.payment_verification_links
       SET status = 'Verified'
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  ELSE
    UPDATE public.payment_verification_links
       SET expected_amount = v_new_balance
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

-- ============================================================================
-- 6. EXPLICIT OWNER-ONLY REVOCATION RPCs
-- ============================================================================

CREATE OR REPLACE FUNCTION public.revoke_payment_proof_confirmation(
  p_submission_id uuid,
  p_reason        text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_actor_id      uuid := auth.uid();
  v_owner_id      uuid;
  v_owner_name    text;
  v_reason        text := trim(COALESCE(p_reason, ''));
  v_sub           public.payment_proof_submissions%ROWTYPE;
  v_order         public.custom_orders%ROWTYPE;
  v_has_order     boolean := false;
  v_prev_paid     numeric(12,2) := 0;
  v_new_paid      numeric(12,2) := 0;
  v_new_balance   numeric(12,2) := 0;
  v_pay_status    text := 'Unpaid';
  v_removed_log   text := NULL;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only an authorized store owner can revoke payment confirmation.');
  END IF;

  IF char_length(v_reason) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please provide a clear revocation reason (at least 5 characters).');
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

  IF v_sub.status <> 'Approved' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only confirmed/verified payment proofs can be revoked.');
  END IF;

  IF v_sub.order_id IS NOT NULL THEN
    SELECT *
      INTO v_order
      FROM public.custom_orders
     WHERE id = v_sub.order_id
       AND owner_id = v_owner_id
     FOR UPDATE;

    IF FOUND THEN
      v_has_order := true;
      v_prev_paid := GREATEST(0, round(COALESCE(v_order.amount_paid, 0), 2));
      v_new_paid := GREATEST(0, round(v_prev_paid - round(v_sub.amount, 2), 2));
      v_new_balance := GREATEST(0, round(v_order.total_amount - v_new_paid, 2));
      v_pay_status := CASE
        WHEN v_new_paid <= 0 THEN 'Unpaid'
        WHEN v_new_balance <= 0 THEN 'Fully Paid'
        ELSE 'Partially Paid'
      END;

      UPDATE public.custom_orders
         SET amount_paid = v_new_paid
       WHERE id = v_order.id
       RETURNING * INTO v_order;
    END IF;
  END IF;

  -- Remove matching verified sales transaction created by this approval
  SELECT log_no
    INTO v_removed_log
    FROM public.sales_transactions
   WHERE owner_id = v_owner_id
     AND (
       payment_proof_id = v_sub.id
       OR remarks LIKE ('%' || v_sub.submission_code || '%')
     )
   LIMIT 1;

  DELETE FROM public.sales_transactions
   WHERE owner_id = v_owner_id
     AND (
       payment_proof_id = v_sub.id
       OR remarks LIKE ('%' || v_sub.submission_code || '%')
     );

  -- Mark proof revoked/rejected with explicit owner attribution
  UPDATE public.payment_proof_submissions
     SET status = 'Rejected',
         rejection_reason = 'Revoked by Owner: ' || v_reason,
         verified_by_id = v_actor_id,
         verified_by_name = v_owner_name,
         verified_at = now()
   WHERE id = v_sub.id
   RETURNING * INTO v_sub;

  -- Mark associated link explicitly Revoked
  UPDATE public.payment_verification_links
     SET status = 'Revoked'
   WHERE id = v_sub.verification_link_id;

  INSERT INTO public.notifications (
    owner_id, linked_order_id, linked_payment_proof_id,
    title, message, category, severity, target_page
  ) VALUES (
    v_owner_id,
    CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    v_sub.id,
    format('Payment Confirmation Revoked — %s', v_sub.submission_code),
    format('Owner revoked verified payment (₱%s) for Order #%s. Reason: %s', to_char(v_sub.amount, 'FM999999990.00'), v_sub.order_code, v_reason),
    'Orders & Payments',
    'warning',
    'payment-proofs'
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
    v_sub.submission_code,
    'PAID / VERIFIED',
    format('Revoked (%s)', v_pay_status),
    format('Explicitly revoked confirmed payment %s (₱%s) for Order #%s. Reason: %s', v_sub.submission_code, to_char(v_sub.amount, 'FM999999990.00'), v_sub.order_code, v_reason)
  );

  RETURN jsonb_build_object(
    'success', true,
    'submissionId', v_sub.id,
    'submissionCode', v_sub.submission_code,
    'orderId', CASE WHEN v_has_order THEN v_order.id ELSE NULL END,
    'orderCode', v_sub.order_code,
    'newAmountPaid', v_new_paid,
    'remainingBalance', v_new_balance,
    'paymentStatus', v_pay_status,
    'removedLogNo', v_removed_log
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_payment_verification_link(p_link_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_actor_id   uuid := auth.uid();
  v_owner_id   uuid;
  v_owner_name text;
  v_link       public.payment_verification_links%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only an authorized store owner can revoke payment links.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  SELECT owner_name INTO v_owner_name FROM public.owner_profiles WHERE id = v_actor_id;
  v_owner_name := COALESCE(v_owner_name, 'JM Maker Owner/Manager');

  SELECT *
    INTO v_link
    FROM public.payment_verification_links
   WHERE id = p_link_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment verification link not found.');
  END IF;

  IF v_link.status = 'Verified' OR EXISTS (
    SELECT 1
      FROM public.payment_proof_submissions s
     WHERE s.verification_link_id = v_link.id
       AND s.status = 'Approved'
  ) THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Cannot revoke a verified payment link directly. Use the explicit Revoke Confirmation action on the verified payment proof instead.'
    );
  END IF;

  UPDATE public.payment_verification_links
     SET status = 'Revoked'
   WHERE id = v_link.id;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_link.order_id,
    v_owner_name,
    'owner_manager',
    'payment',
    'Payment Links',
    v_link.order_label,
    v_link.status,
    'Revoked',
    format('Explicitly revoked unverified payment link for %s.', v_link.order_label)
  );

  RETURN jsonb_build_object('success', true, 'linkId', v_link.id);
END;
$$;

-- ============================================================================
-- 7. UPDATE BUYER PORTAL RPCs SO VERIFIED PAYMENTS STAY PERMANENTLY VISIBLE
-- ============================================================================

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

  SELECT * INTO v_owner FROM public.owner_profiles WHERE id = v_link.owner_id LIMIT 1;

  SELECT *
    INTO v_latest_sub
    FROM public.payment_proof_submissions
   WHERE verification_link_id = v_link.id
   ORDER BY submitted_at DESC
   LIMIT 1;

  v_has_sub := FOUND;

  -- Verified / confirmed links remain permanently valid even after expires_at passes
  IF v_link.status <> 'Verified' AND NOT (v_has_sub AND v_latest_sub.status = 'Approved') THEN
    IF v_link.status = 'Expired' OR now() > v_link.expires_at THEN
      RETURN jsonb_build_object(
        'valid', false,
        'reason', 'expired',
        'message', 'This payment verification link has expired. Please contact JM Maker Sportswear to request a fresh link.'
      );
    END IF;
  END IF;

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
      'submittedAt', to_char(v_inserted.submitted_at, 'Mon DD, YYYY HH12:MI AM')
    )
  );
END;
$$;

-- ============================================================================
-- 8. STRICT EXECUTION GRANTS
-- ============================================================================

REVOKE ALL ON FUNCTION public.approve_payment_proof(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_payment_proof(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.record_order_payment(uuid, numeric, text, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_payment(uuid, numeric, text, text, date, text) TO authenticated;

REVOKE ALL ON FUNCTION public.revoke_payment_proof_confirmation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_payment_proof_confirmation(uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.revoke_payment_verification_link(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_payment_verification_link(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.resolve_payment_verification_link(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_payment_verification_link(text) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.submit_tokenized_payment_proof(text, text, text, text, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_tokenized_payment_proof(text, text, text, text, text, integer, text) TO anon, authenticated;
