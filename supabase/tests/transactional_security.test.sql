\set ON_ERROR_STOP on
\set QUIET on

create function pg_temp.assert_tx(cond boolean, msg text) returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then raise exception 'TRANSACTIONAL SECURITY ASSERTION FAILED: %', msg; end if;
  raise notice 'ok - %', msg;
end $$;

begin;

-- Active-admin changes are serialized; deletion suspends its target before the external Auth call.
insert into auth.users(id, email) values ('00000000-0000-0000-0000-0000000000a2', 'admin2@u.edu');
insert into public.profiles(id, university_id, full_name, role)
values ('00000000-0000-0000-0000-0000000000a2', 'A02', 'Admin Two', 'admin');

do $$
declare prepared record;
begin
  select * into prepared from public.prepare_profile_for_deletion(
    '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a2'
  );
  perform pg_temp.assert_tx(prepared.outcome = 'prepared' and prepared.previous_status = 'active' and prepared.guard_token is not null,
    'deletion temporarily suspends the target administrator and returns a lease token');
  perform pg_temp.assert_tx(
    public.guarded_update_profile_admin(
      '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a2', 'admin', 'active'
    ) = 'deletion_in_progress',
    'an administrator cannot reactivate or change a profile while its deletion lease is active'
  );
  perform pg_temp.assert_tx(
    (select outcome from public.prepare_profile_for_deletion(
      '00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-0000000000a1'
    )) = 'forbidden',
    'a concurrently suspended administrator cannot delete the remaining administrator');
  perform pg_temp.assert_tx(
    public.restore_profile_after_failed_deletion(
      '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a2', prepared.guard_token
    ),
    'failed external deletion restores the original account status');
end $$;

select pg_temp.assert_tx(
  public.guarded_update_profile_admin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a2', 'student', null) = 'updated',
  'one administrator can demote another while remaining an active administrator'
);
select pg_temp.assert_tx(
  public.guarded_update_profile_admin('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a1', null, 'suspended') = 'self_change',
  'the database also blocks self-suspension by an administrator'
);

-- Review attendance and its flag are created together by the QR commit function.
do $$
declare
  v_session uuid := '00000000-0000-0000-0000-0000000005e3';
  v_attempt uuid;
  v_commit record;
  v_flag uuid;
  v_resolution record;
begin
  insert into public.sessions(id, subject_id, group_id, hall_id, started_by, started_at, qr_secret_enc, late_threshold_minutes)
  values (v_session, '00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-00000000f001',
    '00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-0000000000b1', now() - interval '30 minutes', 'test-secret', 15);
  insert into public.session_groups(session_id, group_id)
  values (v_session, '00000000-0000-0000-0000-00000000f001');
  insert into public.attendance_attempts(session_id, student_id, challenge, qr_bucket, expires_at)
  values (v_session, '00000000-0000-0000-0000-0000000000c1', md5(random()::text), 1, now() + interval '45 seconds')
  returning id into v_attempt;

  select * into v_commit from public.commit_qr_attendance(
    v_attempt, '00000000-0000-0000-0000-0000000000c1', null, null,
    'review', 29.85, 31.33, 100, 250, 'uncertain'
  );
  perform pg_temp.assert_tx(v_commit.outcome = 'committed' and v_commit.status = 'review',
    'uncertain QR attendance is committed as review');
  select id into v_flag from public.attendance_flags where attempt_id = v_attempt and flag_type = 'geo_uncertain';
  perform pg_temp.assert_tx(v_flag is not null, 'the matching review flag is created in the same transaction');

  select * into v_resolution from public.resolve_attendance_flag(
    v_flag, '00000000-0000-0000-0000-0000000000b1', 'approve', 'Checked with the student in person'
  );
  perform pg_temp.assert_tx(v_resolution.outcome = 'resolved' and v_resolution.record_status = 'late',
    'approving a review flag updates the record and computes lateness');
  perform pg_temp.assert_tx(
    (select status from public.attendance_flags where id = v_flag) = 'approved'
    and (select status from public.attendance_records where id = v_commit.record_id) = 'late',
    'review record and flag reflect the same committed decision');
  perform pg_temp.assert_tx(
    (select outcome from public.resolve_attendance_flag(
      v_flag, '00000000-0000-0000-0000-0000000000b1', 'approve', null
    )) = 'already_resolved',
    'a review flag cannot be resolved twice'
  );

  insert into public.attendance_flags(session_id, student_id, flag_type, severity, details)
  values (v_session, '00000000-0000-0000-0000-0000000000c1', 'outside_geofence', 'high', '{}'::jsonb);
  perform pg_temp.assert_tx(
    (select outcome from public.manual_attendance_override(
      v_session, '00000000-0000-0000-0000-0000000000c1',
      '00000000-0000-0000-0000-0000000000b1', 'present', 'Manual test correction'
    )) = 'updated',
    'the session owner can make a manual attendance correction'
  );
  perform pg_temp.assert_tx(
    (select source = 'manual' and status = 'present' and attempt_id is null and latitude is null
       from public.attendance_records where session_id = v_session and student_id = '00000000-0000-0000-0000-0000000000c1'),
    'manual correction clears stale QR and GPS provenance'
  );
  perform pg_temp.assert_tx(
    not exists (select 1 from public.attendance_flags where session_id = v_session and student_id = '00000000-0000-0000-0000-0000000000c1' and status = 'open')
    and exists (select 1 from public.attendance_flags where session_id = v_session and student_id = '00000000-0000-0000-0000-0000000000c1' and status = 'dismissed' and resolved_by = '00000000-0000-0000-0000-0000000000b1'),
    'manual correction closes any open flags for that attendance decision'
  );

  v_attempt := gen_random_uuid();
  insert into public.attendance_attempts(id, session_id, student_id, challenge, qr_bucket, expires_at)
  values (v_attempt, v_session, '00000000-0000-0000-0000-0000000000c1', md5(random()::text), 2, now() + interval '45 seconds');
  perform pg_temp.assert_tx(
    public.record_attendance_failure_with_flag(v_attempt, '00000000-0000-0000-0000-0000000000c1', 1, 'outside_geofence', 'high', '{"distance_m":500}'::jsonb) = 1
    and (select consumed_at is not null from public.attendance_attempts where id = v_attempt)
    and exists (select 1 from public.attendance_flags where attempt_id = v_attempt and flag_type = 'outside_geofence'),
    'terminal attendance failure and its security flag are recorded atomically'
  );

  perform pg_temp.assert_tx(
    (select new_status from public.set_session_paused(v_session, '00000000-0000-0000-0000-0000000000b1', true)) = 'paused',
    'the session owner can pause their session');
  perform pg_temp.assert_tx(
    (select outcome from public.set_session_paused(v_session, '00000000-0000-0000-0000-0000000000b2', false)) = 'forbidden',
    'another lecturer cannot pause or resume this session');
  perform pg_temp.assert_tx(
    (select new_status from public.set_session_paused(v_session, '00000000-0000-0000-0000-0000000000b1', false)) = 'active',
    'the session owner can resume their session');
  update public.sessions set status = 'closed', ended_at = now() where id = v_session;
  perform pg_temp.assert_tx(
    (select outcome from public.set_session_paused(v_session, '00000000-0000-0000-0000-0000000000b1', false)) = 'closed',
    'a closed session cannot be reopened through pause/resume');
end $$;

-- A device already used in the same session is flagged in the same transaction that detects the duplicate.
do $$
declare
  v_session uuid := '00000000-0000-0000-0000-0000000005e4';
  v_attempt uuid;
  v_result record;
begin
  insert into public.sessions(id, subject_id, group_id, hall_id, started_by, started_at, qr_secret_enc)
  values (v_session, '00000000-0000-0000-0000-00000000e001', '00000000-0000-0000-0000-00000000f001',
    '00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-0000000000b1', now(), 'test-secret');
  insert into public.session_groups(session_id, group_id)
  values (v_session, '00000000-0000-0000-0000-00000000f001');

  insert into public.attendance_attempts(session_id, student_id, challenge, qr_bucket, expires_at)
  values (v_session, '00000000-0000-0000-0000-0000000000c1', md5(random()::text), 1, now() + interval '45 seconds')
  returning id into v_attempt;
  select * into v_result from public.commit_qr_attendance(
    v_attempt, '00000000-0000-0000-0000-0000000000c1', null, '00000000-0000-0000-0000-00000000aa01',
    'present', null, null, null, null, 'ok'
  );
  perform pg_temp.assert_tx(v_result.outcome = 'committed', 'first student can use the installation in a new session');

  insert into public.attendance_attempts(session_id, student_id, challenge, qr_bucket, expires_at)
  values (v_session, '00000000-0000-0000-0000-0000000000c2', md5(random()::text), 1, now() + interval '45 seconds')
  returning id into v_attempt;
  select * into v_result from public.commit_qr_attendance(
    v_attempt, '00000000-0000-0000-0000-0000000000c2', null, '00000000-0000-0000-0000-00000000aa01',
    'present', null, null, null, null, 'ok'
  );
  perform pg_temp.assert_tx(
    v_result.outcome = 'duplicate_installation'
    and exists (select 1 from public.attendance_flags where attempt_id = v_attempt and flag_type = 'duplicate_installation'),
    'duplicate installation is rejected and flagged atomically'
  );
end $$;

-- Registration challenges are atomically consumed once and recovery revokes passkeys/devices together.
do $$
declare
  v_challenge record;
  v_recovery record;
  v_credential uuid;
begin
  insert into public.webauthn_registration_challenges(user_id, challenge, expires_at)
  values ('00000000-0000-0000-0000-0000000000c1', 'one-use-challenge', now() + interval '5 minutes');
  select * into v_challenge from public.consume_webauthn_registration_challenge('00000000-0000-0000-0000-0000000000c1');
  perform pg_temp.assert_tx(v_challenge.challenge = 'one-use-challenge', 'registration challenge is returned to its owner');
  perform pg_temp.assert_tx(
    (select count(*) from public.consume_webauthn_registration_challenge('00000000-0000-0000-0000-0000000000c1')) = 0,
    'a consumed registration challenge cannot be used a second time');

  insert into public.webauthn_credentials(user_id, credential_id, public_key)
  values ('00000000-0000-0000-0000-0000000000c1', 'transactional-test-credential', decode('01', 'hex'))
  returning id into v_credential;
  insert into public.webauthn_registration_challenges(user_id, challenge, expires_at)
  values ('00000000-0000-0000-0000-0000000000c1', 'recovery-challenge', now() + interval '5 minutes');
  select * into v_recovery from public.apply_account_recovery(
    '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', true, true, 'Lost phone test'
  );
  perform pg_temp.assert_tx(v_recovery.passkeys_revoked = 1 and v_recovery.devices_revoked >= 1,
    'recovery revokes existing passkeys and active device installations');
  perform pg_temp.assert_tx(
    (select revoked_at is not null from public.webauthn_credentials where id = v_credential)
    and not exists (select 1 from public.webauthn_registration_challenges where user_id = '00000000-0000-0000-0000-0000000000c1'),
    'recovery invalidates outstanding passkey registration challenges');
end $$;

rollback;
\echo TRANSACTIONAL SECURITY TESTS PASSED
