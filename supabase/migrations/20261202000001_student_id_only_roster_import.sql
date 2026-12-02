-- Roster workbooks are matched by student ID only.
-- Group and section assignments remain authoritative in public.enrollments and
-- are managed separately; uploading an Excel workbook must never rewrite them.
create or replace function public.commit_staff_roster_import_ids(
  p_workbook_id uuid,
  p_student_ids jsonb
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workbook public.staff_roster_workbooks%rowtype;
  v_item jsonb;
  v_university_id text;
  v_student_ids uuid[];
  v_seen text[] := array[]::text[];
  v_total integer := 0;
begin
  if p_workbook_id is null or jsonb_typeof(p_student_ids) is distinct from 'array' then
    raise exception 'Invalid roster import.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_student_ids) < 1 or jsonb_array_length(p_student_ids) > 10000 then
    raise exception 'Invalid roster import.' using errcode = '22023';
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
     where p.id = v_workbook.staff_user_id
       and p.role = 'lecturer'
       and p.account_status = 'active'
  ) or not exists (
    select 1 from public.subject_staff ss
     where ss.subject_id = v_workbook.subject_id
       and ss.user_id = v_workbook.staff_user_id
  ) then
    raise exception 'The workbook owner is no longer assigned to this subject.' using errcode = '42501';
  end if;

  -- Match each spreadsheet row solely through the normalized university ID.
  for v_item in select value from jsonb_array_elements(p_student_ids) loop
    if jsonb_typeof(v_item) is distinct from 'string' then
      raise exception 'Every roster entry must be a student ID.' using errcode = '22023';
    end if;

    v_university_id := lower(regexp_replace(
      regexp_replace(
        translate(
          translate(
            translate(btrim(coalesce(v_item #>> '{}', '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'),
            '۰۱۲۳۴۵۶۷۸۹', '0123456789'
          ),
          chr(8206) || chr(8207) || chr(8203) || chr(65279), ''
        ),
        '[[:space:]]+', '', 'g'
      ),
      '\.0$', ''
    ));

    if v_university_id = '' or v_university_id = any(v_seen) then
      raise exception 'The roster contains a blank or duplicate student ID.' using errcode = '22023';
    end if;
    v_seen := array_append(v_seen, v_university_id);

    select coalesce(array_agg(p.id), array[]::uuid[])
      into v_student_ids
      from public.profiles p
      join public.enrollments e
        on e.student_id = p.id
       and e.subject_id = v_workbook.subject_id
     where p.role = 'student'
       and lower(regexp_replace(
         regexp_replace(
           translate(
             translate(
               translate(
                 translate(btrim(coalesce(p.university_id, '')), '٠١٢٣٤٥٦٧٨٩', '0123456789'),
                 '۰۱۲۳۴۵۶۷۸۹', '0123456789'
               ),
               chr(8206) || chr(8207) || chr(8203) || chr(65279), ''
             ),
             chr(8206) || chr(8207) || chr(8203) || chr(65279), ''
           ),
           '[[:space:]]+', '', 'g'
         ),
         '\.0$', ''
       )) = v_university_id;

    if coalesce(array_length(v_student_ids, 1), 0) <> 1 then
      raise exception 'Student ID % must match exactly one student already enrolled in this subject.', v_university_id
        using errcode = '22023';
    end if;

    v_total := v_total + 1;
  end loop;

  -- Require the complete subject roster, with no omitted enrolled students.
  if exists (
    select 1
      from public.enrollments e
      join public.profiles p on p.id = e.student_id and p.role = 'student'
     where e.subject_id = v_workbook.subject_id
       and not (
         lower(regexp_replace(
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
         )) = any(v_seen)
       )
  ) then
    raise exception 'The uploaded roster must contain every student enrolled in this subject.' using errcode = '22023';
  end if;

  -- Replacing the base workbook invalidates the old column mapping history,
  -- but does not alter a student's group_id or section_number.
  delete from public.staff_roster_workbook_teaching_sessions
   where workbook_id = v_workbook.id;
  delete from public.staff_roster_workbook_sessions
   where workbook_id = v_workbook.id;
  update public.staff_roster_workbooks
     set updated_at = now()
   where id = v_workbook.id;

  return v_total;
end;
$$;

revoke all on function public.commit_staff_roster_import_ids(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.commit_staff_roster_import_ids(uuid, jsonb) to service_role;
