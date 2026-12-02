-- Teaching-session model: one logical Session N can contain multiple physical
-- group/section meetings. Workbook columns belong to the logical session.

alter table public.enrollments
  add column if not exists section_number smallint;
alter table public.enrollments
  add constraint enrollments_section_number_check
  check (section_number is null or section_number between 1 and 6);

alter table public.class_schedules
  add column if not exists section_number smallint;
alter table public.class_schedules
  add constraint class_schedules_section_number_check
  check (section_number is null or section_number between 1 and 6);

create table public.teaching_sessions (
  id uuid primary key default gen_random_uuid(),
  staff_user_id uuid references public.profiles(id) on delete set null,
  subject_id uuid not null references public.subjects(id) on delete restrict,
  session_number integer not null check (session_number > 0),
  status text not null default 'open' check (status in ('open', 'closed')),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  workbook_finalized_at timestamptz,
  unique (staff_user_id, subject_id, session_number),
  check ((status = 'closed') = (closed_at is not null))
);
create index teaching_sessions_owner_subject_idx
  on public.teaching_sessions(staff_user_id, subject_id, status, session_number desc);

-- Retain historical ownership without blocking deletion of a former staff account.
-- Logical teaching-session ownership is also nulled by its own FK above.
alter table public.sessions alter column started_by drop not null;
alter table public.sessions drop constraint if exists sessions_started_by_fkey;
alter table public.sessions
  add constraint sessions_started_by_fkey
  foreign key (started_by) references public.profiles(id) on delete set null;

alter table public.sessions
  add column if not exists teaching_session_id uuid,
  add column if not exists section_number smallint;
alter table public.sessions
  add constraint sessions_section_number_check
  check (section_number is null or section_number between 1 and 6);

-- Preserve all existing meetings and their old workbook numbering as one
-- logical teaching session each. New sessions can then continue numbering
-- without renumbering or rewriting historic records.
with ranked as (
  select s.id, s.started_by, s.subject_id, s.status, s.started_at,
         row_number() over (partition by s.started_by, s.subject_id order by s.started_at, s.id)::integer as session_number
    from public.sessions s
   where s.started_by is not null
)
insert into public.teaching_sessions(staff_user_id, subject_id, session_number, status, opened_at, closed_at)
select started_by, subject_id, session_number,
       case when status = 'closed' then 'closed' else 'open' end,
       started_at,
       case when status = 'closed' then coalesce((select ended_at from public.sessions where id = ranked.id), started_at) else null end
  from ranked
on conflict (staff_user_id, subject_id, session_number) do nothing;

with ranked as (
  select s.id, s.started_by, s.subject_id,
         row_number() over (partition by s.started_by, s.subject_id order by s.started_at, s.id)::integer as session_number
    from public.sessions s
   where s.started_by is not null
)
update public.sessions s
   set teaching_session_id = t.id
  from ranked r
  join public.teaching_sessions t
    on t.staff_user_id = r.started_by
   and t.subject_id = r.subject_id
   and t.session_number = r.session_number
 where s.id = r.id and s.teaching_session_id is null;

-- Legacy sessions with no surviving starter keep a NULL teaching_session_id.
-- New meetings always receive a logical teaching-session ID from the RPC.
alter table public.sessions
  add constraint sessions_teaching_session_fk
  foreign key (teaching_session_id) references public.teaching_sessions(id) on delete restrict;
create index sessions_teaching_session_idx on public.sessions(teaching_session_id, status);

-- New workbook mapping is one row per logical teaching session, not one row
-- per physical meeting. Carry the existing mapping across without changing
-- already-written historical columns.
create table public.staff_roster_workbook_teaching_sessions (
  workbook_id uuid not null references public.staff_roster_workbooks(id) on delete cascade,
  teaching_session_id uuid not null references public.teaching_sessions(id) on delete cascade,
  session_number integer not null check (session_number > 0),
  column_number integer not null check (column_number > 0),
  sync_status text not null default 'pending' check (sync_status in ('pending', 'applied', 'failed')),
  matched_count integer not null default 0 check (matched_count >= 0),
  missing_count integer not null default 0 check (missing_count >= 0),
  last_error text,
  finalized_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (workbook_id, teaching_session_id),
  unique (workbook_id, session_number)
);
create index staff_roster_workbook_teaching_sessions_status_idx
  on public.staff_roster_workbook_teaching_sessions(workbook_id, sync_status);

insert into public.staff_roster_workbook_teaching_sessions(
  workbook_id, teaching_session_id, session_number, column_number,
  sync_status, matched_count, missing_count, last_error, updated_at
)
select old.workbook_id, s.teaching_session_id, t.session_number, old.column_number,
       case when old.sync_status = 'applied' then 'applied' else old.sync_status end,
       old.matched_count, old.missing_count, old.last_error, old.updated_at
  from public.staff_roster_workbook_sessions old
  join public.sessions s on s.id = old.session_id
  join public.teaching_sessions t on t.id = s.teaching_session_id
on conflict (workbook_id, teaching_session_id) do nothing;

update public.teaching_sessions t
   set workbook_finalized_at = now()
  from public.staff_roster_workbook_teaching_sessions m
  join public.staff_roster_workbooks w on w.id = m.workbook_id
 where m.teaching_session_id = t.id
   and m.sync_status = 'applied'
   and t.status = 'closed';

alter table public.teaching_sessions enable row level security;
alter table public.staff_roster_workbook_teaching_sessions enable row level security;
revoke all on public.teaching_sessions, public.staff_roster_workbook_teaching_sessions from public, anon, authenticated;
grant all on public.teaching_sessions, public.staff_roster_workbook_teaching_sessions to service_role;

-- A staff member starts one actual meeting for one group (professor) or one
-- section (TA). New logical sessions close the previous logical session for
-- the same staff+subject only; other subjects are independent.
create or replace function public.create_lecture_meeting(
  p_subject_id uuid,
  p_group_id uuid,
  p_section_number smallint,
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
  v_group_id uuid;
  v_group_number integer;
  v_teaching_session_id uuid;
  v_session_number integer;
  v_closed_teaching_ids uuid[] := array[]::uuid[];
  v_closed_session_ids uuid[] := array[]::uuid[];
  v_conflict uuid;
begin
  if p_subject_id is null or p_started_by is null or p_group_id is null or p_hall_id is null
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

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_subject_id::text || ':' || p_started_by::text, 0));

  if not exists (select 1 from public.subjects where id = p_subject_id and is_active) then
    raise exception 'Subject is unavailable.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.profiles where id = p_started_by and role = 'lecturer' and account_status = 'active') then
    raise exception 'An active teaching staff account is required.' using errcode = '42501';
  end if;
  select assignment_role into v_assignment_role
    from public.subject_staff where subject_id = p_subject_id and user_id = p_started_by;
  if v_assignment_role is null then
    raise exception 'You are not assigned to this subject.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.halls where id = p_hall_id and is_active) then
    raise exception 'Choose an active lecture hall.' using errcode = '22023';
  end if;

  if v_assignment_role = 'professor' then
    if p_section_number is not null then
      raise exception 'Professors must select a group, not an individual section.' using errcode = '22023';
    end if;
    v_group_id := p_group_id;
    select nullif(substring(g.group_code from '[0-9]+'), '')::integer
      into v_group_number from public.student_groups g where g.id = v_group_id;
    if v_group_number is null or v_group_number not in (1, 2) then
      raise exception 'The selected group code must identify Group 1 or Group 2.' using errcode = '22023';
    end if;
    if not exists (select 1 from public.enrollments where subject_id = p_subject_id and group_id = v_group_id) then
      raise exception 'The selected group has no enrolled students in this subject.' using errcode = '22023';
    end if;
    if exists (
      select 1 from public.enrollments e
       where e.subject_id = p_subject_id and e.group_id = v_group_id
         and (e.section_number is null
           or e.section_number not between 1 and 6
           or (v_group_number = 1 and e.section_number not between 1 and 3)
           or (v_group_number = 2 and e.section_number not between 4 and 6))
    ) then
      raise exception 'Upload a complete roster with valid group and section numbers before starting a group meeting.' using errcode = '22023';
    end if;
  elsif v_assignment_role = 'teaching_assistant' then
    if p_section_number is null or p_section_number not between 1 and 6 then
      raise exception 'Teaching assistants must select one section from 1 through 6.' using errcode = '22023';
    end if;
    v_group_id := p_group_id;
    select nullif(substring(g.group_code from '[0-9]+'), '')::integer
      into v_group_number from public.student_groups g where g.id = v_group_id;
    if v_group_number is null
       or (p_section_number <= 3 and v_group_number <> 1)
       or (p_section_number >= 4 and v_group_number <> 2) then
      raise exception 'The selected section does not belong to the selected group.' using errcode = '22023';
    end if;
    if exists (
      select 1 from public.enrollments e
       where e.subject_id = p_subject_id and e.group_id = v_group_id
         and (e.section_number is null or e.section_number not between 1 and 6
           or (v_group_number = 1 and e.section_number not between 1 and 3)
           or (v_group_number = 2 and e.section_number not between 4 and 6))
    ) then
      raise exception 'Upload a complete roster with valid group and section numbers before starting a section meeting.' using errcode = '22023';
    end if;
    if not exists (
      select 1 from public.enrollments e
       where e.subject_id = p_subject_id and e.group_id = v_group_id and e.section_number = p_section_number
    ) then
      raise exception 'The selected section has no enrolled students in this subject.' using errcode = '22023';
    end if;
  else
    raise exception 'Invalid teaching assignment role.' using errcode = '42501';
  end if;

  -- Another staff member's overlapping meeting is never closed by this request.
  select s.id into v_conflict
    from public.sessions s
    join public.session_groups sg on sg.session_id = s.id
   where s.subject_id = p_subject_id
     and s.status in ('active', 'paused')
     and s.started_by <> p_started_by
     and sg.group_id = v_group_id
     and (v_assignment_role = 'professor' or s.section_number is null or s.section_number = p_section_number)
   order by s.started_at desc limit 1;
  if v_conflict is not null then
    return query select null::uuid, null::uuid, null::integer,
      array[]::uuid[], array[]::uuid[], 'session_already_open'::text;
    return;
  end if;

  -- A staff member may not run physical meetings in two different subjects
  -- simultaneously. Within this subject, opening a new numbered session is
  -- intentionally allowed to close the previous open meeting/session.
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
       where s.teaching_session_id = any(v_closed_teaching_ids)
         and s.status in ('active', 'paused')
       returning s.id
    )
    select coalesce(array_agg(updated.id), array[]::uuid[])
      into v_closed_session_ids from updated;

    update public.teaching_sessions
       set status = 'closed', closed_at = now()
     where id = any(v_closed_teaching_ids) and status = 'open';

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
    -- Continuing a numbered session cannot create a second concurrent
    -- meeting for the same staff member, even for a different section.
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
    select s.id into v_conflict
      from public.sessions s
      join public.session_groups sg on sg.session_id = s.id
     where s.subject_id = p_subject_id
       and s.status in ('active', 'paused')
       and sg.group_id = v_group_id
       and (v_assignment_role = 'professor' or s.section_number is null or s.section_number = p_section_number)
     order by s.started_at desc limit 1;
    if v_conflict is not null then
      return query select null::uuid, v_teaching_session_id, v_session_number,
        array[]::uuid[], array[]::uuid[], 'session_already_open'::text;
      return;
    end if;
  end if;

  -- A numbered workbook column can represent only one attendance result per
  -- cohort. Do not allow the same group/section to be added twice to it.
  if exists (
    select 1 from public.sessions s
     where s.teaching_session_id = v_teaching_session_id
       and s.group_id = v_group_id
       and s.section_number is not distinct from p_section_number
  ) then
    raise exception 'This group or section has already been held in this numbered session.' using errcode = '23505';
  end if;

  insert into public.sessions(
    subject_id, group_id, hall_id, started_by, late_threshold_minutes,
    qr_period_seconds, qr_secret_enc, teaching_session_id, section_number
  ) values (
    p_subject_id, v_group_id, p_hall_id, p_started_by, p_late_threshold_minutes,
    p_qr_period_seconds, p_qr_secret_enc, v_teaching_session_id, p_section_number
  ) returning id into session_id;

  insert into public.session_groups(session_id, group_id) values (session_id, v_group_id);

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_started_by, 'session.started', 'session', session_id::text,
          jsonb_build_object('subject_id', p_subject_id, 'group_id', v_group_id,
            'section_number', p_section_number, 'teaching_session_id', v_teaching_session_id,
            'teaching_session_number', v_session_number, 'hall_id', p_hall_id));

  return query select session_id, v_teaching_session_id, v_session_number,
    v_closed_teaching_ids, v_closed_session_ids, 'created'::text;
end $$;

-- Reserve a workbook column once per logical teaching session. All physical
-- meetings under that logical session reuse this exact column.
create or replace function public.claim_staff_roster_workbook_teaching_session_column(
  p_workbook_id uuid,
  p_teaching_session_id uuid,
  p_lock_token uuid,
  p_existing_column integer default null
) returns table(session_number integer, column_number integer, sync_status text)
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_subject uuid;
  v_next_column integer;
  v_lock uuid;
  v_teaching public.teaching_sessions%rowtype;
  v_existing public.staff_roster_workbook_teaching_sessions%rowtype;
  v_column_number integer;
begin
  select staff_user_id, subject_id, next_column_number, sync_lock_token
    into v_owner, v_subject, v_next_column, v_lock
    from public.staff_roster_workbooks where id = p_workbook_id for update;
  if not found then raise exception 'Roster workbook not found.'; end if;
  if v_lock is distinct from p_lock_token then raise exception 'Roster workbook lock was lost.'; end if;

  select * into v_teaching from public.teaching_sessions where id = p_teaching_session_id;
  if not found or v_teaching.staff_user_id is distinct from v_owner or v_teaching.subject_id is distinct from v_subject then
    raise exception 'This teaching session does not belong to the owner of this subject workbook.';
  end if;

  select * into v_existing from public.staff_roster_workbook_teaching_sessions
   where workbook_id = p_workbook_id and teaching_session_id = p_teaching_session_id;
  if found then
    return query select v_existing.session_number, v_existing.column_number, v_existing.sync_status;
    return;
  end if;

  if p_existing_column is not null and p_existing_column > 0 then
    v_column_number := p_existing_column;
  else
    v_column_number := v_next_column;
    update public.staff_roster_workbooks set next_column_number = v_next_column + 1 where id = p_workbook_id;
  end if;
  update public.staff_roster_workbooks set updated_at = now() where id = p_workbook_id;
  insert into public.staff_roster_workbook_teaching_sessions(workbook_id, teaching_session_id, session_number, column_number, sync_status)
  values (p_workbook_id, p_teaching_session_id, v_teaching.session_number, v_column_number, 'pending');
  return query select v_teaching.session_number, v_column_number, 'pending'::text;
end $$;

-- Eligibility is cohort-aware: a TA session only accepts students in its selected section.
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
  if not found or v_session.status is distinct from 'active' then return query select 'session_closed'::text, null::uuid, null::text; return; end if;
  if not exists (
    select 1 from public.enrollments e
    join public.session_groups sg on sg.session_id = v_session.id and sg.group_id = e.group_id
    where e.subject_id = v_session.subject_id and e.student_id = p_student_id
      and (v_session.section_number is null or e.section_number = v_session.section_number)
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
    join public.session_groups sg on sg.group_id = e.group_id and sg.session_id = v_session.id
    where e.subject_id = v_session.subject_id and e.student_id = p_student_id
      and (v_session.section_number is null or e.section_number = v_session.section_number)
  ) then
    return query select 'not_enrolled'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return;
  end if;
  perform f.id from public.attendance_flags f
   where f.session_id = p_session_id and f.student_id = p_student_id and f.status = 'open'
   order by f.id for update;
  select * into v_previous from public.attendance_records
   where session_id = p_session_id and student_id = p_student_id for update;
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

create or replace function public.student_in_session(p_session uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.sessions s
    join public.session_groups sg on sg.session_id = s.id
    join public.enrollments e on e.subject_id = s.subject_id and e.group_id = sg.group_id
    where s.id = p_session and e.student_id = (select auth.uid())
      and (s.section_number is null or e.section_number = s.section_number)
  )
$$;

create or replace function public.attendance_summary(p_student_id uuid)
returns table (
  subject_id uuid, subject_code text, subject_name text, required_percent integer,
  sessions_held integer, attended integer, percent numeric, below_limit boolean
)
language sql stable security definer set search_path = '' as $$
  select s.id, s.code, s.name, s.attendance_required_percent,
         coalesce(h.held, 0)::integer, coalesce(a.attended, 0)::integer,
         case when coalesce(h.held, 0) = 0 then 100::numeric else round(100.0 * coalesce(a.attended, 0) / h.held, 1) end,
         (case when coalesce(h.held, 0) = 0 then 100.0 else 100.0 * coalesce(a.attended, 0) / h.held end) < s.attendance_required_percent
    from public.enrollments e
    join public.subjects s on s.id = e.subject_id and s.is_active
    left join lateral (
      select count(*) as held from public.sessions x
      join public.session_groups xg on xg.session_id = x.id and xg.group_id = e.group_id
      where x.subject_id = e.subject_id and x.status = 'closed'
        and (x.section_number is null or x.section_number = e.section_number)
    ) h on true
    left join lateral (
      select count(*) as attended from public.attendance_records r
      join public.sessions x on x.id = r.session_id
      join public.session_groups xg on xg.session_id = x.id and xg.group_id = e.group_id
      where r.student_id = e.student_id and x.subject_id = e.subject_id
        and x.status = 'closed' and r.status in ('present', 'late')
        and (x.section_number is null or x.section_number = e.section_number)
    ) a on true
   where e.student_id = p_student_id
   order by s.code;
$$;

create or replace function public.session_summary(p_session_id uuid)
returns table (enrolled integer, present integer, late integer, manual integer, review integer, absent integer, open_flags integer)
language sql stable security definer set search_path = '' as $$
  with s as (select * from public.sessions where id = p_session_id),
  e as (
    select count(*)::integer as n from public.enrollments en
    join s on en.subject_id = s.subject_id
    join public.session_groups sg on sg.session_id = s.id and sg.group_id = en.group_id
    where s.section_number is null or en.section_number = s.section_number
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

-- The new meeting-creation and workbook-column reservation functions are server-only.
revoke all on function public.create_lecture_meeting(uuid, uuid, smallint, uuid, uuid, integer, integer, text, uuid, boolean) from public, anon, authenticated;
revoke all on function public.claim_staff_roster_workbook_teaching_session_column(uuid, uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) from public, anon, authenticated;
revoke all on function public.manual_attendance_override(uuid, uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.attendance_summary(uuid) from public, anon, authenticated;
revoke all on function public.session_summary(uuid) from public, anon, authenticated;
revoke all on function public.student_in_session(uuid) from public, anon;

grant execute on function public.create_lecture_meeting(uuid, uuid, smallint, uuid, uuid, integer, integer, text, uuid, boolean) to service_role;
grant execute on function public.claim_staff_roster_workbook_teaching_session_column(uuid, uuid, uuid, integer) to service_role;
grant execute on function public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) to service_role;
grant execute on function public.manual_attendance_override(uuid, uuid, uuid, text, text) to service_role;
grant execute on function public.attendance_summary(uuid) to service_role;
grant execute on function public.session_summary(uuid) to service_role;
grant execute on function public.student_in_session(uuid) to authenticated, service_role;

-- Restrict direct authenticated reads of selected session groups to the
-- matching group+section, not merely everyone in the group.
drop policy if exists session_groups_student on public.session_groups;
create policy session_groups_student on public.session_groups for select to authenticated
using (exists (
  select 1 from public.sessions s
  join public.enrollments e on e.subject_id = s.subject_id and e.group_id = session_groups.group_id
  where s.id = session_groups.session_id
    and e.student_id = (select auth.uid())
    and (s.section_number is null or e.section_number = s.section_number)
));

-- Disable the old session-creation RPC so all new meetings must use the role-
-- aware group/section and logical-session checks above.
revoke all on function public.create_lecture_session(uuid, uuid[], uuid, uuid, integer, integer, text) from public, anon, authenticated, service_role;


-- Import cohort assignments from the university roster as one transaction.
-- The function verifies every student is already enrolled in the selected
-- subject, maps the roster Group No. to exactly one configured student group,
-- and resets old workbook-column mappings only if the complete import succeeds.
create or replace function public.commit_staff_roster_import(
  p_workbook_id uuid,
  p_assignments jsonb
) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_workbook public.staff_roster_workbooks%rowtype;
  v_item jsonb;
  v_university_id text;
  v_group_number integer;
  v_section_number integer;
  v_group_ids uuid[];
  v_student_ids uuid[];
  v_student_id uuid;
  v_group_id uuid;
  v_seen text[] := array[]::text[];
  v_changed integer;
  v_total integer := 0;
begin
  if p_workbook_id is null or jsonb_typeof(p_assignments) is distinct from 'array' then
    raise exception 'Invalid roster import.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_assignments) < 1 or jsonb_array_length(p_assignments) > 10000 then
    raise exception 'Invalid roster import.' using errcode = '22023';
  end if;

  select * into v_workbook from public.staff_roster_workbooks
   where id = p_workbook_id for update;
  if not found then raise exception 'Roster workbook not found.' using errcode = 'P0002'; end if;
  if not exists (
    select 1 from public.profiles p
     where p.id = v_workbook.staff_user_id and p.role = 'lecturer' and p.account_status = 'active'
  ) or not exists (
    select 1 from public.subject_staff ss
     where ss.subject_id = v_workbook.subject_id and ss.user_id = v_workbook.staff_user_id
  ) then
    raise exception 'The workbook owner is no longer assigned to this subject.' using errcode = '42501';
  end if;

  for v_item in select value from jsonb_array_elements(p_assignments) loop
    v_university_id := lower(regexp_replace(regexp_replace(translate(translate(btrim(coalesce(v_item ->> 'universityId', '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'), '۰۱۲۳۴۵۶۷۸۹', '0123456789'), '[[:space:]]+', '', 'g'), '\.0$', ''));
    if v_university_id = '' or v_university_id = any(v_seen) then
      raise exception 'The roster contains a blank or duplicate university ID.' using errcode = '22023';
    end if;
    v_seen := array_append(v_seen, v_university_id);

    if coalesce(v_item ->> 'groupNumber', '') !~ '^[12]$'
       or coalesce(v_item ->> 'sectionNumber', '') !~ '^[1-6]$' then
      raise exception 'The roster contains an invalid group or section number.' using errcode = '22023';
    end if;
    v_group_number := (v_item ->> 'groupNumber')::integer;
    v_section_number := (v_item ->> 'sectionNumber')::integer;
    if v_group_number is null
       or (v_section_number <= 3 and v_group_number <> 1)
       or (v_section_number >= 4 and v_group_number <> 2) then
      raise exception 'Section % belongs to Group %, not Group %.', v_section_number,
        case when v_section_number <= 3 then 1 else 2 end, v_group_number using errcode = '22023';
    end if;

    select coalesce(array_agg(g.id), array[]::uuid[]) into v_group_ids
      from public.student_groups g
     where nullif(substring(g.group_code from '[0-9]+'), '')::integer = v_group_number;
    if coalesce(array_length(v_group_ids, 1), 0) <> 1 then
      raise exception 'Group % must match exactly one configured student group.', v_group_number using errcode = '22023';
    end if;
    v_group_id := v_group_ids[1];

    select coalesce(array_agg(p.id), array[]::uuid[]) into v_student_ids
      from public.profiles p
      join public.enrollments e on e.student_id = p.id and e.subject_id = v_workbook.subject_id
     where lower(regexp_replace(regexp_replace(translate(translate(btrim(p.university_id), '٠١٢٣٤٥٦٧٨٩', '0123456789'), '۰۱۲۳۴۵۶۷۸۹', '0123456789'), '[[:space:]]+', '', 'g'), '\.0$', '')) = v_university_id
       and p.role = 'student';
    if coalesce(array_length(v_student_ids, 1), 0) <> 1 then
      raise exception 'Student ID % must match exactly one student already enrolled in this subject.', v_university_id using errcode = '22023';
    end if;
    v_student_id := v_student_ids[1];

    update public.enrollments e
       set group_id = v_group_id, section_number = v_section_number
     where e.subject_id = v_workbook.subject_id and e.student_id = v_student_id;
    get diagnostics v_changed = row_count;
    if v_changed <> 1 then
      raise exception 'Could not update enrollment for student ID %.', v_university_id using errcode = '22023';
    end if;
    v_total := v_total + 1;
  end loop;

  if exists (
    select 1
      from public.enrollments e
      join public.profiles p on p.id = e.student_id and p.role = 'student'
     where e.subject_id = v_workbook.subject_id
       and not (
         lower(regexp_replace(regexp_replace(translate(translate(btrim(coalesce(p.university_id, '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'), '۰۱۲۳۴۵۶۷۸۹', '0123456789'), '[[:space:]]+', '', 'g'), '\.0$', '')) = any(v_seen)
       )
  ) then
    raise exception 'The uploaded roster must contain every student enrolled in this subject.' using errcode = '22023';
  end if;

  delete from public.staff_roster_workbook_teaching_sessions where workbook_id = v_workbook.id;
  delete from public.staff_roster_workbook_sessions where workbook_id = v_workbook.id;
  update public.staff_roster_workbooks set updated_at = now() where id = v_workbook.id;
  return v_total;
end $$;

revoke all on function public.commit_staff_roster_import(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.commit_staff_roster_import(uuid, jsonb) to service_role;

-- A student may read a timetable entry for their group only when it is a
-- group-wide item or the entry matches their own enrolled section.
drop policy if exists schedules_student on public.class_schedules;
create policy schedules_student on public.class_schedules for select to authenticated
using (exists (
  select 1 from public.enrollments e
   where e.subject_id = class_schedules.subject_id
     and e.group_id = class_schedules.group_id
     and e.student_id = (select auth.uid())
     and (class_schedules.section_number is null or e.section_number = class_schedules.section_number)
));
