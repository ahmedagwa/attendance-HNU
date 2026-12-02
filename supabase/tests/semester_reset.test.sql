\set ON_ERROR_STOP on
\set QUIET on

create function pg_temp.assert_semester(cond boolean, msg text)
returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then
    raise exception 'SEMESTER RESET ASSERTION FAILED: %', msg;
  end if;
  raise notice 'ok - %', msg;
end $$;

begin;

-- Reuse the stable admin/student fixtures created by db.test.sql and create a
-- subject-owned dataset that represents the end of a semester.
insert into public.subjects(id, code, name, lecturer_id)
values ('00000000-0000-0000-0000-00000000e909', 'SEM-RESET', 'Semester reset test', '00000000-0000-0000-0000-0000000000b1');
insert into public.subject_staff(subject_id, user_id, assignment_role)
values ('00000000-0000-0000-0000-00000000e909', '00000000-0000-0000-0000-0000000000b1', 'professor');
insert into public.enrollments(subject_id, student_id, group_id, section_number)
values ('00000000-0000-0000-0000-00000000e909', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000f001', 1);
insert into public.class_schedules(subject_id, group_id, section_number, hall_id, weekday, start_time, end_time)
values ('00000000-0000-0000-0000-00000000e909', '00000000-0000-0000-0000-00000000f001', 1,
        '00000000-0000-0000-0000-00000000d001', 1, '09:00', '10:00');
insert into public.teaching_sessions(id, staff_user_id, subject_id, session_number, status, opened_at)
values ('00000000-0000-0000-0000-00000000e910', '00000000-0000-0000-0000-0000000000b1',
        '00000000-0000-0000-0000-00000000e909', 1, 'open', now());
insert into public.sessions(id, subject_id, group_id, hall_id, started_by, status, qr_secret_enc, teaching_session_id)
values ('00000000-0000-0000-0000-00000000e911', '00000000-0000-0000-0000-00000000e909', null,
        '00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-0000000000b1',
        'active', 'test-semester-reset-qr-secret', '00000000-0000-0000-0000-00000000e910');
insert into public.session_groups(session_id, group_id)
values ('00000000-0000-0000-0000-00000000e911', '00000000-0000-0000-0000-00000000f001');
insert into public.session_sections(session_id, section_number)
values ('00000000-0000-0000-0000-00000000e911', 1);
insert into public.attendance_attempts(id, session_id, student_id, challenge, qr_bucket, expires_at)
values ('00000000-0000-0000-0000-00000000e912', '00000000-0000-0000-0000-00000000e911',
        '00000000-0000-0000-0000-0000000000c1', 'semester-reset-challenge', 1, now() + interval '1 minute');
insert into public.attendance_records(id, session_id, student_id, status, source, attempt_id)
values ('00000000-0000-0000-0000-00000000e913', '00000000-0000-0000-0000-00000000e911',
        '00000000-0000-0000-0000-0000000000c1', 'present', 'qr', '00000000-0000-0000-0000-00000000e912');
insert into public.attendance_flags(id, session_id, student_id, attempt_id, flag_type, severity)
values ('00000000-0000-0000-0000-00000000e914', '00000000-0000-0000-0000-00000000e911',
        '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000e912', 'semester_reset_test', 'low');
insert into public.reverification_challenges(id, session_id, prompt_payload, issued_by, expires_at)
values ('00000000-0000-0000-0000-00000000e915', '00000000-0000-0000-0000-00000000e911',
        '{"answer":"41"}', '00000000-0000-0000-0000-0000000000b1', now() + interval '1 minute');
insert into public.reverification_responses(challenge_id, student_id, response_value, is_correct)
values ('00000000-0000-0000-0000-00000000e915', '00000000-0000-0000-0000-0000000000c1', '41', true);
insert into public.staff_roster_workbooks(id, staff_user_id, subject_id, storage_path, original_filename, worksheet_name, worksheet_path, header_row, id_column, id_header)
values ('00000000-0000-0000-0000-00000000e916', '00000000-0000-0000-0000-0000000000b1',
        '00000000-0000-0000-0000-00000000e909', '00000000-0000-0000-0000-0000000000b1/00000000-0000-0000-0000-00000000e909/semester.xlsx',
        'semester.xlsx', 'Sheet1', 'xl/worksheets/sheet1.xml', 1, 1, 'University ID');
insert into public.staff_roster_workbook_sessions(workbook_id, session_id, session_number, column_number)
values ('00000000-0000-0000-0000-00000000e916', '00000000-0000-0000-0000-00000000e911', 1, 1);
insert into public.staff_roster_workbook_teaching_sessions(workbook_id, teaching_session_id, session_number, column_number)
values ('00000000-0000-0000-0000-00000000e916', '00000000-0000-0000-0000-00000000e910', 1, 1);

select pg_temp.assert_semester(
  not has_function_privilege('authenticated', 'public.admin_reset_semester(uuid,text,boolean)', 'EXECUTE'),
  'browser-authenticated role cannot execute the reset function directly'
);

-- The reset phrase is required and a non-admin cannot invoke the reset.
do $$
begin
  begin
    perform public.admin_reset_semester('00000000-0000-0000-0000-0000000000a1', 'WRONG', false);
    raise exception 'wrong confirmation unexpectedly succeeded';
  exception when sqlstate '22023' then
    perform pg_temp.assert_semester(exists(select 1 from public.sessions where id = '00000000-0000-0000-0000-00000000e911'),
      'wrong confirmation leaves the semester data untouched');
  end;
  begin
    perform public.admin_reset_semester('00000000-0000-0000-0000-0000000000b1', 'RESET SEMESTER', false);
    raise exception 'non-admin reset unexpectedly succeeded';
  exception when insufficient_privilege then
    perform pg_temp.assert_semester(exists(select 1 from public.sessions where id = '00000000-0000-0000-0000-00000000e911'),
      'non-admin cannot reset semester data');
  end;
end $$;

-- Default reset clears activity, schedules and workbooks, but retains enrollment.
do $$
declare
  v_result jsonb;
  v_job uuid;
begin
  v_result := public.admin_reset_semester('00000000-0000-0000-0000-0000000000a1', 'RESET SEMESTER', false);
  v_job := (v_result ->> 'job_id')::uuid;

  perform pg_temp.assert_semester((v_result ->> 'deleted_sessions')::integer >= 1, 'reset reports deleted physical meetings');
  perform pg_temp.assert_semester((v_result ->> 'deleted_teaching_sessions')::integer >= 1, 'reset reports deleted numbered teaching sessions');
  perform pg_temp.assert_semester((v_result ->> 'deleted_timetable_entries')::integer >= 1, 'reset reports deleted timetable entries');
  perform pg_temp.assert_semester((v_result ->> 'deleted_workbooks')::integer >= 1, 'reset reports deleted staff workbooks');
  perform pg_temp.assert_semester(not exists(select 1 from public.sessions), 'all physical meetings are removed');
  perform pg_temp.assert_semester(not exists(select 1 from public.teaching_sessions), 'all numbered teaching sessions are removed');
  perform pg_temp.assert_semester(not exists(select 1 from public.class_schedules), 'all timetable entries are removed');
  perform pg_temp.assert_semester(not exists(select 1 from public.staff_roster_workbooks), 'workbook metadata is removed');
  perform pg_temp.assert_semester(not exists(select 1 from public.attendance_records), 'attendance records cascade with meetings');
  perform pg_temp.assert_semester(not exists(select 1 from public.attendance_attempts), 'attendance attempts cascade with meetings');
  perform pg_temp.assert_semester(not exists(select 1 from public.attendance_flags), 'review flags cascade with meetings');
  perform pg_temp.assert_semester(not exists(select 1 from public.reverification_challenges), 'spot-check challenges cascade with meetings');
  perform pg_temp.assert_semester(not exists(select 1 from public.reverification_responses), 'spot-check responses cascade with challenges');
  perform pg_temp.assert_semester(not exists(select 1 from public.session_groups), 'meeting group mappings cascade');
  perform pg_temp.assert_semester(not exists(select 1 from public.session_sections), 'meeting section mappings cascade');
  perform pg_temp.assert_semester(exists(select 1 from public.subject_storage_cleanup_queue where job_id = v_job and storage_path like '%/semester.xlsx'),
    'private workbook file is queued for storage deletion');
  perform pg_temp.assert_semester(exists(select 1 from public.enrollments where subject_id = '00000000-0000-0000-0000-00000000e909' and student_id = '00000000-0000-0000-0000-0000000000c1' and section_number = 1),
    'student enrollment and cohort values are preserved by default');
  perform pg_temp.assert_semester(exists(select 1 from public.subject_staff where subject_id = '00000000-0000-0000-0000-00000000e909'),
    'professor and TA subject assignments are preserved');
  perform pg_temp.assert_semester(exists(select 1 from public.subjects where id = '00000000-0000-0000-0000-00000000e909'),
    'subjects are preserved');
  perform pg_temp.assert_semester(exists(select 1 from public.profiles where id = '00000000-0000-0000-0000-0000000000c1'),
    'student accounts are preserved');
  perform pg_temp.assert_semester(exists(select 1 from public.halls where id = '00000000-0000-0000-0000-00000000d001'),
    'lecture halls are preserved');
  perform pg_temp.assert_semester(exists(select 1 from public.student_groups where id = '00000000-0000-0000-0000-00000000f001'),
    'groups are preserved');
  perform pg_temp.assert_semester((select count(*) from public.audit_logs where action = 'semester.reset') >= 1,
    'semester reset is recorded in append-only audit history');
end $$;

-- Opt-in second pass clears all subject enrollments but still retains subjects/staff.
select pg_temp.assert_semester(
  (public.admin_reset_semester('00000000-0000-0000-0000-0000000000a1', 'RESET SEMESTER', true) ->> 'deleted_enrollments')::integer >= 1,
  'optional enrollment reset reports deleted enrollment rows'
);
select pg_temp.assert_semester(not exists(select 1 from public.enrollments), 'optional reset clears all student enrollments');
select pg_temp.assert_semester(exists(select 1 from public.subjects where id = '00000000-0000-0000-0000-00000000e909'), 'optional enrollment reset still preserves subjects');
select pg_temp.assert_semester(exists(select 1 from public.subject_staff where subject_id = '00000000-0000-0000-0000-00000000e909'), 'optional enrollment reset still preserves teaching assignments');

rollback;
