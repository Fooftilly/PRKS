-- Library isolation (#1601; docs/postgresql-architecture.md §9.4). Every
-- table with a library_id column, in every file before this one, shows and
-- accepts only the rows of the Library the transaction entered
-- (prks.library_id), or every row in instance scope (prks.scope). Both
-- settings are transaction-local; a transaction that set neither sees no
-- rows and can write none. FORCE binds the owner, the role PRKS connects as.
--
-- Before v1.0.0 this is a baseline file: it may be edited in place, and a
-- database that applied an older version of it must be recreated (§4.4).

DO $$
DECLARE
  t regclass;
BEGIN
  FOR t IN
    SELECT c.oid::regclass
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
     WHERE a.attname = 'library_id' AND NOT a.attisdropped
       AND c.relkind IN ('r', 'p')
       AND c.relnamespace IN ('prks'::regnamespace, 'derived'::regnamespace)
     ORDER BY c.oid::regclass::text
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', t);
    -- A scalar subquery reads each setting once per statement, not per row.
    EXECUTE format(
      'CREATE POLICY library_isolation ON %s '
      'USING (library_id = (SELECT current_setting(''prks.library_id'', true)) '
      'OR (SELECT current_setting(''prks.scope'', true)) = ''instance'') '
      'WITH CHECK (library_id = (SELECT current_setting(''prks.library_id'', true)) '
      'OR (SELECT current_setting(''prks.scope'', true)) = ''instance'')',
      t);
  END LOOP;
END
$$;
