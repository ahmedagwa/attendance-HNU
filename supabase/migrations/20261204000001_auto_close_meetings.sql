-- A physical meeting closes automatically after its configured duration.
-- Existing rows keep NULL and therefore retain their previous behavior.
ALTER TABLE public.sessions
  ADD COLUMN auto_close_after_minutes integer;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_auto_close_after_minutes_check
  CHECK (auto_close_after_minutes IS NULL OR auto_close_after_minutes BETWEEN 1 AND 180);

-- Reuse the existing RPC signature so deployed callers remain compatible. The
-- old p_late_threshold_minutes argument now represents the close duration.
-- Store 180 as the legacy late threshold so check-ins are not marked late
-- before the maximum allowed automatic close time.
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
     or p_late_threshold_minutes is null or p_late_threshold_minutes < 1 or p_late_threshold_minutes > 180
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

  -- Serialize only this staff account's work in this subject. A TA and a
  -- professor may run overlapping cohorts at the same time, and work in other
  -- subjects must remain independent.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('staff-subject:' || p_started_by::text || ':' || p_subject_id::text, 0)
  );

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

  -- There is deliberately no student-overlap exclusion across different
  -- staff accounts. A professor and TA can hold simultaneous meetings for
  -- the same subject, including overlapping students; each meeting remains
  -- owned by its creator and updates only that creator's private workbook.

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
     where s.started_by = p_started_by
       and s.subject_id = p_subject_id
       and s.status in ('active', 'paused')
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
    subject_id, group_id, hall_id, started_by, late_threshold_minutes, auto_close_after_minutes,
    qr_period_seconds, qr_secret_enc, teaching_session_id, section_number
  ) values (
    p_subject_id, v_legacy_group_id, p_hall_id, p_started_by, 180, p_late_threshold_minutes,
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


REVOKE ALL ON FUNCTION public.create_lecture_meeting_multi(uuid, uuid[], smallint[], uuid, uuid, integer, integer, text, uuid, boolean) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_lecture_meeting_multi(uuid, uuid[], smallint[], uuid, uuid, integer, integer, text, uuid, boolean) TO service_role;

-- The database itself checks the deadline in the final attendance transaction.
-- This prevents a challenge created just before expiry from being submitted late.
create or replace function public.commit_qr_attendance(
  p_attempt_id uuid,
  p_student_id uuid,
  p_credential_id uuid,
  p_installation_id uuid,
  p_status text,
  p_latitude double precision,
  p_longitude double precision,
  p_distance real,
  p_accuracy real,
  p_geo_result text
) returns table(outcome text, record_id uuid, status text)
language plpgsql security definer set search_path = '' as $$
declare
  v_attempt public.attendance_attempts%rowtype;
  v_session public.sessions%rowtype;
  v_status text;
  v_constraint text;
begin
  select * into v_attempt
    from public.attendance_attempts
   where id = p_attempt_id and student_id = p_student_id
   for update;

  if not found then
    outcome := 'attempt_not_found'; record_id := null; status := null; return next; return;
  end if;
  if v_attempt.consumed_at is not null then
    outcome := 'attempt_consumed'; record_id := null; status := null; return next; return;
  end if;
  if v_attempt.expires_at <= now() then
    outcome := 'attempt_expired'; record_id := null; status := null; return next; return;
  end if;

  select * into v_session from public.sessions where id = v_attempt.session_id for share;
  if v_session.auto_close_after_minutes is not null
     and now() >= v_session.started_at + make_interval(mins => v_session.auto_close_after_minutes) then
    outcome := 'session_closed'; record_id := null; status := null; return next; return;
  end if;
  if v_session.status is distinct from 'active' then
    outcome := 'session_closed'; record_id := null; status := null; return next; return;
  end if;

  -- Enrollment and selected session groups may change while the challenge is open.
  -- Recheck eligibility inside the transaction and burn the attempt if it no longer holds.
  if not exists (
    select 1
      from public.enrollments e
      join public.session_groups sg on sg.session_id = v_session.id and sg.group_id = e.group_id
     where e.subject_id = v_session.subject_id and e.student_id = p_student_id
  ) then
    update public.attendance_attempts set consumed_at = now() where id = p_attempt_id;
    outcome := 'not_eligible'; record_id := null; status := null; return next; return;
  end if;

  if p_status is null or p_status not in ('auto', 'present', 'late', 'review') then
    raise exception 'invalid attendance status' using errcode = 'check_violation';
  end if;

  v_status := case
    when p_status = 'auto' then
      case when now() > v_session.started_at + make_interval(mins => v_session.late_threshold_minutes)
           then 'late' else 'present' end
    else p_status end;

  update public.attendance_attempts set consumed_at = now() where id = p_attempt_id;

  begin
    insert into public.attendance_records (
      session_id, student_id, status, source, attempt_id, credential_id, device_installation_id,
      latitude, longitude, distance_meters, gps_accuracy_meters, geo_result
    ) values (
      v_attempt.session_id, p_student_id, v_status, 'qr', p_attempt_id, p_credential_id, p_installation_id,
      p_latitude, p_longitude, p_distance, p_accuracy, p_geo_result
    ) returning id into record_id;

    if v_status = 'review' then
      insert into public.attendance_flags(session_id, student_id, attempt_id, flag_type, severity, details)
      values (
        v_attempt.session_id, p_student_id, p_attempt_id, 'geo_uncertain', 'medium',
        jsonb_build_object(
          'reason', p_geo_result,
          'distance_m', round(coalesce(p_distance, 0)::numeric),
          'accuracy_m', round(coalesce(p_accuracy, 0)::numeric)
        )
      );
    end if;

    outcome := 'committed'; status := v_status;
    return next; return;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    record_id := null; status := null;
    outcome := case v_constraint
      when 'attendance_one_installation_session' then 'duplicate_installation'
      else 'duplicate_student'
    end;
    if v_constraint = 'attendance_one_installation_session' then
      insert into public.attendance_flags(session_id, student_id, attempt_id, flag_type, severity, details)
      values (v_attempt.session_id, p_student_id, p_attempt_id, 'duplicate_installation', 'high', '{}'::jsonb);
    end if;
    return next; return;
  end;
end $$;


REVOKE ALL ON FUNCTION public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) TO service_role;
