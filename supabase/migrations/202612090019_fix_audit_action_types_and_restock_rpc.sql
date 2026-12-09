-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 019:
-- ALIGN AUDIT LOG ACTION TYPES (`security` + `inventory_update`) FOR
-- CONCURRENT SESSION ENFORCEMENT & SIZE-SPECIFIC RESTOCKING RPCs
-- ============================================================================

ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS chk_audit_logs_action_type;

ALTER TABLE public.audit_logs
  ADD CONSTRAINT chk_audit_logs_action_type
  CHECK (
    action_type = ANY (
      ARRAY[
        'login'::text,
        'logout'::text,
        'order_update'::text,
        'task_update'::text,
        'inventory_update'::text,
        'price_change'::text,
        'payment'::text,
        'backup'::text,
        'staff_admin'::text,
        'security'::text,
        'system'::text
      ]
    )
  );

-- Update restock_inventory_item_by_size to emit canonical 'inventory_update' action_type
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
    v_owner_id, v_owner_name, 'owner_manager', 'inventory_update',
    'Finished Goods Inventory', v_item.item_name,
    format('Qty: %s', v_item.qty),
    format('Qty: %s (%s)', v_new_total, COALESCE(NULLIF(array_to_string(v_delta_parts, ', '), ''), v_new_size_info)),
    format('%s %s by size: %s -> %s pcs (%s).',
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
