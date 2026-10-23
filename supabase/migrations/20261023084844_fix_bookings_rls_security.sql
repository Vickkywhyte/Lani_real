-- Restores the public (anon) INSERT policy on public.bookings.
--
-- Context: the request that prompted this migration assumed "Allow public
-- read" and "Allow public update" policies existed and needed dropping.
-- Verified live against production with the real anon key first:
--   - SELECT and UPDATE already return no rows for anon (already locked
--     down — nothing to drop, those policies don't currently exist).
--   - INSERT was ALSO blocked (42501: row-level security policy violation),
--     which breaks the public booking form in index.html — it inserts into
--     this table using the anon key. That's the live bug being fixed here,
--     not the originally-assumed read/update leak.
--
-- This adds back exactly the narrow permission the booking form needs:
-- anyone can create a new booking row, but cannot read or modify existing
-- ones via the anon key. Edge Functions use the service_role key, which
-- bypasses RLS entirely, so they're unaffected either way.
DROP POLICY IF EXISTS "Allow public insert" ON public.bookings;

CREATE POLICY "Allow public insert" ON public.bookings
  FOR INSERT
  TO anon
  WITH CHECK (true);
