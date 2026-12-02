-- Returns the database to the freshly seeded state between test files, so files cannot depend on each other's leftovers.
alter table public.audit_logs disable trigger user;   -- the append-only guard would (rightly) refuse TRUNCATE
do $$ declare r record; begin
  for r in select tablename from pg_tables where schemaname = 'public' loop
    execute format('truncate table public.%I restart identity cascade', r.tablename);
  end loop;
end $$;
alter table public.audit_logs enable trigger user;
truncate auth.users cascade;
