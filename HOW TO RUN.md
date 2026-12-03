## Run locally

1. Install Node.js 22.x, Docker Desktop, and the Supabase CLI.
2. Install dependencies from the lockfile:

   ```bash
   npm ci
   ```

3. If `supabase/config.toml` does not exist, initialize the CLI configuration once:

   ```bash
   npx supabase init
   ```

   Keep the existing `supabase/migrations` and `supabase/tests` directories; do not overwrite or rename migration files.
4. Start the local Supabase stack:

   ```bash
   npx supabase start
   ```

   In `supabase/config.toml`, set `[auth] enable_signup = false` for the local Auth instance.
5. Apply migrations to the **local disposable database**:

   ```bash
   npx supabase db reset
   ```

   This recreates the local database from all migration files. It deletes local database data. **Never run this command against the hosted production project.**
6. Copy `.env.example` to `.env.local`, then use the local URL and keys printed by `npx supabase status`. Generate local-only secrets for `QR_MASTER_KEY` and, if used for a new local installation, `INSTALLATION_HASH_KEY`.
7. Start Next.js:

   ```bash
   npm run dev
   ```
8. Open `http://localhost:3000`.

`localhost` is treated as a secure context by modern browsers for local development. Real Android/iOS testing should use HTTPS staging or a secure tunnel with matching WebAuthn variables.

### Demo data

`scripts/seed.ts` creates demo accounts using known sample credentials and academic data. Run it **only** against a disposable local or isolated staging Supabase project:

```bash
node --env-file=.env.local scripts/seed.ts
```

Verify the target Supabase URL before running it. Never run the seeder against the university production database. Remove demo accounts and rotate demo credentials before a pilot.

## Environment variables

Copy `.env.example` for a hosted environment or `.env.local.example` if the repository contains one for local development. Do not commit `.env.local` or any real secret.

| Variable | Required for Vercel build | Description |
|---|---:|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Supabase project URL. Must be the hosted URL on Vercel, not `localhost`. |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Yes | Browser-safe Supabase publishable key. |
| `SUPABASE_SECRET_KEY` | Yes | Server-only Supabase secret key; bypasses RLS. Never expose to client code or commit it. |
| `NEXT_PUBLIC_APP_URL` | Yes | Canonical application URL, including `https://`. |
| `WEBAUTHN_RP_ID` | Yes | WebAuthn relying-party ID, normally the canonical hostname without scheme or path. |
| `WEBAUTHN_ORIGIN` | Yes | Exact application origin, including `https://` in production. |
| `WEBAUTHN_RP_NAME` | No | Display name shown by passkey providers; normally `University Attendance`. |
| `QR_MASTER_KEY` | Yes | 32-byte key used to encrypt session QR secrets. Accepts Base64 or 64-character hex. |
| `INSTALLATION_HASH_KEY` | No, recommended for a new deployment | Separate 32-byte key for browser-installation hashes. If it was already configured, keep its exact value. If it was not configured in the existing deployment, leave it unset for backwards compatibility; the app falls back to `QR_MASTER_KEY`. |
| `CRON_SECRET` | Yes | Random bearer secret protecting `/api/cron/maintenance`; at least 16 characters. |
| `ATTENDANCE_TIMEZONE` | No | Display/business timezone; defaults to `Africa/Cairo`. |
| `GPS_RETENTION_DAYS` | No | Raw GPS retention period in days; defaults to `30`. |
| `CSP_MODE` | No | Content-Security-Policy is enforced by default. Use `report-only` only temporarily while debugging CSP violations. |

Generate keys with Node.js (PowerShell-compatible):

```powershell
# 32 random bytes, Base64-encoded (QR_MASTER_KEY)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# A separate 32-byte key for a NEW deployment only
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# Random cron bearer secret
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**For an existing production deployment, preserve secret values.** Do not generate a new `QR_MASTER_KEY`, change the effective installation hash key, or change `WEBAUTHN_RP_ID` / `WEBAUTHN_ORIGIN` during an ordinary code update. Such changes can invalidate encrypted QR secrets, existing device bindings, or registered passkeys.

On Vercel, mark `SUPABASE_SECRET_KEY`, `QR_MASTER_KEY`, `INSTALLATION_HASH_KEY` (if set), and `CRON_SECRET` as sensitive. Only `NEXT_PUBLIC_*` variables are intended for browser use.

## Create the first administrator

This is for a **new installation only**. For an existing deployment, keep using its existing administrator account; do not create a duplicate administrator unnecessarily.

1. In the hosted Supabase dashboard, open **Authentication → Users → Add user**.
2. Create the administrator's email/password and confirm the email.
3. Copy the new Auth user's UUID.
4. In the SQL Editor for the same Supabase project, run:

   ```sql
   insert into public.profiles (id, university_id, full_name, role)
   select id, 'ADMIN-001', 'University Administrator', 'admin'
   from auth.users
   where email = 'admin@example.edu';
   ```

The UUID in `profiles.id` must exactly match the Auth user UUID. The profile's `account_status` defaults to `active`. Keep at least one active administrator account. Administrators create lecturer and student accounts through **Admin → People**; public sign-ups should be disabled in Supabase Auth.

### Apply migrations to the existing production Supabase project

1. Take a Supabase backup/export and confirm the project reference. Keep the current production project; do not create a new one just for this update.
2. From the project root, authenticate and link the existing project:

   ```powershell
   npx supabase login
   npx supabase link --project-ref YOUR_EXISTING_PROJECT_REF
   ```

3. Check local/remote migration history:

   ```powershell
   npx supabase migration list
   ```

   Compare the **remote** column with the migration files in this repository. The remote database may already have some of the newer migrations from earlier deployments. Only migrations that are pending should be applied.
4. Preview the migration plan if supported by the installed Supabase CLI:

   ```powershell
   npx supabase db push --dry-run --remote
   ```

5. After reviewing the exact target project and pending migration list, apply pending migrations:

   ```powershell
   npx supabase db push --remote
   ```

6. Check the migration list again and confirm the intended versions are recorded as applied.

**Important migration safety rules**

- Do not run `npx supabase db reset` against production. It recreates the local database and can destroy data if pointed at a hosted environment.
- Do not manually rerun a migration that is already recorded as applied.
- If SQL was run manually in the dashboard but the migration is missing from Supabase migration history, stop and reconcile the migration history with the actual schema before pushing. Do not blindly mark or rerun migrations.
- The security-hardening migration uses `NOT VALID` constraints for legacy-data compatibility. Review and clean legacy rows, then validate constraints using the statements/comments in that migration before relying on them as fully validated historical-data guarantees.
- If a newly created table exists but the Supabase REST API reports `PGRST205`, reload the PostgREST schema cache from the SQL Editor:

  ```sql
  NOTIFY pgrst, 'reload schema';
  ```

## Deploy or update the existing Vercel deployment

These instructions are for the **existing** production app. Keep the current Supabase project, Vercel project, GitHub repository, production domain, and environment-variable values. Do not create new production projects for a normal update.

### 1. Back up and prepare the repository

1. Export/back up the production Supabase database and confirm that a restore path exists.
2. Keep a copy of the currently deployed source and current Vercel environment variables.
3. Extract/copy the updated source into the existing Git repository, preserving its `.git` directory and existing project configuration.
4. Review `git status` and inspect the changes. Do not commit `.env.local`, service-role keys, QR keys, or other secrets.

### 2. Check the application locally

Use Node.js 22.x, then run:

```powershell
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

Run the database and browser suites on a disposable local/test stack before a high-risk production update (see [Testing](#testing)). These tests must not use the production database.

### 3. Confirm Vercel environment variables

In Vercel, open **Project → Settings → Environment Variables**. Confirm that the existing production values are still present:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
- `SUPABASE_SECRET_KEY`
- `NEXT_PUBLIC_APP_URL`
- `WEBAUTHN_RP_ID`
- `WEBAUTHN_ORIGIN`
- `QR_MASTER_KEY`
- `CRON_SECRET`

Keep `WEBAUTHN_RP_NAME`, `ATTENDANCE_TIMEZONE`, `GPS_RETENTION_DAYS`, `CSP_MODE`, and `INSTALLATION_HASH_KEY` as currently configured. In particular, do not add a new random `INSTALLATION_HASH_KEY` to an existing deployment if it was previously unset; preserve the existing fallback to `QR_MASTER_KEY`.

`vercel.json` sets the deployment region to `fra1` and schedules `/api/cron/maintenance` daily at `01:00 UTC`. Ensure `CRON_SECRET` remains configured so Vercel Cron can authenticate. The maintenance route purges expired raw GPS/rate-limit data and retries queued private workbook storage deletions.

### 4. Apply pending database migrations

Follow [Database migrations](#database-migrations) first. **Deploy the application code only after the required pending migrations have succeeded.** Do not deploy application code that calls database functions/tables which are not yet present in the hosted database.

### 5. Push the code and let Vercel deploy

Commit and push to the same GitHub branch connected to the existing Vercel production project:

```powershell
git status
git add .
git commit -m "Update university attendance application"
git push
```

Vercel should detect the push and create a deployment. Review the build output and do not promote a failed build.

GitHub Actions and Dependabot are **not required** for Vercel deployment. They are optional repository automation. Vercel can build and deploy directly from the connected Git repository.

### 6. Verify the deployment

1. Open `https://YOUR_PRODUCTION_DOMAIN/api/health`.
2. Sign in as an administrator, professor, TA, and test student.
3. Confirm the professor sees configured groups and can select multiple groups; confirm the TA sees Sections 1–6 and can select multiple sections. Nothing should be selected by default.
4. Verify a professor and a TA can run concurrent meetings in the same subject, even when student cohorts overlap. Verify one staff account cannot run two active physical meetings in the same subject, while meetings in different subjects remain independent.
5. Verify each meeting updates only the private workbook of the staff member who started it.
6. Upload a complete `.xlsx` roster for a test subject. Verify student matching uses Student ID only and that Group No./Section No. are preserved independently when a column is absent or blank.
7. Verify a physical meeting can close while its numbered workbook session remains open; continue the same logical session for a different cohort; then start a new numbered session and confirm only that staff member/subject's previous numbered session is finalized with remaining blanks set to `0`.
8. Verify workbook/CSV values (`Present`/`Late` = `1`; `Absent`/`Rejected` = `0`) while the dashboard retains detailed statuses.
9. Verify enrollment reset, subject deletion, group/section/hall deactivation, and semester reset only in a controlled test dataset before using these destructive controls in production.
10. Test QR + passkey + GPS on real Android and iPhone devices before reopening attendance to all students.

## Testing

Run the standard code checks with Node.js 22.x:

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

Additional suites:

| Command | Purpose / requirements |
|---|---|
| `npm run test:db` | Starts a throw-away local PostgreSQL cluster, applies all migrations, and runs SQL assertions plus the check-in concurrency test. Requires Bash and PostgreSQL 15+ binaries (`initdb`, `pg_ctl`, `psql`). Never point it at production. |
| `npm run test:integration` | Runs route/API integration tests against the local test stack (PostgreSQL/PostgREST and the test gateway). Requires the integration stack dependencies. The runner resets and reseeds its disposable test database for each test file. |
| `npm run test:browser` | Builds/starts the app against the local integration stack and runs real headless Chromium security/browser checks. Install Chromium with `npx playwright install chromium`. |
| `npm run test:e2e` | Playwright smoke tests. Install the required browsers with `npx playwright install`. These are not a substitute for real-phone camera/GPS/passkey tests. |
| `npm run load` | k6 attendance API load script. Use only on isolated staging with dedicated test users and test QR data; never against production student records. |

The SQL regression files under `supabase/tests/` include checks for core RLS/privileges, transactional attendance/review behavior, staff/session rules, subject operations, multi-cohort meetings, academic-resource removal, enrollment cohort preservation, and semester reset. Review `supabase/tests/run-local.sh` to see which SQL files are wired into the current `test:db` command; a file existing in the directory does not mean the runner executes it automatically.

Run all database, integration, browser, and load tests against disposable local or isolated staging data. Do not seed demo users, run test resets, or run load scripts against real student records.

## Operations and maintenance

- **Health:** monitor `/api/health` with an uptime monitor.
- **Cron:** Vercel runs `/api/cron/maintenance` daily at `01:00 UTC` using the `CRON_SECRET` bearer token. It purges raw GPS older than `GPS_RETENTION_DAYS`, purges stale rate-limit rows, retries queued private workbook deletions, and records a maintenance audit event.
- **Backups:** configure an appropriate Supabase backup/PITR plan for the institution and periodically test restoration.
- **Secrets:** rotate credentials only with a plan for encrypted QR secrets, device hashes, and existing sessions. Never commit secrets.
- **Monitoring:** inspect Vercel function logs, Supabase database/Auth/Realtime logs, and the review/audit screens.
- **Manual attendance:** use only under the university's approved policy. Require a reason and preserve the audit trail.
- **Hall calibration:** measure GPS accuracy in each physical hall. Set the radius and maximum accuracy based on observed device behavior; do not increase them merely to make unreliable locations pass.
- **Semester rollover:** take a verified backup, use the Admin semester-reset control (not the Supabase CLI database reset), then have each professor/TA upload a fresh subject roster.

## Troubleshooting

| Symptom | Likely area to inspect |
|---|---|
| `PGRST205` table missing from schema cache | Confirm the migration was applied to the same Supabase project used by the app; reload the PostgREST schema cache with `NOTIFY pgrst, 'reload schema';`. |
| `42501 permission denied for function rate_limit_hit` | Confirm the service-role grants migration is applied to the same database and the server uses that project's secret key. |
| Admin can sign in but is redirected back to login | Check that the Auth user has a matching `public.profiles` row with role `admin` and `account_status = 'active'`. |
| Vercel build fails during environment validation | Check the required variables in `scripts/check-env.mjs`: Supabase URL/publishable key/secret key, app URL, WebAuthn RP ID/origin, QR master key, and cron secret. |
| Passkey registration/authentication fails on Vercel | Check exact `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN`, final hostname, HTTPS, authenticator user verification, and credential enrollment on that hostname. |
| Local passkey does not work on production | Expected: `localhost` and the production hostname use different WebAuthn RP IDs. Register a production passkey. |
| GPS accepted in DevTools but rejected on a phone | Confirm stored hall coordinates, browser-reported coordinates/accuracy, hall radius, and maximum accuracy. DevTools overrides are simulations only. |
| Device installation conflict | The installation may be assigned to another student, revoked, or changed by cleared site data/browser context. Use the administrator's identity-verified device recovery process. |
| TA sees no eligible section students | Confirm the subject roster includes those student IDs and each student's enrollment has the intended `section_number`. The section catalogue can show all six sections even when a section has no enrolled students; the backend will not start a meeting for an empty cohort. |
| Group/Section value disappears after an enrollment edit | Confirm the latest cohort-preservation migrations are applied and that the admin operation updates only the selected field. Re-import missing data from the authoritative university roster if it was already lost. |
| Professor and TA cannot open overlapping meetings | Confirm migration `20261202000007_staff_subject_meeting_isolation.sql` is applied. Different staff accounts may overlap; one staff account is limited to one active meeting per subject. |
| Workbook storage file remains after subject deletion/reset | Check the service-role-only cleanup queue and the daily maintenance cron logs. Failed deletions are retried by maintenance. |
| Lecturer Realtime feed does not update | Inspect private Realtime channel authorization and Supabase Realtime logs. Attendance persistence is separate from the best-effort live broadcast; verify refresh/reconciliation. |
| `/api/health` returns 503 | Inspect Vercel logs, hosted Supabase URL/key pairing, environment variables, and migration status. |
