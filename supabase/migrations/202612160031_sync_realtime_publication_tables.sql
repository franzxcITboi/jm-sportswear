-- Ensure all frontend-subscribed tables are included in the supabase_realtime
-- publication without duplicating existing memberships.

DO $$
DECLARE
  v_table text;
  v_tables text[] := ARRAY[
    'customer_order_requests',
    'customer_notifications',
    'customer_activities',
    'app_security_settings'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename = v_table
    ) AND NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = v_table
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_table);
    END IF;
  END LOOP;
END;
$$;
