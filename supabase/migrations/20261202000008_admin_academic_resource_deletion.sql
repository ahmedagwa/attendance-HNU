-- Safe removal of groups, sections and lecture halls.
-- Resources with historical references are deactivated, never destructively cascaded.

alter table public.student_groups
  add column if not exists is_active boolean not null default true;

create table if not exists public.academic_sections (
  id uuid primary key default gen_random_uuid(),
  section_number smallint not null unique check (section_number between 1 and 6),
  name text not null default 'Section',
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

insert into public.academic_sections(section_number, name, is_active)
select n, 'Section', true
  from generate_series(1, 6) as n
on conflict (section_number) do nothing;

-- Keep section catalogue rows alive while any enrollment, timetable, or meeting
-- references them. The API still soft-deactivates used sections for history.
alter table public.enrollments
  add constraint enrollments_section_catalog_fk
  foreign key (section_number) references public.academic_sections(section_number) on delete restrict not valid;
alter table public.sessions
  add constraint sessions_section_catalog_fk
  foreign key (section_number) references public.academic_sections(section_number) on delete restrict not valid;
alter table public.session_sections
  add constraint session_sections_catalog_fk
  foreign key (section_number) references public.academic_sections(section_number) on delete restrict not valid;
alter table public.class_schedules
  add constraint class_schedules_section_catalog_fk
  foreign key (section_number) references public.academic_sections(section_number) on delete restrict not valid;

alter table public.enrollments validate constraint enrollments_section_catalog_fk;
alter table public.sessions validate constraint sessions_section_catalog_fk;
alter table public.session_sections validate constraint session_sections_catalog_fk;
alter table public.class_schedules validate constraint class_schedules_section_catalog_fk;

create index if not exists student_groups_active_idx
  on public.student_groups(group_code) where is_active;
create index if not exists academic_sections_active_idx
  on public.academic_sections(section_number) where is_active;

alter table public.academic_sections enable row level security;
grant select on public.academic_sections to authenticated;
grant all on public.academic_sections to service_role;
create policy academic_sections_staff_read on public.academic_sections
  for select to authenticated using (is_active or public.is_admin());

create or replace function public.admin_remove_academic_resource(
  p_resource_type text,
  p_resource_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count bigint := 0;
  v_status text;
  v_exists boolean := false;
begin
  if p_resource_id is null or p_resource_type is null or p_resource_type not in ('groups', 'sections', 'halls') then
    raise exception 'Invalid academic resource.' using errcode = '22023';
  end if;

  if p_resource_type = 'groups' then
    perform 1 from public.student_groups where id = p_resource_id for update;
    v_exists := found;
    if not v_exists then raise exception 'Academic group not found.' using errcode = 'P0002'; end if;
    select
      (select count(*) from public.enrollments e where e.group_id = p_resource_id) +
      (select count(*) from public.sessions s where s.group_id = p_resource_id) +
      (select count(*) from public.session_groups sg where sg.group_id = p_resource_id) +
      (select count(*) from public.class_schedules cs where cs.group_id = p_resource_id)
      into v_count;
    if v_count > 0 then
      update public.student_groups set is_active = false where id = p_resource_id;
      v_status := 'deactivated';
    else
      delete from public.student_groups where id = p_resource_id;
      v_status := 'deleted';
    end if;

  elsif p_resource_type = 'sections' then
    perform 1 from public.academic_sections where id = p_resource_id for update;
    v_exists := found;
    if not v_exists then raise exception 'Academic section not found.' using errcode = 'P0002'; end if;
    select
      (select count(*) from public.enrollments e where e.section_number = (select section_number from public.academic_sections where id = p_resource_id)) +
      (select count(*) from public.sessions s where s.section_number = (select section_number from public.academic_sections where id = p_resource_id)) +
      (select count(*) from public.session_sections ss where ss.section_number = (select section_number from public.academic_sections where id = p_resource_id)) +
      (select count(*) from public.class_schedules cs where cs.section_number = (select section_number from public.academic_sections where id = p_resource_id))
      into v_count;
    if v_count > 0 then
      update public.academic_sections set is_active = false where id = p_resource_id;
      v_status := 'deactivated';
    else
      delete from public.academic_sections where id = p_resource_id;
      v_status := 'deleted';
    end if;

  else
    perform 1 from public.halls where id = p_resource_id for update;
    v_exists := found;
    if not v_exists then raise exception 'Lecture hall not found.' using errcode = 'P0002'; end if;
    select
      (select count(*) from public.sessions s where s.hall_id = p_resource_id) +
      (select count(*) from public.class_schedules cs where cs.hall_id = p_resource_id)
      into v_count;
    if v_count > 0 then
      update public.halls set is_active = false where id = p_resource_id;
      v_status := 'deactivated';
    else
      delete from public.halls where id = p_resource_id;
      v_status := 'deleted';
    end if;
  end if;

  return jsonb_build_object('status', v_status, 'reference_count', v_count);
end;
$$;

revoke all on function public.admin_remove_academic_resource(text, uuid) from public, anon, authenticated;
grant execute on function public.admin_remove_academic_resource(text, uuid) to service_role;

-- Prevent newly created records from using resources that an administrator has
-- deactivated. Existing historical references remain valid and untouched.
create or replace function public.require_active_academic_resources()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_changed boolean;
begin
  if tg_table_name = 'enrollments' then
    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.group_id is distinct from old.group_id; end if;
    if v_changed then
      perform 1 from public.student_groups g where g.id = new.group_id and g.is_active for share;
      if not found then raise exception 'Choose an active student group.' using errcode = '22023'; end if;
    end if;

    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.section_number is distinct from old.section_number; end if;
    if v_changed and new.section_number is not null then
      perform 1 from public.academic_sections s where s.section_number = new.section_number and s.is_active for share;
      if not found then raise exception 'Choose an active academic section.' using errcode = '22023'; end if;
    end if;

  elsif tg_table_name = 'session_groups' then
    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.group_id is distinct from old.group_id; end if;
    if v_changed then
      perform 1 from public.student_groups g where g.id = new.group_id and g.is_active for share;
      if not found then raise exception 'The selected group is inactive.' using errcode = '22023'; end if;
    end if;

  elsif tg_table_name = 'session_sections' then
    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.section_number is distinct from old.section_number; end if;
    if v_changed then
      perform 1 from public.academic_sections s where s.section_number = new.section_number and s.is_active for share;
      if not found then raise exception 'The selected section is inactive.' using errcode = '22023'; end if;
    end if;

  elsif tg_table_name = 'sessions' then
    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.group_id is distinct from old.group_id; end if;
    if v_changed and new.group_id is not null then
      perform 1 from public.student_groups g where g.id = new.group_id and g.is_active for share;
      if not found then raise exception 'The selected group is inactive.' using errcode = '22023'; end if;
    end if;

    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.section_number is distinct from old.section_number; end if;
    if v_changed and new.section_number is not null then
      perform 1 from public.academic_sections s where s.section_number = new.section_number and s.is_active for share;
      if not found then raise exception 'The selected section is inactive.' using errcode = '22023'; end if;
    end if;

    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.hall_id is distinct from old.hall_id; end if;
    if v_changed then
      perform 1 from public.halls h where h.id = new.hall_id and h.is_active for share;
      if not found then raise exception 'Choose an active lecture hall.' using errcode = '22023'; end if;
    end if;

  elsif tg_table_name = 'class_schedules' then
    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.group_id is distinct from old.group_id; end if;
    if v_changed then
      perform 1 from public.student_groups g where g.id = new.group_id and g.is_active for share;
      if not found then raise exception 'Choose an active student group.' using errcode = '22023'; end if;
    end if;

    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.section_number is distinct from old.section_number; end if;
    if v_changed and new.section_number is not null then
      perform 1 from public.academic_sections s where s.section_number = new.section_number and s.is_active for share;
      if not found then raise exception 'Choose an active academic section.' using errcode = '22023'; end if;
    end if;

    v_changed := tg_op = 'INSERT';
    if tg_op = 'UPDATE' then v_changed := new.hall_id is distinct from old.hall_id; end if;
    if v_changed then
      perform 1 from public.halls h where h.id = new.hall_id and h.is_active for share;
      if not found then raise exception 'Choose an active lecture hall.' using errcode = '22023'; end if;
    end if;
  end if;
  return new;
end;
$$;

create trigger enrollments_require_active_resources
before insert or update on public.enrollments
for each row execute function public.require_active_academic_resources();
create trigger session_groups_require_active_resources
before insert or update on public.session_groups
for each row execute function public.require_active_academic_resources();
create trigger session_sections_require_active_resources
before insert or update on public.session_sections
for each row execute function public.require_active_academic_resources();
create trigger sessions_require_active_resources
before insert or update on public.sessions
for each row execute function public.require_active_academic_resources();
create trigger class_schedules_require_active_resources
before insert or update on public.class_schedules
for each row execute function public.require_active_academic_resources();
