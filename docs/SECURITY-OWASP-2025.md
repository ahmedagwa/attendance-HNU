# Security hardening: OWASP Top 10:2025

How this application addresses each category of the current OWASP Top 10 (2025 edition), **where** the control lives, and **which test proves it**.
Tests: `npm test` (unit), `npm run test:db`, `npm run test:integration` (real PostgreSQL + PostgREST + route handlers), `npm run test:browser` (real Chrome).

| # | Category (2025) | Controls | Proven by |
|---|---|---|---|
| A01 | Broken Access Control | Role check as the first line of every route (`requireActor`); object-level checks return **404** for other people's sessions; deny-by-default RLS on every table; browser roles have **no write privileges**; secrets (QR secret, hall coordinates, raw GPS, spot-check answer, passkeys, device hashes) are column-protected; **CSRF**: same-origin enforcement (`Sec-Fetch-Site`/`Origin`) + JSON-only bodies + SameSite cookies + CORP; last-admin protection; suspension takes effect immediately (profile re-read per request) | `tests/unit/route-guards.test.ts` (no route ships without auth), `security.test.ts` (authorization matrix route × role, IDOR, mass-assignment, direct REST attacks as a student, forged/`alg:none`/expired JWTs), `security.test.sql` (privileges), browser CSRF test with a **negative control** |
| A02 | Security Misconfiguration | Per-request **nonce CSP** (no `'unsafe-inline'`/`'unsafe-eval'` for scripts), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri`/`form-action 'self'`, HSTS, COOP/CORP, `Permissions-Policy`, no `X-Powered-By`; deny-by-default DB grants; private storage bucket with size cap; env validation gate on Vercel (`scripts/check-env.mjs`); every page rendered per request so the nonce always applies | `csp-and-log.test.ts`, browser tests (headers, nonce on every script, 0 violations on every page, real XSS vectors blocked), `security.test.sql` |
| A03 | Software Supply Chain Failures | Exact-pinned dependencies, lockfile, `.npmrc` with `ignore-scripts`, `npm audit` (0 vulnerabilities), CI: `npm ci --ignore-scripts`, `npm audit --omit=dev`, `npm audit signatures`, SHA-pinned GitHub Actions with read-only token, checksum-verified PostgREST download, Dependabot (npm + actions); no third-party scripts/CDNs (CSP `script-src` has none) | `.github/workflows/ci.yml`; clean install with scripts disabled builds and tests green |
| A04 | Cryptographic Failures | AES-256-GCM for QR secrets; HMAC-SHA256 QR tokens compared in constant time; passkeys (public-key only stored); separate key for installation hashes; cron secret compared via SHA-256 digests; HTTPS-only (HSTS, `upgrade-insecure-requests` when served over https) | `qr.test.ts`, `webauthn.test.ts`, integration cron tests |
| A05 | Injection | Central validation (`src/lib/validation.ts`): identifiers by strict allow-list (rejected, never "cleaned"), free text NFC-normalised and stripped of control, invisible and **bidi-override** characters; `<`/`>` refused in names/labels; strict (unknown-key-rejecting) schemas; JSON-only, size-capped bodies; PostgREST filters never built from input (guarded by test); CSV formula neutralisation; filenames from an allow-list; React output encoding; DB `CHECK` constraints as a second layer | `validation.test.ts`, `http-security.test.ts`, integration **payload battery** (SQLi, filter injection, XSS, CRLF, NUL, bidi, prototype pollution, oversized), DB constraint tests, browser stored-XSS test |
| A06 | Insecure Design | Rate limits (DB-backed, fail-closed) on attempts, verification, uploads, admin actions; atomic single-use attempts; one active device per student; the last admin cannot be removed; password policy; audit before destructive actions | integration rate-limit test, `db.test.sql` race (120 parallel commits), device-lock tests |
| A07 | Authentication Failures | No public sign-up; passkeys with required user verification; 12+ character passwords checked against a deny-list, sequences and the user's own identifiers; generic login errors (no account enumeration); suspended accounts blocked on the next request; allow-listed post-login redirect | `validation.test.ts`, browser login tests |
| A08 | Software or Data Integrity Failures | Signed QR tokens; signed/verified WebAuthn assertions; uploaded workbooks content-sniffed, size- and decompression-bounded; append-only audit log (trigger-enforced); lockfile + SHA-pinned CI; no unsigned client trust (server derives identity, status, lateness) | workbook hostile-file tests, `db.test.sql` audit tests |
| A09 | Security Logging and Alerting Failures | Structured, **redacted** JSON security events (`authz.denied`, `csrf_blocked`, `request.rejected`, validation failures, CSP violations via `/api/csp-report`); append-only audit trail for privileged actions; denied-access audit rows are rate-limited so they cannot be used to flood the table; request ids on every response | `csp-and-log.test.ts`, integration tests |
| A10 | Mishandling of Exceptional Conditions | Every route wrapped: unknown errors become a generic 500 with a request id; production error logs omit provider messages that may expose SQL/host details; **fail-closed**: rate limiter and strict audit refuse the action when they cannot run; 15 s deadline on server-side Supabase requests (service-role, cookie-bound and proxy clients); malformed multipart/JSON/ZIP are 4xx, not 500; `error.tsx` boundary; realtime broadcasts are explicitly non-fatal | `http-security.test.ts`, hostile-upload tests, failure-recovery workbook test |

## Operating it (what to configure outside the code)
1. **Alerting (A09):** attach a Vercel Log Drain (or Datadog/Logtail) and alert on JSON lines where `type="security"` and `event` is `authz.denied`, `request.rejected` (status 401/403/429 spikes) or `csp.violation`. Enable Supabase Auth and Postgres log alerts.
2. **Authentication limits (A07):** in Supabase Auth settings keep rate limits at defaults or tighter, enable CAPTCHA on sign-in, set a minimum password length of 12, and keep sign-ups disabled.
3. **CSP:** enforcing by default. If a deployment shows violations, set `CSP_MODE=report-only` temporarily and read `csp.violation` log events.
4. **DB constraints:** new `CHECK` constraints are `NOT VALID` (enforced for new/updated rows). After cleaning any legacy rows that violate them, run:

   ```sql
   ALTER TABLE public.profiles VALIDATE CONSTRAINT profiles_university_id_format;
   ALTER TABLE public.profiles VALIDATE CONSTRAINT profiles_full_name_safe;
   ALTER TABLE public.subjects VALIDATE CONSTRAINT subjects_code_format;
   ALTER TABLE public.subjects VALIDATE CONSTRAINT subjects_name_safe;
   ALTER TABLE public.student_groups VALIDATE CONSTRAINT student_groups_code_format;
   ALTER TABLE public.student_groups VALIDATE CONSTRAINT student_groups_name_safe;
   ALTER TABLE public.halls VALIDATE CONSTRAINT halls_name_safe;
   ALTER TABLE public.attendance_records VALIDATE CONSTRAINT attendance_manual_reason_safe;
   ```
5. **Dependencies:** merge Dependabot PRs weekly; CI blocks high/critical runtime advisories.

## Residual risks (not solved by this change)
- **No MFA for staff and administrators.** Passwords alone protect powerful accounts. Supabase supports TOTP MFA; enforcing it (AAL2) for admin and lecturer routes is the most valuable next step.
- **The Supabase browser session cookie is readable by JavaScript** (the browser client sets it). The nonce CSP, output encoding and input validation are what protect it; an XSS bug would be serious.
- **Script CSP trusts `'strict-dynamic'`:** scripts created by trusted scripts may run. This is the standard trade-off for nonce-based policies. `style-src` keeps `'unsafe-inline'` (React inline styles); CSS cannot execute code.
- **Service-role access:** a leaked `SUPABASE_SECRET_KEY` bypasses RLS and the audit trigger can still be disabled by a database superuser. Keep it Sensitive in Vercel, rotate on any suspicion.
- **Login brute force** is limited by Supabase Auth's per-IP limits, not by the app. Enable CAPTCHA.
- **QR relay, GPS spoofing, synced passkeys and cleared storage** can defeat individual attendance checks by design; the system raises cost and routes doubt to review (see README).
- `npm audit signatures` could not be run in the build sandbox (registry endpoint unreachable); it runs in CI.
- Deleting a student account still deletes that student's attendance records (cascade); prefer suspension until decided.


## Transactional security fixes

Apply `supabase/migrations/20261130000001_transactional_security_fixes.sql` before deploying the matching API routes. It creates the private `profile_deletion_guards` table (RLS enabled; no browser-role grants) and server-only RPCs for atomic review resolution, QR review-flag creation, manual attendance changes, session pause/resume, and account recovery. It also adds single-use registration challenge consumption and serialized active-administrator protection. The account-deletion lease expires after two minutes if a server request terminates unexpectedly; retrying the deletion claims a new token, and a stale request cannot restore or release the newer lease.

Run `npm run test:db` after applying migrations to execute `supabase/tests/transactional_security.test.sql` along with the RLS, privilege, and concurrency assertions. The CI integration job also runs the headless browser security suite after installing Playwright Chromium.
