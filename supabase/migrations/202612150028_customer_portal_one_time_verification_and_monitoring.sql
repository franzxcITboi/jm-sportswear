-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 0028:
-- ONE-TIME CUSTOMER ACCOUNT VERIFICATION, 10-STAGE LIFECYCLE, DELIVERY
-- TRACKING, CUSTOMER ACTIVITIES, TRANSACTION RLS & OWNER PORTAL ADMIN RPCs
-- ============================================================================

BEGIN;

-- 1. Extend public.customers with age and one-time verification tracking
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS age integer
    CHECK (age IS NULL OR (age >= 13 AND age <= 120)),
  ADD COLUMN IF NOT EXISTS is_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;

-- 2. Update auth.users signup trigger so customer registrations persist age,
--    complete address, phone number, and start with is_verified = false
CREATE OR REPLACE FUNCTION public.handle_new_owner_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_role      text;
  v_owner_id  uuid;
  v_next_seq  integer;
  v_cust_code text;
  v_full_name text;
  v_company   text;
  v_mobile    text;
  v_address   text;
  v_age_raw   text;
  v_age       integer;
BEGIN
  v_role := lower(trim(COALESCE(NEW.raw_user_meta_data ->> 'role', '')));

  IF v_role = 'customer' THEN
    SELECT id INTO v_owner_id
      FROM public.owner_profiles
     ORDER BY created_at ASC
     LIMIT 1;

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

    v_company := trim(COALESCE(
      NEW.raw_user_meta_data ->> 'company_name',
      NEW.raw_user_meta_data ->> 'organization',
      ''
    ));
    v_mobile := trim(COALESCE(
      NEW.raw_user_meta_data ->> 'mobile_number',
      NEW.raw_user_meta_data ->> 'phone_number',
      ''
    ));
    v_address := trim(COALESCE(
      NEW.raw_user_meta_data ->> 'complete_address',
      NEW.raw_user_meta_data ->> 'address',
      ''
    ));

    v_age_raw := trim(COALESCE(NEW.raw_user_meta_data ->> 'age', ''));
    IF v_age_raw ~ '^[0-9]+$' THEN
      v_age := LEAST(120, GREATEST(13, v_age_raw::integer));
    ELSE
      v_age := NULL;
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
      owner_id, auth_user_id, customer_code, full_name, age, address,
      contact_number, email, organization, account_type, is_verified, verified_at
    ) VALUES (
      v_owner_id, NEW.id, v_cust_code, v_full_name, v_age, v_address,
      v_mobile, lower(COALESCE(NEW.email, '')), v_company, 'registered', false, NULL
    )
    ON CONFLICT (auth_user_id) DO NOTHING;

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

-- 3. Automatically mark Customer account one-time verified (and confirm email
--    in auth.users) the moment their 6-digit SMTP OTP challenge succeeds
CREATE OR REPLACE FUNCTION public.handle_verified_customer_otp_challenge()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_cust public.customers%ROWTYPE;
BEGIN
  IF OLD.consumed_at IS NULL
     AND NEW.consumed_at IS NOT NULL
     AND NEW.consumed_at <= NEW.expires_at
     AND NEW.delivery_status = 'sent'
     AND COALESCE(NEW.failed_attempts, 0) < COALESCE(NEW.max_attempts, 5)
     AND NEW.user_id IS NOT NULL THEN

    UPDATE public.customers
       SET is_verified = true,
           verified_at = COALESCE(verified_at, now()),
           updated_at  = now()
     WHERE auth_user_id = NEW.user_id
    RETURNING * INTO v_cust;

    IF FOUND THEN
      UPDATE auth.users
         SET email_confirmed_at = COALESCE(email_confirmed_at, now()),
             updated_at         = now()
       WHERE id = NEW.user_id
         AND email_confirmed_at IS NULL;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_mark_customer_verified_on_otp ON public.auth_email_otp_challenges;
CREATE TRIGGER trg_mark_customer_verified_on_otp
  AFTER UPDATE OF consumed_at ON public.auth_email_otp_challenges
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_verified_customer_otp_challenge();

REVOKE ALL ON FUNCTION public.handle_verified_customer_otp_challenge() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_new_owner_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.notify_customer_on_request_status_change() FROM PUBLIC, anon, authenticated;

-- 4. Safe Pre-Login Account Role & One-Time Verification Check RPC
--    (Exposes zero PII or user IDs — only role routing & whether one-time OTP is still needed)
CREATE OR REPLACE FUNCTION public.check_account_login_mode(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_clean text := lower(trim(COALESCE(p_email, '')));
  v_rec   record;
BEGIN
  IF v_clean = '' THEN
    RETURN jsonb_build_object('exists', false);
  END IF;

  SELECT
    u.id,
    (op.id IS NOT NULL) AS is_owner,
    (c.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'customer') AS is_customer,
    COALESCE(c.is_verified, false) AS customer_verified
  INTO v_rec
  FROM auth.users u
  LEFT JOIN public.owner_profiles op ON op.id = u.id
  LEFT JOIN public.customers c ON c.auth_user_id = u.id
  WHERE lower(u.email) = v_clean
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('exists', false);
  END IF;

  IF v_rec.is_owner THEN
    RETURN jsonb_build_object(
      'exists', true,
      'role', 'owner_manager',
      'isVerified', true,
      'requiresOtp', true
    );
  END IF;

  RETURN jsonb_build_object(
    'exists', true,
    'role', 'customer',
    'isVerified', v_rec.customer_verified,
    'requiresOtp', NOT v_rec.customer_verified
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.check_account_login_mode(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_account_login_mode(text) TO anon, authenticated;

-- 5. Create public.customer_activities table (per-customer isolated activity feed)
CREATE TABLE IF NOT EXISTS public.customer_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  category text NOT NULL DEFAULT 'Account' CHECK (category IN ('Account', 'Order', 'Document', 'Catalog')),
  action text NOT NULL CHECK (char_length(trim(action)) >= 1),
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_activities_auth_user
  ON public.customer_activities (customer_auth_user_id, created_at DESC);

REVOKE ALL ON TABLE public.customer_activities FROM anon;
GRANT SELECT, INSERT ON TABLE public.customer_activities TO authenticated;
ALTER TABLE public.customer_activities ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_activities_self_select ON public.customer_activities;
CREATE POLICY customer_activities_self_select
  ON public.customer_activities
  FOR SELECT
  TO authenticated
  USING (
    customer_auth_user_id = (select auth.uid())
    OR public.is_authorized_store_admin()
  );

DROP POLICY IF EXISTS customer_activities_self_insert ON public.customer_activities;
CREATE POLICY customer_activities_self_insert
  ON public.customer_activities
  FOR INSERT
  TO authenticated
  WITH CHECK (customer_auth_user_id = (select auth.uid()));

-- 6. Expand public.customer_order_requests to support all 10 lifecycle statuses
--    plus delivery tracking columns
ALTER TABLE public.customer_order_requests
  DROP CONSTRAINT IF EXISTS customer_order_requests_status_check;

ALTER TABLE public.customer_order_requests
  ADD CONSTRAINT customer_order_requests_status_check
  CHECK (
    status IN (
      'Submitted',
      'Under Review',
      'Quotation in Progress',
      'Quotation Sent',
      'Approved',
      'In Production',
      'Ready for Delivery',
      'Dispatched',
      'Delivered',
      'Completed',
      'Cancelled'
    )
  );

ALTER TABLE public.customer_order_requests
  ADD COLUMN IF NOT EXISTS delivery_reference text,
  ADD COLUMN IF NOT EXISTS dispatch_date date,
  ADD COLUMN IF NOT EXISTS expected_delivery_date date,
  ADD COLUMN IF NOT EXISTS actual_delivery_date date;

-- 7. Strict per-customer read-only RLS on public.sales_transactions for Transaction Monitoring
DROP POLICY IF EXISTS sales_transactions_customer_self_select ON public.sales_transactions;
CREATE POLICY sales_transactions_customer_self_select
  ON public.sales_transactions
  FOR SELECT
  TO authenticated
  USING (
    customer_id IN (
      SELECT c.id FROM public.customers c
       WHERE c.auth_user_id = (select auth.uid())
    )
    OR order_id IN (
      SELECT o.id FROM public.custom_orders o
      JOIN public.customers c ON c.id = o.customer_id
      WHERE c.auth_user_id = (select auth.uid())
    )
  );

-- Allow 'customer-portal' in notifications.target_page
ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS chk_notifications_target_page;

ALTER TABLE public.notifications
  ADD CONSTRAINT chk_notifications_target_page
  CHECK (
    target_page IN (
      'overview',
      'customers',
      'customer-portal',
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

-- 8. Update public.ensure_customer_profile() to return age, address, verification status,
--    and log initial welcome activity
CREATE OR REPLACE FUNCTION public.ensure_customer_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_uid       uuid := auth.uid();
  v_cust      public.customers%ROWTYPE;
  v_user      record;
  v_owner_id  uuid;
  v_next_seq  integer;
  v_cust_code text;
  v_full_name text;
  v_age_raw   text;
  v_age       integer;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  IF public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Owner account cannot use customer profile endpoint.');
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

    v_age_raw := trim(COALESCE(v_user.raw_user_meta_data ->> 'age', ''));
    IF v_age_raw ~ '^[0-9]+$' THEN
      v_age := LEAST(120, GREATEST(13, v_age_raw::integer));
    ELSE
      v_age := NULL;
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
      owner_id, auth_user_id, customer_code, full_name, age, address,
      contact_number, email, organization, account_type, is_verified
    ) VALUES (
      v_owner_id,
      v_uid,
      v_cust_code,
      v_full_name,
      v_age,
      trim(COALESCE(v_user.raw_user_meta_data ->> 'complete_address', v_user.raw_user_meta_data ->> 'address', '')),
      trim(COALESCE(v_user.raw_user_meta_data ->> 'mobile_number', v_user.raw_user_meta_data ->> 'phone_number', '')),
      lower(COALESCE(v_user.email, '')),
      trim(COALESCE(v_user.raw_user_meta_data ->> 'company_name', v_user.raw_user_meta_data ->> 'organization', '')),
      'registered',
      false
    )
    RETURNING * INTO v_cust;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.customer_notifications WHERE customer_auth_user_id = v_uid
  ) THEN
    INSERT INTO public.customer_notifications (
      customer_auth_user_id, customer_id, title, message, severity
    ) VALUES (
      v_uid,
      v_cust.id,
      'Welcome to JM Maker Sportswear!',
      'Your customer account is active. Browse our Product Catalog or submit a Custom Order Request anytime.',
      'success'
    );

    INSERT INTO public.customer_activities (
      customer_auth_user_id, customer_id, category, action, detail
    ) VALUES (
      v_uid,
      v_cust.id,
      'Account',
      'Customer Account Verified',
      format('Registered customer profile %s (%s).', v_cust.customer_code, v_cust.full_name)
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'customer', jsonb_build_object(
      'id', v_cust.id,
      'customerCode', v_cust.customer_code,
      'fullName', v_cust.full_name,
      'age', v_cust.age,
      'completeAddress', COALESCE(v_cust.address, ''),
      'address', COALESCE(v_cust.address, ''),
      'phoneNumber', COALESCE(v_cust.contact_number, ''),
      'contactNumber', COALESCE(v_cust.contact_number, ''),
      'companyName', COALESCE(v_cust.organization, ''),
      'email', COALESCE(v_cust.email, ''),
      'avatarUrl', COALESCE(v_cust.avatar_url, ''),
      'isVerified', COALESCE(v_cust.is_verified, false),
      'verifiedAt', v_cust.verified_at,
      'createdAt', v_cust.created_at
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ensure_customer_profile() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ensure_customer_profile() TO authenticated;

-- 9. Update submit_customer_order_request & cancel_customer_order_request to also
--    set expected_delivery_date and append customer_activities entries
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
    RETURN jsonb_build_object('success', false, 'error', 'Customer profile not found. Please refresh or sign in again.');
  END IF;

  IF char_length(trim(COALESCE(p_customer_name, ''))) < 2 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Customer name must be at least 2 characters.');
  END IF;
  IF char_length(trim(COALESCE(p_contact_info, ''))) < 4 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please provide valid contact information.');
  END IF;
  IF char_length(trim(COALESCE(p_product_description, ''))) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please enter a product description (at least 3 characters).');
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
    target_delivery_date, expected_delivery_date, additional_instructions,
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

  UPDATE public.customers
     SET organization   = CASE WHEN trim(organization) = '' AND trim(COALESCE(p_company_name, '')) <> '' THEN trim(p_company_name) ELSE organization END,
         contact_number = CASE WHEN trim(contact_number) = '' AND trim(COALESCE(p_contact_info, '')) <> '' THEN trim(p_contact_info) ELSE contact_number END,
         updated_at     = now()
   WHERE id = v_cust.id;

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

  INSERT INTO public.customer_activities (
    customer_auth_user_id, customer_id, category, action, detail
  ) VALUES (
    v_uid,
    v_cust.id,
    'Order',
    format('Submitted %s', v_ref_code),
    format('%s (%s %s)', v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement)
  );

  INSERT INTO public.notifications (
    owner_id, title, message, category, severity, target_page
  ) VALUES (
    v_cust.owner_id,
    format('New Customer Order Request — %s', v_ref_code),
    format('%s (%s) submitted a custom order request: %s (%s %s).', v_inserted.customer_name, COALESCE(NULLIF(v_inserted.company_name, ''), v_inserted.contact_info), v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement),
    'Orders & Payments',
    'urgent',
    'customer-portal'
  );

  RETURN jsonb_build_object(
    'success', true,
    'request', row_to_json(v_inserted)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_customer_order_request(text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_customer_order_request(text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer) TO authenticated;

-- 10. Owner Admin RPCs for managing Customer Portal order requests & POS conversion
CREATE OR REPLACE FUNCTION public.owner_update_customer_order_request(
  p_request_id uuid,
  p_status text,
  p_quoted_amount numeric DEFAULT NULL,
  p_owner_notes text DEFAULT '',
  p_dispatch_date date DEFAULT NULL,
  p_expected_delivery_date date DEFAULT NULL,
  p_actual_delivery_date date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_req          public.customer_order_requests%ROWTYPE;
  v_updated      public.customer_order_requests%ROWTYPE;
  v_ph_today     date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_delivery_ref text;
  v_dispatch     date;
  v_actual       date;
BEGIN
  IF NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authorized Owner access required.');
  END IF;

  SELECT * INTO v_req
    FROM public.customer_order_requests
   WHERE id = p_request_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Customer order request not found.');
  END IF;

  IF p_status NOT IN (
    'Submitted', 'Under Review', 'Quotation in Progress', 'Quotation Sent',
    'Approved', 'In Production', 'Ready for Delivery', 'Dispatched',
    'Delivered', 'Completed', 'Cancelled'
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid order status.');
  END IF;

  v_delivery_ref := v_req.delivery_reference;
  IF p_status IN ('Ready for Delivery', 'Dispatched', 'Delivered', 'Completed')
     AND COALESCE(v_delivery_ref, '') = '' THEN
    v_delivery_ref := 'DLV-' || regexp_replace(v_req.reference_code, '^REQ-', '');
  END IF;

  v_dispatch := COALESCE(
    p_dispatch_date,
    CASE WHEN p_status = 'Dispatched' AND v_req.dispatch_date IS NULL THEN v_ph_today ELSE v_req.dispatch_date END
  );
  v_actual := COALESCE(
    p_actual_delivery_date,
    CASE WHEN p_status IN ('Delivered', 'Completed') AND v_req.actual_delivery_date IS NULL THEN v_ph_today ELSE v_req.actual_delivery_date END
  );

  UPDATE public.customer_order_requests
     SET status                 = p_status,
         quoted_amount          = CASE WHEN p_quoted_amount IS NOT NULL AND p_quoted_amount >= 0 THEN round(p_quoted_amount, 2) ELSE p_quoted_amount END,
         owner_response_notes   = trim(COALESCE(p_owner_notes, '')),
         delivery_reference     = v_delivery_ref,
         dispatch_date          = v_dispatch,
         expected_delivery_date = COALESCE(p_expected_delivery_date, v_req.expected_delivery_date, v_req.target_delivery_date),
         actual_delivery_date   = v_actual,
         status_history         = CASE
           WHEN p_status IS DISTINCT FROM v_req.status OR trim(COALESCE(p_owner_notes, '')) IS DISTINCT FROM trim(COALESCE(v_req.owner_response_notes, ''))
             THEN COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
               jsonb_build_object(
                 'status', p_status,
                 'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
                 'note', COALESCE(NULLIF(trim(p_owner_notes), ''), format('Updated by JM Maker to %s.', p_status))
               )
             )
           ELSE status_history
         END
   WHERE id = v_req.id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object('success', true, 'request', row_to_json(v_updated));
END;
$function$;

REVOKE ALL ON FUNCTION public.owner_update_customer_order_request(uuid, text, numeric, text, date, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.owner_update_customer_order_request(uuid, text, numeric, text, date, date, date) TO authenticated;

CREATE OR REPLACE FUNCTION public.owner_link_customer_request_to_order(
  p_request_id uuid,
  p_order_code text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_req       public.customer_order_requests%ROWTYPE;
  v_order     public.custom_orders%ROWTYPE;
  v_updated   public.customer_order_requests%ROWTYPE;
  v_next_stat text;
BEGIN
  IF NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authorized Owner access required.');
  END IF;

  SELECT * INTO v_req
    FROM public.customer_order_requests
   WHERE id = p_request_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Customer request not found.');
  END IF;

  SELECT * INTO v_order
    FROM public.custom_orders
   WHERE order_code = trim(COALESCE(p_order_code, ''))
     AND owner_id = v_req.owner_id
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Matching POS Custom Order not found in Supabase yet.');
  END IF;

  -- Ensure the POS order points to the exact registered customer_id so RLS exposes invoices/payments to them
  IF v_order.customer_id IS DISTINCT FROM v_req.customer_id THEN
    UPDATE public.custom_orders
       SET customer_id = v_req.customer_id
     WHERE id = v_order.id;
  END IF;

  v_next_stat := CASE
    WHEN v_req.status IN ('Submitted', 'Under Review', 'Quotation Sent') THEN 'Approved'
    ELSE v_req.status
  END;

  UPDATE public.customer_order_requests
     SET linked_order_id = v_order.id,
         quoted_amount   = COALESCE(quoted_amount, v_order.total_amount),
         status          = v_next_stat,
         status_history  = COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object(
             'status', v_next_stat,
             'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
             'note', format('Linked to JM Maker Production Order %s.', v_order.order_code)
           )
         )
   WHERE id = v_req.id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object('success', true, 'request', row_to_json(v_updated));
END;
$function$;

REVOKE ALL ON FUNCTION public.owner_link_customer_request_to_order(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.owner_link_customer_request_to_order(uuid, text) TO authenticated;

COMMIT;
