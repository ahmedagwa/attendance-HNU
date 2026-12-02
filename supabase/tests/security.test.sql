\set ON_ERROR_STOP on
\set QUIET on
-- Security assertions about the migrated schema (OWASP A01 Broken Access Control / A02 Security Misconfiguration).
create function pg_temp.assert(cond boolean, msg text) returns void language plpgsql as $$
begin if not coalesce(cond, false) then raise exception 'SECURITY ASSERTION FAILED: %', msg; end if; raise notice 'ok - %', msg; end $$;

select pg_temp.assert(not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity),
  'every public table has row level security enabled');

select pg_temp.assert(not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace cross join (values ('anon'), ('authenticated')) r(role)
    cross join (values ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
    where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege(r.role, c.oid, p.priv)),
  'anon and authenticated hold NO write privileges on any table (all writes are server-side)');

select pg_temp.assert(not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege('anon', c.oid, 'SELECT')),
  'anon cannot read any table');

select pg_temp.assert(not has_table_privilege('anon', 'public.profile_deletion_guards', 'SELECT')
    and not has_table_privilege('authenticated', 'public.profile_deletion_guards', 'SELECT'),
  'browser roles cannot read the private account-deletion lease table');

select pg_temp.assert(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f' and has_function_privilege('anon', p.oid, 'EXECUTE')),
  'anon cannot execute any function');

select pg_temp.assert((select coalesce(array_agg(p.proname::text order by p.proname), '{}') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  = array['app_role','enrolled_in','is_admin','lecturer_teaches_student','manages_session','sees_group','student_in_session','student_matches_session_group','student_matches_session_section','teaches_subject'],
  'authenticated can execute ONLY the read-only RLS predicate functions (no commit/claim/assign/lock/create functions)');

select pg_temp.assert(not has_function_privilege('authenticated', 'public.create_lecture_meeting_multi(uuid,uuid[],smallint[],uuid,uuid,integer,integer,text,uuid,boolean)', 'EXECUTE')
    and has_function_privilege('service_role', 'public.create_lecture_meeting_multi(uuid,uuid[],smallint[],uuid,uuid,integer,integer,text,uuid,boolean)', 'EXECUTE'),
  'multi-cohort meeting creation is service-role only');

select pg_temp.assert(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef
    and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')),
  'every SECURITY DEFINER function pins its search_path (no search-path hijacking)');

select pg_temp.assert(not exists (select 1 from (values ('sessions','qr_secret_enc'), ('halls','latitude'), ('halls','longitude'), ('attendance_records','latitude'), ('attendance_records','longitude'),
    ('reverification_challenges','prompt_payload'), ('webauthn_credentials','public_key'), ('device_installations','installation_id_hash')) t(tbl, col)
    where has_column_privilege('authenticated', ('public.' || t.tbl)::regclass, t.col, 'SELECT')),
  'secrets (QR secret, hall coordinates, raw GPS, spot-check answer, public keys, device hashes) are unreadable by browser roles');

select pg_temp.assert(not exists (select 1 from storage.buckets where id = 'staff-rosters' and (public or file_size_limit is null or file_size_limit > 4194304)),
  'roster bucket is private and capped at 4 MB');

-- ---- input constraints ------------------------------------------------------------------------------------
insert into auth.users (id, email) values ('00000000-0000-4000-8000-0000000000f1', 'sec1@t.edu'), ('00000000-0000-4000-8000-0000000000f2', 'sec2@t.edu'), ('00000000-0000-4000-8000-0000000000f3', 'sec3@t.edu'), ('00000000-0000-4000-8000-0000000000f4', 'sec4@t.edu'), ('00000000-0000-4000-8000-0000000000f5', 'sec5@t.edu');
create function pg_temp.rejected(sql text) returns boolean language plpgsql as $$ begin execute sql; return false; exception when check_violation then return true; end $$;

select pg_temp.assert(pg_temp.rejected($$insert into profiles (id, university_id, full_name, role) values ('00000000-0000-4000-8000-0000000000f1', 'SEC001', '<script>alert(1)</script>', 'student')$$), 'DB rejects angle brackets in a person name');
select pg_temp.assert(pg_temp.rejected($$insert into profiles (id, university_id, full_name, role) values ('00000000-0000-4000-8000-0000000000f1', 'SEC001', E'Line\nBreak', 'student')$$), 'DB rejects control characters in a person name');
select pg_temp.assert(pg_temp.rejected($$insert into profiles (id, university_id, full_name, role) values ('00000000-0000-4000-8000-0000000000f1', 'x', 'Valid Name', 'student')$$), 'DB rejects a malformed university id');
select pg_temp.assert(pg_temp.rejected($$insert into profiles (id, university_id, full_name, role) values ('00000000-0000-4000-8000-0000000000f1', E'SEC001"; drop table x;--', 'Valid Name', 'student')$$), 'DB rejects quotes/semicolons in a university id');
select pg_temp.assert(pg_temp.rejected($$insert into subjects (code, name) values ('NET"201', 'Networks')$$), 'DB rejects a subject code that could break a Content-Disposition header');
select pg_temp.assert(pg_temp.rejected($$insert into halls (name, latitude, longitude) values ('Hall <img src=x onerror=alert(1)>', 1, 1)$$), 'DB rejects markup in a hall name');
insert into profiles (id, university_id, full_name, role) values ('00000000-0000-4000-8000-0000000000f2', 'SEC002', 'منى حسن O''Brien-Smith Jr.', 'student');
select pg_temp.assert(true, 'DB accepts legitimate Arabic and punctuated names');
\echo SECURITY DB TESTS PASSED
