\set ON_ERROR_STOP on
\set QUIET on

create function pg_temp.assert_resource(cond boolean, msg text) returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then
    raise exception 'ADMIN RESOURCE ASSERTION FAILED: %', msg;
  end if;
  raise notice 'ok - %', msg;
end $$;

begin;

-- Unused resources can be physically deleted.
insert into public.student_groups(id, group_code, name, academic_year)
values ('00000000-0000-0000-0000-00000000f901', 'DEL-GRP-UNUSED', 'Unused test group', '2026/27');
insert into public.halls(id, name, latitude, longitude)
values ('00000000-0000-0000-0000-00000000f902', 'Unused deletion test hall', 30.0, 31.0);

select pg_temp.assert_resource(
  public.admin_remove_academic_resource('groups', '00000000-0000-0000-0000-00000000f901')->>'status' = 'deleted'
  and not exists (select 1 from public.student_groups where id = '00000000-0000-0000-0000-00000000f901'),
  'unused group is deleted'
);
select pg_temp.assert_resource(
  public.admin_remove_academic_resource('halls', '00000000-0000-0000-0000-00000000f902')->>'status' = 'deleted'
  and not exists (select 1 from public.halls where id = '00000000-0000-0000-0000-00000000f902'),
  'unused lecture hall is deleted'
);

-- Referenced resources are only deactivated; existing academic/attendance rows remain.
insert into public.student_groups(id, group_code, name, academic_year)
values ('00000000-0000-0000-0000-00000000f903', 'DEL-GRP-USED', 'Used test group', '2026/27');
insert into public.halls(id, name, latitude, longitude)
values ('00000000-0000-0000-0000-00000000f904', 'Used deletion test hall', 30.1, 31.1);
insert into public.subjects(id, code, name)
values ('00000000-0000-0000-0000-00000000f905', 'DEL-TEST-RES', 'Academic resource deletion test');
insert into public.class_schedules(subject_id, group_id, section_number, hall_id, weekday, start_time, end_time)
values ('00000000-0000-0000-0000-00000000f905', '00000000-0000-0000-0000-00000000f903', 6,
        '00000000-0000-0000-0000-00000000f904', 1, '09:00', '10:00');

select pg_temp.assert_resource(
  public.admin_remove_academic_resource('groups', '00000000-0000-0000-0000-00000000f903')->>'status' = 'deactivated'
  and exists (select 1 from public.student_groups where id = '00000000-0000-0000-0000-00000000f903' and not is_active)
  and exists (select 1 from public.class_schedules where group_id = '00000000-0000-0000-0000-00000000f903'),
  'used group is deactivated and schedule is preserved'
);
select pg_temp.assert_resource(
  public.admin_remove_academic_resource('halls', '00000000-0000-0000-0000-00000000f904')->>'status' = 'deactivated'
  and exists (select 1 from public.halls where id = '00000000-0000-0000-0000-00000000f904' and not is_active)
  and exists (select 1 from public.class_schedules where hall_id = '00000000-0000-0000-0000-00000000f904'),
  'used lecture hall is deactivated and schedule is preserved'
);
select pg_temp.assert_resource(
  public.admin_remove_academic_resource('sections', (select id from public.academic_sections where section_number = 6))->>'status' = 'deactivated'
  and exists (select 1 from public.academic_sections where section_number = 6 and not is_active)
  and exists (select 1 from public.class_schedules where subject_id = '00000000-0000-0000-0000-00000000f905' and section_number = 6),
  'used section is deactivated and schedule is preserved'
);

insert into public.student_groups(id, group_code, name, academic_year)
values ('00000000-0000-0000-0000-00000000f907', 'DEL-GRP-ACTIVE', 'Active test group', '2026/27');
insert into public.halls(id, name, latitude, longitude)
values ('00000000-0000-0000-0000-00000000f908', 'Active deletion test hall', 30.2, 31.2);

-- Inactive resources cannot be used for new schedule rows.
do $$
begin
  begin
    insert into public.class_schedules(subject_id, group_id, section_number, hall_id, weekday, start_time, end_time)
    values ('00000000-0000-0000-0000-00000000f905', '00000000-0000-0000-0000-00000000f903', null,
            '00000000-0000-0000-0000-00000000f908', 2, '10:00', '11:00');
    raise exception 'inactive group unexpectedly accepted';
  exception when sqlstate '22023' then
    perform pg_temp.assert_resource(true, 'inactive group cannot be used by a new schedule');
  end;
  begin
    insert into public.class_schedules(subject_id, group_id, section_number, hall_id, weekday, start_time, end_time)
    values ('00000000-0000-0000-0000-00000000f905', '00000000-0000-0000-0000-00000000f907', null,
            '00000000-0000-0000-0000-00000000f904', 3, '11:00', '12:00');
    raise exception 'inactive hall unexpectedly accepted';
  exception when sqlstate '22023' then
    perform pg_temp.assert_resource(true, 'inactive hall cannot be used by a new schedule');
  end;
  begin
    insert into public.class_schedules(subject_id, group_id, section_number, hall_id, weekday, start_time, end_time)
    values ('00000000-0000-0000-0000-00000000f905', '00000000-0000-0000-0000-00000000f907', 6,
            '00000000-0000-0000-0000-00000000f908', 4, '12:00', '13:00');
    raise exception 'inactive section unexpectedly accepted';
  exception when sqlstate '22023' then
    perform pg_temp.assert_resource(true, 'inactive section cannot be used by a new schedule');
  end;
end $$;

select pg_temp.assert_resource(
  public.admin_remove_academic_resource('sections', (select id from public.academic_sections where section_number = 4))->>'status' = 'deleted'
  and not exists (select 1 from public.academic_sections where section_number = 4),
  'unused section is deleted'
);

rollback;
