-- Group No. and Section No. are imported independently by student ID.
-- The system must not reject or infer a group from the section number.
-- A TA meeting selects the exact (group_id, section_number) cohort as stored
-- in enrollments; a professor meeting selects the entire stored group.
-- All existing ownership, role, range, complete-roster and duplicate-meeting
-- checks remain in place.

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
  elsif v_assignment_role = 'teaching_assistant' then
    if p_section_number is null or p_section_number not between 1 and 6 then
      raise exception 'Teaching assistants must select one section from 1 through 6.' using errcode = '22023';
    end if;
    v_group_id := p_group_id;
    select nullif(substring(g.group_code from '[0-9]+'), '')::integer
      into v_group_number from public.student_groups g where g.id = v_group_id;
    if v_group_number is null or v_group_number not in (1, 2) then
      raise exception 'Choose a configured group.' using errcode = '22023';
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

revoke all on function public.create_lecture_meeting(uuid, uuid, smallint, uuid, uuid, integer, integer, text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.create_lecture_meeting(uuid, uuid, smallint, uuid, uuid, integer, integer, text, uuid, boolean) to service_role;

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
