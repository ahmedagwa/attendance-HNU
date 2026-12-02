-- Restore multi-cohort physical meetings while keeping the numbered workbook
-- session model. Professors select one or more groups; TAs select one or more
-- section numbers. One physical meeting still has one QR/projector/control room.

create table if not exists public.session_sections (
  session_id uuid not null references public.sessions(id) on delete cascade,
  section_number smallint not null check (section_number between 1 and 6),
  primary key (session_id, section_number)
);
create index if not exists session_sections_section_idx
  on public.session_sections(section_number, session_id);

alter table public.session_sections enable row level security;
revoke all on public.session_sections from public, anon, authenticated;
grant select on public.session_sections to authenticated;
grant all on public.session_sections to service_role;

-- This helper is used only by trusted SECURITY DEFINER functions. It checks
-- the authoritative group and section link tables, while supporting legacy
-- sessions that have only the old single group_id/section_number columns.
create or replace function public.session_scope_includes_enrollment(
  p_session_id uuid,
  p_subject_id uuid,
  p_group_id uuid,
  p_section_number smallint
) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.sessions s
      join public.session_groups sg on sg.session_id = s.id and sg.group_id = p_group_id
     where s.id = p_session_id
       and s.subject_id = p_subject_id
       and case
         when exists (select 1 from public.session_sections ss where ss.session_id = s.id)
           then exists (
             select 1 from public.session_sections ss
              where ss.session_id = s.id and ss.section_number = p_section_number
           )
         else (s.section_number is null or s.section_number = p_section_number)
       end
  )
$$;
revoke all on function public.session_scope_includes_enrollment(uuid, uuid, uuid, smallint) from public, anon, authenticated;
grant execute on function public.session_scope_includes_enrollment(uuid, uuid, uuid, smallint) to service_role;

-- RLS-safe current-user checks for the relationship tables. These expose only
-- whether the signed-in student belongs to this cohort, never arbitrary student data.
create or replace function public.student_matches_session_group(
  p_session_id uuid,
  p_group_id uuid
) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.sessions s
      join public.enrollments e on e.subject_id = s.subject_id and e.student_id = (select auth.uid())
     where s.id = p_session_id
       and e.group_id = p_group_id
       and public.session_scope_includes_enrollment(s.id, e.subject_id, e.group_id, e.section_number)
  )
$$;

create or replace function public.student_matches_session_section(
  p_session_id uuid,
  p_section_number smallint
) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.sessions s
      join public.enrollments e on e.subject_id = s.subject_id and e.student_id = (select auth.uid())
     where s.id = p_session_id
       and e.section_number = p_section_number
       and public.session_scope_includes_enrollment(s.id, e.subject_id, e.group_id, e.section_number)
  )
$$;

revoke all on function public.student_matches_session_group(uuid, uuid) from public, anon;
revoke all on function public.student_matches_session_section(uuid, smallint) from public, anon;
grant execute on function public.student_matches_session_group(uuid, uuid) to authenticated, service_role;
grant execute on function public.student_matches_session_section(uuid, smallint) to authenticated, service_role;

-- A student can read only their own group's/session-section mapping. Staff who
-- opened the meeting and administrators retain their existing visibility.
drop policy if exists session_groups_student on public.session_groups;
create policy session_groups_student on public.session_groups for select to authenticated
  using (public.student_matches_session_group(session_id, group_id));
drop policy if exists session_groups_staff on public.session_groups;
create policy session_groups_staff on public.session_groups for select to authenticated
  using (public.manages_session(session_id));
drop policy if exists session_groups_admin on public.session_groups;
create policy session_groups_admin on public.session_groups for select to authenticated
  using (public.is_admin());

drop policy if exists session_sections_student on public.session_sections;
create policy session_sections_student on public.session_sections for select to authenticated
  using (public.student_matches_session_section(session_id, section_number));
create policy session_sections_staff on public.session_sections for select to authenticated
  using (public.manages_session(session_id));
create policy session_sections_admin on public.session_sections for select to authenticated
  using (public.is_admin());

-- Central eligibility predicate for QR check-in, manual corrections, student
-- dashboard visibility, roster exports, and attendance percentages.
create or replace function public.student_in_session(p_session uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.sessions s
      join public.enrollments e on e.subject_id = s.subject_id and e.student_id = (select auth.uid())
     where s.id = p_session
       and public.session_scope_includes_enrollment(s.id, e.subject_id, e.group_id, e.section_number)
  )
$$;
revoke all on function public.student_in_session(uuid) from public, anon;
grant execute on function public.student_in_session(uuid) to authenticated, service_role;

-- Multi-cohort replacement for the single group/section RPC. The cohort is
-- selected according to staff role. Group No and Section No remain independent:
-- a TA selection is by section number across whatever groups those students
-- are actually assigned to in the roster.
create or replace function public.create_lecture_meeting_multi(
  p_subject_id uuid,
  p_group_ids uuid[],
  p_section_numbers smallint[],
  p_hall_id uuid,
  p_started_by uuid,
  p_late_threshold_minutes integer,
  p_qr_period_seconds integer,
  p_qr_secret_enc text,
  p_teaching_session_id uuid,
  p_start_new_teaching_session boolean
) returns table (
  session_id uuid,
  teaching_session_id uuid,
  session_number integer,
  closed_teaching_session_ids uuid[],
  closed_session_ids uuid[],
  outcome text
)
language plpgsql security definer set search_path = '' as $$
declare
  v_assignment_role text;
  v_requested_group_ids uuid[] := coalesce(p_group_ids, array[]::uuid[]);
  v_requested_sections smallint[] := coalesce(p_section_numbers, array[]::smallint[]);
  v_group_ids uuid[] := array[]::uuid[];
  v_section_numbers smallint[] := array[]::smallint[];
  v_legacy_group_id uuid;
  v_legacy_section_number smallint;
  v_teaching_session_id uuid;
  v_session_number integer;
  v_closed_teaching_ids uuid[] := array[]::uuid[];
  v_closed_session_ids uuid[] := array[]::uuid[];
  v_conflict uuid;
  v_unique_count integer;
  v_new_session_id uuid;
begin
  if p_subject_id is null or p_started_by is null or p_hall_id is null
     or p_late_threshold_minutes is null or p_late_threshold_minutes < 0 or p_late_threshold_minutes > 180
     or p_qr_period_seconds is null or p_qr_period_seconds < 3 or p_qr_period_seconds > 30
     or p_qr_secret_enc is null or char_length(p_qr_secret_enc) < 20 then
    raise exception 'Invalid meeting details.' using errcode = '22023';
  end if;
  if p_start_new_teaching_session is null then
    raise exception 'Choose whether to start or continue a numbered session.' using errcode = '22023';
  end if;
  if p_start_new_teaching_session and p_teaching_session_id is not null then
    raise exception 'A new numbered session cannot also select an existing one.' using errcode = '22023';
  end if;
  if not p_start_new_teaching_session and p_teaching_session_id is null then
    raise exception 'Choose an open numbered session to continue.' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(v_requested_group_ids) as g(id) where g.id is null)
     or exists (select 1 from unnest(v_requested_sections) as s(section_number) where s.section_number is null) then
    raise exception 'The selected groups or sections are invalid.' using errcode = '22023';
  end if;

  -- Serialize both the subject (prevent overlapping cohort meetings across
  -- staff) and the staff account (prevent simultaneous starts in two subjects).
  -- Every caller takes locks in this same order to avoid deadlocks.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('staff:' || p_started_by::text, 0));
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('subject:' || p_subject_id::text, 0));

  if not exists (select 1 from public.subjects where id = p_subject_id and is_active) then
    raise exception 'Subject is unavailable.' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.profiles
     where id = p_started_by and role = 'lecturer' and account_status = 'active'
  ) then
    raise exception 'An active teaching staff account is required.' using errcode = '42501';
  end if;
  select ss.assignment_role into v_assignment_role
    from public.subject_staff ss
   where ss.subject_id = p_subject_id and ss.user_id = p_started_by;
  if v_assignment_role is null then
    raise exception 'You are not assigned to this subject.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.halls where id = p_hall_id and is_active) then
    raise exception 'Choose an active lecture hall.' using errcode = '22023';
  end if;

  if v_assignment_role = 'professor' then
    if cardinality(v_requested_group_ids) < 1 or cardinality(v_requested_group_ids) > 20
       or cardinality(v_requested_sections) <> 0 then
      raise exception 'Professors must select one or more groups.' using errcode = '22023';
    end if;
    select count(distinct g.id)::integer into v_unique_count
      from unnest(v_requested_group_ids) as g(id);
    if v_unique_count <> cardinality(v_requested_group_ids) then
      raise exception 'Duplicate group selection.' using errcode = '22023';
    end if;
    select count(distinct e.group_id)::integer into v_unique_count
      from public.enrollments e
     where e.subject_id = p_subject_id and e.group_id = any(v_requested_group_ids);
    if v_unique_count <> cardinality(v_requested_group_ids) then
      raise exception 'Each selected group must have enrolled students in this subject.' using errcode = '22023';
    end if;
    v_group_ids := v_requested_group_ids;
    v_section_numbers := array[]::smallint[];
  elsif v_assignment_role = 'teaching_assistant' then
    if cardinality(v_requested_sections) < 1 or cardinality(v_requested_sections) > 6
       or cardinality(v_requested_group_ids) <> 0 then
      raise exception 'Teaching assistants must select one or more sections.' using errcode = '22023';
    end if;
    if exists (
      select 1 from unnest(v_requested_sections) as x(section_number)
       where x.section_number not between 1 and 6
    ) then
      raise exception 'Section numbers must be between 1 and 6.' using errcode = '22023';
    end if;
    select count(distinct x.section_number)::integer into v_unique_count
      from unnest(v_requested_sections) as x(section_number);
    if v_unique_count <> cardinality(v_requested_sections) then
      raise exception 'Duplicate section selection.' using errcode = '22023';
    end if;
    select coalesce(array_agg(distinct e.group_id order by e.group_id), array[]::uuid[])
      into v_group_ids
      from public.enrollments e
     where e.subject_id = p_subject_id and e.section_number = any(v_requested_sections);
    if cardinality(v_group_ids) = 0 then
      raise exception 'The selected sections have no enrolled students in this subject.' using errcode = '22023';
    end if;
    v_section_numbers := v_requested_sections;
  else
    raise exception 'Invalid teaching assignment role.' using errcode = '42501';
  end if;

  -- Reject a different tutor's active meeting only when at least one student
  -- overlaps the selected cohort. Unrelated groups/sections may run in parallel.
  select s.id into v_conflict
    from public.sessions s
   where s.subject_id = p_subject_id
     and s.status in ('active', 'paused')
     and s.started_by is distinct from p_started_by
     and exists (
       select 1 from public.enrollments e
        where e.subject_id = p_subject_id
          and e.group_id = any(v_group_ids)
          and (cardinality(v_section_numbers) = 0 or e.section_number = any(v_section_numbers))
          and public.session_scope_includes_enrollment(s.id, e.subject_id, e.group_id, e.section_number)
     )
   order by s.started_at desc limit 1;
  if v_conflict is not null then
    return query select null::uuid, null::uuid, null::integer,
      array[]::uuid[], array[]::uuid[], 'session_already_open'::text;
    return;
  end if;

  -- Staff cannot hold an active meeting in a different subject at the same time.
  select s.id into v_conflict
    from public.sessions s
   where s.started_by = p_started_by
     and s.subject_id <> p_subject_id
     and s.status in ('active', 'paused')
   order by s.started_at desc limit 1;
  if v_conflict is not null then
    return query select null::uuid, null::uuid, null::integer,
      array[]::uuid[], array[]::uuid[], 'session_already_open'::text;
    return;
  end if;

  if p_start_new_teaching_session then
    select coalesce(array_agg(t.id), array[]::uuid[])
      into v_closed_teaching_ids
      from public.teaching_sessions t
     where t.staff_user_id = p_started_by and t.subject_id = p_subject_id and t.status = 'open';

    with updated as (
      update public.sessions s
         set status = 'closed', ended_at = coalesce(s.ended_at, now())
       where s.started_by = p_started_by
         and s.subject_id = p_subject_id
         and s.status in ('active', 'paused')
         and (s.teaching_session_id = any(v_closed_teaching_ids) or s.teaching_session_id is null)
       returning s.id
    )
    select coalesce(array_agg(updated.id), array[]::uuid[])
      into v_closed_session_ids from updated;

    update public.teaching_sessions t
       set status = 'closed', closed_at = now()
     where t.id = any(v_closed_teaching_ids) and t.status = 'open';

    insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
    select p_started_by, 'session.closed_by_new_number', 'session', closed_id::text,
           jsonb_build_object('reason', 'A new numbered teaching session was opened')
      from unnest(v_closed_session_ids) as closed_id;

    select coalesce(max(t.session_number), 0) + 1 into v_session_number
      from public.teaching_sessions t
     where t.staff_user_id = p_started_by and t.subject_id = p_subject_id;
    insert into public.teaching_sessions(staff_user_id, subject_id, session_number, status)
    values (p_started_by, p_subject_id, v_session_number, 'open')
    returning id into v_teaching_session_id;
  else
    select s.id into v_conflict
      from public.sessions s
     where s.started_by = p_started_by and s.status in ('active', 'paused')
     order by s.started_at desc limit 1;
    if v_conflict is not null then
      return query select null::uuid, null::uuid, null::integer,
        array[]::uuid[], array[]::uuid[], 'session_already_open'::text;
      return;
    end if;

    select t.id, t.session_number into v_teaching_session_id, v_session_number
      from public.teaching_sessions t
     where t.id = p_teaching_session_id
       and t.staff_user_id = p_started_by
       and t.subject_id = p_subject_id
       and t.status = 'open'
     for update;
    if not found then
      raise exception 'That numbered session is closed or does not belong to you.' using errcode = '42501';
    end if;
  end if;

  -- A numbered workbook column can contain only one result per student.
  -- Reject any overlap with cohorts already recorded in this logical session.
  if exists (
    select 1
      from public.sessions prior
      join public.enrollments e on e.subject_id = p_subject_id
     where prior.teaching_session_id = v_teaching_session_id
       and e.group_id = any(v_group_ids)
       and (cardinality(v_section_numbers) = 0 or e.section_number = any(v_section_numbers))
       and public.session_scope_includes_enrollment(prior.id, e.subject_id, e.group_id, e.section_number)
  ) then
    raise exception 'One or more selected cohorts already have a meeting in this numbered session.' using errcode = '23505';
  end if;

  v_legacy_group_id := case when cardinality(v_group_ids) = 1 then v_group_ids[1] else null end;
  v_legacy_section_number := case when cardinality(v_section_numbers) = 1 then v_section_numbers[1] else null end;

  insert into public.sessions(
    subject_id, group_id, hall_id, started_by, late_threshold_minutes,
    qr_period_seconds, qr_secret_enc, teaching_session_id, section_number
  ) values (
    p_subject_id, v_legacy_group_id, p_hall_id, p_started_by, p_late_threshold_minutes,
    p_qr_period_seconds, p_qr_secret_enc, v_teaching_session_id, v_legacy_section_number
  ) returning id into v_new_session_id;

  insert into public.session_groups(session_id, group_id)
  select v_new_session_id, g.group_id from unnest(v_group_ids) as g(group_id);
  insert into public.session_sections(session_id, section_number)
  select v_new_session_id, x.section_number from unnest(v_section_numbers) as x(section_number);

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_started_by, 'session.started', 'session', v_new_session_id::text,
          jsonb_build_object('subject_id', p_subject_id, 'group_ids', to_jsonb(v_group_ids),
            'section_numbers', to_jsonb(v_section_numbers), 'teaching_session_id', v_teaching_session_id,
            'teaching_session_number', v_session_number, 'hall_id', p_hall_id));

  return query select v_new_session_id, v_teaching_session_id, v_session_number,
    v_closed_teaching_ids, v_closed_session_ids, 'created'::text;
end $$;
revoke all on function public.create_lecture_meeting_multi(uuid, uuid[], smallint[], uuid, uuid, integer, integer, text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.create_lecture_meeting_multi(uuid, uuid[], smallint[], uuid, uuid, integer, integer, text, uuid, boolean) to service_role;

-- QR attendance must use the same multi-cohort predicate during the final
-- transaction, so a student cannot use a challenge after losing eligibility.
create or replace function public.commit_qr_attendance(
  p_attempt_id uuid, p_student_id uuid, p_credential_id uuid, p_installation_id uuid,
  p_status text, p_latitude double precision, p_longitude double precision,
  p_distance real, p_accuracy real, p_geo_result text
) returns table(outcome text, record_id uuid, status text)
language plpgsql security definer set search_path = '' as $$
declare
  v_attempt public.attendance_attempts%rowtype;
  v_session public.sessions%rowtype;
  v_status text;
  v_constraint text;
begin
  select * into v_attempt from public.attendance_attempts
   where id = p_attempt_id and student_id = p_student_id for update;
  if not found then return query select 'attempt_not_found'::text, null::uuid, null::text; return; end if;
  if v_attempt.consumed_at is not null then return query select 'attempt_consumed'::text, null::uuid, null::text; return; end if;
  if v_attempt.expires_at <= now() then return query select 'attempt_expired'::text, null::uuid, null::text; return; end if;

  select * into v_session from public.sessions where id = v_attempt.session_id for share;
  if not found or v_session.status is distinct from 'active' then
    return query select 'session_closed'::text, null::uuid, null::text; return;
  end if;
  if not exists (
    select 1 from public.enrollments e
     where e.subject_id = v_session.subject_id and e.student_id = p_student_id
       and public.session_scope_includes_enrollment(v_session.id, e.subject_id, e.group_id, e.section_number)
  ) then
    update public.attendance_attempts set consumed_at = now() where id = p_attempt_id;
    return query select 'not_eligible'::text, null::uuid, null::text; return;
  end if;
  if p_status is null or p_status not in ('auto', 'present', 'late', 'review') then
    raise exception 'invalid attendance status' using errcode = 'check_violation';
  end if;
  v_status := case when p_status = 'auto'
    then case when now() > v_session.started_at + make_interval(mins => v_session.late_threshold_minutes) then 'late' else 'present' end
    else p_status end;

  update public.attendance_attempts set consumed_at = now() where id = p_attempt_id;
  begin
    insert into public.attendance_records(
      session_id, student_id, status, source, attempt_id, credential_id, device_installation_id,
      latitude, longitude, distance_meters, gps_accuracy_meters, geo_result
    ) values (
      v_attempt.session_id, p_student_id, v_status, 'qr', p_attempt_id, p_credential_id, p_installation_id,
      p_latitude, p_longitude, p_distance, p_accuracy, p_geo_result
    ) returning id into record_id;
    if v_status = 'review' then
      insert into public.attendance_flags(session_id, student_id, attempt_id, flag_type, severity, details)
      values (v_attempt.session_id, p_student_id, p_attempt_id, 'geo_uncertain', 'medium',
        jsonb_build_object('reason', p_geo_result,
          'distance_m', round(coalesce(p_distance, 0)::numeric),
          'accuracy_m', round(coalesce(p_accuracy, 0)::numeric)));
    end if;
    return query select 'committed'::text, record_id, v_status; return;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'attendance_one_installation_session' then
      insert into public.attendance_flags(session_id, student_id, attempt_id, flag_type, severity, details)
      values (v_attempt.session_id, p_student_id, p_attempt_id, 'duplicate_installation', 'high', '{}'::jsonb);
      return query select 'duplicate_installation'::text, null::uuid, null::text; return;
    end if;
    return query select 'duplicate_student'::text, null::uuid, null::text; return;
  end;
end $$;
revoke all on function public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) from public, anon, authenticated;
grant execute on function public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) to service_role;

-- Manual correction is allowed only for students included in that same meeting.
create or replace function public.manual_attendance_override(
  p_session_id uuid, p_student_id uuid, p_actor_id uuid, p_status text, p_reason text
) returns table(outcome text, record_id uuid, record_status text, checked_in_at timestamptz, previous_status text, previous_source text)
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.sessions%rowtype;
  v_actor public.profiles%rowtype;
  v_student public.profiles%rowtype;
  v_previous public.attendance_records%rowtype;
  v_record public.attendance_records%rowtype;
  v_flags_resolved integer := 0;
begin
  if p_status is null or p_status not in ('present', 'late') or p_reason is null
     or char_length(btrim(p_reason)) < 5 or char_length(p_reason) > 300 then
    raise exception 'invalid manual attendance data' using errcode = 'check_violation';
  end if;
  select * into v_session from public.sessions where id = p_session_id for update;
  if not found then return query select 'not_found'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return; end if;
  select * into v_actor from public.profiles where id = p_actor_id and account_status = 'active' for share;
  if not found or not (v_actor.role = 'admin' or (v_actor.role = 'lecturer' and v_session.started_by = p_actor_id)) then
    return query select 'forbidden'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return;
  end if;
  select * into v_student from public.profiles where id = p_student_id and role = 'student';
  if not found then return query select 'student_not_found'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return; end if;
  if not exists (
    select 1 from public.enrollments e
     where e.subject_id = v_session.subject_id and e.student_id = p_student_id
       and public.session_scope_includes_enrollment(v_session.id, e.subject_id, e.group_id, e.section_number)
  ) then
    return query select 'not_enrolled'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return;
  end if;

  perform f.id from public.attendance_flags f
   where f.session_id = p_session_id and f.student_id = p_student_id and f.status = 'open'
   order by f.id for update;
  select * into v_previous from public.attendance_records r
   where r.session_id = p_session_id and r.student_id = p_student_id for update;
  insert into public.attendance_records(
    session_id, student_id, status, source, attempt_id, credential_id, device_installation_id,
    latitude, longitude, distance_meters, gps_accuracy_meters, geo_result, manual_reason, recorded_by
  ) values (
    p_session_id, p_student_id, p_status, 'manual', null, null, null, null, null, null, null, null, p_reason, p_actor_id
  ) on conflict (session_id, student_id) do update set
    status = excluded.status, source = 'manual', attempt_id = null, credential_id = null,
    device_installation_id = null, latitude = null, longitude = null, distance_meters = null,
    gps_accuracy_meters = null, geo_result = null, manual_reason = excluded.manual_reason, recorded_by = excluded.recorded_by
  returning * into v_record;
  update public.attendance_flags set status = 'dismissed', resolved_by = p_actor_id, resolved_at = now(),
    resolution_note = left('Resolved by manual attendance decision: ' || p_reason, 300)
   where session_id = p_session_id and student_id = p_student_id and status = 'open';
  get diagnostics v_flags_resolved = row_count;
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, case when v_previous.id is null then 'attendance.manual_override' else 'attendance.manual_correction' end,
    'attendance_record', v_record.id::text,
    jsonb_build_object('session_id', p_session_id, 'student_id', p_student_id, 'status', p_status,
      'previous_status', v_previous.status, 'previous_source', v_previous.source, 'open_flags_resolved', v_flags_resolved));
  return query select 'updated'::text, v_record.id, v_record.status, v_record.checked_in_at, v_previous.status, v_previous.source;
end $$;
revoke all on function public.manual_attendance_override(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.manual_attendance_override(uuid, uuid, uuid, text, text) to service_role;

-- Student subject totals and staff-specific percentages use each student's
-- exact stored group/section assignment; one multi-cohort meeting counts once.
create or replace function public.attendance_summary(p_student_id uuid)
returns table (
  subject_id uuid, subject_code text, subject_name text, required_percent integer,
  sessions_held integer, attended integer, percent numeric, below_limit boolean
)
language sql stable security definer set search_path = '' as $$
  select s.id, s.code, s.name, s.attendance_required_percent,
         coalesce(h.held, 0)::integer, coalesce(a.attended, 0)::integer,
         case when coalesce(h.held, 0) = 0 then 100::numeric
              else round(100.0 * coalesce(a.attended, 0) / h.held, 1) end,
         (case when coalesce(h.held, 0) = 0 then 100.0
               else 100.0 * coalesce(a.attended, 0) / h.held end) < s.attendance_required_percent
    from public.enrollments e
    join public.subjects s on s.id = e.subject_id and s.is_active
    left join lateral (
      select count(*) as held
        from public.sessions x
       where x.subject_id = e.subject_id and x.status = 'closed'
         and public.session_scope_includes_enrollment(x.id, e.subject_id, e.group_id, e.section_number)
    ) h on true
    left join lateral (
      select count(*) as attended
        from public.attendance_records r
        join public.sessions x on x.id = r.session_id
       where r.student_id = e.student_id and x.subject_id = e.subject_id
         and x.status = 'closed' and r.status in ('present', 'late')
         and public.session_scope_includes_enrollment(x.id, e.subject_id, e.group_id, e.section_number)
    ) a on true
   where e.student_id = p_student_id
   order by s.code;
$$;
revoke all on function public.attendance_summary(uuid) from public, anon, authenticated;
grant execute on function public.attendance_summary(uuid) to service_role;

create or replace function public.session_summary(p_session_id uuid)
returns table (enrolled integer, present integer, late integer, manual integer, review integer, absent integer, open_flags integer)
language sql stable security definer set search_path = '' as $$
  with s as (select * from public.sessions where id = p_session_id),
  e as (
    select count(*)::integer as n
      from public.enrollments en
      join s on en.subject_id = s.subject_id
     where public.session_scope_includes_enrollment(s.id, en.subject_id, en.group_id, en.section_number)
  ),
  r as (
    select count(*) filter (where status = 'present')::integer as present,
           count(*) filter (where status = 'late')::integer as late,
           count(*) filter (where source = 'manual' and status in ('present', 'late'))::integer as manual,
           count(*) filter (where status = 'review')::integer as review
      from public.attendance_records where session_id = p_session_id
  ),
  f as (select count(*)::integer as n from public.attendance_flags where session_id = p_session_id and status = 'open')
  select e.n, r.present, r.late, r.manual, r.review,
         greatest(e.n - r.present - r.late - r.review, 0), f.n from e, r, f;
$$;
revoke all on function public.session_summary(uuid) from public, anon, authenticated;
grant execute on function public.session_summary(uuid) to service_role;

-- Existing function execute grants are re-stated deliberately after replace.
revoke all on function public.student_in_session(uuid) from public, anon;
grant execute on function public.student_in_session(uuid) to authenticated, service_role;
