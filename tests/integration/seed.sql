-- Fixtures for the roster-workbook integration tests (RFC-4122 compliant UUIDs; the app validates the version nibble).
insert into auth.users (id, email) values
 ('00000000-0000-4000-8000-0000000000a1','admin@t.edu'),('00000000-0000-4000-8000-0000000000b1','prof@t.edu'),
 ('00000000-0000-4000-8000-0000000000b2','ta@t.edu'),('00000000-0000-4000-8000-0000000000b3','other@t.edu');
insert into auth.users (id, email) select ('00000000-0000-4000-8000-00000000c00' || g)::uuid, 's' || g || '@t.edu' from generate_series(1,6) g;
insert into profiles (id, university_id, full_name, role) values
 ('00000000-0000-4000-8000-0000000000a1','A01','Admin','admin'),
 ('00000000-0000-4000-8000-0000000000b1','L01','Prof One','lecturer'),
 ('00000000-0000-4000-8000-0000000000b2','L02','TA Two','lecturer'),
 ('00000000-0000-4000-8000-0000000000b3','L03','Unassigned','lecturer');
insert into profiles (id, university_id, full_name, role)
  select ('00000000-0000-4000-8000-00000000c00' || g)::uuid, '202600' || g, 'Student ' || g, 'student' from generate_series(1,6) g;
insert into student_groups (id, group_code, name, academic_year) values
 ('00000000-0000-4000-8000-00000000f001','G1','Group 1','2026/27'),('00000000-0000-4000-8000-00000000f002','G2','Group 2','2026/27');
insert into subjects (id, code, name) values
 ('00000000-0000-4000-8000-00000000e001','NET201','Computer Networks'),
 ('00000000-0000-4000-8000-00000000e002','DSP201','Digital Signal Processing');
insert into enrollments (subject_id, student_id, group_id, section_number)
  select subject_id, ('00000000-0000-4000-8000-00000000c00' || g)::uuid,
         case when g <= 3 then '00000000-0000-4000-8000-00000000f001'::uuid else '00000000-0000-4000-8000-00000000f002'::uuid end,
         g::smallint
    from (values ('00000000-0000-4000-8000-00000000e001'::uuid), ('00000000-0000-4000-8000-00000000e002'::uuid)) subjects(subject_id)
    cross join generate_series(1,6) g;
insert into halls (id, name, latitude, longitude) values ('00000000-0000-4000-8000-00000000d001','Hall A',29.85,31.33);
select public.assign_subject_staff('00000000-0000-4000-8000-00000000e001','00000000-0000-4000-8000-0000000000b1','professor','00000000-0000-4000-8000-0000000000a1');
select public.assign_subject_staff('00000000-0000-4000-8000-00000000e001','00000000-0000-4000-8000-0000000000b2','teaching_assistant','00000000-0000-4000-8000-0000000000a1');
select public.assign_subject_staff('00000000-0000-4000-8000-00000000e002','00000000-0000-4000-8000-0000000000b2','teaching_assistant','00000000-0000-4000-8000-0000000000a1');

-- A separate un-enrolled profile remains available for leading-zero parser tests.
insert into auth.users (id, email) values ('00000000-0000-4000-8000-00000000c007','s7@t.edu');
insert into profiles (id, university_id, full_name, role) values ('00000000-0000-4000-8000-00000000c007','0012345','Student 7','student');
