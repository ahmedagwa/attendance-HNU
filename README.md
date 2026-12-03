# University Attendance PWA (HNU)

A Progressive Web App for managing university attendance for students, professors, teaching assistants, and administrators. The application combines rotating QR check-ins, WebAuthn passkeys, browser/PWA installation binding, GPS geofencing, multi-group and multi-section meetings, auto Staff Excel Sheets.

> **Project status:** MVP / controlled-pilot candidate.

---

## Contents

- [What the application does](#what-the-application-does)
- [Roles and permissions](#roles-and-permissions)
- [Academic groups and sections](#academic-groups-and-sections)
- [Architecture and data model](#architecture-and-data-model)
- [Attendance check-in flow](#attendance-check-in-flow)
- [Teaching teams and meeting rules](#teaching-teams-and-meeting-rules)
- [Staff Excel Sheets](#Staff-Excel-Sheets)
- [Administrator academic and semester controls](#administrator-academic-and-semester-controls)
- [Security model and limitations](#security-model-and-limitations)
- [Technology stack](#technology-stack)
- [Repository structure](#repository-structure)
- [Database migrations](#database-migrations)

---

## What the application does

- **Student PWA:** today's classes, per-subject attendance summaries, attendance history, passkey/device setup, and camera-based QR check-in.
- **Lecturer portal:** assigned subjects, multi-cohort session creation, live attendance roster and counters, projector QR view, spot checks, manual attendance, session controls, private Excel roster upload, and CSV/workbook export.
- **Administrator portal:** account creation and suspension, subject/group/section/hall/timetable setup, teaching-team assignments, student enrollment, device recovery, review queue, audit history, academic-resource deletion/deactivation, subject deletion/enrollment reset, and semester reset.
- **Teaching teams:** each subject supports one professor and multiple teaching assistants. Professor/TA is an assignment type for a subject; both use the global `lecturer` account role.
- **Multi-cohort meetings:** one physical meeting can include one or more whole groups (professor) or one or more sections (teaching assistant). All selected cohorts share one session ID and one rotating QR code.
- **Passkey verification:** WebAuthn user verification is required during registration/authentication. The server verifies the challenge, origin, relying-party ID, and signature.
- **Location checks:** server-side distance and GPS-accuracy checks use the configured lecture-hall coordinates and policy.
- **Live updates:** the lecturer control room receives private Supabase Realtime broadcasts and can reconcile with server data.
- **Installable PWA:** web app manifest, icons, service worker, mobile-safe layout, and automatic system light/dark appearance. Attendance check-in still requires a working network connection.
- **Operational controls:** database-backed rate limiting, audit events, review flags, raw-GPS retention maintenance, private workbook cleanup retries, and a health endpoint.

The app is designed for Android and iOS browsers/PWA installations. Desktop browsers are useful for development and administration, but they are not a substitute for real-phone camera, GPS, and passkey testing.

## Roles and permissions

| Account role | Main capabilities |
|---|---|
| `admin` | Manage accounts, subjects, groups, sections, halls, teaching teams, enrollments, schedules, device recovery, reviews, audit history, and semester operations. |
| `lecturer` | Access only subjects to which the account is assigned as professor or teaching assistant; launch/manage its own meetings and private workbooks. |
| `student` | View their own timetable and attendance, register passkeys, verify their browser/PWA installation, and check in to eligible meetings. |

**Professor and teaching assistant are subject-level assignment types, not separate global account roles.** Both use `profiles.role = 'lecturer'`. The `subject_staff.assignment_role` column determines whether that lecturer is assigned as `professor` or `teaching_assistant` for a subject.

Lecturer data access is also scoped by `sessions.started_by`: a professor or TA can see and manage only meetings they started. Administrators retain oversight access.

## Academic groups and sections

Groups and sections are separate academic catalogues managed under **Admin → Academics**:

- Groups are stored in `student_groups` and can be added, deactivated, or restored independently.
- Sections are stored in `academic_sections`. The migration seeds Section 1 through Section 6; administrators can deactivate or restore a section.
- A student's enrollment stores `group_id` and `section_number` independently.
- The application does **not** enforce a fixed mapping such as Group 1 = Sections 1–3 or Group 2 = Sections 4–6. A roster may contain any valid combination configured by the university.
- A missing Group No. or Section No. column in an Excel roster does not clear the corresponding existing enrollment value. A supplied, nonblank column updates only that field.

Session selection follows the staff assignment:

- **Professor:** selects one or more active groups.
- **Teaching assistant:** selects one or more active sections. The page also displays the configured groups as reference information; group selection does not restrict which sections the TA may select.
- **No group or section is selected by default.** The staff member must explicitly select at least one cohort before starting a meeting.

The backend still requires the selected cohort(s) to have eligible enrolled students in that subject. A catalogue entry with no enrolled students can be visible but cannot start an attendance meeting until students are enrolled in it.

## Architecture and data model

The application uses one Next.js codebase. Next.js Route Handlers perform privileged server-side operations; Supabase provides authentication, PostgreSQL, row-level security, Storage, and Realtime.

```mermaid
flowchart TD
    S[Student PWA] --> N[Next.js application]
    L[Lecturer portal / projector] --> N
    A[Administrator portal] --> N
    N --> AUTH[Supabase Auth]
    N --> API[Next.js Route Handlers]
    API --> DB[(Supabase PostgreSQL + RLS)]
    API --> ST[Private Supabase Storage]
    API --> WA[WebAuthn verification]
    API --> GEO[GPS / geofence validation]
    API --> RT[Supabase Realtime Broadcast]
    RT --> L
```

Rate limiting and temporary workflow state are database-backed.

### Core tables

| Table | Purpose |
|---|---|
| `profiles` | Application identity, university ID, name, global role, and account status; references `auth.users`. |
| `student_groups` | Independently managed academic group catalogue. |
| `academic_sections` | Independently managed Section 1–6 catalogue, including active/deactivated state. |
| `subjects` | Subject catalogue and attendance threshold. `lecturer_id` remains as a compatibility field for the professor assignment. |
| `subject_staff` | Professor and teaching-assistant assignments for each subject. |
| `enrollments` | Student-to-subject membership and the independently stored `group_id` / `section_number`. Primary key: `(subject_id, student_id)`. |
| `halls` | Lecture-hall coordinates, allowed radius, maximum GPS accuracy, and active state. |
| `class_schedules` | Subject, group/section, hall, and timetable entries. |
| `teaching_sessions` | A staff member's logical numbered workbook session for one subject. |
| `sessions` | One physical meeting, its owner, QR policy, status, hall, and logical teaching-session reference. |
| `session_groups` | Authoritative set of groups included in a physical meeting. |
| `session_sections` | Authoritative set of sections included in a physical meeting. |
| `attendance_attempts` | Per-student, short-lived WebAuthn challenge and attempt state. |
| `attendance_records` | Final present, late, review, or rejected attendance record. |
| `webauthn_credentials` | Public credential data and passkey metadata; private keys remain with the authenticator. |
| `device_installations` | Hashed browser/PWA installation identity and its assigned student. |
| `attendance_flags` | Suspicious or uncertain events that require review. |
| `reverification_challenges` / `reverification_responses` | Lecturer-issued in-room spot checks and student responses. |
| `staff_roster_workbooks` / `staff_roster_workbook_sessions` | Private staff/subject workbook metadata and its logical session-column mappings. |
| `subject_storage_cleanup_queue` | Private workbook files awaiting deletion/retry after subject operations. |
| `audit_logs` | Append-only history of important administrative and attendance actions. |
| `rate_limits` | Database-backed request rate-limit state. |

### Compatibility fields

The multi-staff/multi-cohort migrations retain legacy columns for compatibility:

- `subjects.lecturer_id` remains a compatibility mirror of the professor assignment; `subject_staff` is the source of truth for teaching-team membership.
- `sessions.group_id` and `sessions.section_number` remain compatibility fields for single-cohort cases. `session_groups` and `session_sections` are authoritative when a meeting has one or more selected cohorts.
- Do not manually drop these legacy columns or edit the database schema outside migrations.

## Attendance check-in flow

1. A professor or assigned TA creates a physical meeting for a subject, hall, late threshold, and one or more selected cohorts.
2. The server creates a session secret and the projector displays a reusable HMAC-SHA256 QR token that rotates every **10 seconds** by default.
3. A student opens the in-app camera scanner and scans the live projector QR. The scanner does not provide a gallery/file-upload check-in path.
4. The server validates the QR token and creates an individual, single-use attendance attempt with a **45-second** WebAuthn challenge.
5. The student authenticates with a registered passkey. User verification is required; the server checks the signature, challenge, origin, and relying-party ID.
6. The browser obtains a high-accuracy geolocation fix. The server checks the reported accuracy and calculates distance to the configured hall using the geofence logic.
7. The server rechecks installation ownership and student eligibility against the meeting's selected group(s) or section(s).
8. A database function consumes the attempt and inserts the attendance record atomically. Unique constraints prevent a student or browser installation from being recorded twice for the same physical meeting.
9. The lecturer control room receives a Realtime update and reconciles the displayed count with server data.

The projector QR is shared and reusable during its validity window so one student does not consume it for everyone else. Single-use state is associated with each student's attendance attempt, not the shared QR token. The previous QR time bucket is accepted only during the short rollover grace implemented by the QR verifier.

If GPS quality is uncertain, the student may be offered a retry or a review path depending on server policy. Uncertain GPS is not silently treated as confirmed in-hall location.

## Teaching teams and meeting rules

### Assign teaching staff

1. Create professor and teaching-assistant accounts in **Admin → People**. Both use global role `lecturer`.
2. Create or open a subject in **Admin → Academics**.
3. Assign one professor and one or more teaching assistants in the Teaching team section.
4. To replace a professor, remove the current professor assignment before assigning the new one.

The database enforces at most one professor per subject. A subject may have multiple teaching assistants.

### Start one or more cohorts in a meeting

1. The assigned professor or TA opens **Start session**.
2. Select the subject and one or more cohorts:
   - Professor: one or more groups.
   - TA: one or more sections.
3. Select the lecture hall and set the late threshold.
4. Select an existing open numbered workbook session to continue, or start a new numbered session.
5. Start the meeting. The selected cohorts share one physical session ID and one rotating QR code.

### Concurrent meeting rules

- One staff account may have at most **one active/paused physical meeting per subject** at a time.
- A professor and a TA may run simultaneous meetings in the same subject, even when their selected cohorts contain some or all of the same students. These are separate meetings owned by different accounts.
- Meetings in different subjects are independent, even when they are opened by the same staff account.
- Starting a new numbered workbook session closes that staff member's previous open numbered session and their active physical meeting(s) for the same subject. It does not close another staff member's meeting or workbook session.
- Continuing an existing numbered workbook session is not allowed while that same staff account already has an active physical meeting in that subject.
- Repeating the same student cohort inside one staff member's same numbered workbook session is rejected to prevent two physical meetings from writing competing values into the same workbook cell.

Every meeting is attributed to `sessions.started_by`. Only that account's private workbook is updated. The professor's meeting cannot update or close the TA's workbook, and vice versa.

## Staff Excel Sheets

Each professor and TA has a separate private `.xlsx` workbook for each subject. Each staff member must upload their own complete university roster for the subject before using workbook synchronization.

### upload rules

- `.xlsx` only, up to **4 MB**. Legacy `.xls` files must first be saved as `.xlsx`.
- The roster must contain every student enrolled in the subject exactly once.
- A student ID column is required (`ID`, `Student ID`, `University ID`, or supported Arabic variants).
- `Group No.` and `Section No.` columns are optional. They are independent fields; the app does not enforce a fixed group/section pairing.
- Student ID is the **only matching key**. Row order is never used to match students.
- If a cohort column is absent or a student's cell in that column is blank, the existing enrollment value for that field is preserved. Supplying only Group No. does not clear Section No.; supplying only Section No. does not clear Group No.
- Duplicate IDs, unknown students, or an incomplete subject roster are rejected rather than silently matched to the wrong student.
- A replacement workbook rebuilds that staff member's numbered-session columns from their own meetings; it does not merge with another staff member's private workbook.

### Logical numbered sessions and physical meetings

A **physical meeting** is one actual classroom event with its own date, QR code, attendance records, and dashboard. A **numbered teaching session** is the logical workbook session that owns one `Session N` column.

Several physical meetings can contribute to the same logical `Session N` column. For example, a TA can continue Session 1 for Section 1 on one day and Section 2 on another day; both meetings write to the same column. A professor can continue their own Session 1 for different selected groups. Numbering is independent for each `(staff account, subject)` pair: a TA's DSP Session 1 is unrelated to the professor's DSP Session 1 or the same TA's Session 1 in another subject.

Closing a physical meeting does **not** close its numbered teaching session. The staff member can continue that numbered session for another not-yet-recorded cohort. Starting a new numbered session closes only the previous numbered session for that staff member and subject, then finalizes its remaining blank cells to `0`. The Continue option for that closed numbered session is no longer offered.

### Workbook and CSV values

| Dashboard status | Workbook / session CSV value |
|---|---:|
| Present | `1` |
| Late | `1` |
| Absent | `0` |
| Rejected | `0` |
| Unresolved review | Blank while unresolved; remaining blank eligible cells become `0` when the numbered session is finalized |

The dashboard keeps detailed states (`Present`, `Late`, `Needs review`, `Rejected`, and other applicable statuses). Manual attendance corrections and resolved review decisions update the same staff-owned `Session N` cell. A failed workbook update must be retried before finalization using the pending workbook-finalization retry action.

The student dashboard shows overall subject attendance and separate professor/TA attendance summaries for the same subject. Present and Late count as attended. A staff member with no eligible closed sessions is shown as having no sessions yet.

## Administrator academic and semester controls

### Subjects

- **Reset enrollments** for a subject removes only that subject's rows from `enrollments`, including the students' Group/Section assignment for that subject. It preserves the subject, teaching team, schedules, meetings, attendance history, review/spot-check history, and private workbooks.
- **Delete full subject** removes the subject and related academic data, physical/logical sessions, attendance, mappings, and workbook metadata. Private workbook storage files are removed immediately where possible; failed removals are queued for the maintenance job. Append-only audit history and user accounts remain.
- Both operations require explicit administrator confirmation. Back up first; subject deletion is destructive and is not a semester reset.

### Groups, sections, and lecture halls

Administrators can add, restore, and remove groups, sections, and lecture halls under **Admin → Academics**. An unused resource can be physically deleted. A resource already referenced by enrollments, schedules, sessions, or cohort mappings is deactivated instead, preserving historical records. Deactivated resources are hidden from new selections and can be restored by an administrator.

### Beginning-of-semester reset

The **Reset semester data** action is a controlled reset of semester activity, not a schema reset and not the Supabase CLI `db reset` command.

By default it removes:

- Physical meetings and logical numbered teaching sessions.
- Attendance attempts, attendance records, review flags, group/section meeting mappings, and spot-check activity linked to those meetings.
- Timetable entries.
- Staff workbook metadata and private workbook files (failed file removals are queued for the daily maintenance job).

It preserves:

- Auth users and profiles, roles, passkeys, and device bindings.
- Subjects and professor/TA assignments.
- Lecture halls, groups, and sections.
- Student enrollments and their Group/Section assignments.
- Append-only audit history and the storage cleanup queue.

The administrator may explicitly choose **Also clear all student enrollments**; this option is off by default. After a semester reset, every professor/TA must upload a fresh university `.xlsx` roster for each subject before workbook synchronization resumes. The action requires typing `RESET SEMESTER`. Take a verified Supabase backup first; the reset permanently removes prior attendance activity.

## Security model and limitations

The system uses multiple controls. None should be described as absolute proof of physical presence or as impossible to bypass.

- **Rotating QR:** HMAC-SHA256 token, server-derived time bucket, 10-second default period, and short previous-bucket rollover grace. A live QR can still be relayed in real time; rotation mainly limits stale screenshots and delayed sharing.
- **WebAuthn:** `userVerification: required` and server-side verification of the expected challenge, origin, RP ID, and signature. A valid passkey proves control of a credential with local user verification; it does not by itself prove the user is in the lecture hall.
- **Geofencing:** the server calculates distance from reported browser coordinates and applies hall-specific radius and accuracy limits. Browser GPS can be inaccurate or spoofed; calibrate each hall and test with real phones.
- **Device installation binding:** the app assigns a browser/PWA installation to one student, keeps the assignment after sign-out, and requires administrator recovery for a replacement installation. This is **not a universal physical-hardware ID**. Separate browsers/profiles or cleared site data may create a different installation identity. A guaranteed one-physical-phone-to-one-student policy across all apps and browsers requires a native or managed-device approach.
- **Database integrity:** unique constraints, server-only functions, transactions, RLS, and server-side authorization protect the attendance-record path. Service-role credentials must never be exposed to the browser.
- **Audit and review:** important actions and suspicious events are logged or routed to review. Validate the actual audit-write behavior and administrative procedures before official use.

### Privacy and retention

Raw attendance GPS coordinates are retained temporarily and purged by the maintenance function according to `GPS_RETENTION_DAYS` (default: 30 days). Audit history is intended to preserve accountability. Set retention, access, student notice, lawful basis, and data-processing responsibilities with the university before collecting real student data.

### Important operating rules

- Use HTTPS for deployed camera, geolocation, and WebAuthn features.
- Decide the final production hostname before students register passkeys. WebAuthn credentials are bound to the RP ID; changing domains may require passkey re-registration.
- Students should keep using the same browser/PWA installation, avoid private browsing, and not clear site data without administrator assistance.
- Do not disable WebAuthn user verification or relax GPS limits just to make a test pass.
- Do not use placeholder hall coordinates for real attendance.
- Initial student passwords may be simplified for controlled testing, but predictable passwords must be replaced before students use real accounts or official records.

## Technology stack

| Layer | Technology |
|---|---|
| Web application | Next.js 16 App Router, React 19, TypeScript |
| Styling | Tailwind CSS 4 and custom CSS design tokens |
| PWA | Web App Manifest, service worker, install icons |
| Backend | Next.js Route Handlers and server-only modules |
| Database | Supabase PostgreSQL |
| Authentication | Supabase Auth and `@supabase/ssr` |
| Passkeys | `@simplewebauthn/browser` and `@simplewebauthn/server` |
| QR scanning | `html5-qrcode` camera stream |
| QR generation | `qrcode.react` |
| Live updates | Supabase Realtime private Broadcast channels |
| Hosting | Vercel |
| Tests | Vitest, Playwright, SQL assertions, and k6 load script |

PostgreSQL is used because the application is built around Supabase. MySQL is not a drop-in replacement for this Supabase database architecture.

## Repository structure

```text
attendance-pwa/
├── public/
│   ├── icons/                  # PWA icons
│   └── sw.js                   # Service worker
├── scripts/
│   ├── check-env.mjs           # Vercel deployment environment validation
│   └── seed.ts                 # Demo data seeder (local/disposable staging only)
├── src/
│   ├── app/
│   │   ├── admin/              # Admin dashboard pages
│   │   ├── lecturer/           # Lecturer dashboard and projector
│   │   ├── student/            # Student dashboard, history, scan, onboarding
│   │   └── api/                # Authenticated API route handlers
│   ├── components/              # Admin, lecturer, student and shared UI
│   ├── lib/                     # Auth, Supabase, QR, WebAuthn, GPS, services
│   └── proxy.ts                 # Supabase session proxy integration
├── supabase/
│   └── migrations/              # Ordered PostgreSQL migrations
├── .env.example
├── package.json
├── package-lock.json
├── vercel.json
└── README.md
```

## Requirements

- Node.js **22.x** (declared in `package.json`).
- npm; use `npm ci` so the lockfile controls dependency versions.
- Docker Desktop and Supabase CLI for the local Supabase stack.
- A Supabase project for hosted deployment.
- A Vercel project for hosting.
- Bash and PostgreSQL 15+ binaries (`initdb`, `pg_ctl`, `psql`) for `npm run test:db` and the integration stack.
- Playwright Chromium for browser/E2E tests; k6 for the optional load script.

## Database migrations

All schema/function/RLS changes are versioned in `supabase/migrations/`. Apply them in timestamp order using the Supabase CLI. The current migration sequence in this repository is:

| Migration | Purpose |
|---|---|
| `20261114000001_schema.sql` | Core academic, identity, session, attendance, and audit schema. |
| `20261114000002_functions.sql` | Core database functions. |
| `20261114000003_rls.sql` | Row-level security policies. |
| `20261114000004_realtime.sql` | Realtime policies/configuration. |
| `20261114000005_attempts_and_registration.sql` | Attendance attempts and registration support. |
| `20261116000001_service_role_function_grants.sql` | Server-only function grants. |
| `20261116000002_qr_period_default_10s.sql` | 10-second QR default. |
| `20261116000003_device_installation_login_lock.sql` | Browser/PWA installation login lock. |
| `20261119000001_subject_staff_multi_group_sessions.sql` | Subject teaching teams and multi-group sessions. |
| `20261122000001_allow_account_deletion_preserve_history.sql` | Account-deletion/history behavior. |
| `20261122000002_audit_logs_append_only_delete_compat.sql` | Append-only audit compatibility. |
| `20261123000001_staff_roster_workbooks.sql` | Private staff roster workbooks and synchronization. |
| `20261123000002_staff_session_isolation.sql` | Staff ownership and session-data isolation. |
| `20261128000001_security_hardening.sql` | Additional database security constraints and hardening. |
| `20261130000001_transactional_security_fixes.sql` | Atomic attendance/review/recovery operations and related protections. |
| `20261201000001_staff_section_teaching_sessions.sql` | Logical numbered teaching sessions and section-aware meeting support. |
| `20261202000001_student_id_only_roster_import.sql` | Student-ID-only roster matching. |
| `20261202000002_allow_roster_group_section_mismatch.sql` | Allows independently stored Group No. and Section No. values. |
| `20261202000003_admin_subject_management.sql` | Subject deletion and subject enrollment reset. |
| `20261202000004_restore_multi_cohort_sessions.sql` | Multiple groups/sections per physical meeting. |
| `20261202000005_preserve_enrollment_cohort_fields.sql` | Preserve the unedited enrollment cohort field. |
| `20261202000006_strict_cohort_field_preservation.sql` | Strict group-only/section-only update behavior. |
| `20261202000007_staff_subject_meeting_isolation.sql` | One active meeting per staff account per subject; different staff and subjects remain independent. |
| `20261202000008_admin_academic_resource_deletion.sql` | Group/section/hall deactivation and safe deletion. |
| `20261202000009_admin_semester_reset.sql` | Protected beginning-of-semester reset. |

A successful check-in is one test result, not production approval. QR relay, GPS spoofing/inaccuracy, browser installation changes, and passkey/device edge cases remain operational risks that must be managed with university policy and monitoring.
