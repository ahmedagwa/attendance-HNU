-- Admin-only subject lifecycle operations.
-- Enrollment reset deliberately preserves sessions, attendance, staff assignments,
-- schedules and private workbooks. Full deletion removes all subject-owned data.

create table public.subject_storage_cleanup_queue (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null,
  storage_path text not null unique,
  created_at timestamptz not null default now(),
  last_error text
);
create index subject_storage_cleanup_queue_created_idx
  on public.subject_storage_cleanup_queue(created_at, id);

alter table public.subject_storage_cleanup_queue enable row level security;
revoke all on public.subject_storage_cleanup_queue from public, anon, authenticated;
grant all on public.subject_storage_cleanup_queue to service_role;

create or replace function public.admin_reset_subject_enrollments(
  p_subject_id uuid,
  p_actor_id uuid,
  p_confirm_subject_code text
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_subject_code text;
  v_deleted integer := 0;
begin
  if p_actor_id is null or not exists (
    select 1 from public.profiles
     where id = p_actor_id and role = 'admin' and account_status = 'active'
  ) then
    raise exception 'An active administrator is required.' using errcode = '42501';
  end if;

  select s.code into v_subject_code
    from public.subjects s
   where s.id = p_subject_id
   for update;
  if not found then
    raise exception 'Subject not found.' using errcode = 'P0002';
  end if;
  if p_confirm_subject_code is null
     or upper(btrim(p_confirm_subject_code)) <> upper(v_subject_code) then
    raise exception 'The subject confirmation code does not match.' using errcode = '22023';
  end if;

  delete from public.enrollments where subject_id = p_subject_id;
  get diagnostics v_deleted = row_count;

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (
    p_actor_id,
    'subject.enrollments_reset',
    'subject',
    p_subject_id::text,
    jsonb_build_object('subject_code', v_subject_code, 'deleted_enrollments', v_deleted)
  );

  return v_deleted;
end;
$$;

create or replace function public.admin_delete_subject_complete(
  p_subject_id uuid,
  p_actor_id uuid,
  p_confirm_subject_code text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_subject_code text;
  v_subject_name text;
  v_job_id uuid := gen_random_uuid();
  v_enrollments integer := 0;
  v_meetings integer := 0;
  v_teaching_sessions integer := 0;
  v_workbooks integer := 0;
  v_queued_files integer := 0;
begin
  if p_actor_id is null or not exists (
    select 1 from public.profiles
     where id = p_actor_id and role = 'admin' and account_status = 'active'
  ) then
    raise exception 'An active administrator is required.' using errcode = '42501';
  end if;

  -- Serialize subject deletion against enrollment/session/workbook writes that
  -- reference the subject row. The FK key-share lock prevents new child rows
  -- from appearing after this lock has been acquired.
  select s.code, s.name
    into v_subject_code, v_subject_name
    from public.subjects s
   where s.id = p_subject_id
   for update;
  if not found then
    raise exception 'Subject not found.' using errcode = 'P0002';
  end if;
  if p_confirm_subject_code is null
     or upper(btrim(p_confirm_subject_code)) <> upper(v_subject_code) then
    raise exception 'The subject confirmation code does not match.' using errcode = '22023';
  end if;

  select count(*)::integer into v_enrollments
    from public.enrollments where subject_id = p_subject_id;
  -- Wait for in-flight workbook replacement/session-sync operations. Once these
  -- rows are locked, their final storage paths can be queued before cascading.
  perform w.id
    from public.staff_roster_workbooks w
   where w.subject_id = p_subject_id
   for update;

  select count(*)::integer into v_meetings
    from public.sessions s
   where s.subject_id = p_subject_id
      or s.teaching_session_id in (
        select t.id from public.teaching_sessions t where t.subject_id = p_subject_id
      );
  select count(*)::integer into v_teaching_sessions
    from public.teaching_sessions where subject_id = p_subject_id;
  select count(*)::integer into v_workbooks
    from public.staff_roster_workbooks where subject_id = p_subject_id;

  -- Preserve storage paths in a service-only queue before workbook metadata is
  -- cascade-deleted. The API and daily Vercel maintenance job remove the files.
  insert into public.subject_storage_cleanup_queue(job_id, storage_path)
  select v_job_id, w.storage_path
    from public.staff_roster_workbooks w
   where w.subject_id = p_subject_id
  on conflict (storage_path) do nothing;
  get diagnostics v_queued_files = row_count;

  -- sessions.subject_id and sessions.teaching_session_id both use RESTRICT,
  -- so delete physical meetings first, then logical numbered sessions.
  -- Session-owned attempts, attendance, flags, group mappings and spot checks
  -- cascade from sessions. Other subject-owned rows cascade from subjects.
  delete from public.sessions s
   where s.subject_id = p_subject_id
      or s.teaching_session_id in (
        select t.id from public.teaching_sessions t where t.subject_id = p_subject_id
      );
  delete from public.teaching_sessions where subject_id = p_subject_id;
  delete from public.subjects where id = p_subject_id;

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (
    p_actor_id,
    'subject.deleted',
    'subject',
    p_subject_id::text,
    jsonb_build_object(
      'subject_code', v_subject_code,
      'subject_name', v_subject_name,
      'deleted_enrollments', v_enrollments,
      'deleted_meetings', v_meetings,
      'deleted_teaching_sessions', v_teaching_sessions,
      'deleted_workbooks', v_workbooks,
      'queued_storage_files', v_queued_files
    )
  );

  return jsonb_build_object(
    'job_id', v_job_id,
    'subject_id', p_subject_id,
    'subject_code', v_subject_code,
    'subject_name', v_subject_name,
    'deleted_enrollments', v_enrollments,
    'deleted_meetings', v_meetings,
    'deleted_teaching_sessions', v_teaching_sessions,
    'deleted_workbooks', v_workbooks,
    'queued_storage_files', v_queued_files
  );
end;
$$;

revoke all on function public.admin_reset_subject_enrollments(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.admin_delete_subject_complete(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.admin_reset_subject_enrollments(uuid, uuid, text) to service_role;
grant execute on function public.admin_delete_subject_complete(uuid, uuid, text) to service_role;
