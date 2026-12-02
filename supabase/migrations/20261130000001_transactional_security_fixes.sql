-- Transactional fixes for sensitive multi-step operations.
-- Every function is server-only. The caller must authenticate/authorize first; the
-- functions also repeat critical authorization checks because they run with definer rights.

-- Supabase Auth deletion is an external HTTP operation, so its lifetime cannot be covered
-- by a PostgreSQL transaction. This private lease prevents another admin mutation from
-- reactivating/changing the target while Auth deletion is in progress. A two-minute lease
-- permits recovery if the server process dies between the prepare and restore steps.
create table public.profile_deletion_guards (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  guard_token uuid not null default gen_random_uuid(),
  requested_by uuid not null,
  previous_status text not null check (previous_status in ('active', 'suspended')),
  previous_role text not null check (previous_role in ('student', 'lecturer', 'admin')),
  created_at timestamptz not null default now()
);
alter table public.profile_deletion_guards enable row level security;
revoke all on public.profile_deletion_guards from public, anon, authenticated;
grant all on public.profile_deletion_guards to service_role;

-- One-time WebAuthn registration challenge consumption. DELETE ... RETURNING is atomic,
-- so two concurrent verify requests cannot both obtain the same challenge.
create or replace function public.consume_webauthn_registration_challenge(p_user_id uuid)
returns table(challenge text, expires_at timestamptz)
language sql security definer set search_path = '' as $$
  delete from public.webauthn_registration_challenges c
   where c.user_id = p_user_id
   returning c.challenge, c.expires_at;
$$;

-- Record a terminal failed attempt and its review/security flag as one transaction.
create or replace function public.record_attendance_failure_with_flag(
  p_attempt_id uuid, p_student_id uuid, p_max integer,
  p_flag_type text, p_severity text, p_details jsonb
) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_session_id uuid;
  v_count integer;
begin
  if p_max is null or p_max < 1 or p_flag_type is null
     or char_length(p_flag_type) not between 1 and 80
     or p_severity is null or p_severity not in ('low', 'medium', 'high') then
    raise exception 'invalid attendance failure flag' using errcode = 'check_violation';
  end if;
  update public.attendance_attempts
     set failure_count = failure_count + 1,
         consumed_at = case when failure_count + 1 >= p_max then coalesce(consumed_at, now()) else consumed_at end
   where id = p_attempt_id and student_id = p_student_id and consumed_at is null
   returning session_id, failure_count into v_session_id, v_count;
  if not found then
    raise exception 'active attendance attempt not found' using errcode = 'no_data_found';
  end if;
  -- Serialize flag creation with manual attendance decisions for this session.
  -- Both paths lock the session before manipulating its attendance flags.
  perform s.id from public.sessions s where s.id = v_session_id for update;
  if not found then
    raise exception 'attendance session not found' using errcode = 'no_data_found';
  end if;
  insert into public.attendance_flags(session_id, student_id, attempt_id, flag_type, severity, details)
  values (v_session_id, p_student_id, p_attempt_id, p_flag_type, p_severity, coalesce(p_details, '{}'::jsonb));
  return v_count;
end $$;

-- Keep the original RPC signature for existing callers and the concurrency harness,
-- but create the review flag atomically whenever the committed record has status=review.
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

-- Resolve the flag and its associated review attendance record atomically. The audit
-- row is part of the same transaction, so reviewers never see a half-applied decision.
create or replace function public.resolve_attendance_flag(
  p_flag_id uuid, p_actor_id uuid, p_decision text, p_note text
) returns table(outcome text, session_id uuid, record_id uuid, record_status text)
language plpgsql security definer set search_path = '' as $$
declare
  v_flag public.attendance_flags%rowtype;
  v_session public.sessions%rowtype;
  v_actor public.profiles%rowtype;
  v_record public.attendance_records%rowtype;
  v_next_status text;
  v_flag_status text;
begin
  if p_decision is null or p_decision not in ('approve', 'dismiss', 'reject') then
    raise exception 'invalid decision' using errcode = 'check_violation';
  end if;
  select * into v_flag from public.attendance_flags f where f.id = p_flag_id for update;
  if not found then
    return query select 'not_found'::text, null::uuid, null::uuid, null::text; return;
  end if;
  if v_flag.status <> 'open' then
    return query select 'already_resolved'::text, v_flag.session_id, null::uuid, null::text; return;
  end if;

  select * into v_actor from public.profiles p where p.id = p_actor_id and p.account_status = 'active' for share;
  if not found then
    return query select 'forbidden'::text, v_flag.session_id, null::uuid, null::text; return;
  end if;
  select * into v_session from public.sessions s where s.id = v_flag.session_id;
  if not found then
    return query select 'not_found'::text, null::uuid, null::uuid, null::text; return;
  end if;
  if not (v_actor.role = 'admin' or (v_actor.role = 'lecturer' and v_session.started_by = p_actor_id)) then
    return query select 'forbidden'::text, v_flag.session_id, null::uuid, null::text; return;
  end if;

  v_flag_status := case p_decision when 'approve' then 'approved' when 'reject' then 'rejected' else 'dismissed' end;
  if p_decision <> 'dismiss' then
    select * into v_record
      from public.attendance_records r
     where r.session_id = v_flag.session_id and r.student_id = v_flag.student_id
     for update;
    if found and v_record.status = 'review' then
      v_next_status := case
        when p_decision = 'reject' then 'rejected'
        when v_record.checked_in_at > v_session.started_at + make_interval(mins => v_session.late_threshold_minutes) then 'late'
        else 'present'
      end;
      update public.attendance_records set status = v_next_status where id = v_record.id;
    else
      v_next_status := null;
    end if;
  end if;

  update public.attendance_flags
     set status = v_flag_status, resolved_by = p_actor_id, resolved_at = now(), resolution_note = p_note
   where id = p_flag_id;

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, 'flag.resolved', 'attendance_flag', p_flag_id::text,
    jsonb_build_object('decision', p_decision, 'flag_type', v_flag.flag_type, 'student_id', v_flag.student_id));

  return query select 'resolved'::text, v_flag.session_id, v_record.id, v_next_status;
end $$;

-- Pause/resume and its audit row are one transaction. Row locking prevents a race
-- with session closure; a closed session can never be reopened through this RPC.
create or replace function public.set_session_paused(p_session_id uuid, p_actor_id uuid, p_paused boolean)
returns table(outcome text, new_status text)
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.sessions%rowtype;
  v_actor public.profiles%rowtype;
  v_status text;
begin
  if p_paused is null then raise exception 'paused must be specified' using errcode = 'check_violation'; end if;
  select * into v_session from public.sessions s where s.id = p_session_id for update;
  if not found then return query select 'not_found'::text, null::text; return; end if;
  select * into v_actor from public.profiles p where p.id = p_actor_id and p.account_status = 'active' for share;
  if not found or not (v_actor.role = 'admin' or (v_actor.role = 'lecturer' and v_session.started_by = p_actor_id)) then
    return query select 'forbidden'::text, null::text; return;
  end if;
  if v_session.status = 'closed' then return query select 'closed'::text, 'closed'::text; return; end if;

  v_status := case when p_paused then 'paused' else 'active' end;
  update public.sessions set status = v_status where id = p_session_id;
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, case when p_paused then 'session.paused' else 'session.resumed' end, 'session', p_session_id::text, '{}'::jsonb);
  return query select 'updated'::text, v_status;
end $$;

-- Account recovery updates both credential and installation revocations atomically.
create or replace function public.apply_account_recovery(
  p_actor_id uuid, p_user_id uuid, p_revoke_passkeys boolean, p_revoke_devices boolean, p_reason text
) returns table(passkeys_revoked integer, devices_revoked integer)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.profiles%rowtype;
  v_user public.profiles%rowtype;
  v_passkeys integer := 0;
  v_devices integer := 0;
begin
  if not coalesce(p_revoke_passkeys, false) and not coalesce(p_revoke_devices, false) then
    raise exception 'at least one recovery action is required' using errcode = 'check_violation';
  end if;
  select * into v_actor from public.profiles p where p.id = p_actor_id and p.role = 'admin' and p.account_status = 'active' for share;
  if not found then raise exception 'administrator authorization required' using errcode = 'insufficient_privilege'; end if;
  -- Serialize recovery with device-installation claims for this student.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('attendance-device:' || p_user_id::text, 0)
  );
  select * into v_user from public.profiles p where p.id = p_user_id for update;
  if not found or v_user.role <> 'student' then raise exception 'student not found' using errcode = 'no_data_found'; end if;

  if p_revoke_passkeys then
    delete from public.webauthn_registration_challenges where user_id = p_user_id;
    update public.webauthn_credentials set revoked_at = now()
     where user_id = p_user_id and revoked_at is null;
    get diagnostics v_passkeys = row_count;
  end if;
  if p_revoke_devices then
    update public.device_installations set revoked_at = now()
     where user_id = p_user_id and revoked_at is null;
    get diagnostics v_devices = row_count;
  end if;

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, 'account.recovery', 'user', p_user_id::text,
    jsonb_build_object('reason', p_reason, 'passkeys_revoked', v_passkeys, 'devices_revoked', v_devices));
  return query select v_passkeys, v_devices;
end $$;

-- Serialize administrator role/status changes and prevent removing the last ACTIVE admin.
create or replace function public.guarded_update_profile_admin(
  p_actor_id uuid, p_user_id uuid, p_new_role text, p_new_status text
) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.profiles%rowtype;
  v_target public.profiles%rowtype;
  v_role text;
  v_status text;
  v_active_admins integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(140001, 1);
  select * into v_actor from public.profiles p where p.id = p_actor_id and p.role = 'admin' and p.account_status = 'active' for share;
  if not found then return 'forbidden'; end if;
  if p_actor_id = p_user_id then return 'self_change'; end if;
  if p_new_role is not null and p_new_role not in ('student', 'lecturer', 'admin') then return 'invalid_change'; end if;
  if p_new_status is not null and p_new_status not in ('active', 'suspended') then return 'invalid_change'; end if;
  select * into v_target from public.profiles p where p.id = p_user_id for update;
  if not found then return 'not_found'; end if;
  if exists (select 1 from public.profile_deletion_guards g where g.user_id = p_user_id) then
    return 'deletion_in_progress';
  end if;

  v_role := coalesce(p_new_role, v_target.role);
  v_status := coalesce(p_new_status, v_target.account_status);
  if v_target.role = 'admin' and v_target.account_status = 'active'
     and not (v_role = 'admin' and v_status = 'active') then
    select count(*) into v_active_admins from public.profiles p where p.role = 'admin' and p.account_status = 'active';
    if v_active_admins <= 1 then return 'last_admin'; end if;
  end if;

  update public.profiles set role = v_role, account_status = v_status where id = p_user_id;
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, 'user.updated', 'user', p_user_id::text,
    jsonb_build_object('role', v_role, 'account_status', v_status));
  return 'updated';
end $$;

-- Deletion is performed by Supabase Auth (outside PostgreSQL's transaction). Reserve the
-- profile with a short lease and token. Other admin mutations cannot touch it while the
-- request is active; an expired lease can be safely claimed after a crashed request.
create or replace function public.prepare_profile_for_deletion(p_actor_id uuid, p_user_id uuid)
returns table(outcome text, previous_status text, previous_role text, guard_token uuid)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.profiles%rowtype;
  v_target public.profiles%rowtype;
  v_guard public.profile_deletion_guards%rowtype;
  v_active_admins integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(140001, 1);
  select * into v_actor from public.profiles p where p.id = p_actor_id and p.role = 'admin' and p.account_status = 'active' for share;
  if not found then return query select 'forbidden'::text, null::text, null::text, null::uuid; return; end if;
  if p_actor_id = p_user_id then return query select 'self_change'::text, null::text, null::text, null::uuid; return; end if;
  select * into v_target from public.profiles p where p.id = p_user_id for update;
  if not found then return query select 'not_found'::text, null::text, null::text, null::uuid; return; end if;

  select * into v_guard from public.profile_deletion_guards g where g.user_id = p_user_id for update;
  if found then
    if v_guard.created_at > now() - interval '2 minutes' then
      return query select 'deletion_in_progress'::text, null::text, null::text, null::uuid; return;
    end if;
    -- A prior process likely died mid-request. Reclaim the lease, preserving the
    -- original role/status so a failed retry can still restore the correct profile.
    update public.profile_deletion_guards
       set guard_token = gen_random_uuid(), requested_by = p_actor_id, created_at = now()
     where user_id = p_user_id
     returning * into v_guard;
    update public.profiles set account_status = 'suspended' where id = p_user_id;
    insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
    values (p_actor_id, 'user.delete.retried', 'user', p_user_id::text,
      jsonb_build_object('role', v_guard.previous_role, 'previous_status', v_guard.previous_status));
    return query select 'prepared'::text, v_guard.previous_status, v_guard.previous_role, v_guard.guard_token;
    return;
  end if;

  if v_target.role = 'admin' and v_target.account_status = 'active' then
    select count(*) into v_active_admins from public.profiles p where p.role = 'admin' and p.account_status = 'active';
    if v_active_admins <= 1 then return query select 'last_admin'::text, v_target.account_status, v_target.role, null::uuid; return; end if;
  end if;

  insert into public.profile_deletion_guards(user_id, requested_by, previous_status, previous_role)
  values (p_user_id, p_actor_id, v_target.account_status, v_target.role)
  returning * into v_guard;
  update public.profiles set account_status = 'suspended' where id = p_user_id;
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, 'user.delete.prepared', 'user', p_user_id::text,
    jsonb_build_object('role', v_target.role, 'previous_status', v_target.account_status));
  return query select 'prepared'::text, v_guard.previous_status, v_guard.previous_role, v_guard.guard_token;
end $$;

-- Restore only the exact deletion lease held by this request. A stale request must not
-- undo a later administrator's retry or overwrite another concurrent account change.
create or replace function public.restore_profile_after_failed_deletion(
  p_actor_id uuid, p_user_id uuid, p_guard_token uuid
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_guard public.profile_deletion_guards%rowtype;
  v_audit_actor uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(140001, 1);
  select * into v_guard from public.profile_deletion_guards g
   where g.user_id = p_user_id and g.guard_token = p_guard_token for update;
  if not found then return false; end if;

  select p.id into v_audit_actor from public.profiles p where p.id = p_actor_id;
  update public.profiles set account_status = v_guard.previous_status where id = p_user_id;
  delete from public.profile_deletion_guards where user_id = p_user_id and guard_token = p_guard_token;
  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (v_audit_actor, 'user.delete.restored', 'user', p_user_id::text,
    jsonb_build_object('account_status', v_guard.previous_status));
  return true;
end $$;

-- Manual attendance correction and its outcome audit must commit together. The
-- function rechecks staff ownership and student eligibility after the API preflight.
create or replace function public.manual_attendance_override(
  p_session_id uuid, p_student_id uuid, p_actor_id uuid, p_status text, p_reason text
) returns table(outcome text, record_id uuid, record_status text, checked_in_at timestamptz, previous_status text, previous_source text)
language plpgsql security definer set search_path = '' as $$
declare
  v_session public.sessions%rowtype;
  v_actor public.profiles%rowtype;
  v_student public.profiles%rowtype;
  v_previous public.attendance_records%rowtype;
  v_record public.attendance_records%rowtype;
  v_flags_resolved integer := 0;
begin
  if p_status is null or p_status not in ('present', 'late') or p_reason is null
     or char_length(btrim(p_reason)) < 5 or char_length(p_reason) > 300 then
    raise exception 'invalid manual attendance data' using errcode = 'check_violation';
  end if;

  select * into v_session from public.sessions s where s.id = p_session_id for update;
  if not found then return query select 'not_found'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return; end if;
  select * into v_actor from public.profiles p
   where p.id = p_actor_id and p.account_status = 'active' for share;
  if not found or not (v_actor.role = 'admin' or (v_actor.role = 'lecturer' and v_session.started_by = p_actor_id)) then
    return query select 'forbidden'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return;
  end if;
  select * into v_student from public.profiles p where p.id = p_student_id and p.role = 'student';
  if not found then return query select 'student_not_found'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return; end if;
  if not exists (
    select 1 from public.enrollments e
    join public.session_groups sg on sg.group_id = e.group_id and sg.session_id = v_session.id
    where e.subject_id = v_session.subject_id and e.student_id = p_student_id
  ) then
    return query select 'not_enrolled'::text, null::uuid, null::text, null::timestamptz, null::text, null::text; return;
  end if;

  -- Lock flags before the attendance row. resolve_attendance_flag locks a flag
  -- before its attendance row, so this order avoids a manual-vs-review deadlock.
  perform f.id from public.attendance_flags f
   where f.session_id = p_session_id and f.student_id = p_student_id and f.status = 'open'
   order by f.id for update;

  select * into v_previous from public.attendance_records r
   where r.session_id = p_session_id and r.student_id = p_student_id for update;

  insert into public.attendance_records(
    session_id, student_id, status, source, attempt_id, credential_id, device_installation_id,
    latitude, longitude, distance_meters, gps_accuracy_meters, geo_result, manual_reason, recorded_by
  ) values (
    p_session_id, p_student_id, p_status, 'manual', null, null, null, null, null, null, null, null, p_reason, p_actor_id
  )
  on conflict (session_id, student_id) do update set
    status = excluded.status, source = 'manual', attempt_id = null, credential_id = null,
    device_installation_id = null, latitude = null, longitude = null, distance_meters = null,
    gps_accuracy_meters = null, geo_result = null, manual_reason = excluded.manual_reason, recorded_by = excluded.recorded_by
  returning * into v_record;

  -- A manual decision is the staff member's final, attributed resolution for this
  -- student/session. Close any still-open flags so the queue cannot contradict it.
  update public.attendance_flags
     set status = 'dismissed', resolved_by = p_actor_id, resolved_at = now(),
         resolution_note = left('Resolved by manual attendance decision: ' || p_reason, 300)
   where session_id = p_session_id and student_id = p_student_id and status = 'open';
  get diagnostics v_flags_resolved = row_count;

  insert into public.audit_logs(actor_id, action, entity_type, entity_id, metadata)
  values (p_actor_id, case when v_previous.id is null then 'attendance.manual_override' else 'attendance.manual_correction' end,
    'attendance_record', v_record.id::text,
    jsonb_build_object('session_id', p_session_id, 'student_id', p_student_id, 'status', p_status,
      'previous_status', v_previous.status, 'previous_source', v_previous.source,
      'open_flags_resolved', v_flags_resolved));

  return query select 'updated'::text, v_record.id, v_record.status, v_record.checked_in_at, v_previous.status, v_previous.source;
end $$;

-- Revoke the default PUBLIC execute privilege, then grant only to the server role.
revoke all on function public.consume_webauthn_registration_challenge(uuid) from public, anon, authenticated;
revoke all on function public.record_attendance_failure_with_flag(uuid, uuid, integer, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) from public, anon, authenticated;
revoke all on function public.resolve_attendance_flag(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.set_session_paused(uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.apply_account_recovery(uuid, uuid, boolean, boolean, text) from public, anon, authenticated;
revoke all on function public.guarded_update_profile_admin(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.prepare_profile_for_deletion(uuid, uuid) from public, anon, authenticated;
revoke all on function public.restore_profile_after_failed_deletion(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.manual_attendance_override(uuid, uuid, uuid, text, text) from public, anon, authenticated;

grant execute on function public.consume_webauthn_registration_challenge(uuid) to service_role;
grant execute on function public.record_attendance_failure_with_flag(uuid, uuid, integer, text, text, jsonb) to service_role;
grant execute on function public.commit_qr_attendance(uuid, uuid, uuid, uuid, text, double precision, double precision, real, real, text) to service_role;
grant execute on function public.resolve_attendance_flag(uuid, uuid, text, text) to service_role;
grant execute on function public.set_session_paused(uuid, uuid, boolean) to service_role;
grant execute on function public.apply_account_recovery(uuid, uuid, boolean, boolean, text) to service_role;
grant execute on function public.guarded_update_profile_admin(uuid, uuid, text, text) to service_role;
grant execute on function public.prepare_profile_for_deletion(uuid, uuid) to service_role;
grant execute on function public.restore_profile_after_failed_deletion(uuid, uuid, uuid) to service_role;
grant execute on function public.manual_attendance_override(uuid, uuid, uuid, text, text) to service_role;
