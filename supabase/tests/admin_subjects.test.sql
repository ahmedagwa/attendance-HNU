\set ON_ERROR_STOP on
\set QUIET on

create function pg_temp.assert_subject(cond boolean, msg text) returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then raise exception 'ADMIN SUBJECT ASSERTION FAILED: %', msg; end if;
  raise notice 'ok - %', msg;
end $$;

begin;

-- Dedicated test subject with one meeting, attendance, a review flag, a
-- schedule, a teaching assignment, a private workbook and both workbook maps.
insert into public.subjects(id, code, name, lecturer_id)
values (
  '00000000-0000-0000-0000-00000000e003',
  'TEST-DELETE',
  'Subject lifecycle test',
  '00000000-0000-0000-0000-0000000000b1'
);
insert into public.subject_staff(subject_id, user_id, assignment_role)
values ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000b1', 'professor');
insert into public.enrollments(subject_id, student_id, group_id, section_number)
values ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000f001', 1);
insert into public.class_schedules(subject_id, group_id, section_number, hall_id, weekday, start_time, end_time)
values ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-00000000f001', 1, '00000000-0000-0000-0000-00000000d001', 1, '09:00', '10:00');
insert into public.teaching_sessions(id, staff_user_id, subject_id, session_number, status, opened_at)
values ('00000000-0000-0000-0000-00000000e501', '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000e003', 1, 'open', now());
insert into public.sessions(id, subject_id, group_id, hall_id, started_by, qr_secret_enc, teaching_session_id, section_number)
values ('00000000-0000-0000-0000-00000000e502', '00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-00000000f001', '00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-0000000000b1', 'test-qr-secret', '00000000-0000-0000-0000-00000000e501', 1);
insert into public.session_groups(session_id, group_id)
values ('00000000-0000-0000-0000-00000000e502', '00000000-0000-0000-0000-00000000f001');
insert into public.attendance_attempts(id, session_id, student_id, challenge, qr_bucket, expires_at)
values ('00000000-0000-0000-0000-00000000e503', '00000000-0000-0000-0000-00000000e502', '00000000-0000-0000-0000-0000000000c1', 'subject-delete-test-challenge', 1, now() + interval '1 minute');
insert into public.attendance_records(id, session_id, student_id, status, source, attempt_id)
values ('00000000-0000-0000-0000-00000000e504', '00000000-0000-0000-0000-00000000e502', '00000000-0000-0000-0000-0000000000c1', 'present', 'qr', '00000000-0000-0000-0000-00000000e503');
insert into public.attendance_flags(id, session_id, student_id, attempt_id, flag_type, severity)
values ('00000000-0000-0000-0000-00000000e505', '00000000-0000-0000-0000-00000000e502', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000e503', 'subject_delete_test', 'low');
insert into public.reverification_challenges(id, session_id, prompt_payload, issued_by, expires_at)
values ('00000000-0000-0000-0000-00000000e506', '00000000-0000-0000-0000-00000000e502', '{"answer":"42"}', '00000000-0000-0000-0000-0000000000b1', now() + interval '1 minute');
insert into public.reverification_responses(challenge_id, student_id, response_value, is_correct)
values ('00000000-0000-0000-0000-00000000e506', '00000000-0000-0000-0000-0000000000c1', '42', true);
insert into public.staff_roster_workbooks(id, staff_user_id, subject_id, storage_path, original_filename, worksheet_name, worksheet_path, header_row, id_column, id_header)
values ('00000000-0000-0000-0000-00000000e507', '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000b1/00000000-0000-0000-0000-00000000e003/test.xlsx', 'test.xlsx', 'Sheet1', 'xl/worksheets/sheet1.xml', 1, 1, 'University ID');
insert into public.staff_roster_workbook_sessions(workbook_id, session_id, session_number, column_number)
values ('00000000-0000-0000-0000-00000000e507', '00000000-0000-0000-0000-00000000e502', 1, 1);
insert into public.staff_roster_workbook_teaching_sessions(workbook_id, teaching_session_id, session_number, column_number)
values ('00000000-0000-0000-0000-00000000e507', '00000000-0000-0000-0000-00000000e501', 1, 1);

-- Wrong confirmation and non-admin callers must leave data untouched.
do $$
begin
  begin
    perform public.admin_reset_subject_enrollments(
      '00000000-0000-0000-0000-00000000e003',
      '00000000-0000-0000-0000-0000000000a1',
      'WRONG-CODE'
    );
    raise exception 'wrong confirmation unexpectedly succeeded';
  exception when sqlstate '22023' then
    perform pg_temp.assert_subject(
      (select count(*) from public.enrollments where subject_id = '00000000-0000-0000-0000-00000000e003') = 1,
      'wrong subject confirmation does not change enrollments'
    );
  end;
  begin
    perform public.admin_reset_subject_enrollments(
      '00000000-0000-0000-0000-00000000e003',
      '00000000-0000-0000-0000-0000000000b1',
      'TEST-DELETE'
    );
    raise exception 'non-admin unexpectedly reset enrollments';
  exception when insufficient_privilege then
    perform pg_temp.assert_subject(
      (select count(*) from public.enrollments where subject_id = '00000000-0000-0000-0000-00000000e003') = 1,
      'non-admin cannot reset subject enrollments'
    );
  end;
end $$;

-- Reset is deliberately limited to enrollment links and cohort assignments.
do $$
declare
  v_removed integer;
begin
  v_removed := public.admin_reset_subject_enrollments(
    '00000000-0000-0000-0000-00000000e003',
    '00000000-0000-0000-0000-0000000000a1',
    'TEST-DELETE'
  );
  perform pg_temp.assert_subject(v_removed = 1, 'reset reports the number of removed enrollments');
  perform pg_temp.assert_subject(exists(select 1 from public.subjects where id = '00000000-0000-0000-0000-00000000e003'), 'reset preserves the subject');
  perform pg_temp.assert_subject(not exists(select 1 from public.enrollments where subject_id = '00000000-0000-0000-0000-00000000e003'), 'reset removes all student enrollments');
  perform pg_temp.assert_subject(exists(select 1 from public.sessions where subject_id = '00000000-0000-0000-0000-00000000e003'), 'reset preserves physical meetings');
  perform pg_temp.assert_subject(exists(select 1 from public.attendance_records where session_id = '00000000-0000-0000-0000-00000000e502'), 'reset preserves attendance history');
  perform pg_temp.assert_subject(exists(select 1 from public.subject_staff where subject_id = '00000000-0000-0000-0000-00000000e003'), 'reset preserves teaching-team assignments');
  perform pg_temp.assert_subject(exists(select 1 from public.class_schedules where subject_id = '00000000-0000-0000-0000-00000000e003'), 'reset preserves timetable entries');
  perform pg_temp.assert_subject(exists(select 1 from public.staff_roster_workbooks where subject_id = '00000000-0000-0000-0000-00000000e003'), 'reset preserves private workbooks');
end $$;

-- Re-enrol, then verify full deletion removes all subject-owned rows, queues
-- the private storage object, and leaves append-only audit history intact.
insert into public.enrollments(subject_id, student_id, group_id, section_number)
values ('00000000-0000-0000-0000-00000000e003', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-00000000f001', 1);

do $$
declare
  v_result jsonb;
  v_job_id uuid;
begin
  v_result := public.admin_delete_subject_complete(
    '00000000-0000-0000-0000-00000000e003',
    '00000000-0000-0000-0000-0000000000a1',
    'TEST-DELETE'
  );
  v_job_id := (v_result ->> 'job_id')::uuid;
  perform pg_temp.assert_subject((v_result ->> 'deleted_enrollments')::integer = 1, 'full deletion reports enrollment count');
  perform pg_temp.assert_subject((v_result ->> 'deleted_meetings')::integer = 1, 'full deletion reports physical meeting count');
  perform pg_temp.assert_subject((v_result ->> 'deleted_teaching_sessions')::integer = 1, 'full deletion reports numbered session count');
  perform pg_temp.assert_subject((v_result ->> 'deleted_workbooks')::integer = 1, 'full deletion reports workbook count');
  perform pg_temp.assert_subject(not exists(select 1 from public.subjects where id = '00000000-0000-0000-0000-00000000e003'), 'full deletion removes the subject');
  perform pg_temp.assert_subject(not exists(select 1 from public.sessions where subject_id = '00000000-0000-0000-0000-00000000e003'), 'full deletion removes physical meetings');
  perform pg_temp.assert_subject(not exists(select 1 from public.teaching_sessions where subject_id = '00000000-0000-0000-0000-00000000e003'), 'full deletion removes numbered teaching sessions');
  perform pg_temp.assert_subject(not exists(select 1 from public.attendance_records where session_id = '00000000-0000-0000-0000-00000000e502'), 'full deletion removes attendance records');
  perform pg_temp.assert_subject(not exists(select 1 from public.attendance_flags where session_id = '00000000-0000-0000-0000-00000000e502'), 'full deletion removes review flags');
  perform pg_temp.assert_subject(not exists(select 1 from public.reverification_challenges where session_id = '00000000-0000-0000-0000-00000000e502'), 'full deletion removes spot-check history');
  perform pg_temp.assert_subject(not exists(select 1 from public.subject_staff where subject_id = '00000000-0000-0000-0000-00000000e003'), 'full deletion removes teaching-team assignments');
  perform pg_temp.assert_subject(not exists(select 1 from public.class_schedules where subject_id = '00000000-0000-0000-0000-00000000e003'), 'full deletion removes timetable entries');
  perform pg_temp.assert_subject(not exists(select 1 from public.staff_roster_workbooks where subject_id = '00000000-0000-0000-0000-00000000e003'), 'full deletion removes workbook metadata');
  perform pg_temp.assert_subject(exists(select 1 from public.subject_storage_cleanup_queue where job_id = v_job_id and storage_path like '%/test.xlsx'), 'full deletion queues the private workbook file for storage cleanup');
  perform pg_temp.assert_subject(exists(select 1 from public.audit_logs where action = 'subject.deleted' and entity_id = '00000000-0000-0000-0000-00000000e003'), 'full deletion preserves an append-only audit entry');
  perform pg_temp.assert_subject(exists(select 1 from public.subjects where id = '00000000-0000-0000-0000-00000000e002'), 'full deletion does not affect another subject');
end $$;

select pg_temp.assert_subject(
  not has_function_privilege('authenticated', 'public.admin_delete_subject_complete(uuid,uuid,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.admin_reset_subject_enrollments(uuid,uuid,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.admin_delete_subject_complete(uuid,uuid,text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.admin_reset_subject_enrollments(uuid,uuid,text)', 'EXECUTE'),
  'only the server service role can execute destructive subject functions'
);
select pg_temp.assert_subject(
  not has_table_privilege('authenticated', 'public.subject_storage_cleanup_queue', 'SELECT')
  and has_table_privilege('service_role', 'public.subject_storage_cleanup_queue', 'SELECT'),
  'only the server service role can read private workbook cleanup paths'
);

rollback;
\echo ADMIN SUBJECT TESTS PASSED
