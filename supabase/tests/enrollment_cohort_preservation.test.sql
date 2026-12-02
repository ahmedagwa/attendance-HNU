\set ON_ERROR_STOP on
\set QUIET on

begin;

create function pg_temp.assert_enrollment_cohort(cond boolean, msg text)
returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then
    raise exception 'ENROLLMENT COHORT ASSERTION FAILED: %', msg;
  end if;
  raise notice 'ok - %', msg;
end $$;

-- The base database test creates these two students in subject e001,
-- initially assigned to Group 1 with no section number.
do $$
declare
  v_staff_id uuid := '00000000-0000-0000-0000-0000000000b1';
  v_subject_id uuid := '00000000-0000-0000-0000-00000000e001';
  v_student_id uuid := '00000000-0000-0000-0000-0000000000c1';
  v_workbook_id uuid := '00000000-0000-0000-0000-00000000ab01';
  v_count integer;
begin
  -- Assigning a section only must not remove the existing group enrollment.
  v_count := public.admin_update_subject_enrollments(
    v_subject_id, array[v_student_id], null, 2, false, true
  );
  perform pg_temp.assert_enrollment_cohort(
    v_count = 1 and exists (
      select 1 from public.enrollments e
       where e.subject_id = v_subject_id and e.student_id = v_student_id
         and e.group_id = '00000000-0000-0000-0000-00000000f001' and e.section_number = 2
    ),
    'assigning Section No. preserves the existing Group enrollment'
  );

  -- Assigning a group only must not clear the previously assigned section.
  v_count := public.admin_update_subject_enrollments(
    v_subject_id, array[v_student_id], '00000000-0000-0000-0000-00000000f002', null, true, false
  );
  perform pg_temp.assert_enrollment_cohort(
    v_count = 1 and exists (
      select 1 from public.enrollments e
       where e.subject_id = v_subject_id and e.student_id = v_student_id
         and e.group_id = '00000000-0000-0000-0000-00000000f002' and e.section_number = 2
    ),
    'assigning Group preserves the existing Section No.'
  );

  insert into public.staff_roster_workbooks(
    id, staff_user_id, subject_id, storage_path, original_filename,
    worksheet_name, worksheet_path, header_row, id_column, id_header
  ) values (
    v_workbook_id, v_staff_id, v_subject_id, 'test/subject-roster.xlsx', 'subject-roster.xlsx',
    'Roster', 'xl/worksheets/sheet1.xml', 1, 1, 'Student ID'
  );

  -- A workbook containing only Section No. must preserve Group No.
  v_count := public.commit_staff_roster_import_cohorts(
    v_workbook_id, '[{"universityId":"S01","sectionNumber":6}]'::jsonb
  );
  perform pg_temp.assert_enrollment_cohort(
    v_count = 1 and exists (
      select 1 from public.enrollments e
       where e.subject_id = v_subject_id and e.student_id = v_student_id
         and e.group_id = '00000000-0000-0000-0000-00000000f002' and e.section_number = 6
    ),
    'Section-only roster import preserves the existing Group'
  );

  -- A workbook containing only Group No. must preserve Section No.; no pairing
  -- rule is applied between the two independent columns.
  v_count := public.commit_staff_roster_import_cohorts(
    v_workbook_id, '[{"universityId":"S01","groupNumber":1}]'::jsonb
  );
  perform pg_temp.assert_enrollment_cohort(
    v_count = 1 and exists (
      select 1 from public.enrollments e
       where e.subject_id = v_subject_id and e.student_id = v_student_id
         and e.group_id = '00000000-0000-0000-0000-00000000f001' and e.section_number = 6
    ),
    'Group-only roster import preserves the existing Section No. and does not enforce group-section pairing'
  );

  -- Repeating a section-only change must not alter the currently selected group.
  v_count := public.admin_update_subject_enrollments(
    v_subject_id, array[v_student_id], null, 4, false, true
  );
  perform pg_temp.assert_enrollment_cohort(
    v_count = 1 and exists (
      select 1 from public.enrollments e
       where e.subject_id = v_subject_id and e.student_id = v_student_id
         and e.group_id = '00000000-0000-0000-0000-00000000f001' and e.section_number = 4
    ),
    'section-only reassignment changes only section_number and keeps the enrollment row and group_id'
  );
end $$;

select 'ENROLLMENT COHORT PRESERVATION TESTS PASSED' as result;

rollback;
