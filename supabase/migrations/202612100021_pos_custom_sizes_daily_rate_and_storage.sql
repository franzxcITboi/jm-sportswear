-- ============================================================================
-- Migration 0021: POS Custom Sizes, ₱650 Default Daily Rate & Supabase Storage
-- Safe, non-destructive upgrade preserving 100% of existing production records:
--   1. Widens public.order_size_items.size_code from VARCHAR(4) to TEXT and
--      aligns its CHECK constraint with public.inventory_item_sizes so custom
--      sizes (e.g., 3XL, 4XL, KIDS-M, FREE) added in Custom Order POS persist.
--   2. Backfills any Daily Rate staff record still sitting at ₱0.00 to
--      ₱650.00 without changing the column default for other pay bases.
--   3. Enables persistent public retrieval for shared product media and a
--      separate private bucket for customer payment proofs (5 MB max,
--      JPG/PNG/WEBP only).
-- ============================================================================

BEGIN;

-- 1. Support custom sizes in Custom Order POS (public.order_size_items)
ALTER TABLE public.order_size_items
  DROP CONSTRAINT IF EXISTS order_size_items_size_code_check;

ALTER TABLE public.order_size_items
  ALTER COLUMN size_code TYPE text USING trim(upper(size_code::text));

ALTER TABLE public.order_size_items
  ADD CONSTRAINT order_size_items_size_code_check
  CHECK (size_code ~ '^[A-Z0-9][A-Z0-9_-]{0,15}$');

-- 2. Backfill unset Daily Rate profiles to the configured ₱650.00 rate.
UPDATE public.staff_members
   SET salary_rate = 650.00,
       updated_at  = now()
 WHERE pay_basis = 'Daily Rate'
   AND COALESCE(salary_rate, 0) = 0;

-- 3. Configure `jm-store-media` Supabase Storage bucket & RLS policies
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'jm-store-media',
  'jm-store-media',
  true,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
   SET public             = true,
       file_size_limit    = 5242880,
       allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp'];

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'jm-store-proofs',
  'jm-store-proofs',
  false,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
   SET public             = false,
       file_size_limit    = 5242880,
       allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp'];

DROP POLICY IF EXISTS jm_store_media_public_read ON storage.objects;
CREATE POLICY jm_store_media_public_read
  ON storage.objects
  FOR SELECT
  TO public
  USING (bucket_id = 'jm-store-media');

DROP POLICY IF EXISTS jm_store_media_owner_manage ON storage.objects;
CREATE POLICY jm_store_media_owner_manage
  ON storage.objects
  FOR ALL
  TO authenticated
  USING (
    bucket_id = 'jm-store-media'
    AND (
      public.is_authorized_store_admin()
      OR (storage.foldername(name))[1] = (select auth.uid())::text
    )
  )
  WITH CHECK (
    bucket_id = 'jm-store-media'
    AND (
      public.is_authorized_store_admin()
      OR (storage.foldername(name))[1] = (select auth.uid())::text
    )
  );

DROP POLICY IF EXISTS jm_store_proofs_admin_read ON storage.objects;
CREATE POLICY jm_store_proofs_admin_read
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'jm-store-proofs'
    AND public.is_authorized_store_admin()
  );

DROP POLICY IF EXISTS jm_store_proofs_anon_upload ON storage.objects;
CREATE POLICY jm_store_proofs_anon_upload
  ON storage.objects
  FOR INSERT
  TO anon
  WITH CHECK (
    bucket_id = 'jm-store-proofs'
    AND (storage.foldername(name))[1] = 'proofs'
  );

COMMIT;
