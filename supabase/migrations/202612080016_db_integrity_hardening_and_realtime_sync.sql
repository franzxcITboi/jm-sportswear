-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 016:
-- MULTI-SELECT ARRAY SYNC, INTEGRITY CONSTRAINTS, INDEXES & REALTIME COVERAGE
--
-- 100% non-destructive, backward-compatible database hardening:
--   1. Adds structured PostgreSQL `text[]` array columns on `inventory_items`
--      (`color_options`, `specification_options`) and `custom_orders`
--      (`color_options`, `design_spec_options`) auto-populated via
--      BEFORE INSERT/UPDATE triggers from the existing multi-select text columns
--      (`color_info`, `product_description`, `colorway`, `design_details`) with
--      case-insensitive deduplication and GIN indexes for fast containment search.
--   2. Enforces progressive OTP rules (`request_sequence >= 1`,
--      `expiry_minutes IN (3, 5, 8)`) and `otp_request_count >= 0` at the
--      PostgreSQL CHECK constraint layer.
--   3. Adds targeted composite indexes for Sales History/Reports filtering
--      (`owner_id, sales_category, transaction_date DESC`) and OTP lookup
--      (`email_hash, purpose, created_at DESC`).
--   4. Adds `order_size_items` and `order_fulfillment_checklists` to the
--      `supabase_realtime` publication so size breakdowns and fulfillment
--      checkpoints synchronize live across all authorized owner accounts.
-- ============================================================================

-- 1. Pure immutable/stable parser helper for deduplicated multi-select arrays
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
  IF v_clean = '' OR lower(v_clean) IN ('standard', 'standard colorway', 'none', 'n/a') THEN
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

-- 2. Structured multi-select array columns on inventory_items
ALTER TABLE public.inventory_items
  ADD COLUMN IF NOT EXISTS color_options text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS specification_options text[] NOT NULL DEFAULT '{}'::text[];

CREATE OR REPLACE FUNCTION public.sync_inventory_multiselect_arrays()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.color_options := public.parse_multiselect_text_array(NEW.color_info, '[/,|•]+');
  NEW.specification_options := public.parse_multiselect_text_array(NEW.product_description, '[,|•]+');
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_inventory_items_sync_multiselect_arrays'
      AND tgrelid = 'public.inventory_items'::regclass
  ) THEN
    CREATE TRIGGER trg_inventory_items_sync_multiselect_arrays
      BEFORE INSERT OR UPDATE OF color_info, product_description
      ON public.inventory_items
      FOR EACH ROW
      EXECUTE FUNCTION public.sync_inventory_multiselect_arrays();
  END IF;
END $$;

-- Backfill existing inventory_items rows
UPDATE public.inventory_items
SET
  color_options = public.parse_multiselect_text_array(color_info, '[/,|•]+'),
  specification_options = public.parse_multiselect_text_array(product_description, '[,|•]+');

-- 3. Structured multi-select array columns on custom_orders
ALTER TABLE public.custom_orders
  ADD COLUMN IF NOT EXISTS color_options text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS design_spec_options text[] NOT NULL DEFAULT '{}'::text[];

CREATE OR REPLACE FUNCTION public.sync_custom_order_multiselect_arrays()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.color_options := public.parse_multiselect_text_array(NEW.colorway, '[/,|•]+');
  NEW.design_spec_options := public.parse_multiselect_text_array(NEW.design_details, '[,|•]+');
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_custom_orders_sync_multiselect_arrays'
      AND tgrelid = 'public.custom_orders'::regclass
  ) THEN
    CREATE TRIGGER trg_custom_orders_sync_multiselect_arrays
      BEFORE INSERT OR UPDATE OF colorway, design_details
      ON public.custom_orders
      FOR EACH ROW
      EXECUTE FUNCTION public.sync_custom_order_multiselect_arrays();
  END IF;
END $$;

-- Backfill existing custom_orders rows
UPDATE public.custom_orders
SET
  color_options = public.parse_multiselect_text_array(colorway, '[/,|•]+'),
  design_spec_options = public.parse_multiselect_text_array(design_details, '[,|•]+');

-- 4. GIN indexes for fast multi-select containment queries & composite reporting indexes
CREATE INDEX IF NOT EXISTS idx_inventory_items_color_options_gin
  ON public.inventory_items USING gin (color_options);

CREATE INDEX IF NOT EXISTS idx_inventory_items_spec_options_gin
  ON public.inventory_items USING gin (specification_options);

CREATE INDEX IF NOT EXISTS idx_custom_orders_color_options_gin
  ON public.custom_orders USING gin (color_options);

CREATE INDEX IF NOT EXISTS idx_custom_orders_design_spec_options_gin
  ON public.custom_orders USING gin (design_spec_options);

CREATE INDEX IF NOT EXISTS idx_sales_transactions_owner_category_date
  ON public.sales_transactions (owner_id, sales_category, transaction_date DESC);

CREATE INDEX IF NOT EXISTS idx_auth_email_otp_email_purpose_created
  ON public.auth_email_otp_challenges (email_hash, purpose, created_at DESC);

-- 5. Progressive OTP CHECK constraints (3m -> 5m -> 8m; non-negative counters)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_auth_otp_progressive_expiry'
      AND conrelid = 'public.auth_email_otp_challenges'::regclass
  ) THEN
    ALTER TABLE public.auth_email_otp_challenges
      ADD CONSTRAINT chk_auth_otp_progressive_expiry
      CHECK (request_sequence >= 1 AND expiry_minutes IN (3, 5, 8));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_auth_rate_limits_otp_request_count'
      AND conrelid = 'public.auth_rate_limits'::regclass
  ) THEN
    ALTER TABLE public.auth_rate_limits
      ADD CONSTRAINT chk_auth_rate_limits_otp_request_count
      CHECK (otp_request_count >= 0);
  END IF;
END $$;

-- 6. Complete Realtime synchronization coverage for order size items & fulfillment checklists
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'order_size_items'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.order_size_items;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'order_fulfillment_checklists'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.order_fulfillment_checklists;
  END IF;
END $$;
