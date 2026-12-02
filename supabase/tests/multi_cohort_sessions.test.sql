\set ON_ERROR_STOP on
\set QUIET on

create function pg_temp.assert_multi(cond boolean, msg text) returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then raise exception 'MULTI-COHORT ASSERTION FAILED: %', msg; end if;
  raise notice 'ok - %', msg;
end $$;

do $$
declare
  v_prof_session uuid;
  v_ta_session uuid;
begin
  insert into auth.users(id, email) values
    ('00000000-0000-0000-0000-0000000000b3', 'prof-multi@u.edu'),
    ('00000000-0000-0000-0000-0000000000b4', 'ta-multi@u.edu'),
    ('00000000-0000-0000-0000-0000000000c4', 's4@u.edu');
  insert into public.profiles(id, university_id, full_name, role) values
    ('00000000-0000-0000-0000-0000000000b3', 'L03', 'Professor Multi', 'lecturer'),
    ('00000000-0000-0000-0000-0000000000b4', 'L04', 'TA Multi', 'lecturer'),
    ('00000000-0000-0000-0000-0000000000c4', 'S04', 'Student Four', 'student');
  insert into public.subjects(id, code, name) values
    ('00000000-0000-0000-0000-00000000e003', 'MC101', 'Multi Cohort Test');
  insert into public.subject_staff(subject_id, user_id, assignment_role) values
    ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000b3', 'professor'),
    ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000b4', 'teaching_assistant');

  -- Deliberately do not assume that a section number implies a group number.
  insert into public.enrollments(subject_id, student_id, group_id, section_number) values
    ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000f001', 2),
    ('00000000-0000-0000-0000-0000000000e003', '00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-00000000f002', 2),
    ('00000000-0000-0000-0000-0000000000e003', '00000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-00000000f001', 4),
    ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000c4', '00000000-0000-0000-0000-00000000f002', 6);

  -- A professor can select both groups for one physical meeting and one QR.
  select m.session_id into v_prof_session
    from public.create_lecture_meeting_multi(
      '00000000-0000-0000-0000-00000000e003',
      array['00000000-0000-0000-0000-00000000f001'::uuid, '00000000-0000-0000-0000-00000000f002'::uuid],
      array[]::smallint[],
      '00000000-0000-0000-0000-00000000d001',
      '00000000-0000-0000-0000-0000000000b3',
      15, 10, 'multi-cohort-test-secret-1234567890', null, true
    ) m;
  perform pg_temp.assert_multi(v_prof_session is not null, 'professor can create one meeting covering multiple groups');
  perform pg_temp.assert_multi(
    (select count(*) = 2 from public.session_groups where session_id = v_prof_session)
    and (select count(*) = 0 from public.session_sections where session_id = v_prof_session),
    'professor meeting records every selected group and no section restriction');
  perform pg_temp.assert_multi(
    (select enrolled = 4 from public.session_summary(v_prof_session)),
    'professor meeting includes all students in both selected groups');
  update public.sessions set status = 'closed', ended_at = now() where id = v_prof_session;

  -- The TA selects sections, even when those section numbers occur in different
  -- stored groups or contradict the conventional group/section pairing.
  select m.session_id into v_ta_session
    from public.create_lecture_meeting_multi(
      '00000000-0000-0000-0000-00000000e003',
      array[]::uuid[],
      array[2,4]::smallint[],
      '00000000-0000-0000-0000-00000000d001',
      '00000000-0000-0000-0000-0000000000b4',
      15, 10, 'multi-cohort-test-secret-1234567890', null, true
    ) m;
  perform pg_temp.assert_multi(v_ta_session is not null, 'TA can create one meeting covering multiple sections');
  perform pg_temp.assert_multi(
    (select count(*) = 2 from public.session_sections where session_id = v_ta_session)
    and (select count(*) = 2 from public.session_groups where session_id = v_ta_session),
    'TA meeting stores all selected sections and all groups actually containing those students');
  perform pg_temp.assert_multi(
    (select enrolled = 3 from public.session_summary(v_ta_session)),
    'TA meeting includes only students in selected sections, independent of group number');
  perform pg_temp.assert_multi(
    public.session_scope_includes_enrollment(v_ta_session, '00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-00000000f001', 2)
    and public.session_scope_includes_enrollment(v_ta_session, '00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-00000000f002', 2)
    and public.session_scope_includes_enrollment(v_ta_session, '00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-00000000f001', 4)
    and not public.session_scope_includes_enrollment(v_ta_session, '00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-00000000f001', 2),
    'cohort predicate accepts only matching subject, group and selected section');
  perform pg_temp.assert_multi(
    not public.session_scope_includes_enrollment(v_ta_session, '00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-00000000f002', 6),
    'unselected section is excluded even when its group is selected');

  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000c1', true);
  perform pg_temp.assert_multi(public.student_in_session(v_ta_session), 'student in a selected section can see/check into the shared meeting');
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000c4', true);
  perform pg_temp.assert_multi(not public.student_in_session(v_ta_session), 'student in an unselected section is excluded from the shared meeting');
end $$;

\echo MULTI-COHORT SESSION TESTS PASSED
