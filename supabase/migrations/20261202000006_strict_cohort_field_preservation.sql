-- Keep Group No. and Section No. independently editable. Only the columns
-- submitted by an admin or present in the roster file are written.
-- Also ensure old section entries accidentally created in student_groups do
-- not get mistaken for Group 1 / Group 2 during Excel import.

create or replace function public.admin_update_subject_enrollments(
  p_subject_id uuid,
  p_student_ids uuid[],
  p_group_id uuid,
  p_section_number smallint,
  p_set_group boolean,
  p_set_section boolean
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_student_id uuid;
  v_updated integer := 0;
begin
  if p_set_group is null or p_set_section is null
     or p_subject_id is null
     or p_student_ids is null
     or pg_catalog.cardinality(p_student_ids) < 1
     or pg_catalog.cardinality(p_student_ids) > 300
     or coalesce(p_set_group, false) = false and coalesce(p_set_section, false) = false then
    raise exception 'Choose a subject, students, and at least one cohort field to update.' using errcode = '22023';
  end if;
  if exists (select 1 from pg_catalog.unnest(p_student_ids) as x(student_id) where x.student_id is null)
     or pg_catalog.cardinality(p_student_ids) <> (
       select count(distinct x.student_id) from pg_catalog.unnest(p_student_ids) as x(student_id)
     ) then
    raise exception 'The student list contains a blank or duplicate student.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.subjects s where s.id = p_subject_id) then
    raise exception 'The selected subject does not exist.' using errcode = 'P0002';
  end if;
  if p_set_group and (p_group_id is null or not exists (
    select 1 from public.student_groups g
     where g.id = p_group_id
       and g.group_code !~* '^section([[:space:]]|$)'
       and g.name !~* '^section([[:space:]]|$)'
  )) then
    raise exception 'Choose a valid group.' using errcode = '22023';
  end if;
  if p_set_section and (p_section_number is null or p_section_number not between 1 and 6) then
    raise exception 'Section No. must be between 1 and 6.' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('subject-enrollments:' || p_subject_id::text, 0)
  );

  foreach v_student_id in array p_student_ids loop
    if not exists (
      select 1 from public.profiles p where p.id = v_student_id and p.role = 'student'
    ) then
      raise exception 'One of the selected accounts is not a student.' using errcode = '22023';
    end if;

    perform 1
      from public.enrollments e
     where e.subject_id = p_subject_id and e.student_id = v_student_id
     for update;

    if found then
      -- Write only the field(s) explicitly supplied by the administrator.
      -- This prevents a partial assignment from overwriting the other value.
      if p_set_group and p_set_section then
        update public.enrollments e
           set group_id = p_group_id,
               section_number = p_section_number
         where e.subject_id = p_subject_id and e.student_id = v_student_id;
      elsif p_set_group then
        update public.enrollments e
           set group_id = p_group_id
         where e.subject_id = p_subject_id and e.student_id = v_student_id;
      elsif p_set_section then
        update public.enrollments e
           set section_number = p_section_number
         where e.subject_id = p_subject_id and e.student_id = v_student_id;
      end if;
    else
      if not p_set_group then
        raise exception 'Every selected student must already be enrolled in this subject before assigning only a Section No. Choose a Group to create a new enrollment.'
          using errcode = '22023';
      end if;
      insert into public.enrollments(subject_id, student_id, group_id, section_number)
      values (
        p_subject_id,
        v_student_id,
        p_group_id,
        case when p_set_section then p_section_number else null end
      );
    end if;
    v_updated := v_updated + 1;
  end loop;

  return v_updated;
end;
$$;


revoke all on function public.admin_update_subject_enrollments(uuid, uuid[], uuid, smallint, boolean, boolean)
  from public, anon, authenticated;
grant execute on function public.admin_update_subject_enrollments(uuid, uuid[], uuid, smallint, boolean, boolean)
  to service_role;

create or replace function public.commit_staff_roster_import_cohorts(
  p_workbook_id uuid,
  p_assignments jsonb
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workbook public.staff_roster_workbooks%rowtype;
  v_item jsonb;
  v_university_id text;
  v_group_number integer;
  v_section_number smallint;
  v_group_ids uuid[];
  v_student_ids uuid[];
  v_group_id uuid;
  v_student_id uuid;
  v_seen text[] := array[]::text[];
  v_changed integer;
  v_total integer := 0;
  v_group_present boolean;
  v_section_present boolean;
begin
  if p_workbook_id is null or jsonb_typeof(p_assignments) is distinct from 'array'
     or jsonb_array_length(p_assignments) < 1 or jsonb_array_length(p_assignments) > 10000 then
    raise exception 'Invalid roster cohort update.' using errcode = '22023';
  end if;

  select * into v_workbook
    from public.staff_roster_workbooks
   where id = p_workbook_id
   for update;
  if not found then
    raise exception 'Roster workbook not found.' using errcode = 'P0002';
  end if;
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
    if jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'Each roster cohort assignment must be an object.' using errcode = '22023';
    end if;

    v_university_id := lower(regexp_replace(
      regexp_replace(
        translate(
          translate(
            translate(btrim(coalesce(v_item ->> 'universityId', '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'),
              '۰۱۲۳۴۵۶۷۸۹', '0123456789'
          ),
          chr(8206) || chr(8207) || chr(8203) || chr(65279), ''
        ),
        '[[:space:]]+', '', 'g'
      ),
      '\.0$', ''
    ));
    if v_university_id = '' or v_university_id = any(v_seen) then
      raise exception 'The roster contains a blank or duplicate university ID.' using errcode = '22023';
    end if;
    v_seen := array_append(v_seen, v_university_id);

    v_group_present := v_item ? 'groupNumber' and nullif(btrim(coalesce(v_item ->> 'groupNumber', '')), '') is not null;
    v_section_present := v_item ? 'sectionNumber' and nullif(btrim(coalesce(v_item ->> 'sectionNumber', '')), '') is not null;
    if not v_group_present and not v_section_present then
      raise exception 'A cohort update must contain Group No., Section No., or both.' using errcode = '22023';
    end if;

    v_group_id := null;
    if v_group_present then
      if (v_item ->> 'groupNumber') !~ '^[12]$' then
        raise exception 'Group No. must be 1 or 2 for student ID %.', v_university_id using errcode = '22023';
      end if;
      v_group_number := (v_item ->> 'groupNumber')::integer;
      select coalesce(array_agg(g.id), array[]::uuid[])
        into v_group_ids
        from public.student_groups g
       where nullif(substring(g.group_code from '[0-9]+'), '')::integer = v_group_number
         and g.group_code !~* '^section([[:space:]]|$)'
         and g.name !~* '^section([[:space:]]|$)';
      if coalesce(pg_catalog.cardinality(v_group_ids), 0) <> 1 then
        raise exception 'Group % must match exactly one configured group.', v_group_number using errcode = '22023';
      end if;
      v_group_id := v_group_ids[1];
    end if;

    v_section_number := null;
    if v_section_present then
      if (v_item ->> 'sectionNumber') !~ '^[1-6]$' then
        raise exception 'Section No. must be between 1 and 6 for student ID %.', v_university_id using errcode = '22023';
      end if;
      v_section_number := (v_item ->> 'sectionNumber')::smallint;
    end if;

    select coalesce(array_agg(p.id), array[]::uuid[])
      into v_student_ids
      from public.profiles p
      join public.enrollments e on e.student_id = p.id and e.subject_id = v_workbook.subject_id
     where p.role = 'student'
       and lower(regexp_replace(
         regexp_replace(
           translate(
             translate(
               translate(btrim(coalesce(p.university_id, '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'),
                 '۰۱۲۳۴۵۶۷۸۹', '0123456789'
             ),
             chr(8206) || chr(8207) || chr(8203) || chr(65279), ''
           ),
           '[[:space:]]+', '', 'g'
         ),
         '\.0$', ''
       )) = v_university_id;
    if coalesce(pg_catalog.cardinality(v_student_ids), 0) <> 1 then
      raise exception 'Student ID % must match exactly one student already enrolled in this subject.', v_university_id
        using errcode = '22023';
    end if;
    v_student_id := v_student_ids[1];

    -- Update only the roster columns actually present in this row.
    if v_group_present and v_section_present then
      update public.enrollments e
         set group_id = v_group_id,
             section_number = v_section_number
       where e.subject_id = v_workbook.subject_id and e.student_id = v_student_id;
    elsif v_group_present then
      update public.enrollments e
         set group_id = v_group_id
       where e.subject_id = v_workbook.subject_id and e.student_id = v_student_id;
    elsif v_section_present then
      update public.enrollments e
         set section_number = v_section_number
       where e.subject_id = v_workbook.subject_id and e.student_id = v_student_id;
    end if;
    get diagnostics v_changed = row_count;
    if v_changed <> 1 then
      raise exception 'Could not update enrollment for student ID %.', v_university_id using errcode = '22023';
    end if;
    v_total := v_total + 1;
  end loop;

  -- A replacement base workbook starts a fresh set of numbered-session
  -- column mappings, just like the existing ID-only import path.
  delete from public.staff_roster_workbook_teaching_sessions where workbook_id = v_workbook.id;
  delete from public.staff_roster_workbook_sessions where workbook_id = v_workbook.id;
  update public.staff_roster_workbooks
     set updated_at = now()
   where id = v_workbook.id;
  return v_total;
end;
$$;


revoke all on function public.commit_staff_roster_import_cohorts(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.commit_staff_roster_import_cohorts(uuid, jsonb)
  to service_role;
