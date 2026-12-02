-- Beginning-of-semester reset.
-- Deletes semester activity and private staff workbooks, but preserves identity,
-- authentication, subjects, staff assignments, halls, groups, sections and (by
-- default) student enrollments. Audit history is intentionally append-only.

create or replace function public.admin_reset_semester(
  p_actor_id uuid,
  p_confirmation text,
  p_reset_enrollments boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job_id uuid := pg_catalog.gen_random_uuid();
  v_sessions integer := 0;
  v_teaching_sessions integer := 0;
  v_schedules integer := 0;
  v_workbooks integer := 0;
  v_enrollments integer := 0;
  v_queued_files integer := 0;
begin
  if p_actor_id is null or not exists (
    select 1
      from public.profiles
     where id = p_actor_id
       and role = 'admin'
       and account_status = 'active'
  ) then
    raise exception 'An active administrator is required.' using errcode = '42501';
  end if;

  if p_confirmation is null or upper(btrim(p_confirmation)) <> 'RESET SEMESTER' then
    raise exception 'Type RESET SEMESTER to confirm this operation.' using errcode = '22023';
  end if;

  if p_reset_enrollments is null then
    raise exception 'Enrollment reset selection is required.' using errcode = '22023';
  end if;

  -- Serialize reset requests and lock subject parents first. Inserts into
  -- sessions, timetables, enrollments and workbooks reference these rows, so
  -- their FK key-share locks cannot race this reset transaction.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public.admin_reset_semester', 0)
  );
  perform s.id from public.subjects s order by s.id for update;

  -- Prevent check-ins and workbook synchronization from adding child rows
  -- while their parent sessions/workbooks are being removed.
  perform s.id from public.sessions s order by s.id for update;
  perform t.id from public.teaching_sessions t order by t.id for update;
  perform w.id from public.staff_roster_workbooks w order by w.id for update;

  select count(*)::integer into v_sessions from public.sessions;
  select count(*)::integer into v_teaching_sessions from public.teaching_sessions;
  select count(*)::integer into v_schedules from public.class_schedules;
  select count(*)::integer into v_workbooks from public.staff_roster_workbooks;
  if p_reset_enrollments then
    select count(*)::integer into v_enrollments from public.enrollments;
  end if;

  -- Preserve each private XLSX path before deleting its metadata. The existing
  -- service-only cleanup queue and maintenance cron remove the Storage objects.
  insert into public.subject_storage_cleanup_queue(job_id, storage_path)
  select v_job_id, w.storage_path
    from public.staff_roster_workbooks w
   where w.storage_path is not null
  on conflict (storage_path) do nothing;
  get diagnostics v_queued_files = row_count;

  -- Physical meetings must be deleted before logical numbered sessions because
  -- sessions.teaching_session_id uses ON DELETE RESTRICT. Session-owned
  -- attempts, records, flags, cohort mappings and spot checks cascade.
  delete from public.sessions;
  delete from public.teaching_sessions;

  -- A new semester starts with an empty timetable and clean staff workbooks.
  -- Staff must upload a fresh university XLSX roster before using workbook sync.
  delete from public.class_schedules;
  delete from public.staff_roster_workbooks;

  -- Optional and OFF by default: preserve enrollment/cohort assignments unless
  -- the administrator explicitly chooses to clear all subject enrollments.
  if p_reset_enrollments then
    delete from public.enrollments;
  end if;

  -- Never delete profiles, auth users, passkeys, device bindings, subjects,
  -- staff assignments, halls, groups, sections, rate limits or audit history.
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (
    p_actor_id,
    'semester.reset',
    'system',
    v_job_id::text,
    pg_catalog.jsonb_build_object(
      'deleted_sessions', v_sessions,
      'deleted_teaching_sessions', v_teaching_sessions,
      'deleted_timetable_entries', v_schedules,
      'deleted_workbooks', v_workbooks,
      'queued_workbook_files', v_queued_files,
      'deleted_enrollments', v_enrollments,
      'enrollments_preserved', not p_reset_enrollments
    )
  );

  return pg_catalog.jsonb_build_object(
    'job_id', v_job_id,
    'deleted_sessions', v_sessions,
    'deleted_teaching_sessions', v_teaching_sessions,
    'deleted_timetable_entries', v_schedules,
    'deleted_workbooks', v_workbooks,
    'queued_workbook_files', v_queued_files,
    'deleted_enrollments', v_enrollments,
    'enrollments_preserved', not p_reset_enrollments
  );
end;
$$;

revoke all on function public.admin_reset_semester(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.admin_reset_semester(uuid, text, boolean) to service_role;
