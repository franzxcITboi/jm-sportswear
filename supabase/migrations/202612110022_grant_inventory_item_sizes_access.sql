-- Allow authenticated store admins to access size rows under the existing RLS policy.
REVOKE ALL ON TABLE public.inventory_item_sizes FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.inventory_item_sizes
  TO authenticated;

ALTER TABLE public.inventory_item_sizes ENABLE ROW LEVEL SECURITY;
