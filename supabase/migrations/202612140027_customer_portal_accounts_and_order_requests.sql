-- ============================================================================
-- Migration 0027: Customer Account Portal, Custom Order Requests & Strict RLS
-- Non-destructive extension to the existing JM Maker Sportswear architecture:
--   1. Extends public.customers with auth_user_id, address, avatar_url, and
--      account_type so registered customer accounts live cleanly alongside
--      walk-in POS customers without granting owner/admin privileges.
--   2. Updates handle_new_owner_user() trigger so signups with role='customer'
--      register strictly in public.customers (NEVER in public.owner_profiles).
--   3. Grants authenticated customers read-only SELECT access to available
--      Finished Goods (category = 'Stock Apparel') and per-size stock counts.
--   4. Creates public.customer_order_requests (8-stage lifecycle + reference
--      file attachments + unique REQ-YYYY-NNNN code) and
--      public.customer_notifications with strict per-customer RLS.
--   5. Adds private storage bucket jm-store-customer-files scoped per customer
--      folder (<auth.uid()>/*) for custom order drawings/reference files.
-- ============================================================================

BEGIN;

-- 1. Extend public.customers for authenticated customer portal accounts
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS auth_user_id uuid UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS address text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS avatar_url text,
  ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'walk_in';

ALTER TABLE public.customers
  DROP CONSTRAINT IF EXISTS chk_customers_account_type;
ALTER TABLE public.customers
  ADD CONSTRAINT chk_customers_account_type
  CHECK (account_type IN ('walk_in', 'registered'));

CREATE INDEX IF NOT EXISTS idx_customers_auth_user_id
  ON public.customers (auth_user_id)
  WHERE auth_user_id IS NOT NULL;

-- 2. Helper function to check whether the signed-in user is a registered customer
CREATE OR REPLACE FUNCTION public.is_registered_customer()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT auth.uid() IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.owner_profiles op WHERE op.id = auth.uid()
    )
    AND EXISTS (
      SELECT 1 FROM public.customers c WHERE c.auth_user_id = auth.uid()
    );
$function$;

REVOKE ALL ON FUNCTION public.is_registered_customer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_registered_customer() TO authenticated;

-- 3. Update auth signup trigger to separate customer vs owner_manager accounts
CREATE OR REPLACE FUNCTION public.handle_new_owner_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_role        text := lower(trim(COALESCE(NEW.raw_user_meta_data ->> 'role', 'owner_manager')));
  v_owner_id    uuid;
  v_full_name   text;
  v_company     text;
  v_mobile      text;
  v_next_seq    integer;
  v_cust_code   text;
  v_cust_id     uuid;
BEGIN
  IF v_role = 'customer' THEN
    v_owner_id := public.get_store_workspace_owner_id();
    IF v_owner_id IS NULL THEN
      RETURN NEW;
    END IF;

    v_full_name := COALESCE(
      NULLIF(trim(NEW.raw_user_meta_data ->> 'full_name'), ''),
      NULLIF(trim(NEW.raw_user_meta_data ->> 'customer_name'), ''),
      split_part(COALESCE(NEW.email, 'Customer'), '@', 1)
    );
    IF char_length(v_full_name) < 2 THEN
      v_full_name := 'JM Customer';
    END IF;
    v_company := trim(COALESCE(NEW.raw_user_meta_data ->> 'company_name', NEW.raw_user_meta_data ->> 'organization', ''));
    v_mobile := trim(COALESCE(NEW.raw_user_meta_data ->> 'mobile_number', ''));

    SELECT COUNT(*) + 1 INTO v_next_seq
      FROM public.customers
     WHERE owner_id = v_owner_id;

    v_cust_code := format('CUST-%s', lpad(v_next_seq::text, 4, '0'));
    WHILE EXISTS (
      SELECT 1 FROM public.customers
       WHERE owner_id = v_owner_id AND customer_code = v_cust_code
    ) LOOP
      v_next_seq := v_next_seq + 1;
      v_cust_code := format('CUST-%s', lpad(v_next_seq::text, 4, '0'));
    END LOOP;

    INSERT INTO public.customers (
      owner_id, auth_user_id, customer_code, full_name,
      contact_number, email, organization, account_type
    ) VALUES (
      v_owner_id, NEW.id, v_cust_code, v_full_name,
      v_mobile, lower(COALESCE(NEW.email, '')), v_company, 'registered'
    )
    ON CONFLICT (auth_user_id) DO NOTHING
    RETURNING id INTO v_cust_id;

    RETURN NEW;
  END IF;

  INSERT INTO public.owner_profiles (id, owner_name, email)
  VALUES (
    NEW.id,
    COALESCE(
      NULLIF(trim(NEW.raw_user_meta_data ->> 'owner_name'), ''),
      'JM Maker Owner/Manager'
    ),
    lower(COALESCE(NEW.email, ''))
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$function$;

-- 4. Update OTP email lookup RPC to resolve both owner & customer names cleanly
CREATE OR REPLACE FUNCTION public.find_auth_user_by_email_for_otp(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_clean text := lower(trim(COALESCE(p_email, '')));
  v_user record;
BEGIN
  IF v_clean = '' THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  SELECT
    u.id,
    u.email,
    (u.email_confirmed_at IS NOT NULL) AS email_confirmed,
    CASE
      WHEN op.id IS NOT NULL THEN 'owner_manager'
      WHEN c.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data->>'role', '')) = 'customer' THEN 'customer'
      ELSE 'owner_manager'
    END AS account_role,
    COALESCE(
      NULLIF(trim(op.owner_name), ''),
      NULLIF(trim(c.full_name), ''),
      NULLIF(trim(u.raw_user_meta_data->>'full_name'), ''),
      NULLIF(trim(u.raw_user_meta_data->>'owner_name'), ''),
      'JM Maker User'
    ) AS display_name
  INTO v_user
  FROM auth.users u
  LEFT JOIN public.owner_profiles op ON op.id = u.id
  LEFT JOIN public.customers c ON c.auth_user_id = u.id
  WHERE lower(u.email) = v_clean
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'userId', v_user.id,
    'email', lower(v_user.email),
    'emailConfirmed', v_user.email_confirmed,
    'role', v_user.account_role,
    'ownerName', v_user.display_name
  );
END;
$function$;

-- 5. Create public.customer_order_requests table (8-stage custom order tracking)
CREATE TABLE IF NOT EXISTS public.customer_order_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES public.owner_profiles(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  customer_auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  reference_code text NOT NULL,
  customer_name text NOT NULL CHECK (char_length(trim(customer_name)) >= 2),
  company_name text NOT NULL DEFAULT '',
  contact_info text NOT NULL CHECK (char_length(trim(contact_info)) >= 4),
  product_description text NOT NULL CHECK (char_length(trim(product_description)) >= 3),
  requested_specs text NOT NULL DEFAULT '',
  color_options text[] NOT NULL DEFAULT '{}'::text[],
  design_spec_options text[] NOT NULL DEFAULT '{}'::text[],
  dimensions_or_sizes text NOT NULL DEFAULT '',
  size_breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
  quantity integer NOT NULL CHECK (quantity > 0 AND quantity <= 100000),
  unit_of_measurement text NOT NULL DEFAULT 'pcs' CHECK (unit_of_measurement IN ('pcs', 'sets', 'dozens', 'packs', 'boxes')),
  target_delivery_date date,
  additional_instructions text NOT NULL DEFAULT '',
  attachment_url text,
  attachment_name text,
  attachment_mime_type text,
  attachment_size_bytes integer CHECK (attachment_size_bytes IS NULL OR (attachment_size_bytes > 0 AND attachment_size_bytes <= 10485760)),
  status text NOT NULL DEFAULT 'Submitted' CHECK (
    status IN (
      'Submitted',
      'Under Review',
      'Quotation in Progress',
      'Quotation Sent',
      'Approved',
      'In Production',
      'Completed',
      'Cancelled'
    )
  ),
  quoted_amount numeric(12,2) CHECK (quoted_amount IS NULL OR quoted_amount >= 0),
  owner_response_notes text NOT NULL DEFAULT '',
  linked_order_id uuid REFERENCES public.custom_orders(id) ON DELETE SET NULL,
  status_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_customer_order_requests_owner_ref UNIQUE (owner_id, reference_code)
);

CREATE INDEX IF NOT EXISTS idx_customer_order_requests_auth_user
  ON public.customer_order_requests (customer_auth_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_order_requests_owner_status
  ON public.customer_order_requests (owner_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_order_requests_customer_id
  ON public.customer_order_requests (customer_id);

-- 6. Create public.customer_notifications table (per-customer isolated notifications)
CREATE TABLE IF NOT EXISTS public.customer_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  request_id uuid REFERENCES public.customer_order_requests(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(trim(title)) >= 1),
  message text NOT NULL CHECK (char_length(trim(message)) >= 1),
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'success', 'warning', 'urgent')),
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_notifications_auth_user
  ON public.customer_notifications (customer_auth_user_id, is_read, created_at DESC);

-- 7. Triggers for updated_at & status change customer notifications
CREATE OR REPLACE FUNCTION public.touch_customer_order_requests_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_customer_order_requests_updated_at ON public.customer_order_requests;
CREATE TRIGGER trg_customer_order_requests_updated_at
  BEFORE UPDATE ON public.customer_order_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.touch_customer_order_requests_updated_at();

CREATE OR REPLACE FUNCTION public.notify_customer_on_request_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO public.customer_notifications (
      customer_auth_user_id, customer_id, request_id, title, message, severity
    ) VALUES (
      NEW.customer_auth_user_id,
      NEW.customer_id,
      NEW.id,
      format('Order %s — %s', NEW.reference_code, NEW.status),
      CASE
        WHEN NEW.status = 'Quotation Sent' AND NEW.quoted_amount IS NOT NULL
          THEN format('Your custom order quotation is ready: ₱%s. %s', to_char(NEW.quoted_amount, 'FM999,999,990.00'), COALESCE(NULLIF(trim(NEW.owner_response_notes), ''), 'Review your order details below.'))
        WHEN NEW.status = 'Completed'
          THEN format('Your custom order request (%s) has been completed! Thank you for choosing JM Maker Sportswear.', NEW.product_description)
        WHEN NEW.status = 'Cancelled'
          THEN format('Order request %s has been marked Cancelled.', NEW.reference_code)
        ELSE format('Status for "%s" updated from %s to %s.', NEW.product_description, OLD.status, NEW.status)
      END,
      CASE
        WHEN NEW.status IN ('Approved', 'Completed', 'Quotation Sent') THEN 'success'
        WHEN NEW.status = 'Cancelled' THEN 'warning'
        ELSE 'info'
      END
    );
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_notify_customer_on_request_status_change ON public.customer_order_requests;
CREATE TRIGGER trg_notify_customer_on_request_status_change
  AFTER UPDATE OF status ON public.customer_order_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_customer_on_request_status_change();

-- 8. Table grants & Row Level Security (Strict per-customer isolation)
REVOKE ALL ON TABLE public.customer_order_requests, public.customer_notifications FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_order_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_notifications TO authenticated;

ALTER TABLE public.customer_order_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_notifications ENABLE ROW LEVEL SECURITY;

-- Customer own profile policies on public.customers
DROP POLICY IF EXISTS customers_self_select ON public.customers;
CREATE POLICY customers_self_select
  ON public.customers
  FOR SELECT
  TO authenticated
  USING (auth_user_id = (select auth.uid()));

DROP POLICY IF EXISTS customers_self_update ON public.customers;
CREATE POLICY customers_self_update
  ON public.customers
  FOR UPDATE
  TO authenticated
  USING (auth_user_id = (select auth.uid()))
  WITH CHECK (auth_user_id = (select auth.uid()));

-- Read-only Finished Goods catalog access for registered customers ONLY
DROP POLICY IF EXISTS inventory_items_customer_catalog_select ON public.inventory_items;
CREATE POLICY inventory_items_customer_catalog_select
  ON public.inventory_items
  FOR SELECT
  TO authenticated
  USING (
    category = 'Stock Apparel'
    AND public.is_registered_customer()
  );

DROP POLICY IF EXISTS inventory_item_sizes_customer_catalog_select ON public.inventory_item_sizes;
CREATE POLICY inventory_item_sizes_customer_catalog_select
  ON public.inventory_item_sizes
  FOR SELECT
  TO authenticated
  USING (
    public.is_registered_customer()
    AND EXISTS (
      SELECT 1
        FROM public.inventory_items ii
       WHERE ii.id = inventory_item_sizes.inventory_item_id
         AND ii.category = 'Stock Apparel'
    )
  );

-- Allow customer to view store custom_orders explicitly linked to their own customer_id
DROP POLICY IF EXISTS custom_orders_customer_self_select ON public.custom_orders;
CREATE POLICY custom_orders_customer_self_select
  ON public.custom_orders
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
        FROM public.customers c
       WHERE c.id = custom_orders.customer_id
         AND c.auth_user_id = (select auth.uid())
    )
  );

-- Customer Order Requests RLS
DROP POLICY IF EXISTS customer_order_requests_self_select ON public.customer_order_requests;
CREATE POLICY customer_order_requests_self_select
  ON public.customer_order_requests
  FOR SELECT
  TO authenticated
  USING (customer_auth_user_id = (select auth.uid()));

DROP POLICY IF EXISTS customer_order_requests_owner_all ON public.customer_order_requests;
CREATE POLICY customer_order_requests_owner_all
  ON public.customer_order_requests
  FOR ALL
  TO authenticated
  USING (public.is_authorized_store_admin())
  WITH CHECK (public.is_authorized_store_admin());

-- Customer Notifications RLS
DROP POLICY IF EXISTS customer_notifications_self_select ON public.customer_notifications;
CREATE POLICY customer_notifications_self_select
  ON public.customer_notifications
  FOR SELECT
  TO authenticated
  USING (customer_auth_user_id = (select auth.uid()));

DROP POLICY IF EXISTS customer_notifications_self_update ON public.customer_notifications;
CREATE POLICY customer_notifications_self_update
  ON public.customer_notifications
  FOR UPDATE
  TO authenticated
  USING (customer_auth_user_id = (select auth.uid()))
  WITH CHECK (customer_auth_user_id = (select auth.uid()));

DROP POLICY IF EXISTS customer_notifications_owner_all ON public.customer_notifications;
CREATE POLICY customer_notifications_owner_all
  ON public.customer_notifications
  FOR ALL
  TO authenticated
  USING (public.is_authorized_store_admin())
  WITH CHECK (public.is_authorized_store_admin());

-- 9. Atomic Customer RPCs
CREATE OR REPLACE FUNCTION public.ensure_customer_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_uid       uuid := auth.uid();
  v_user      record;
  v_owner_id  uuid;
  v_cust      public.customers%ROWTYPE;
  v_next_seq  integer;
  v_cust_code text;
  v_full_name text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  IF EXISTS (SELECT 1 FROM public.owner_profiles WHERE id = v_uid) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Owner account cannot initialize customer profile.');
  END IF;

  SELECT * INTO v_cust
    FROM public.customers
   WHERE auth_user_id = v_uid
   LIMIT 1;

  IF NOT FOUND THEN
    SELECT id, email, raw_user_meta_data
      INTO v_user
      FROM auth.users
     WHERE id = v_uid;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'User account not found.');
    END IF;

    v_owner_id := public.get_store_workspace_owner_id();
    IF v_owner_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Store workspace not initialized.');
    END IF;

    v_full_name := COALESCE(
      NULLIF(trim(v_user.raw_user_meta_data ->> 'full_name'), ''),
      NULLIF(trim(v_user.raw_user_meta_data ->> 'customer_name'), ''),
      split_part(COALESCE(v_user.email, 'Customer'), '@', 1)
    );
    IF char_length(v_full_name) < 2 THEN
      v_full_name := 'JM Customer';
    END IF;

    SELECT COUNT(*) + 1 INTO v_next_seq
      FROM public.customers
     WHERE owner_id = v_owner_id;

    v_cust_code := format('CUST-%s', lpad(v_next_seq::text, 4, '0'));
    WHILE EXISTS (
      SELECT 1 FROM public.customers
       WHERE owner_id = v_owner_id AND customer_code = v_cust_code
    ) LOOP
      v_next_seq := v_next_seq + 1;
      v_cust_code := format('CUST-%s', lpad(v_next_seq::text, 4, '0'));
    END LOOP;

    INSERT INTO public.customers (
      owner_id, auth_user_id, customer_code, full_name,
      contact_number, email, organization, account_type
    ) VALUES (
      v_owner_id,
      v_uid,
      v_cust_code,
      v_full_name,
      trim(COALESCE(v_user.raw_user_meta_data ->> 'mobile_number', '')),
      lower(COALESCE(v_user.email, '')),
      trim(COALESCE(v_user.raw_user_meta_data ->> 'company_name', v_user.raw_user_meta_data ->> 'organization', '')),
      'registered'
    )
    RETURNING * INTO v_cust;

    INSERT INTO public.customer_notifications (
      customer_auth_user_id, customer_id, title, message, severity
    ) VALUES (
      v_uid,
      v_cust.id,
      'Welcome to JM Maker Sportswear!',
      'Your customer account is active. Browse live Finished Goods stock or submit a Custom Order Request anytime.',
      'success'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'customer', jsonb_build_object(
      'id', v_cust.id,
      'customerCode', v_cust.customer_code,
      'fullName', v_cust.full_name,
      'companyName', v_cust.organization,
      'contactNumber', v_cust.contact_number,
      'email', v_cust.email,
      'address', v_cust.address,
      'avatarUrl', v_cust.avatar_url,
      'createdAt', v_cust.created_at
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ensure_customer_profile() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ensure_customer_profile() TO authenticated;

CREATE OR REPLACE FUNCTION public.submit_customer_order_request(
  p_customer_name text,
  p_company_name text DEFAULT '',
  p_contact_info text DEFAULT '',
  p_product_description text DEFAULT '',
  p_requested_specs text DEFAULT '',
  p_color_options text[] DEFAULT '{}'::text[],
  p_design_spec_options text[] DEFAULT '{}'::text[],
  p_dimensions_or_sizes text DEFAULT '',
  p_size_breakdown jsonb DEFAULT '{}'::jsonb,
  p_quantity integer DEFAULT 1,
  p_unit_of_measurement text DEFAULT 'pcs',
  p_target_delivery_date date DEFAULT NULL,
  p_additional_instructions text DEFAULT '',
  p_attachment_url text DEFAULT NULL,
  p_attachment_name text DEFAULT NULL,
  p_attachment_mime_type text DEFAULT NULL,
  p_attachment_size_bytes integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid         uuid := auth.uid();
  v_cust        public.customers%ROWTYPE;
  v_ph_today    date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_next_seq    integer;
  v_ref_code    text;
  v_clean_unit  text;
  v_inserted    public.customer_order_requests%ROWTYPE;
  v_init_hist   jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please sign in to your customer account first.');
  END IF;

  SELECT * INTO v_cust
    FROM public.customers
   WHERE auth_user_id = v_uid
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Customer profile not found. Please refresh or contact JM Maker.');
  END IF;

  IF char_length(trim(COALESCE(p_customer_name, ''))) < 2 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Customer name must be at least 2 characters.');
  END IF;
  IF char_length(trim(COALESCE(p_contact_info, ''))) < 4 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please provide valid contact information (mobile number or email).');
  END IF;
  IF char_length(trim(COALESCE(p_product_description, ''))) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please enter a product or item description (at least 3 characters).');
  END IF;
  IF p_quantity IS NULL OR p_quantity < 1 OR p_quantity > 100000 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Quantity required must be between 1 and 100,000.');
  END IF;

  v_clean_unit := lower(trim(COALESCE(p_unit_of_measurement, 'pcs')));
  IF v_clean_unit NOT IN ('pcs', 'sets', 'dozens', 'packs', 'boxes') THEN
    v_clean_unit := 'pcs';
  END IF;

  IF p_target_delivery_date IS NOT NULL AND p_target_delivery_date < v_ph_today THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target delivery date cannot be in the past.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('jm_cust_req:' || v_cust.owner_id::text));

  SELECT COUNT(*) + 1 INTO v_next_seq
    FROM public.customer_order_requests
   WHERE owner_id = v_cust.owner_id;

  v_ref_code := format('REQ-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  WHILE EXISTS (
    SELECT 1 FROM public.customer_order_requests
     WHERE owner_id = v_cust.owner_id AND reference_code = v_ref_code
  ) LOOP
    v_next_seq := v_next_seq + 1;
    v_ref_code := format('REQ-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_seq::text, 4, '0'));
  END LOOP;

  v_init_hist := jsonb_build_array(
    jsonb_build_object(
      'status', 'Submitted',
      'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
      'note', 'Custom order request submitted via Customer Account Portal.'
    )
  );

  INSERT INTO public.customer_order_requests (
    owner_id, customer_id, customer_auth_user_id, reference_code,
    customer_name, company_name, contact_info,
    product_description, requested_specs, color_options, design_spec_options,
    dimensions_or_sizes, size_breakdown, quantity, unit_of_measurement,
    target_delivery_date, additional_instructions,
    attachment_url, attachment_name, attachment_mime_type, attachment_size_bytes,
    status, status_history
  ) VALUES (
    v_cust.owner_id,
    v_cust.id,
    v_uid,
    v_ref_code,
    trim(p_customer_name),
    trim(COALESCE(p_company_name, '')),
    trim(p_contact_info),
    trim(p_product_description),
    trim(COALESCE(p_requested_specs, '')),
    COALESCE(p_color_options, '{}'::text[]),
    COALESCE(p_design_spec_options, '{}'::text[]),
    trim(COALESCE(p_dimensions_or_sizes, '')),
    COALESCE(p_size_breakdown, '{}'::jsonb),
    p_quantity,
    v_clean_unit,
    p_target_delivery_date,
    trim(COALESCE(p_additional_instructions, '')),
    NULLIF(trim(COALESCE(p_attachment_url, '')), ''),
    NULLIF(trim(COALESCE(p_attachment_name, '')), ''),
    NULLIF(trim(COALESCE(p_attachment_mime_type, '')), ''),
    p_attachment_size_bytes,
    'Submitted',
    v_init_hist
  )
  RETURNING * INTO v_inserted;

  -- Keep customer profile organization/contact synced if previously blank
  UPDATE public.customers
     SET organization = CASE WHEN trim(organization) = '' AND trim(COALESCE(p_company_name, '')) <> '' THEN trim(p_company_name) ELSE organization END,
         contact_number = CASE WHEN trim(contact_number) = '' AND trim(COALESCE(p_contact_info, '')) <> '' THEN trim(p_contact_info) ELSE contact_number END,
         updated_at = now()
   WHERE id = v_cust.id;

  -- Customer confirmation notification
  INSERT INTO public.customer_notifications (
    customer_auth_user_id, customer_id, request_id, title, message, severity
  ) VALUES (
    v_uid,
    v_cust.id,
    v_inserted.id,
    format('Request Submitted — %s', v_ref_code),
    format('Your custom order request for "%s" (%s %s) has been received and is awaiting review.', v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement),
    'success'
  );

  -- Owner alert notification in main dashboard
  INSERT INTO public.notifications (
    owner_id, title, message, category, severity, target_page
  ) VALUES (
    v_cust.owner_id,
    format('New Customer Order Request — %s', v_ref_code),
    format('%s (%s) submitted a custom order request: %s (%s %s).', v_inserted.customer_name, COALESCE(NULLIF(v_inserted.company_name, ''), v_inserted.contact_info), v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement),
    'Orders & Payments',
    'urgent',
    'pos-specs'
  );

  RETURN jsonb_build_object(
    'success', true,
    'request', row_to_json(v_inserted)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_customer_order_request(text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_customer_order_request(text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_customer_order_request(
  p_request_id uuid,
  p_reason text DEFAULT 'Cancelled by customer'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_req public.customer_order_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  SELECT * INTO v_req
    FROM public.customer_order_requests
   WHERE id = p_request_id
     AND customer_auth_user_id = v_uid
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order request not found.');
  END IF;

  IF v_req.status NOT IN ('Submitted', 'Under Review') THEN
    RETURN jsonb_build_object('success', false, 'error', format('Order %s is already "%s" and can no longer be cancelled directly.', v_req.reference_code, v_req.status));
  END IF;

  UPDATE public.customer_order_requests
     SET status = 'Cancelled',
         status_history = COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object(
             'status', 'Cancelled',
             'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
             'note', COALESCE(NULLIF(trim(p_reason), ''), 'Cancelled by customer')
           )
         )
   WHERE id = v_req.id;

  RETURN jsonb_build_object('success', true, 'referenceCode', v_req.reference_code);
END;
$function$;

REVOKE ALL ON FUNCTION public.cancel_customer_order_request(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cancel_customer_order_request(uuid, text) TO authenticated;

-- 10. Private Storage bucket for Customer Custom Order Reference Files (up to 10 MB)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'jm-store-customer-files',
  'jm-store-customer-files',
  false,
  10485760,
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO UPDATE
   SET public             = false,
       file_size_limit    = 10485760,
       allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

DROP POLICY IF EXISTS jm_customer_files_self_manage ON storage.objects;
CREATE POLICY jm_customer_files_self_manage
  ON storage.objects
  FOR ALL
  TO authenticated
  USING (
    bucket_id = 'jm-store-customer-files'
    AND (storage.foldername(name))[1] = (select auth.uid())::text
  )
  WITH CHECK (
    bucket_id = 'jm-store-customer-files'
    AND (storage.foldername(name))[1] = (select auth.uid())::text
  );

DROP POLICY IF EXISTS jm_customer_files_admin_read ON storage.objects;
CREATE POLICY jm_customer_files_admin_read
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'jm-store-customer-files'
    AND public.is_authorized_store_admin()
  );

COMMIT;
