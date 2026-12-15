-- ============================================================================
-- JM MAKER SPORTSWEAR — MIGRATION 0029:
-- STAFF ACCOUNT RBAC, 4-PART COLOR PALETTE, SUGGESTED DESIGN CHANGES,
-- OWNER-CONFIGURABLE AUTHORIZED DISCOUNTS, AND ATOMIC ORDER & PAYMENT RPCS
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Extend public.staff_members & public.app_security_settings
-- ----------------------------------------------------------------------------
ALTER TABLE public.staff_members
  ADD COLUMN IF NOT EXISTS perm_discounts boolean NOT NULL DEFAULT true;

CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_members_auth_user_unique
  ON public.staff_members (auth_user_id)
  WHERE auth_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_staff_members_lower_email
  ON public.staff_members (lower(email))
  WHERE email IS NOT NULL;

ALTER TABLE public.app_security_settings
  ADD COLUMN IF NOT EXISTS authorized_discount_percentages integer[]
    NOT NULL DEFAULT ARRAY[0, 5, 10, 15, 20];

UPDATE public.app_security_settings
   SET authorized_discount_percentages = ARRAY[0, 5, 10, 15, 20]
 WHERE authorized_discount_percentages IS NULL
    OR cardinality(authorized_discount_percentages) = 0;

-- ----------------------------------------------------------------------------
-- 2. Extend public.customer_order_requests & public.custom_orders
--    (4-Part Color Palette, Design Suggestions, Order Source, Payment Breakdown)
-- ----------------------------------------------------------------------------
ALTER TABLE public.customer_order_requests
  ADD COLUMN IF NOT EXISTS product_sku text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS unit_price numeric(12,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  ADD COLUMN IF NOT EXISTS order_subtotal numeric(12,2) NOT NULL DEFAULT 0 CHECK (order_subtotal >= 0),
  ADD COLUMN IF NOT EXISTS discount_percentage numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_percentage >= 0 AND discount_percentage <= 100),
  ADD COLUMN IF NOT EXISTS discount_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  ADD COLUMN IF NOT EXISTS discount_authorized_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discount_authorized_by_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS initial_payment numeric(12,2) NOT NULL DEFAULT 0 CHECK (initial_payment >= 0),
  ADD COLUMN IF NOT EXISTS amount_paid numeric(12,2) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
  ADD COLUMN IF NOT EXISTS total_amount_due numeric(12,2) NOT NULL DEFAULT 0 CHECK (total_amount_due >= 0),
  ADD COLUMN IF NOT EXISTS remaining_balance numeric(12,2) NOT NULL DEFAULT 0 CHECK (remaining_balance >= 0),
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'Unpaid'
    CHECK (payment_status IN ('Unpaid', 'Partially Paid', 'Fully Paid')),
  ADD COLUMN IF NOT EXISTS fabric_base_color text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS font_color text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS jersey_number_color text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS additional_color_design text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS suggested_design_changes text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS suggested_design_changes_note text NOT NULL DEFAULT '';

ALTER TABLE public.custom_orders
  ADD COLUMN IF NOT EXISTS order_source text NOT NULL DEFAULT 'walk_in'
    CHECK (order_source IN ('online', 'walk_in')),
  ADD COLUMN IF NOT EXISTS order_subtotal numeric(12,2) NOT NULL DEFAULT 0 CHECK (order_subtotal >= 0),
  ADD COLUMN IF NOT EXISTS discount_percentage numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_percentage >= 0 AND discount_percentage <= 100),
  ADD COLUMN IF NOT EXISTS discount_authorized_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS discount_authorized_by_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS initial_payment numeric(12,2) NOT NULL DEFAULT 0 CHECK (initial_payment >= 0),
  ADD COLUMN IF NOT EXISTS fabric_base_color text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS font_color text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS jersey_number_color text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS additional_color_design text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS suggested_design_changes text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS suggested_design_changes_note text NOT NULL DEFAULT '';

-- Backfill existing custom_orders & customer_order_requests safely (non-destructive)
UPDATE public.custom_orders
   SET order_subtotal = GREATEST(0, round(COALESCE(total_amount, 0) + COALESCE(discount_amount, 0), 2)),
       remaining_balance = GREATEST(0, round(COALESCE(total_amount, 0) - COALESCE(amount_paid, 0), 2)),
       payment_status = CASE
         WHEN COALESCE(amount_paid, 0) <= 0 THEN 'Unpaid'
         WHEN COALESCE(total_amount, 0) > 0 AND COALESCE(amount_paid, 0) >= COALESCE(total_amount, 0) THEN 'Fully Paid'
         ELSE 'Partially Paid'
       END
 WHERE order_subtotal = 0 AND (COALESCE(total_amount, 0) > 0 OR COALESCE(discount_amount, 0) > 0);

UPDATE public.custom_orders o
   SET order_source = 'online'
 WHERE EXISTS (
   SELECT 1
     FROM public.customer_order_requests r
    WHERE r.linked_order_id = o.id
 );

UPDATE public.customer_order_requests r
   SET order_subtotal = COALESCE(o.order_subtotal, r.quoted_amount, 0),
       unit_price = CASE
         WHEN r.unit_price > 0 THEN r.unit_price
         WHEN o.unit_price IS NOT NULL AND o.unit_price > 0 THEN o.unit_price
         WHEN r.quoted_amount IS NOT NULL AND r.quantity > 0 THEN round(r.quoted_amount / r.quantity, 2)
         ELSE 0
       END,
       discount_percentage = COALESCE(o.discount_percentage, r.discount_percentage, 0),
       discount_amount = COALESCE(o.discount_amount, r.discount_amount, 0),
       initial_payment = COALESCE(o.initial_payment, r.initial_payment, 0),
       amount_paid = COALESCE(o.amount_paid, r.amount_paid, 0),
       total_amount_due = GREATEST(0, COALESCE(o.total_amount, r.quoted_amount, 0)),
       remaining_balance = GREATEST(
         0,
         COALESCE(o.total_amount, r.quoted_amount, 0) - COALESCE(o.amount_paid, r.amount_paid, 0)
       ),
       payment_status = CASE
         WHEN COALESCE(o.amount_paid, r.amount_paid, 0) <= 0 THEN 'Unpaid'
         WHEN COALESCE(o.total_amount, r.quoted_amount, 0) > 0
              AND COALESCE(o.amount_paid, r.amount_paid, 0) >= COALESCE(o.total_amount, r.quoted_amount, 0)
           THEN 'Fully Paid'
         ELSE 'Partially Paid'
       END
  FROM public.custom_orders o
 WHERE r.linked_order_id = o.id;

UPDATE public.customer_order_requests
   SET order_subtotal = GREATEST(0, COALESCE(quoted_amount, 0)),
       unit_price = CASE
         WHEN unit_price > 0 THEN unit_price
         WHEN COALESCE(quoted_amount, 0) > 0 AND quantity > 0 THEN round(quoted_amount / quantity, 2)
         ELSE 0
       END,
       total_amount_due = GREATEST(0, COALESCE(quoted_amount, 0) - COALESCE(discount_amount, 0)),
       remaining_balance = GREATEST(0, COALESCE(quoted_amount, 0) - COALESCE(discount_amount, 0) - COALESCE(amount_paid, 0))
 WHERE linked_order_id IS NULL
   AND order_subtotal = 0
   AND COALESCE(quoted_amount, 0) > 0;

-- ----------------------------------------------------------------------------
-- 3. Role & Permission Helpers (Owner vs Active Staff vs Registered Customer)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_staff_member()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT (select auth.uid()) IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.owner_profiles op WHERE op.id = (select auth.uid())
    )
    AND EXISTS (
      SELECT 1
        FROM public.staff_members sm
       WHERE sm.auth_user_id = (select auth.uid())
         AND sm.account_status = 'Active'
    );
$function$;

REVOKE ALL ON FUNCTION public.is_active_staff_member() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_active_staff_member() TO authenticated;

CREATE OR REPLACE FUNCTION public.has_staff_permission(p_perm text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid   uuid := auth.uid();
  v_clean text := lower(trim(COALESCE(p_perm, '')));
  v_staff public.staff_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  IF public.is_authorized_store_admin() THEN
    RETURN true;
  END IF;

  SELECT * INTO v_staff
    FROM public.staff_members
   WHERE auth_user_id = v_uid
     AND account_status = 'Active'
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  CASE v_clean
    WHEN 'pos' THEN RETURN COALESCE(v_staff.perm_pos, false);
    WHEN 'orders' THEN RETURN COALESCE(v_staff.perm_orders, false);
    WHEN 'inventory' THEN RETURN COALESCE(v_staff.perm_inventory, false);
    WHEN 'payments' THEN RETURN COALESCE(v_staff.perm_payments, false);
    WHEN 'discounts' THEN RETURN COALESCE(v_staff.perm_discounts, false);
    WHEN 'reports' THEN RETURN COALESCE(v_staff.perm_reports, false);
    ELSE RETURN false;
  END CASE;
END;
$function$;

REVOKE ALL ON FUNCTION public.has_staff_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.has_staff_permission(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.is_registered_customer()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT (select auth.uid()) IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.owner_profiles op WHERE op.id = (select auth.uid())
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.staff_members sm WHERE sm.auth_user_id = (select auth.uid())
    )
    AND EXISTS (
      SELECT 1 FROM public.customers c WHERE c.auth_user_id = (select auth.uid())
    );
$function$;

CREATE OR REPLACE FUNCTION public.touch_staff_last_login()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid   uuid := auth.uid();
  v_staff public.staff_members%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  UPDATE public.staff_members
     SET last_login_at = now(),
         updated_at    = now()
   WHERE auth_user_id = v_uid
     AND account_status = 'Active'
  RETURNING * INTO v_staff;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Active staff account not found.');
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'staffId', v_staff.id,
    'staffCode', v_staff.staff_code
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.touch_staff_last_login() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.touch_staff_last_login() TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Update Auth Trigger & Account Role Resolution Functions
--    (Ensures Staff users never land in owner_profiles or customers)
-- ----------------------------------------------------------------------------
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

  -- Staff accounts are linked explicitly to public.staff_members by Owner provisioning
  IF v_role = 'staff' THEN
    RETURN NEW;
  END IF;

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

REVOKE ALL ON FUNCTION public.handle_new_owner_user() FROM PUBLIC, anon, authenticated;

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
    (sm.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'staff') AS is_staff,
    COALESCE(sm.account_status, 'Inactive') AS staff_status,
    (c.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'customer') AS is_customer,
    COALESCE(c.is_verified, false) AS customer_verified
  INTO v_rec
  FROM auth.users u
  LEFT JOIN public.owner_profiles op ON op.id = u.id
  LEFT JOIN public.staff_members sm ON sm.auth_user_id = u.id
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

  IF v_rec.is_staff THEN
    RETURN jsonb_build_object(
      'exists', true,
      'role', 'staff',
      'isVerified', true,
      'requiresOtp', false,
      'accountStatus', v_rec.staff_status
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

CREATE OR REPLACE FUNCTION public.find_auth_user_by_email_for_otp(p_email text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
DECLARE
  v_clean text := lower(trim(COALESCE(p_email, '')));
  v_user  record;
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
      WHEN sm.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'staff' THEN 'staff'
      WHEN c.id IS NOT NULL OR lower(COALESCE(u.raw_user_meta_data ->> 'role', '')) = 'customer' THEN 'customer'
      ELSE 'owner_manager'
    END AS account_role,
    COALESCE(
      NULLIF(trim(op.owner_name), ''),
      NULLIF(trim(sm.full_name), ''),
      NULLIF(trim(c.full_name), ''),
      NULLIF(trim(u.raw_user_meta_data ->> 'full_name'), ''),
      NULLIF(trim(u.raw_user_meta_data ->> 'owner_name'), ''),
      'JM Maker User'
    ) AS display_name
  INTO v_user
  FROM auth.users u
  LEFT JOIN public.owner_profiles op ON op.id = u.id
  LEFT JOIN public.staff_members sm ON sm.auth_user_id = u.id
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

  IF public.is_authorized_store_admin() OR EXISTS (
    SELECT 1 FROM public.staff_members sm WHERE sm.auth_user_id = v_uid
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Owner and Staff accounts cannot use customer profile endpoint.');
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

-- ----------------------------------------------------------------------------
-- 5. Owner-Configurable Authorized Discount Percentage RPCs
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_authorized_discount_percentages()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_owner_id uuid;
  v_raw      integer[];
  v_clean    integer[];
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_owner_id IS NOT NULL THEN
    SELECT authorized_discount_percentages
      INTO v_raw
      FROM public.app_security_settings
     WHERE owner_id = v_owner_id;
  END IF;

  IF v_raw IS NULL OR cardinality(v_raw) = 0 THEN
    v_raw := ARRAY[0, 5, 10, 15, 20];
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT val
      FROM unnest(v_raw || ARRAY[0]) AS val
     WHERE val >= 0 AND val <= 90
     ORDER BY val ASC
  ) INTO v_clean;

  RETURN jsonb_build_object(
    'success', true,
    'percentages', to_jsonb(COALESCE(v_clean, ARRAY[0, 5, 10, 15, 20]))
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_authorized_discount_percentages() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_authorized_discount_percentages() TO authenticated;

CREATE OR REPLACE FUNCTION public.update_authorized_discount_percentages(
  p_percentages integer[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id   uuid := auth.uid();
  v_owner_id   uuid;
  v_owner_name text;
  v_prev       integer[];
  v_clean      integer[];
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_authorized_store_admin() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only the Owner can configure discount percentages.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Workspace owner profile not initialized.');
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT val
      FROM unnest(COALESCE(p_percentages, ARRAY[]::integer[]) || ARRAY[0]) AS val
     WHERE val IS NOT NULL AND val >= 0 AND val <= 90
     ORDER BY val ASC
  ) INTO v_clean;

  IF v_clean IS NULL OR cardinality(v_clean) = 0 THEN
    v_clean := ARRAY[0];
  END IF;

  INSERT INTO public.app_security_settings (
    owner_id, max_concurrent_sessions, session_inactivity_minutes, authorized_discount_percentages
  ) VALUES (
    v_owner_id, 3, 15, v_clean
  )
  ON CONFLICT (owner_id) DO NOTHING;

  SELECT authorized_discount_percentages
    INTO v_prev
    FROM public.app_security_settings
   WHERE owner_id = v_owner_id;

  UPDATE public.app_security_settings
     SET authorized_discount_percentages = v_clean,
         updated_at = now()
   WHERE owner_id = v_owner_id;

  SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
    INTO v_owner_name
    FROM public.owner_profiles
   WHERE id = v_actor_id;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module,
    record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    COALESCE(v_owner_name, 'JM Maker Owner/Manager'),
    'owner_manager',
    'price_change',
    'Discount Configuration',
    'Authorized Discount Percentages',
    array_to_string(COALESCE(v_prev, ARRAY[0]), '%, ') || '%',
    array_to_string(v_clean, '%, ') || '%',
    format('Updated authorized discount percentage options to [%s%%].', array_to_string(v_clean, '%, '))
  );

  RETURN jsonb_build_object(
    'success', true,
    'percentages', to_jsonb(v_clean)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_authorized_discount_percentages(integer[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_authorized_discount_percentages(integer[]) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. Customer Custom Order Submission RPC (4-Part Color Palette, Design
--    Suggestions, Separate Order Submission vs Payment Breakdown)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.submit_customer_order_request(
  text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer
);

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
  p_attachment_size_bytes integer DEFAULT NULL,
  p_product_sku text DEFAULT '',
  p_unit_price numeric DEFAULT 0,
  p_fabric_base_color text DEFAULT '',
  p_font_color text DEFAULT '',
  p_jersey_number_color text DEFAULT '',
  p_additional_color_design text DEFAULT '',
  p_suggested_design_changes text DEFAULT '',
  p_suggested_design_changes_note text DEFAULT ''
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
  v_unit_price  numeric(12,2);
  v_subtotal    numeric(12,2);
  v_colors      text[];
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
    RETURN jsonb_build_object('success', false, 'error', 'Please select or enter a product description.');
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

  v_unit_price := GREATEST(0, round(COALESCE(p_unit_price, 0), 2));
  v_subtotal := GREATEST(0, round(p_quantity * v_unit_price, 2));

  v_colors := COALESCE(p_color_options, '{}'::text[]);
  IF cardinality(v_colors) = 0 THEN
    SELECT ARRAY(
      SELECT elem
        FROM unnest(ARRAY[
          NULLIF(trim(COALESCE(p_fabric_base_color, '')), ''),
          NULLIF(trim(COALESCE(p_font_color, '')), ''),
          NULLIF(trim(COALESCE(p_jersey_number_color, '')), ''),
          NULLIF(trim(COALESCE(p_additional_color_design, '')), '')
        ]) AS elem
       WHERE elem IS NOT NULL
    ) INTO v_colors;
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
      'note', 'Custom order submitted via Customer Account Portal (Unpaid — awaiting quotation/payment confirmation).'
    )
  );

  -- Section 6 rules:
  -- Default discount = 0%, initial_payment = 0, amount_paid = 0,
  -- total_amount_due = order_subtotal, remaining_balance = order_subtotal,
  -- payment_status = 'Unpaid' (never automatically marked as paid).
  INSERT INTO public.customer_order_requests (
    owner_id, customer_id, customer_auth_user_id, reference_code,
    customer_name, company_name, contact_info,
    product_sku, product_description, requested_specs,
    color_options, design_spec_options,
    fabric_base_color, font_color, jersey_number_color, additional_color_design,
    suggested_design_changes, suggested_design_changes_note,
    dimensions_or_sizes, size_breakdown, quantity, unit_of_measurement,
    unit_price, order_subtotal, discount_percentage, discount_amount,
    initial_payment, amount_paid, total_amount_due, remaining_balance, payment_status,
    quoted_amount,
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
    trim(COALESCE(p_product_sku, '')),
    trim(p_product_description),
    trim(COALESCE(p_requested_specs, '')),
    COALESCE(v_colors, '{}'::text[]),
    COALESCE(p_design_spec_options, '{}'::text[]),
    trim(COALESCE(p_fabric_base_color, '')),
    trim(COALESCE(p_font_color, '')),
    trim(COALESCE(p_jersey_number_color, '')),
    trim(COALESCE(p_additional_color_design, '')),
    trim(COALESCE(p_suggested_design_changes, '')),
    trim(COALESCE(p_suggested_design_changes_note, '')),
    trim(COALESCE(p_dimensions_or_sizes, '')),
    COALESCE(p_size_breakdown, '{}'::jsonb),
    p_quantity,
    v_clean_unit,
    v_unit_price,
    v_subtotal,
    0,
    0,
    0,
    0,
    v_subtotal,
    v_subtotal,
    'Unpaid',
    CASE WHEN v_subtotal > 0 THEN v_subtotal ELSE NULL END,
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
    format('Custom Order Submitted — %s', v_ref_code),
    format('Your custom order "%s" (%s %s) has been saved. View your payment breakdown in Total Payments.', v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement),
    'success'
  );

  INSERT INTO public.customer_activities (
    customer_auth_user_id, customer_id, category, action, detail
  ) VALUES (
    v_uid,
    v_cust.id,
    'Order',
    format('Submitted %s', v_ref_code),
    format('%s (%s %s • Subtotal ₱%s)', v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement, to_char(v_subtotal, 'FM999999990.00'))
  );

  INSERT INTO public.notifications (
    owner_id, title, message, category, severity, target_page
  ) VALUES (
    v_cust.owner_id,
    format('New Online Custom Order — %s', v_ref_code),
    format('%s (%s) submitted online custom order: %s (%s %s • Subtotal ₱%s).', v_inserted.customer_name, COALESCE(NULLIF(v_inserted.company_name, ''), v_inserted.contact_info), v_inserted.product_description, v_inserted.quantity, v_inserted.unit_of_measurement, to_char(v_subtotal, 'FM999999990.00')),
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

REVOKE ALL ON FUNCTION public.submit_customer_order_request(
  text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer, text, numeric, text, text, text, text, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_customer_order_request(
  text, text, text, text, text, text[], text[], text, jsonb, integer, text, date, text, text, text, text, integer, text, numeric, text, text, text, text, text, text
) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Owner & Authorized Staff Online Request Update & POS Link RPCs
--    (Enforces Authorized Discount Dropdown Percentages & Syncs Totals)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.owner_update_customer_order_request(
  uuid, text, numeric, text, date, date, date
);

CREATE OR REPLACE FUNCTION public.owner_update_customer_order_request(
  p_request_id uuid,
  p_status text,
  p_quoted_amount numeric DEFAULT NULL,
  p_owner_notes text DEFAULT '',
  p_dispatch_date date DEFAULT NULL,
  p_expected_delivery_date date DEFAULT NULL,
  p_actual_delivery_date date DEFAULT NULL,
  p_discount_percentage numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id       uuid := auth.uid();
  v_is_owner       boolean := public.is_authorized_store_admin();
  v_actor_name     text;
  v_actor_role     text;
  v_req            public.customer_order_requests%ROWTYPE;
  v_updated        public.customer_order_requests%ROWTYPE;
  v_allowed_pcts   integer[];
  v_subtotal       numeric(12,2);
  v_disc_pct       numeric(5,2);
  v_disc_amt       numeric(12,2);
  v_total_due      numeric(12,2);
  v_paid           numeric(12,2);
  v_rem_bal        numeric(12,2);
  v_pay_status     text;
  v_disc_by_id     uuid;
  v_disc_by_name   text;
  v_ph_today       date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_delivery_ref   text;
  v_dispatch       date;
  v_actual         date;
BEGIN
  IF v_actor_id IS NULL OR NOT public.has_staff_permission('orders') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Order management permission required.');
  END IF;

  IF v_is_owner THEN
    SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
      INTO v_actor_name
      FROM public.owner_profiles
     WHERE id = v_actor_id;
    v_actor_role := 'owner_manager';
  ELSE
    SELECT COALESCE(NULLIF(trim(full_name), ''), 'JM Maker Staff')
      INTO v_actor_name
      FROM public.staff_members
     WHERE auth_user_id = v_actor_id AND account_status = 'Active';
    v_actor_role := 'staff';
  END IF;
  v_actor_name := COALESCE(v_actor_name, 'JM Maker Team');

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

  v_subtotal := CASE
    WHEN p_quoted_amount IS NOT NULL AND p_quoted_amount >= 0 THEN round(p_quoted_amount, 2)
    WHEN COALESCE(v_req.order_subtotal, 0) > 0 THEN v_req.order_subtotal
    WHEN COALESCE(v_req.quoted_amount, 0) > 0 THEN v_req.quoted_amount
    ELSE 0
  END;

  v_disc_pct := COALESCE(v_req.discount_percentage, 0);
  v_disc_by_id := v_req.discount_authorized_by;
  v_disc_by_name := COALESCE(v_req.discount_authorized_by_name, '');

  IF p_discount_percentage IS NOT NULL
     AND round(p_discount_percentage, 2) IS DISTINCT FROM round(COALESCE(v_req.discount_percentage, 0), 2) THEN
    IF NOT public.has_staff_permission('discounts') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: You do not have permission to apply or modify order discounts.');
    END IF;

    SELECT authorized_discount_percentages
      INTO v_allowed_pcts
      FROM public.app_security_settings
     WHERE owner_id = v_req.owner_id;

    v_allowed_pcts := COALESCE(v_allowed_pcts, ARRAY[0, 5, 10, 15, 20]) || ARRAY[0];

    IF p_discount_percentage <> trunc(p_discount_percentage)
       OR NOT (p_discount_percentage::integer = ANY(v_allowed_pcts)) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Selected discount percentage is not in the Owner-authorized discount options.');
    END IF;

    v_disc_pct := round(p_discount_percentage, 2);
    IF v_disc_pct > 0 THEN
      v_disc_by_id := v_actor_id;
      v_disc_by_name := v_actor_name;
    ELSE
      v_disc_by_id := NULL;
      v_disc_by_name := '';
    END IF;
  END IF;

  -- Exact required formulas:
  -- Discount Amount = Order Subtotal * (Discount Percentage / 100)
  -- Remaining Balance = MAX(0, Order Subtotal - Discount Amount - Recorded Payments)
  v_disc_amt := GREATEST(0, round(v_subtotal * (v_disc_pct / 100.0), 2));
  v_total_due := GREATEST(0, round(v_subtotal - v_disc_amt, 2));
  v_paid := GREATEST(0, COALESCE(v_req.amount_paid, 0));

  IF v_subtotal > 0 AND v_total_due < v_paid THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Discounted total (₱%s) cannot be lower than already recorded payments (₱%s).', to_char(v_total_due, 'FM999999990.00'), to_char(v_paid, 'FM999999990.00'))
    );
  END IF;

  v_rem_bal := GREATEST(0, round(v_total_due - v_paid, 2));
  v_pay_status := CASE
    WHEN v_paid <= 0 THEN 'Unpaid'
    WHEN v_total_due > 0 AND v_rem_bal <= 0 THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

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
     SET status                      = p_status,
         order_subtotal              = v_subtotal,
         unit_price                  = CASE WHEN v_subtotal > 0 AND quantity > 0 THEN round(v_subtotal / quantity, 2) ELSE unit_price END,
         discount_percentage         = v_disc_pct,
         discount_amount             = v_disc_amt,
         discount_authorized_by      = v_disc_by_id,
         discount_authorized_by_name = v_disc_by_name,
         total_amount_due            = v_total_due,
         remaining_balance           = v_rem_bal,
         payment_status              = v_pay_status,
         quoted_amount               = CASE WHEN v_subtotal > 0 THEN v_total_due ELSE NULL END,
         owner_response_notes        = trim(COALESCE(p_owner_notes, '')),
         delivery_reference          = v_delivery_ref,
         dispatch_date               = v_dispatch,
         expected_delivery_date      = COALESCE(p_expected_delivery_date, v_req.expected_delivery_date, v_req.target_delivery_date),
         actual_delivery_date        = v_actual,
         status_history              = CASE
           WHEN p_status IS DISTINCT FROM v_req.status
             OR trim(COALESCE(p_owner_notes, '')) IS DISTINCT FROM trim(COALESCE(v_req.owner_response_notes, ''))
             OR v_disc_pct IS DISTINCT FROM COALESCE(v_req.discount_percentage, 0)
             THEN COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
               jsonb_build_object(
                 'status', p_status,
                 'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
                 'note', COALESCE(
                   NULLIF(trim(p_owner_notes), ''),
                   CASE
                     WHEN v_disc_pct IS DISTINCT FROM COALESCE(v_req.discount_percentage, 0)
                       THEN format('Updated to %s (Authorized Discount: %s%% by %s).', p_status, trim(to_char(v_disc_pct, 'FM990')), v_actor_name)
                     ELSE format('Updated by %s to %s.', v_actor_name, p_status)
                   END
                 )
               )
             )
           ELSE status_history
         END,
         updated_at                  = now()
   WHERE id = v_req.id
  RETURNING * INTO v_updated;

  -- Keep linked custom_orders financially synchronized
  IF v_updated.linked_order_id IS NOT NULL AND v_subtotal > 0 THEN
    UPDATE public.custom_orders
       SET order_subtotal              = v_subtotal,
           unit_price                  = CASE WHEN total_qty > 0 THEN round(v_subtotal / total_qty, 2) ELSE unit_price END,
           discount_percentage         = v_disc_pct,
           discount_amount             = v_disc_amt,
           discount_authorized_by      = v_disc_by_id,
           discount_authorized_by_name = v_disc_by_name,
           total_amount                = v_total_due,
           remaining_balance           = GREATEST(0, round(v_total_due - amount_paid, 2)),
           payment_status              = CASE
             WHEN amount_paid <= 0 THEN 'Unpaid'
             WHEN v_total_due > 0 AND amount_paid >= v_total_due THEN 'Fully Paid'
             ELSE 'Partially Paid'
           END,
           updated_at                  = now()
     WHERE id = v_updated.linked_order_id;
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_req.owner_id,
    v_updated.linked_order_id,
    v_actor_name,
    v_actor_role,
    'order_update',
    'Online Order Management',
    v_req.reference_code,
    format('Status: %s | Disc: %s%%', v_req.status, trim(to_char(COALESCE(v_req.discount_percentage, 0), 'FM990'))),
    format('Status: %s | Disc: %s%% | Total Due: ₱%s', v_updated.status, trim(to_char(v_disc_pct, 'FM990')), to_char(v_total_due, 'FM999999990.00')),
    format('%s updated online custom order %s to %s.', v_actor_name, v_req.reference_code, v_updated.status)
  );

  RETURN jsonb_build_object('success', true, 'request', row_to_json(v_updated));
END;
$function$;

REVOKE ALL ON FUNCTION public.owner_update_customer_order_request(
  uuid, text, numeric, text, date, date, date, numeric
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.owner_update_customer_order_request(
  uuid, text, numeric, text, date, date, date, numeric
) TO authenticated;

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
  v_subtotal  numeric(12,2);
  v_disc_amt  numeric(12,2);
  v_total_due numeric(12,2);
  v_rem_bal   numeric(12,2);
  v_pay_stat  text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_staff_permission('orders') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authorized Owner or Staff order access required.');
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
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Matching POS Custom Order not found in Supabase yet.');
  END IF;

  v_subtotal := CASE
    WHEN COALESCE(v_req.order_subtotal, 0) > 0 THEN v_req.order_subtotal
    WHEN COALESCE(v_order.order_subtotal, 0) > 0 THEN v_order.order_subtotal
    ELSE GREATEST(0, round(v_order.total_amount + COALESCE(v_order.discount_amount, 0), 2))
  END;
  v_disc_amt := GREATEST(0, round(v_subtotal * (COALESCE(v_req.discount_percentage, v_order.discount_percentage, 0) / 100.0), 2));
  v_total_due := GREATEST(0, round(v_subtotal - v_disc_amt, 2));
  v_rem_bal := GREATEST(0, round(v_total_due - COALESCE(v_order.amount_paid, 0), 2));
  v_pay_stat := CASE
    WHEN COALESCE(v_order.amount_paid, 0) <= 0 THEN 'Unpaid'
    WHEN v_total_due > 0 AND v_rem_bal <= 0 THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

  UPDATE public.custom_orders
     SET customer_id                   = v_req.customer_id,
         order_source                  = 'online',
         order_subtotal                = v_subtotal,
         discount_percentage           = COALESCE(v_req.discount_percentage, discount_percentage, 0),
         discount_amount               = v_disc_amt,
         discount_authorized_by        = COALESCE(v_req.discount_authorized_by, discount_authorized_by),
         discount_authorized_by_name   = COALESCE(NULLIF(v_req.discount_authorized_by_name, ''), discount_authorized_by_name, ''),
         total_amount                  = v_total_due,
         remaining_balance             = v_rem_bal,
         payment_status                = v_pay_stat,
         fabric_base_color             = COALESCE(NULLIF(fabric_base_color, ''), v_req.fabric_base_color, ''),
         font_color                    = COALESCE(NULLIF(font_color, ''), v_req.font_color, ''),
         jersey_number_color           = COALESCE(NULLIF(jersey_number_color, ''), v_req.jersey_number_color, ''),
         additional_color_design       = COALESCE(NULLIF(additional_color_design, ''), v_req.additional_color_design, ''),
         suggested_design_changes      = COALESCE(NULLIF(suggested_design_changes, ''), v_req.suggested_design_changes, ''),
         suggested_design_changes_note = COALESCE(NULLIF(suggested_design_changes_note, ''), v_req.suggested_design_changes_note, ''),
         updated_at                    = now()
   WHERE id = v_order.id;

  v_next_stat := CASE
    WHEN v_req.status IN ('Submitted', 'Under Review', 'Quotation Sent') THEN 'Approved'
    ELSE v_req.status
  END;

  UPDATE public.customer_order_requests
     SET linked_order_id   = v_order.id,
         order_subtotal    = v_subtotal,
         discount_amount   = v_disc_amt,
         total_amount_due  = v_total_due,
         amount_paid       = COALESCE(v_order.amount_paid, 0),
         initial_payment   = COALESCE(v_order.initial_payment, 0),
         remaining_balance = v_rem_bal,
         payment_status    = v_pay_stat,
         quoted_amount     = v_total_due,
         status            = v_next_stat,
         status_history    = COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object(
             'status', v_next_stat,
             'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
             'note', format('Linked to JM Maker Production Order %s.', v_order.order_code)
           )
         ),
         updated_at        = now()
   WHERE id = v_req.id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object('success', true, 'request', row_to_json(v_updated));
END;
$function$;

REVOKE ALL ON FUNCTION public.owner_link_customer_request_to_order(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.owner_link_customer_request_to_order(uuid, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. Authorized Discount Application & Payment Recording RPCs
--    (Works for both Owner and permitted Staff; syncs custom_orders & portal)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_authorized_order_discount(
  p_order_id uuid,
  p_discount_percentage numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_is_owner     boolean := public.is_authorized_store_admin();
  v_owner_id     uuid;
  v_actor_name   text;
  v_actor_role   text;
  v_allowed_pcts integer[];
  v_order        public.custom_orders%ROWTYPE;
  v_subtotal     numeric(12,2);
  v_disc_pct     numeric(5,2);
  v_disc_amt     numeric(12,2);
  v_new_total    numeric(12,2);
  v_new_balance  numeric(12,2);
  v_pay_status   text;
  v_auth_by_id   uuid;
  v_auth_by_name text;
BEGIN
  IF v_actor_id IS NULL OR NOT public.has_staff_permission('discounts') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Discount permission is required to apply order discounts.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Workspace owner profile not initialized.');
  END IF;

  SELECT authorized_discount_percentages
    INTO v_allowed_pcts
    FROM public.app_security_settings
   WHERE owner_id = v_owner_id;

  v_allowed_pcts := COALESCE(v_allowed_pcts, ARRAY[0, 5, 10, 15, 20]) || ARRAY[0];

  IF p_discount_percentage IS NULL
     OR p_discount_percentage <> trunc(p_discount_percentage)
     OR NOT (p_discount_percentage::integer = ANY(v_allowed_pcts)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Selected discount percentage is not authorized by the Owner.');
  END IF;

  IF v_is_owner THEN
    SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
      INTO v_actor_name
      FROM public.owner_profiles
     WHERE id = v_actor_id;
    v_actor_role := 'owner_manager';
  ELSE
    SELECT COALESCE(NULLIF(trim(full_name), ''), 'JM Maker Staff')
      INTO v_actor_name
      FROM public.staff_members
     WHERE auth_user_id = v_actor_id AND account_status = 'Active';
    v_actor_role := 'staff';
  END IF;
  v_actor_name := COALESCE(v_actor_name, 'JM Maker Team');

  SELECT * INTO v_order
    FROM public.custom_orders
   WHERE id = p_order_id
     AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Custom order not found.');
  END IF;

  v_subtotal := CASE
    WHEN COALESCE(v_order.order_subtotal, 0) > 0 THEN v_order.order_subtotal
    ELSE GREATEST(0, round(v_order.total_amount + COALESCE(v_order.discount_amount, 0), 2))
  END;

  v_disc_pct := round(p_discount_percentage, 2);
  v_disc_amt := GREATEST(0, round(v_subtotal * (v_disc_pct / 100.0), 2));
  v_new_total := GREATEST(0, round(v_subtotal - v_disc_amt, 2));

  IF v_new_total < COALESCE(v_order.amount_paid, 0) THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Discounted total (₱%s) cannot be less than already recorded payments (₱%s).', to_char(v_new_total, 'FM999999990.00'), to_char(v_order.amount_paid, 'FM999999990.00'))
    );
  END IF;

  v_new_balance := GREATEST(0, round(v_new_total - COALESCE(v_order.amount_paid, 0), 2));
  v_pay_status := CASE
    WHEN COALESCE(v_order.amount_paid, 0) <= 0 THEN 'Unpaid'
    WHEN v_new_total > 0 AND v_new_balance <= 0 THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

  IF v_disc_pct > 0 THEN
    v_auth_by_id := v_actor_id;
    v_auth_by_name := v_actor_name;
  ELSE
    v_auth_by_id := NULL;
    v_auth_by_name := '';
  END IF;

  UPDATE public.custom_orders
     SET order_subtotal              = v_subtotal,
         discount_percentage         = v_disc_pct,
         discount_amount             = v_disc_amt,
         discount_authorized_by      = v_auth_by_id,
         discount_authorized_by_name = v_auth_by_name,
         total_amount                = v_new_total,
         remaining_balance           = v_new_balance,
         payment_status              = v_pay_status,
         updated_at                  = now()
   WHERE id = v_order.id;

  -- Sync any linked customer portal order request immediately
  UPDATE public.customer_order_requests
     SET order_subtotal              = v_subtotal,
         discount_percentage         = v_disc_pct,
         discount_amount             = v_disc_amt,
         discount_authorized_by      = v_auth_by_id,
         discount_authorized_by_name = v_auth_by_name,
         total_amount_due            = v_new_total,
         quoted_amount               = v_new_total,
         remaining_balance           = v_new_balance,
         payment_status              = v_pay_status,
         updated_at                  = now()
   WHERE linked_order_id = v_order.id;

  IF v_new_balance <= 0 THEN
    UPDATE public.payment_verification_links
       SET status = 'Verified', updated_at = now()
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  ELSE
    UPDATE public.payment_verification_links
       SET expected_amount = v_new_balance, updated_at = now()
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_actor_name,
    v_actor_role,
    'price_change',
    'POS & Discounts',
    format('Order %s', v_order.order_code),
    format('Disc: %s%% (₱%s)', trim(to_char(COALESCE(v_order.discount_percentage, 0), 'FM990')), to_char(COALESCE(v_order.discount_amount, 0), 'FM999999990.00')),
    format('Disc: %s%% (₱%s) | Due: ₱%s | Bal: ₱%s', trim(to_char(v_disc_pct, 'FM990')), to_char(v_disc_amt, 'FM999999990.00'), to_char(v_new_total, 'FM999999990.00'), to_char(v_new_balance, 'FM999999990.00')),
    format('%s applied %s%% authorized discount (₱%s) to Order %s.', v_actor_name, trim(to_char(v_disc_pct, 'FM990')), to_char(v_disc_amt, 'FM999999990.00'), v_order.order_code)
  );

  RETURN jsonb_build_object(
    'success', true,
    'orderId', v_order.id,
    'orderCode', v_order.order_code,
    'orderSubtotal', v_subtotal,
    'discountPercentage', v_disc_pct,
    'discountAmount', v_disc_amt,
    'totalAmount', v_new_total,
    'amountPaid', v_order.amount_paid,
    'remainingBalance', v_new_balance,
    'paymentStatus', v_pay_status,
    'authorizedByName', v_auth_by_name
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_authorized_order_discount(uuid, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_authorized_order_discount(uuid, numeric) TO authenticated;

CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id uuid,
  p_amount numeric,
  p_payment_method text DEFAULT 'Cash'::text,
  p_reference_number text DEFAULT NULL::text,
  p_payment_date date DEFAULT NULL::date,
  p_remarks text DEFAULT ''::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_is_owner     boolean := public.is_authorized_store_admin();
  v_owner_id     uuid;
  v_actor_name   text;
  v_actor_role   text;
  v_ph_today     date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_effective_dt date := COALESCE(p_payment_date, (now() AT TIME ZONE 'Asia/Manila')::date);
  v_order        public.custom_orders%ROWTYPE;
  v_remaining    numeric(12,2);
  v_new_paid     numeric(12,2);
  v_new_balance  numeric(12,2);
  v_init_pay     numeric(12,2);
  v_clean_method text := COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash');
  v_norm_ref     text := NULL;
  v_pay_type     text;
  v_pay_status   text;
  v_next_txn     integer;
  v_log_no       text;
  v_or_number    text;
  v_entry_id     uuid;
BEGIN
  IF v_actor_id IS NULL
     OR NOT (public.has_staff_permission('payments') OR public.has_staff_permission('pos')) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Payment or POS permission required.');
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payment amount must be greater than zero.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_is_owner THEN
    SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
      INTO v_actor_name
      FROM public.owner_profiles
     WHERE id = v_actor_id;
    v_actor_role := 'owner_manager';
  ELSE
    SELECT COALESCE(NULLIF(trim(full_name), ''), 'JM Maker Staff')
      INTO v_actor_name
      FROM public.staff_members
     WHERE auth_user_id = v_actor_id AND account_status = 'Active';
    v_actor_role := 'staff';
  END IF;
  v_actor_name := COALESCE(v_actor_name, 'JM Maker Team');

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
    RETURN jsonb_build_object(
      'success', false,
      'error', format('Payment amount (₱%s) exceeds remaining balance (₱%s).', to_char(p_amount, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00'))
    );
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
    v_norm_ref := upper(regexp_replace(regexp_replace(trim(p_reference_number), '\s+', '-', 'g'), '[^A-Za-z0-9\-_]', '', 'g'));
    IF char_length(v_norm_ref) < 4 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Payment reference number must be at least 4 characters.');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.sales_transactions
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
  v_init_pay := CASE
    WHEN COALESCE(v_order.initial_payment, 0) <= 0 AND COALESCE(v_order.amount_paid, 0) <= 0
      THEN round(p_amount, 2)
    ELSE COALESCE(v_order.initial_payment, 0)
  END;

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
     SET amount_paid       = v_new_paid,
         initial_payment   = v_init_pay,
         remaining_balance = v_new_balance,
         payment_status    = v_pay_status,
         updated_at        = now()
   WHERE id = v_order.id;

  -- Synchronize linked customer_order_requests payment breakdown immediately
  UPDATE public.customer_order_requests
     SET initial_payment   = CASE WHEN COALESCE(initial_payment, 0) <= 0 THEN v_init_pay ELSE initial_payment END,
         amount_paid       = v_new_paid,
         remaining_balance = v_new_balance,
         payment_status    = v_pay_status,
         updated_at        = now()
   WHERE linked_order_id = v_order.id;

  IF v_new_balance <= 0 THEN
    UPDATE public.payment_verification_links
       SET status = 'Verified', updated_at = now()
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  ELSE
    UPDATE public.payment_verification_links
       SET expected_amount = v_new_balance, updated_at = now()
     WHERE order_id = v_order.id AND owner_id = v_owner_id AND status = 'Active';
  END IF;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  WHILE EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND log_no = v_log_no) LOOP
    v_next_txn := v_next_txn + 1;
    v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  END LOOP;
  v_or_number := format('INV-%s-%s', regexp_replace(v_order.order_code, '^#', ''), lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, order_id, customer_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_order.customer_id,
    v_log_no,
    v_or_number,
    CASE WHEN left(v_order.order_code, 1) = '#' THEN v_order.order_code ELSE '#' || v_order.order_code END,
    v_effective_dt,
    v_order.client_name,
    format('%s (%s)', v_order.sublimation_type, v_pay_type),
    GREATEST(1, v_order.total_qty),
    v_order.unit_price,
    v_pay_type,
    v_clean_method,
    'custom_orders',
    true,
    now(),
    v_norm_ref,
    round(p_amount, 2),
    v_new_balance,
    COALESCE(NULLIF(trim(p_remarks), ''), format('%s via %s (by %s)', v_pay_type, v_clean_method, v_actor_name))
  )
  RETURNING id INTO v_entry_id;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_actor_name,
    v_actor_role,
    'payment',
    'POS & Billing',
    format('Order %s', v_order.order_code),
    format('Paid: ₱%s | Bal: ₱%s', to_char(v_order.amount_paid, 'FM999999990.00'), to_char(v_remaining, 'FM999999990.00')),
    format('Paid: ₱%s | Bal: ₱%s (%s)', to_char(v_new_paid, 'FM999999990.00'), to_char(v_new_balance, 'FM999999990.00'), v_pay_status),
    format('%s recorded %s of ₱%s via %s for Order %s.', v_actor_name, v_pay_type, to_char(p_amount, 'FM999999990.00'), v_clean_method, v_order.order_code)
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
$function$;

DROP FUNCTION IF EXISTS public.record_walk_in_stock_sale(
  uuid, text, integer, text, text, text, text
);

CREATE OR REPLACE FUNCTION public.record_walk_in_stock_sale(
  p_inventory_item_id uuid,
  p_client_name text,
  p_qty integer,
  p_payment_method text DEFAULT 'Cash'::text,
  p_reference_number text DEFAULT NULL::text,
  p_payment_proof_image_url text DEFAULT NULL::text,
  p_size_code text DEFAULT NULL::text,
  p_discount_percentage numeric DEFAULT 0,
  p_customer_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_is_owner     boolean := public.is_authorized_store_admin();
  v_owner_id     uuid;
  v_actor_name   text;
  v_actor_role   text;
  v_allowed_pcts integer[];
  v_ph_today     date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_item         public.inventory_items%ROWTYPE;
  v_size_row     public.inventory_item_sizes%ROWTYPE;
  v_clean_size   text := upper(NULLIF(trim(COALESCE(p_size_code, '')), ''));
  v_new_qty      integer;
  v_new_status   text;
  v_subtotal     numeric(12,2);
  v_disc_pct     numeric(5,2) := GREATEST(0, round(COALESCE(p_discount_percentage, 0), 2));
  v_disc_amt     numeric(12,2) := 0;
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
  IF v_actor_id IS NULL OR NOT public.has_staff_permission('pos') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: POS access permission required.');
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Quantity sold must be at least 1.');
  END IF;

  IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_is_owner THEN
    SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
      INTO v_actor_name
      FROM public.owner_profiles
     WHERE id = v_actor_id;
    v_actor_role := 'owner_manager';
  ELSE
    SELECT COALESCE(NULLIF(trim(full_name), ''), 'JM Maker Staff')
      INTO v_actor_name
      FROM public.staff_members
     WHERE auth_user_id = v_actor_id AND account_status = 'Active';
    v_actor_role := 'staff';
  END IF;
  v_actor_name := COALESCE(v_actor_name, 'JM Maker Team');

  IF v_disc_pct > 0 THEN
    IF NOT public.has_staff_permission('discounts') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Discount permission required to apply POS discounts.');
    END IF;
    SELECT authorized_discount_percentages
      INTO v_allowed_pcts
      FROM public.app_security_settings
     WHERE owner_id = v_owner_id;
    v_allowed_pcts := COALESCE(v_allowed_pcts, ARRAY[0, 5, 10, 15, 20]) || ARRAY[0];
    IF v_disc_pct <> trunc(v_disc_pct) OR NOT (v_disc_pct::integer = ANY(v_allowed_pcts)) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Selected discount percentage is not authorized by the Owner.');
    END IF;
  END IF;

  SELECT * INTO v_item
    FROM public.inventory_items
   WHERE id = p_inventory_item_id AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Finished goods item not found.');
  END IF;

  IF v_item.category <> 'Stock Apparel' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only Finished Goods (Stock Apparel) items can be sold as finished goods sales.');
  END IF;

  IF v_item.qty < p_qty THEN
    RETURN jsonb_build_object('success', false, 'error', format('Insufficient stock for "%s": only %s pcs available.', v_item.item_name, v_item.qty));
  END IF;

  IF v_clean_size IS NOT NULL THEN
    SELECT * INTO v_size_row
      FROM public.inventory_item_sizes
     WHERE inventory_item_id = v_item.id AND size_code = v_clean_size
     FOR UPDATE;
    IF FOUND THEN
      IF v_size_row.qty < p_qty THEN
        RETURN jsonb_build_object('success', false, 'error', format('Insufficient stock for %s size %s: only %s pcs available.', v_item.item_name, v_clean_size, v_size_row.qty));
      END IF;
      UPDATE public.inventory_item_sizes
         SET qty = qty - p_qty, updated_at = now()
       WHERE id = v_size_row.id;
    END IF;
  END IF;

  IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
    v_norm_ref := upper(regexp_replace(regexp_replace(trim(p_reference_number), '\s+', '-', 'g'), '[^A-Za-z0-9\-_]', '', 'g'));
    IF char_length(v_norm_ref) < 4 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Payment reference number must be at least 4 characters.');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.sales_transactions
       WHERE owner_id = v_owner_id AND reference_number IS NOT NULL AND upper(trim(reference_number)) = v_norm_ref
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

  v_subtotal := round(p_qty * COALESCE(v_item.unit_price, 0), 2);
  v_disc_amt := round(v_subtotal * (v_disc_pct / 100.0), 2);
  v_total_amount := GREATEST(0, round(v_subtotal - v_disc_amt, 2));

  UPDATE public.inventory_items
     SET qty = v_new_qty, status = v_new_status, updated_at = now()
   WHERE id = v_item.id;

  SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
  v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  WHILE EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND log_no = v_log_no) LOOP
    v_next_txn := v_next_txn + 1;
    v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
  END LOOP;
  v_or_number := format('INV-STOCK-%s', lpad(v_next_txn::text, 3, '0'));

  INSERT INTO public.sales_transactions (
    owner_id, customer_id, inventory_item_id, log_no, or_number, order_reference,
    transaction_date, client_name, particulars, qty, unit_price,
    payment_type, payment_method, sales_category, is_verified, verified_at,
    reference_number, payment_proof_image_url, amount_paid, balance_remaining, remarks
  ) VALUES (
    v_owner_id,
    p_customer_id,
    v_item.id,
    v_log_no,
    v_or_number,
    'STOCK',
    v_ph_today,
    COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'),
    format('%s (%s)', v_item.item_name, COALESCE(v_clean_size, NULLIF(v_item.size_info, ''), 'Assorted')),
    p_qty,
    COALESCE(v_item.unit_price, 0),
    'Walk-In Stock Sale',
    v_clean_method,
    'finished_goods',
    true,
    now(),
    v_norm_ref,
    NULLIF(trim(COALESCE(p_payment_proof_image_url, '')), ''),
    v_total_amount,
    0,
    format(
      'Finished Goods POS Sale via %s (%s pcs%s%s)',
      v_clean_method,
      p_qty,
      CASE WHEN v_clean_size IS NOT NULL THEN ', Size ' || v_clean_size ELSE '' END,
      CASE WHEN v_disc_pct > 0 THEN format(', Discount %s%% = -₱%s', trim(to_char(v_disc_pct, 'FM990')), to_char(v_disc_amt, 'FM999999990.00')) ELSE '' END
    )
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
    v_owner_id,
    v_item.id,
    v_mov_code,
    v_item.item_name,
    'Walk-In Sale',
    -p_qty,
    v_item.qty,
    v_new_qty,
    v_log_no,
    format('Finished goods sale to %s (%s%s)', COALESCE(NULLIF(trim(p_client_name), ''), 'Walk-In Customer'), v_clean_method, CASE WHEN v_clean_size IS NOT NULL THEN ', Size ' || v_clean_size ELSE '' END),
    v_actor_name
  );

  IF v_new_status IN ('Low Stock', 'Out of Stock') THEN
    INSERT INTO public.notifications (
      owner_id, linked_inventory_item_id, title, message, category, severity, target_page
    ) VALUES (
      v_owner_id,
      v_item.id,
      CASE WHEN v_new_status = 'Out of Stock' THEN format('Out of Stock — %s', v_item.item_name) ELSE format('Low Stock Alert — %s', v_item.item_name) END,
      format('%s now has %s pcs remaining after POS sale (%s).', v_item.item_name, v_new_qty, v_log_no),
      'Inventory',
      CASE WHEN v_new_status = 'Out of Stock' THEN 'urgent' ELSE 'warning' END,
      'inventory'
    );
  END IF;

  INSERT INTO public.audit_logs (
    owner_id, actor_name, actor_role, action_type, module, record_affected,
    previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_actor_name,
    v_actor_role,
    'payment',
    'Finished Goods Sales',
    v_item.item_name,
    format('Qty: %s', v_item.qty),
    format('Qty: %s | Sold: %s (₱%s)', v_new_qty, p_qty, to_char(v_total_amount, 'FM999999990.00')),
    format('%s recorded POS sale %s: %s × %s pcs (₱%s via %s).', v_actor_name, v_log_no, v_item.item_name, p_qty, to_char(v_total_amount, 'FM999999990.00'), v_clean_method)
  );

  RETURN jsonb_build_object(
    'success', true,
    'entryId', v_entry_id,
    'logNo', v_log_no,
    'orNumber', v_or_number,
    'subtotalAmount', v_subtotal,
    'discountPercentage', v_disc_pct,
    'discountAmount', v_disc_amt,
    'totalAmount', v_total_amount,
    'remainingQty', v_new_qty,
    'stockStatus', v_new_status,
    'salesCategory', 'finished_goods'
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.record_walk_in_stock_sale(
  uuid, text, integer, text, text, text, text, numeric, uuid
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_walk_in_stock_sale(
  uuid, text, integer, text, text, text, text, numeric, uuid
) TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. Atomic Walk-In / POS Custom Order Creation RPC (Owner & Permitted Staff)
--    Deduplicates customers, enforces authorized discounts, records optional
--    verified initial payment, and optionally links an online request!
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_pos_or_walkin_custom_order(
  p_client_name text,
  p_client_contact text,
  p_team_name text DEFAULT '',
  p_customer_id uuid DEFAULT NULL,
  p_customer_address text DEFAULT '',
  p_sublimation_type text DEFAULT 'Full Sublimation Set (Jersey + Shorts)',
  p_unit_price numeric DEFAULT 800,
  p_sizes jsonb DEFAULT '{}'::jsonb,
  p_total_qty integer DEFAULT 0,
  p_colorway text DEFAULT 'Standard Colorway',
  p_design_details text DEFAULT '',
  p_printing_option text DEFAULT 'Full Sublimation',
  p_fabric_base_color text DEFAULT '',
  p_font_color text DEFAULT '',
  p_jersey_number_color text DEFAULT '',
  p_additional_color_design text DEFAULT '',
  p_suggested_design_changes text DEFAULT '',
  p_suggested_design_changes_note text DEFAULT '',
  p_order_notes text DEFAULT '',
  p_discount_percentage numeric DEFAULT 0,
  p_initial_payment numeric DEFAULT 0,
  p_payment_method text DEFAULT 'Cash',
  p_reference_number text DEFAULT NULL,
  p_jersey_template_url text DEFAULT NULL,
  p_jersey_template_name text DEFAULT NULL,
  p_order_source text DEFAULT 'walk_in',
  p_linked_request_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id     uuid := auth.uid();
  v_is_owner     boolean := public.is_authorized_store_admin();
  v_owner_id     uuid;
  v_actor_name   text;
  v_actor_role   text;
  v_allowed_pcts integer[];
  v_ph_today     date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_cust         public.customers%ROWTYPE;
  v_cust_seq     integer;
  v_cust_code    text;
  v_max_ord_num  integer;
  v_order_code   text;
  v_size_key     text;
  v_size_val     text;
  v_size_qty     integer;
  v_sum_sizes    integer := 0;
  v_final_qty    integer;
  v_unit_price   numeric(12,2);
  v_subtotal     numeric(12,2);
  v_disc_pct     numeric(5,2) := GREATEST(0, round(COALESCE(p_discount_percentage, 0), 2));
  v_disc_amt     numeric(12,2) := 0;
  v_total_due    numeric(12,2);
  v_init_pay     numeric(12,2) := GREATEST(0, round(COALESCE(p_initial_payment, 0), 2));
  v_rem_bal      numeric(12,2);
  v_pay_status   text;
  v_clean_method text := COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash');
  v_norm_ref     text := NULL;
  v_source       text := CASE WHEN lower(trim(COALESCE(p_order_source, ''))) = 'online' OR p_linked_request_id IS NOT NULL THEN 'online' ELSE 'walk_in' END;
  v_order        public.custom_orders%ROWTYPE;
  v_next_txn     integer;
  v_log_no       text := NULL;
  v_or_number    text := NULL;
  v_pay_type     text;
BEGIN
  IF v_actor_id IS NULL
     OR NOT (public.has_staff_permission('orders') OR public.has_staff_permission('pos')) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Order or POS permission required.');
  END IF;

  IF char_length(trim(COALESCE(p_client_name, ''))) < 2 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Customer full name must be at least 2 characters.');
  END IF;
  IF char_length(trim(COALESCE(p_client_contact, ''))) < 4 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Valid customer contact number is required.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_owner_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Workspace owner profile not initialized.');
  END IF;

  IF v_is_owner THEN
    SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
      INTO v_actor_name
      FROM public.owner_profiles
     WHERE id = v_actor_id;
    v_actor_role := 'owner_manager';
  ELSE
    SELECT COALESCE(NULLIF(trim(full_name), ''), 'JM Maker Staff')
      INTO v_actor_name
      FROM public.staff_members
     WHERE auth_user_id = v_actor_id AND account_status = 'Active';
    v_actor_role := 'staff';
  END IF;
  v_actor_name := COALESCE(v_actor_name, 'JM Maker Team');

  -- Validate authorized discount percentage
  IF v_disc_pct > 0 THEN
    IF NOT public.has_staff_permission('discounts') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Discount permission required.');
    END IF;
    SELECT authorized_discount_percentages
      INTO v_allowed_pcts
      FROM public.app_security_settings
     WHERE owner_id = v_owner_id;
    v_allowed_pcts := COALESCE(v_allowed_pcts, ARRAY[0, 5, 10, 15, 20]) || ARRAY[0];
    IF v_disc_pct <> trunc(v_disc_pct) OR NOT (v_disc_pct::integer = ANY(v_allowed_pcts)) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Selected discount percentage is not authorized by the Owner.');
    END IF;
  END IF;

  -- Sum size breakdown
  IF p_sizes IS NOT NULL AND jsonb_typeof(p_sizes) = 'object' THEN
    FOR v_size_key, v_size_val IN SELECT key, value #>> '{}' FROM jsonb_each(p_sizes)
    LOOP
      IF COALESCE(v_size_val, '') ~ '^[0-9]+$' THEN
        v_size_qty := v_size_val::integer;
        IF v_size_qty > 0 THEN
          v_sum_sizes := v_sum_sizes + v_size_qty;
        END IF;
      END IF;
    END LOOP;
  END IF;

  v_final_qty := CASE WHEN v_sum_sizes > 0 THEN v_sum_sizes ELSE GREATEST(0, COALESCE(p_total_qty, 0)) END;
  IF v_final_qty < 1 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please enter at least 1 piece in the size breakdown or quantity.');
  END IF;

  v_unit_price := GREATEST(0, round(COALESCE(p_unit_price, 0), 2));
  v_subtotal := GREATEST(0, round(v_final_qty * v_unit_price, 2));
  v_disc_amt := GREATEST(0, round(v_subtotal * (v_disc_pct / 100.0), 2));
  v_total_due := GREATEST(0, round(v_subtotal - v_disc_amt, 2));

  IF v_init_pay > 0 THEN
    IF NOT (public.has_staff_permission('payments') OR public.has_staff_permission('pos')) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Payment permission required to record initial payment.');
    END IF;
    IF v_init_pay > v_total_due THEN
      RETURN jsonb_build_object('success', false, 'error', 'Initial payment cannot exceed total amount due.');
    END IF;
    IF v_clean_method NOT IN ('Cash', 'GCash', 'Bank Transfer', 'Maya') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
    END IF;
    IF v_clean_method <> 'Cash' AND trim(COALESCE(p_reference_number, '')) <> '' THEN
      v_norm_ref := upper(regexp_replace(regexp_replace(trim(p_reference_number), '\s+', '-', 'g'), '[^A-Za-z0-9\-_]', '', 'g'));
      IF char_length(v_norm_ref) < 4 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Reference number must be at least 4 characters.');
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.sales_transactions
         WHERE owner_id = v_owner_id AND reference_number IS NOT NULL AND upper(trim(reference_number)) = v_norm_ref
      ) THEN
        RETURN jsonb_build_object('success', false, 'error', format('Duplicate reference number "%s" already exists.', v_norm_ref));
      END IF;
    ELSIF v_clean_method = 'GCash' THEN
      RETURN jsonb_build_object('success', false, 'error', 'GCash reference number is required (at least 4 characters).');
    END IF;
  END IF;

  v_rem_bal := GREATEST(0, round(v_total_due - v_init_pay, 2));
  v_pay_status := CASE
    WHEN v_init_pay <= 0 THEN 'Unpaid'
    WHEN v_total_due > 0 AND v_rem_bal <= 0 THEN 'Fully Paid'
    ELSE 'Partially Paid'
  END;

  PERFORM pg_advisory_xact_lock(hashtext('jm_pos_order:' || v_owner_id::text));

  -- Resolve or deduplicate Customer record without creating duplicate customers
  IF p_customer_id IS NOT NULL THEN
    SELECT * INTO v_cust
      FROM public.customers
     WHERE id = p_customer_id AND owner_id = v_owner_id
     LIMIT 1;
  END IF;

  IF v_cust.id IS NULL THEN
    SELECT * INTO v_cust
      FROM public.customers
     WHERE owner_id = v_owner_id
       AND (
         lower(trim(full_name)) = lower(trim(p_client_name))
         OR (
           trim(COALESCE(contact_number, '')) <> ''
           AND regexp_replace(contact_number, '\D', '', 'g') = regexp_replace(p_client_contact, '\D', '', 'g')
         )
       )
     ORDER BY (auth_user_id IS NOT NULL) DESC, created_at ASC
     LIMIT 1;
  END IF;

  IF v_cust.id IS NULL THEN
    SELECT COUNT(*) + 1 INTO v_cust_seq
      FROM public.customers
     WHERE owner_id = v_owner_id;
    v_cust_code := format('CUST-%s', lpad(v_cust_seq::text, 4, '0'));
    WHILE EXISTS (
      SELECT 1 FROM public.customers WHERE owner_id = v_owner_id AND customer_code = v_cust_code
    ) LOOP
      v_cust_seq := v_cust_seq + 1;
      v_cust_code := format('CUST-%s', lpad(v_cust_seq::text, 4, '0'));
    END LOOP;

    INSERT INTO public.customers (
      owner_id, customer_code, full_name, contact_number, email,
      organization, address, account_type, notes
    ) VALUES (
      v_owner_id,
      v_cust_code,
      trim(p_client_name),
      trim(p_client_contact),
      '',
      trim(COALESCE(p_team_name, '')),
      trim(COALESCE(p_customer_address, '')),
      'walk_in',
      format('Registered via Walk-In / POS by %s', v_actor_name)
    )
    RETURNING * INTO v_cust;
  END IF;

  -- Generate next unique 4-digit order code (matching #1001..#9999 convention)
  SELECT COALESCE(
    MAX(
      CASE
        WHEN regexp_replace(order_code, '\D', '', 'g') ~ '^[0-9]+$'
          THEN regexp_replace(order_code, '\D', '', 'g')::integer
        ELSE 1000
      END
    ),
    1000
  ) + 1
    INTO v_max_ord_num
    FROM public.custom_orders
   WHERE owner_id = v_owner_id;

  v_order_code := '#' || GREATEST(1001, v_max_ord_num)::text;
  WHILE EXISTS (
    SELECT 1 FROM public.custom_orders WHERE owner_id = v_owner_id AND (order_code = v_order_code OR order_code = replace(v_order_code, '#', ''))
  ) LOOP
    v_max_ord_num := v_max_ord_num + 1;
    v_order_code := '#' || v_max_ord_num::text;
  END LOOP;

  INSERT INTO public.custom_orders (
    owner_id, customer_id, order_code, order_source,
    client_name, team_name, client_contact,
    sublimation_type, design_details, colorway, printing_option,
    fabric_base_color, font_color, jersey_number_color, additional_color_design,
    suggested_design_changes, suggested_design_changes_note,
    order_notes, unit_price, total_qty,
    order_subtotal, discount_percentage, discount_amount,
    discount_authorized_by, discount_authorized_by_name,
    total_amount, initial_payment, amount_paid, remaining_balance, payment_status,
    stage, specs_verified, jersey_template_url, jersey_template_name, order_date
  ) VALUES (
    v_owner_id,
    v_cust.id,
    v_order_code,
    v_source,
    trim(p_client_name),
    trim(COALESCE(p_team_name, '')),
    trim(p_client_contact),
    trim(COALESCE(NULLIF(p_sublimation_type, ''), 'Custom Sportswear Order')),
    trim(COALESCE(p_design_details, '')),
    COALESCE(NULLIF(trim(p_colorway), ''), 'Standard Colorway'),
    COALESCE(NULLIF(trim(p_printing_option), ''), 'Full Sublimation'),
    trim(COALESCE(p_fabric_base_color, '')),
    trim(COALESCE(p_font_color, '')),
    trim(COALESCE(p_jersey_number_color, '')),
    trim(COALESCE(p_additional_color_design, '')),
    trim(COALESCE(p_suggested_design_changes, '')),
    trim(COALESCE(p_suggested_design_changes_note, '')),
    trim(COALESCE(p_order_notes, '')),
    v_unit_price,
    v_final_qty,
    v_subtotal,
    v_disc_pct,
    v_disc_amt,
    CASE WHEN v_disc_pct > 0 THEN v_actor_id ELSE NULL END,
    CASE WHEN v_disc_pct > 0 THEN v_actor_name ELSE '' END,
    v_total_due,
    v_init_pay,
    v_init_pay,
    v_rem_bal,
    v_pay_status,
    'Order Received',
    true,
    NULLIF(trim(COALESCE(p_jersey_template_url, '')), ''),
    NULLIF(trim(COALESCE(p_jersey_template_name, '')), ''),
    v_ph_today
  )
  RETURNING * INTO v_order;

  -- Insert size breakdown rows
  IF v_sum_sizes > 0 THEN
    FOR v_size_key, v_size_val IN SELECT key, value #>> '{}' FROM jsonb_each(p_sizes)
    LOOP
      IF COALESCE(v_size_val, '') ~ '^[0-9]+$' THEN
        v_size_qty := v_size_val::integer;
        IF v_size_qty > 0 AND upper(trim(v_size_key)) ~ '^[A-Z0-9][A-Z0-9_-]{0,15}$' THEN
          INSERT INTO public.order_size_items (
            order_id, owner_id, size_code, quantity, surcharge_per_piece
          ) VALUES (
            v_order.id, v_owner_id, upper(trim(v_size_key)), v_size_qty, 0
          )
          ON CONFLICT (order_id, size_code) DO UPDATE
            SET quantity = EXCLUDED.quantity, updated_at = now();
        END IF;
      END IF;
    END LOOP;
  ELSE
    INSERT INTO public.order_size_items (
      order_id, owner_id, size_code, quantity, surcharge_per_piece
    ) VALUES (
      v_order.id, v_owner_id, 'L', v_final_qty, 0
    )
    ON CONFLICT (order_id, size_code) DO NOTHING;
  END IF;

  INSERT INTO public.order_fulfillment_checklists (
    order_id, owner_id, order_reviewed, design_prepared, items_produced, quantities_verified, quality_checked
  ) VALUES (
    v_order.id, v_owner_id, true, false, false, false, false
  )
  ON CONFLICT (order_id) DO NOTHING;

  -- Record verified initial payment transaction if provided
  IF v_init_pay > 0 THEN
    v_pay_type := CASE WHEN v_rem_bal <= 0 THEN 'Full Payment' ELSE 'Downpayment' END;
    SELECT COUNT(*) + 1 INTO v_next_txn FROM public.sales_transactions WHERE owner_id = v_owner_id;
    v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
    WHILE EXISTS (SELECT 1 FROM public.sales_transactions WHERE owner_id = v_owner_id AND log_no = v_log_no) LOOP
      v_next_txn := v_next_txn + 1;
      v_log_no := format('TXN-%s-%s', to_char(v_ph_today, 'YYYY'), lpad(v_next_txn::text, 3, '0'));
    END LOOP;
    v_or_number := format('INV-%s-%s', regexp_replace(v_order.order_code, '^#', ''), lpad(v_next_txn::text, 3, '0'));

    INSERT INTO public.sales_transactions (
      owner_id, order_id, customer_id, log_no, or_number, order_reference,
      transaction_date, client_name, particulars, qty, unit_price,
      payment_type, payment_method, sales_category, is_verified, verified_at,
      reference_number, amount_paid, balance_remaining, remarks
    ) VALUES (
      v_owner_id,
      v_order.id,
      v_cust.id,
      v_log_no,
      v_or_number,
      v_order.order_code,
      v_ph_today,
      v_order.client_name,
      format('%s (%s)', v_order.sublimation_type, v_pay_type),
      v_final_qty,
      v_unit_price,
      v_pay_type,
      v_clean_method,
      'custom_orders',
      true,
      now(),
      v_norm_ref,
      v_init_pay,
      v_rem_bal,
      format('%s via %s (recorded by %s)', v_pay_type, v_clean_method, v_actor_name)
    );
  END IF;

  -- Link online request if converting from Customer Portal
  IF p_linked_request_id IS NOT NULL THEN
    UPDATE public.customer_order_requests
       SET linked_order_id             = v_order.id,
           order_subtotal              = v_subtotal,
           discount_percentage         = v_disc_pct,
           discount_amount             = v_disc_amt,
           discount_authorized_by      = CASE WHEN v_disc_pct > 0 THEN v_actor_id ELSE discount_authorized_by END,
           discount_authorized_by_name = CASE WHEN v_disc_pct > 0 THEN v_actor_name ELSE discount_authorized_by_name END,
           initial_payment             = v_init_pay,
           amount_paid                 = v_init_pay,
           total_amount_due            = v_total_due,
           quoted_amount               = v_total_due,
           remaining_balance           = v_rem_bal,
           payment_status              = v_pay_status,
           status                      = CASE WHEN status IN ('Submitted', 'Under Review', 'Quotation Sent') THEN 'Approved' ELSE status END,
           status_history              = COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
             jsonb_build_object(
               'status', 'Approved',
               'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
               'note', format('Converted to Production Order %s by %s.', v_order.order_code, v_actor_name)
             )
           ),
           updated_at                  = now()
     WHERE id = p_linked_request_id
       AND owner_id = v_owner_id;
  END IF;

  INSERT INTO public.notifications (
    owner_id, linked_order_id, title, message, category, severity, target_page
  ) VALUES (
    v_owner_id,
    v_order.id,
    format('New %s Order %s', CASE WHEN v_source = 'online' THEN 'Online' ELSE 'Walk-In' END, v_order.order_code),
    format('%s (%s pcs • Total Due ₱%s • %s) created by %s.', v_order.client_name, v_final_qty, to_char(v_total_due, 'FM999999990.00'), v_pay_status, v_actor_name),
    'Orders & Payments',
    'info',
    'pos-specs'
  );

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, updated_value, action
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_actor_name,
    v_actor_role,
    'order_update',
    'Custom Order & POS',
    v_order.order_code,
    format('Subtotal: ₱%s | Disc: %s%% | Due: ₱%s | Paid: ₱%s', to_char(v_subtotal, 'FM999999990.00'), trim(to_char(v_disc_pct, 'FM990')), to_char(v_total_due, 'FM999999990.00'), to_char(v_init_pay, 'FM999999990.00')),
    format('%s created %s custom order %s for %s.', v_actor_name, v_source, v_order.order_code, v_order.client_name)
  );

  RETURN jsonb_build_object(
    'success', true,
    'orderId', v_order.id,
    'orderCode', v_order.order_code,
    'customerId', v_cust.id,
    'customerCode', v_cust.customer_code,
    'orderSubtotal', v_subtotal,
    'discountPercentage', v_disc_pct,
    'discountAmount', v_disc_amt,
    'totalAmount', v_total_due,
    'amountPaid', v_init_pay,
    'remainingBalance', v_rem_bal,
    'paymentStatus', v_pay_status,
    'logNo', v_log_no,
    'orNumber', v_or_number
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_pos_or_walkin_custom_order(
  text, text, text, uuid, text, text, numeric, jsonb, integer, text, text, text,
  text, text, text, text, text, text, text, numeric, numeric, text, text, text, text, text, uuid
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_pos_or_walkin_custom_order(
  text, text, text, uuid, text, text, numeric, jsonb, integer, text, text, text,
  text, text, text, text, text, text, text, numeric, numeric, text, text, text, text, text, uuid
) TO authenticated;

-- ----------------------------------------------------------------------------
-- 10. Staff Production Stage Update RPC (Enforces perm_orders on Backend)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_custom_order_progress(
  p_order_id uuid,
  p_stage text,
  p_note text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id   uuid := auth.uid();
  v_is_owner   boolean := public.is_authorized_store_admin();
  v_owner_id   uuid;
  v_actor_name text;
  v_actor_role text;
  v_order      public.custom_orders%ROWTYPE;
  v_req_status text;
BEGIN
  IF v_actor_id IS NULL OR NOT public.has_staff_permission('orders') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Order management permission required.');
  END IF;

  IF p_stage NOT IN ('Order Received', 'Production', 'Quality Inspection', 'Ready for Release', 'Released', 'Cancelled') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid production stage.');
  END IF;

  v_owner_id := public.get_store_workspace_owner_id();
  IF v_is_owner THEN
    SELECT COALESCE(NULLIF(trim(owner_name), ''), 'JM Maker Owner/Manager')
      INTO v_actor_name FROM public.owner_profiles WHERE id = v_actor_id;
    v_actor_role := 'owner_manager';
  ELSE
    SELECT COALESCE(NULLIF(trim(full_name), ''), 'JM Maker Staff')
      INTO v_actor_name FROM public.staff_members WHERE auth_user_id = v_actor_id AND account_status = 'Active';
    v_actor_role := 'staff';
  END IF;
  v_actor_name := COALESCE(v_actor_name, 'JM Maker Team');

  SELECT * INTO v_order
    FROM public.custom_orders
   WHERE id = p_order_id AND owner_id = v_owner_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Order not found.');
  END IF;

  UPDATE public.custom_orders
     SET stage        = p_stage,
         fulfilled_at = CASE WHEN p_stage = 'Released' THEN COALESCE(fulfilled_at, now()) ELSE fulfilled_at END,
         updated_at   = now()
   WHERE id = v_order.id;

  v_req_status := CASE p_stage
    WHEN 'Order Received' THEN 'Approved'
    WHEN 'Production' THEN 'In Production'
    WHEN 'Quality Inspection' THEN 'In Production'
    WHEN 'Ready for Release' THEN 'Ready for Delivery'
    WHEN 'Released' THEN 'Completed'
    WHEN 'Cancelled' THEN 'Cancelled'
    ELSE 'In Production'
  END;

  UPDATE public.customer_order_requests
     SET status         = v_req_status,
         actual_delivery_date = CASE WHEN p_stage = 'Released' THEN COALESCE(actual_delivery_date, (now() AT TIME ZONE 'Asia/Manila')::date) ELSE actual_delivery_date END,
         status_history = COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object(
             'status', v_req_status,
             'timestamp', to_char(now() AT TIME ZONE 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM'),
             'note', COALESCE(NULLIF(trim(p_note), ''), format('Production stage updated to %s by %s.', p_stage, v_actor_name))
           )
         ),
         updated_at     = now()
   WHERE linked_order_id = v_order.id;

  INSERT INTO public.audit_logs (
    owner_id, related_order_id, actor_name, actor_role, action_type,
    module, record_affected, previous_value, updated_value, action
  ) VALUES (
    v_owner_id,
    v_order.id,
    v_actor_name,
    v_actor_role,
    'order_update',
    'Order Fulfillment',
    v_order.order_code,
    v_order.stage,
    p_stage,
    format('%s updated Order %s stage from %s to %s.', v_actor_name, v_order.order_code, v_order.stage, p_stage)
  );

  RETURN jsonb_build_object('success', true, 'orderId', v_order.id, 'stage', p_stage);
END;
$function$;

REVOKE ALL ON FUNCTION public.update_custom_order_progress(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_custom_order_progress(uuid, text, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 11. Scoped Staff Row Level Security (RLS) Policies (Least Privilege)
--     Staff NEVER get Owner privileges on payroll, security settings updates,
--     staff deletion/permissions, or another customer's private write paths.
-- ----------------------------------------------------------------------------

-- A. staff_members: signed-in Staff can ONLY SELECT their own row
DROP POLICY IF EXISTS staff_members_self_select ON public.staff_members;
CREATE POLICY staff_members_self_select
  ON public.staff_members
  FOR SELECT
  TO authenticated
  USING (auth_user_id = (select auth.uid()));

-- B. app_security_settings: active Staff can SELECT authorized_discount_percentages (read-only)
DROP POLICY IF EXISTS app_security_settings_staff_select ON public.app_security_settings;
CREATE POLICY app_security_settings_staff_select
  ON public.app_security_settings
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

-- C. customers: active Staff can search/view customers & create/update within POS/Order permissions
DROP POLICY IF EXISTS customers_staff_select ON public.customers;
CREATE POLICY customers_staff_select
  ON public.customers
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS customers_staff_insert ON public.customers;
CREATE POLICY customers_staff_insert
  ON public.customers
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS customers_staff_update ON public.customers;
CREATE POLICY customers_staff_update
  ON public.customers
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

-- D. customer_order_requests & customer_notifications: active Staff with order permissions
DROP POLICY IF EXISTS customer_order_requests_staff_select ON public.customer_order_requests;
CREATE POLICY customer_order_requests_staff_select
  ON public.customer_order_requests
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS customer_order_requests_staff_update ON public.customer_order_requests;
CREATE POLICY customer_order_requests_staff_update
  ON public.customer_order_requests
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND public.has_staff_permission('orders')
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND public.has_staff_permission('orders')
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS customer_notifications_staff_insert ON public.customer_notifications;
CREATE POLICY customer_notifications_staff_insert
  ON public.customer_notifications
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('payments'))
  );

-- E. custom_orders, order_size_items, order_fulfillment_checklists
DROP POLICY IF EXISTS custom_orders_staff_select ON public.custom_orders;
CREATE POLICY custom_orders_staff_select
  ON public.custom_orders
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS custom_orders_staff_insert ON public.custom_orders;
CREATE POLICY custom_orders_staff_insert
  ON public.custom_orders
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS custom_orders_staff_update ON public.custom_orders;
CREATE POLICY custom_orders_staff_update
  ON public.custom_orders
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos') OR public.has_staff_permission('payments'))
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos') OR public.has_staff_permission('payments'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS order_size_items_staff_select ON public.order_size_items;
CREATE POLICY order_size_items_staff_select
  ON public.order_size_items
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS order_size_items_staff_write ON public.order_size_items;
CREATE POLICY order_size_items_staff_write
  ON public.order_size_items
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS order_size_items_staff_update ON public.order_size_items;
CREATE POLICY order_size_items_staff_update
  ON public.order_size_items
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS order_checklists_staff_select ON public.order_fulfillment_checklists;
CREATE POLICY order_checklists_staff_select
  ON public.order_fulfillment_checklists
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS order_checklists_staff_insert ON public.order_fulfillment_checklists;
CREATE POLICY order_checklists_staff_insert
  ON public.order_fulfillment_checklists
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('orders') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS order_checklists_staff_update ON public.order_fulfillment_checklists;
CREATE POLICY order_checklists_staff_update
  ON public.order_fulfillment_checklists
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND public.has_staff_permission('orders')
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND public.has_staff_permission('orders')
    AND owner_id = public.get_store_workspace_owner_id()
  );

-- F. inventory_items, inventory_item_sizes, inventory_movements
DROP POLICY IF EXISTS inventory_items_staff_select ON public.inventory_items;
CREATE POLICY inventory_items_staff_select
  ON public.inventory_items
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_items_staff_update ON public.inventory_items;
CREATE POLICY inventory_items_staff_update
  ON public.inventory_items
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND (public.has_staff_permission('inventory') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('inventory') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_items_staff_insert ON public.inventory_items;
CREATE POLICY inventory_items_staff_insert
  ON public.inventory_items
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND public.has_staff_permission('inventory')
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_item_sizes_staff_select ON public.inventory_item_sizes;
CREATE POLICY inventory_item_sizes_staff_select
  ON public.inventory_item_sizes
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_item_sizes_staff_write ON public.inventory_item_sizes;
CREATE POLICY inventory_item_sizes_staff_write
  ON public.inventory_item_sizes
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND public.has_staff_permission('inventory')
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_item_sizes_staff_update ON public.inventory_item_sizes;
CREATE POLICY inventory_item_sizes_staff_update
  ON public.inventory_item_sizes
  FOR UPDATE
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND (public.has_staff_permission('inventory') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  )
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('inventory') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_movements_staff_select ON public.inventory_movements;
CREATE POLICY inventory_movements_staff_select
  ON public.inventory_movements
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS inventory_movements_staff_insert ON public.inventory_movements;
CREATE POLICY inventory_movements_staff_insert
  ON public.inventory_movements
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('inventory') OR public.has_staff_permission('pos'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

-- G. sales_transactions, payment_verification_links, payment_proof_submissions
DROP POLICY IF EXISTS sales_transactions_staff_select ON public.sales_transactions;
CREATE POLICY sales_transactions_staff_select
  ON public.sales_transactions
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS sales_transactions_staff_insert ON public.sales_transactions;
CREATE POLICY sales_transactions_staff_insert
  ON public.sales_transactions
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND (public.has_staff_permission('pos') OR public.has_staff_permission('payments'))
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS payment_links_staff_select ON public.payment_verification_links;
CREATE POLICY payment_links_staff_select
  ON public.payment_verification_links
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS payment_proofs_staff_select ON public.payment_proof_submissions;
CREATE POLICY payment_proofs_staff_select
  ON public.payment_proof_submissions
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

-- H. notifications & audit_logs
DROP POLICY IF EXISTS notifications_staff_select ON public.notifications;
CREATE POLICY notifications_staff_select
  ON public.notifications
  FOR SELECT
  TO authenticated
  USING (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS notifications_staff_insert ON public.notifications;
CREATE POLICY notifications_staff_insert
  ON public.notifications
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

DROP POLICY IF EXISTS audit_logs_staff_insert ON public.audit_logs;
CREATE POLICY audit_logs_staff_insert
  ON public.audit_logs
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_active_staff_member()
    AND owner_id = public.get_store_workspace_owner_id()
  );

-- I. Storage Bucket Policies for Staff viewing uploaded customer design references & proofs
DROP POLICY IF EXISTS jm_customer_files_staff_read ON storage.objects;
CREATE POLICY jm_customer_files_staff_read
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'jm-store-customer-files'
    AND public.is_active_staff_member()
    AND public.has_staff_permission('orders')
  );

DROP POLICY IF EXISTS jm_store_proofs_staff_read ON storage.objects;
CREATE POLICY jm_store_proofs_staff_read
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'jm-store-proofs'
    AND public.is_active_staff_member()
    AND public.has_staff_permission('payments')
  );

DROP POLICY IF EXISTS jm_store_media_staff_manage ON storage.objects;
CREATE POLICY jm_store_media_staff_manage
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'jm-store-media'
    AND public.is_active_staff_member()
    AND (
      public.has_staff_permission('orders')
      OR public.has_staff_permission('inventory')
      OR public.has_staff_permission('pos')
    )
  );

COMMIT;
