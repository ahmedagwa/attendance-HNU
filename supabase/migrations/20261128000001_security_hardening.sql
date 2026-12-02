-- =====================================================================
-- Security hardening (OWASP Top 10:2025 review).
--  * A05/A06: database-level input rules, so a bug or a direct API call can never store hostile or malformed text.
--  * A02: least privilege for trigger functions; roster bucket size matches the application limit.
--
-- The CHECK constraints are NOT VALID on purpose: they are enforced for every new or updated row immediately, without
-- failing the migration on legacy rows. After cleaning legacy data, validate them using the commands in docs/SECURITY-OWASP-2025.md.
-- =====================================================================

-- Trigger functions are never meant to be called directly.
revoke all on function public.touch_updated_at() from public, anon, authenticated;
revoke all on function public.audit_logs_immutable() from public, anon, authenticated;

-- Roster workbooks: the application accepts at most 4 MB (Vercel's request-body limit is ~4.5 MB).
update storage.buckets set file_size_limit = 4194304 where id = 'staff-rosters';

-- Control characters (incl. C1) and angle brackets have no place in names, labels or identifiers.
alter table public.profiles
  add constraint profiles_university_id_format check (university_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,38}[A-Za-z0-9]$') not valid,
  add constraint profiles_full_name_safe check (char_length(full_name) between 2 and 120 and full_name !~ E'[\\x01-\\x1f\\x7f-\\x9f<>]') not valid;

alter table public.subjects
  add constraint subjects_code_format check (code ~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,18}[A-Za-z0-9]$') not valid,
  add constraint subjects_name_safe check (char_length(name) between 2 and 120 and name !~ E'[\\x01-\\x1f\\x7f-\\x9f<>]') not valid;

alter table public.student_groups
  add constraint student_groups_code_format check (group_code ~ '^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,18}[A-Za-z0-9])?$') not valid,
  add constraint student_groups_name_safe check (char_length(name) between 1 and 80 and name !~ E'[\\x01-\\x1f\\x7f-\\x9f<>]') not valid;

alter table public.halls
  add constraint halls_name_safe check (char_length(name) between 1 and 80 and name !~ E'[\\x01-\\x1f\\x7f-\\x9f<>]') not valid;

alter table public.attendance_records
  add constraint attendance_manual_reason_safe check (manual_reason is null or (char_length(manual_reason) <= 300 and manual_reason !~ E'[\\x01-\\x1f\\x7f-\\x9f]')) not valid;

-- Existing rows remain unvalidated until the operator runs the explicit commands in docs/SECURITY-OWASP-2025.md.
