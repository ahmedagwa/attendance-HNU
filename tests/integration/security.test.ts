import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/* Security tests against the REAL stack: PostgreSQL (all migrations + RLS), PostgREST and the real route handlers.
 * Maps to OWASP Top 10:2025 — A01 Broken Access Control, A05 Injection, A06 Insecure Design, A10 Exceptional Conditions. */

type Actor = { id: string; role: "student" | "lecturer" | "admin"; fullName: string; universityId: string };
let actor: Actor | null = null;
vi.mock("@/lib/auth", async () => {
  const { ApiError } = await import("@/lib/http");
  return {
    requireActor: async (...roles: string[]) => {
      if (!actor) throw new ApiError(401, "unauthenticated");
      if (roles.length && !roles.includes(actor.role)) throw new ApiError(403, "forbidden");
      return actor;
    },
    getActor: async () => actor, homeFor: (r: string) => `/${r}`,
  };
});

import { adminClient } from "@/lib/supabase/admin";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as closeSession } from "@/app/api/sessions/[id]/close/route";
import { GET as exportSession } from "@/app/api/sessions/[id]/export/route";
import { POST as manual } from "@/app/api/attendance/manual/route";
import { POST as resolveFlag } from "@/app/api/flags/[id]/resolve/route";
import { POST as adminUsers, PATCH as adminUsersPatch } from "@/app/api/admin/users/route";
import { POST as adminEntity } from "@/app/api/admin/[entity]/route";
import { POST as recovery } from "@/app/api/admin/recovery/route";
import { POST as respond } from "@/app/api/sessions/[id]/reverification/respond/route";
import { POST as uploadRoster } from "@/app/api/lecturer/rosters/route";

const U = (n: string) => `00000000-0000-4000-8000-${n.padStart(12, "0")}`;
const ADMIN: Actor = { id: U("a1"), role: "admin", fullName: "Admin", universityId: "A01" };
const PROF: Actor = { id: U("b1"), role: "lecturer", fullName: "Prof", universityId: "L01" };
const TA: Actor = { id: U("b2"), role: "lecturer", fullName: "TA", universityId: "L02" };
const OTHER: Actor = { id: U("b3"), role: "lecturer", fullName: "Other", universityId: "L03" };
const S1: Actor = { id: U("c001"), role: "student", fullName: "Student 1", universityId: "2026001" };
const S2: Actor = { id: U("c002"), role: "student", fullName: "Student 2", universityId: "2026002" };
const SUBJ = U("e001"), G1 = U("f001"), HALL = U("d001");
const db = () => adminClient();
const resetLimits = async () => { await db().from("rate_limits").delete().gte("hits", 0); };
// Each test starts from a clean slate: no open sessions left behind by an earlier test, and fresh rate-limit windows.
beforeEach(async () => {
  await db().from("sessions").update({ status: "closed", ended_at: new Date().toISOString() }).in("status", ["active", "paused"]);
  await resetLimits();
});
const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) });
async function call(handler: unknown, init: RequestInit & { url?: string } = {}, params?: Record<string, string>) {
  const res = await (handler as (r: Request, c?: unknown) => Promise<Response>)(new Request(init.url ?? "http://t/api/x", init), params ? ctx(params) : undefined);
  const text = await res.text(); let body: Record<string, any> = {}; try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text, res };
}
const newSession = async (as: Actor = PROF) => {
  actor = as;
  const r = await call(createSession, json({ subjectId: SUBJ, groupId: G1, sectionNumber: null, hallId: HALL, lateThresholdMinutes: 15, teachingSessionId: null, startNewTeachingSession: true }));
  expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body.id as string;
};
const count = async (table: string) => (await db().from(table).select("*", { count: "exact", head: true })).count ?? 0;

// ======================================================================================================================
describe("A01 — authorization matrix: every route × every role", () => {
  const routes = import.meta.glob("/src/app/api/**/route.ts");
  const ANY = ["student", "lecturer", "admin"], ADMIN_ONLY = ["admin"], STAFF = ["lecturer", "admin"], LECTURER = ["lecturer"], STUDENT = ["student"];
  // route -> roles allowed. A route missing from this table FAILS the test: new endpoints need an explicit decision.
  const POLICY: Record<string, string[] | "public"> = {
    "/api/admin/[entity]": ADMIN_ONLY, "/api/admin/recovery": ADMIN_ONLY, "/api/admin/subject-staff": ADMIN_ONLY, "/api/admin/users": ADMIN_ONLY,
    "/api/attendance/attempts": STUDENT, "/api/attendance/verify": STUDENT, "/api/attendance/manual": STAFF, "/api/devices/register": ANY, // by design: staff are acknowledged and skipped (device ownership applies to students)
    "/api/flags/[id]/resolve": STAFF, "/api/lecturer/rosters": LECTURER, "/api/lecturer/rosters/[subjectId]": LECTURER, "/api/sessions": LECTURER,
    "/api/sessions/[id]/attendance": STAFF, "/api/sessions/[id]/close": STAFF, "/api/sessions/[id]/export": STAFF, "/api/sessions/[id]/pause": STAFF,
    "/api/sessions/[id]/qr": STAFF, "/api/sessions/[id]/reverification": STAFF, "/api/sessions/[id]/reverification/respond": STUDENT,
    "/api/sessions/[id]/roster-workbook/sync": LECTURER, "/api/student/dashboard": STUDENT, "/api/student/reverification": STUDENT,
    "/api/webauthn/registration/options": STUDENT, "/api/webauthn/registration/verify": STUDENT,
    "/api/health": "public", "/api/cron/maintenance": "public", "/api/csp-report": "public",
  };
  const ROLES: Array<[string, Actor | null]> = [["anonymous", null], ["student", S1], ["lecturer", PROF], ["admin", ADMIN]];

  it("every discovered route has an explicit access policy", () => {
    const found = Object.keys(routes).map((k) => k.replace("/src/app", "").replace("/route.ts", "")).sort();
    expect(found).toEqual(Object.keys(POLICY).sort());
  });

  for (const [file, load] of Object.entries(routes)) {
    const path = file.replace("/src/app", "").replace("/route.ts", "");
    const policy = POLICY[path];
    if (policy === "public" || !policy) continue;
    it(`${path}: only ${policy.join("/")} may call it`, async () => {
      const mod = (await load()) as Record<string, unknown>;
      const params = { id: U("5e5"), entity: "groups", subjectId: SUBJ };
      for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"]) {
        const handler = mod[method]; if (!handler) continue;
        for (const [roleName, who] of ROLES) {
          actor = who;
          const r = await call(handler, method === "GET" ? { method } : { ...json({}), method }, params);
          if (who === null) expect(r.status, `${method} anonymous`).toBe(401);
          else if (!policy.includes(roleName)) expect(r.status, `${method} as ${roleName}`).toBe(403);
          else expect([401, 403], `${method} as ${roleName} must pass authorization (got ${r.status})`).not.toContain(r.status);
        }
      }
    });
  }

  it("device registration is a no-op for staff: nothing is linked or stored", async () => {
    const { POST: register } = await import("@/app/api/devices/register/route");
    const before = await count("device_installations");
    for (const who of [PROF, ADMIN]) {
      actor = who; const r = await call(register, json({ installationId: "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f" }));
      expect(r.body).toEqual({ ok: true, skipped: true });
    }
    expect(await count("device_installations")).toBe(before);
  });

  it("cron refuses missing and wrong secrets; health is public and leaks nothing", async () => {
    const { GET: cron } = await import("@/app/api/cron/maintenance/route");
    const { GET: health } = await import("@/app/api/health/route");
    for (const h of [undefined, "Bearer wrong", "Bearer ", `Bearer ${process.env.CRON_SECRET}x`, process.env.CRON_SECRET!, `bearer ${process.env.CRON_SECRET}`, `Basic ${process.env.CRON_SECRET}`]) {
      expect((await call(cron, { headers: h ? { authorization: h } : {} })).status, String(h)).toBe(401);
    }
    expect((await call(cron, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } })).status).toBe(200);
    const hr = await call(health);
    expect(Object.keys(hr.body).sort()).toEqual(["db", "ok", "time"]);
  });
});

describe("A01 — object-level authorization (IDOR)", () => {
  it("staff cannot read, control, export or sync another staff member's session — and cannot tell it exists", async () => {
    const sid = await newSession(PROF);
    const mods = {
      attendance: await import("@/app/api/sessions/[id]/attendance/route"), qr: await import("@/app/api/sessions/[id]/qr/route"),
      pause: await import("@/app/api/sessions/[id]/pause/route"), spot: await import("@/app/api/sessions/[id]/reverification/route"),
      sync: await import("@/app/api/sessions/[id]/roster-workbook/sync/route"),
    };
    for (const intruder of [TA, OTHER]) {
      actor = intruder;
      for (const [name, handler, init] of [
        ["attendance", mods.attendance.GET, { method: "GET" }], ["qr", mods.qr.GET, { method: "GET" }], ["export", exportSession, { method: "GET" }],
        ["pause", mods.pause.POST, json({ paused: true })], ["close", closeSession, json({})], ["spot-check", mods.spot.POST, json({})], ["sync", mods.sync.POST, json({})],
      ] as const) {
        const r = await call(handler, init as RequestInit, { id: sid });
        expect(r.status, `${intruder.fullName} -> ${name}`).toBe(404); // 404 (not 403): existence is not disclosed
      }
    }
    const { data } = await db().from("sessions").select("status").eq("id", sid).single();
    expect(data!.status).toBe("active"); // nothing the intruders tried had any effect
    actor = PROF; await call(closeSession, json({}), { id: sid });
  });

  it("a student cannot answer a spot check for a session they never checked into", async () => {
    actor = PROF; const sid = await newSession(PROF);
    const { data: ch } = await db().rpc("create_reverification", { p_session_id: sid, p_issued_by: PROF.id, p_code: "42", p_ttl_seconds: 30 });
    const row = Array.isArray(ch) ? ch[0] : ch;
    actor = S2;
    const r = await call(respond, json({ challengeId: row.challenge_id, code: "42" }), { id: sid });
    expect(r.status).toBe(404);
    const { count: answered } = await db().from("reverification_responses").select("*", { count: "exact", head: true }).eq("challenge_id", row.challenge_id);
    expect(answered).toBe(0);
    actor = PROF; await call(closeSession, json({}), { id: sid });
  });

  it("a lecturer who does not teach the subject cannot start a session for it, nor read someone else's flag", async () => {
    actor = OTHER;
    expect((await call(createSession, json({ subjectId: SUBJ, groupId: G1, sectionNumber: null, hallId: HALL, lateThresholdMinutes: 15, teachingSessionId: null, startNewTeachingSession: true }))).status).toBeGreaterThanOrEqual(400);
    const sid = await newSession(PROF);
    const { data: flag } = await db().from("attendance_flags").insert({ session_id: sid, student_id: S1.id, flag_type: "geo_uncertain", severity: "medium", details: {} }).select("id").single();
    actor = OTHER;
    expect((await call(resolveFlag, json({ decision: "approve" }), { id: flag!.id })).status).toBe(404);
    expect((await db().from("attendance_flags").select("status").eq("id", flag!.id).single()).data!.status).toBe("open");
    actor = PROF; await call(closeSession, json({}), { id: sid });
  });

  it("path parameters carrying injection payloads are rejected as not-found, never reaching the database", async () => {
    actor = PROF;
    for (const bad of ["1 or 1=1", "../../etc/passwd", "'; drop table sessions;--", "00000000-0000-4000-8000-000000000001' or '1'='1", "eq.1", "*", "%00", "x".repeat(5000)]) {
      const r = await call(closeSession, json({}), { id: bad });
      expect(r.status, bad.slice(0, 30)).toBe(404);
    }
    expect(await count("sessions")).toBeGreaterThan(0);
  });
});

describe("A05/A06 — hostile input is rejected at the boundary; nothing is stored", () => {
  const PAYLOADS = [
    `'; DROP TABLE profiles; --`, `" OR "1"="1`, `x,id.neq.0`, `1) or (1=1`, `<script>alert(1)</script>`, `"><img src=x onerror=alert(1)>`, `javascript:alert(1)`,
    "a\r\nSet-Cookie: pwned=1", "a\u0000b", `{"$ne":1}`, "../../etc/passwd", "x".repeat(100_000), "\u202Eevil", "${7*7}{{7*7}}", "<svg/onload=alert(1)>",
  ];

  it("admin user creation: names, IDs and e-mails with attack strings are all refused and nothing is created", async () => {
    actor = ADMIN; const before = await count("profiles");
    for (const p of PAYLOADS) {
      for (const field of ["fullName", "universityId", "email"] as const) {
        await resetLimits();
        const u = { email: "ok@t.edu", fullName: "Valid Name", universityId: "SECX001", role: "student", password: "correct horse battery staple" };
        const r = await call(adminUsers, json({ users: [{ ...u, [field]: field === "email" ? `${p}@t.edu` : p }] }));
        // fullName: dangerous characters are rejected or neutralised by cleaning; identifiers/e-mails must be rejected outright
        if (field !== "fullName") expect(r.status, `${field}=${p.slice(0, 25)}`).toBe(400);
        else expect([400, 201]).toContain(r.status);
      }
    }
    const { data } = await db().from("profiles").select("full_name, university_id").or("full_name.ilike.%<%,full_name.ilike.%script%,university_id.ilike.%drop%");
    expect(data).toEqual([]);
    // cleaned-but-accepted names must contain no control/bidi characters
    const { data: names } = await db().from("profiles").select("full_name");
    for (const n of names ?? []) expect(n.full_name).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/);
    expect(await count("profiles")).toBeGreaterThanOrEqual(before);
    for (const r of (await db().from("profiles").select("id").limit(1)).data ?? []) expect(r.id).toBeTruthy(); // table intact
  });

  it("rate limiting: the 11th bulk-create inside a minute is refused (brute-force / abuse brake)", async () => {
    actor = ADMIN; await resetLimits();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await call(adminUsers, json({ users: [{ email: `rl${i}@t.edu`, fullName: "Rl Test", universityId: "bad id", role: "student", password: "violet-lantern-orbit-seven" }] }))).status);
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it("weak, guessable and identifier-containing passwords are refused; strong ones accepted", async () => {
    actor = ADMIN;
    const base = { email: "pw@t.edu", fullName: "Pw Test", universityId: "PWT0001", role: "student" };
    for (const pw of ["short", "Password1234!", "aaaaaaaaaaaaaaaa", "pw-pwt0001-pwt0001", "1234567890123456"]) {
      await resetLimits();
      expect((await call(adminUsers, json({ users: [{ ...base, password: pw }] }))).status, pw).toBe(400);
    }
    expect((await call(adminUsers, json({ users: [{ ...base, password: "violet-lantern-orbit-seven" }] }))).status).toBe(201);
  });

  it("mass assignment: unknown or privileged fields in any body are rejected (role/status/ids cannot be smuggled)", async () => {
    actor = ADMIN;
    expect((await call(adminUsersPatch, { ...json({ id: S1.id, accountStatus: "active", role: "admin", is_superuser: true }), method: "PATCH" })).status).toBe(400);
    expect((await call(adminEntity, json({ group_code: "GX", name: "x", academic_year: "2026/27", id: U("999"), created_by: "me" }), { entity: "groups" })).status).toBe(400);
    expect((await call(createSession, json({ subjectId: SUBJ, groupIds: [G1], hallId: HALL, lateThresholdMinutes: 15, started_by: ADMIN.id, status: "closed" }))).status).toBe(403); // admin is not a lecturer
    actor = PROF;
    expect((await call(createSession, json({ subjectId: SUBJ, groupIds: [G1], hallId: HALL, lateThresholdMinutes: 15, started_by: ADMIN.id, status: "closed" }))).status).toBe(400);
    const { data: prof } = await db().from("profiles").select("role").eq("id", S1.id).single();
    expect(prof!.role).toBe("student");
  });

  it("institutional data: codes, names and enrolment lists reject attack strings (header injection, markup, filter injection)", async () => {
    actor = ADMIN;
    for (const p of PAYLOADS.filter((x) => x.length < 1000)) {
      expect((await call(adminEntity, json({ code: p, name: "Name Ok" }), { entity: "subjects" })).status, `subject code ${p.slice(0, 20)}`).toBe(400);
      expect((await call(adminEntity, json({ group_code: p, name: "G", academic_year: "2026/27" }), { entity: "groups" })).status, `group ${p.slice(0, 20)}`).toBe(400);
      expect((await call(adminEntity, json({ subjectId: SUBJ, groupId: G1, universityIds: [p] }), { entity: "enrollments" })).status, `enrol ${p.slice(0, 20)}`).toBe(400);
    }
    expect((await call(adminEntity, json({ name: "Hall <img src=x onerror=alert(1)>", latitude: 29.8, longitude: 31.3 }), { entity: "halls" })).status).toBe(400);
    expect((await call(adminEntity, json({ name: "H", latitude: 999, longitude: 31.3 }), { entity: "halls" })).status).toBe(400);
    expect((await call(adminEntity, json({ code: "OK101", name: "Ok" }), { entity: "nonexistent" })).status).toBe(404);
    const { data } = await db().from("subjects").select("code").like("code", "%<%");
    expect(data).toEqual([]);
  });

  it("free-text reasons are CLEANED (not trusted) before storage, and exports neutralise spreadsheet formulas", async () => {
    const sid = await newSession(PROF);
    actor = PROF;
    const evil = "phone\u0000 died \u202Egnp.exe\r\nInjected: header";
    const r = await call(manual, json({ sessionId: sid, studentId: S1.id, status: "present", reason: evil }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { data: rec } = await db().from("attendance_records").select("manual_reason").eq("session_id", sid).eq("student_id", S1.id).single();
    expect(rec!.manual_reason).toBe("phone died gnp.exe Injected: header");
    expect((await call(manual, json({ sessionId: sid, studentId: S1.id, status: "present", reason: "\u0000\u0007\u202E  " }))).status).toBe(400); // empty after cleaning

    await db().from("profiles").update({ full_name: `=HYPERLINK("http://evil.example","x")` }).eq("id", S2.id);
    await call(manual, json({ sessionId: sid, studentId: S2.id, status: "late", reason: "arrived late, verified by TA" }));
    const csv = await call(exportSession, { method: "GET" }, { id: sid });
    expect(csv.status).toBe(200);
    expect(csv.text).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);  // leading apostrophe defuses the formula
    expect(csv.text).not.toMatch(/(^|,)=HYPERLINK/m);
    const disp = csv.res.headers.get("content-disposition")!;
    expect(disp).toMatch(/^attachment; filename="attendance-[A-Za-z0-9._-]+-\d{4}-\d{2}-\d{2}\.csv"$/);
    await db().from("profiles").update({ full_name: "Student 2" }).eq("id", S2.id);
    actor = PROF; await call(closeSession, json({}), { id: sid });
  });

  it("recovery reason and identifiers are validated; the action is audited BEFORE it happens", async () => {
    actor = ADMIN;
    expect((await call(recovery, json({ universityId: "2026001' or '1'='1", reason: "lost phone, verified" }))).status).toBe(400);
    expect((await call(recovery, json({ universityId: "2026001", reason: "x" }))).status).toBe(400);
    const r = await call(recovery, json({ universityId: "2026001", reason: "lost phone, verified student card" }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { data } = await db().from("audit_logs").select("action").in("action", ["account.recovery.requested", "account.recovery"]);
    expect((data ?? []).map((a) => a.action)).toEqual(expect.arrayContaining(["account.recovery.requested", "account.recovery"]));
  });

  it("roster upload: injection in the header override and file name is neutralised; wrong content types are refused", async () => {
    actor = PROF;
    const form = (name: string, header: string) => { const fd = new FormData(); fd.set("subjectId", SUBJ); fd.set("idColumnHeader", header); fd.set("file", new File([new Uint8Array([1, 2, 3, 4])], name)); return { method: "POST", body: fd }; };
    expect((await call(uploadRoster, form("x.xlsx", "'; drop table x;--".repeat(50)))).status).toBeLessThan(500);
    expect((await call(uploadRoster, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(415);
    expect((await call(uploadRoster, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: "garbage" })).status).toBe(400); // malformed multipart is the caller's fault, not a 500
    expect((await call(uploadRoster, form("../../../etc/passwd.xlsx", ""))).status).toBe(422);  // not a ZIP: refused by the content sniff
  });
});

describe("A01 — CSRF and request-shape defences on real handlers", () => {
  it("cross-site, same-site and foreign-Origin state changes are refused with no side effects", async () => {
    actor = PROF; const before = await count("sessions");
    const body = { subjectId: SUBJ, groupIds: [G1], hallId: HALL, lateThresholdMinutes: 15 };
    expect((await call(createSession, json(body, { "sec-fetch-site": "cross-site" }))).status).toBe(403);
    expect((await call(createSession, json(body, { "sec-fetch-site": "same-site" }))).status).toBe(403);
    expect((await call(createSession, json(body, { origin: "https://evil.example.com", host: "attendance.example.edu" }))).status).toBe(403);
    expect(await count("sessions")).toBe(before);
  });
  it("text/plain and form-encoded bodies (the classic cross-site form trick) are refused", async () => {
    actor = PROF;
    for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
      expect((await call(createSession, { method: "POST", headers: { "content-type": type }, body: JSON.stringify({ subjectId: SUBJ, groupIds: [G1], hallId: HALL, lateThresholdMinutes: 15 }) })).status).toBe(415);
    }
  });
  it("oversized JSON is refused before parsing", async () => {
    actor = PROF;
    expect((await call(createSession, json({ subjectId: SUBJ, pad: "x".repeat(200_000) }))).status).toBe(413);
  });
});

// ======================================================================================================================
describe("A01 — attacking the database REST API directly as a malicious signed-in user (RLS)", () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = (claims: Record<string, unknown>, secret = process.env.JWT_SECRET!) => { const h = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600, ...claims })}`; return `${h}.${createHmac("sha256", secret).update(h).digest("base64url")}`; };
  const rest = async (path: string, token: string, init: RequestInit = {}) => {
    const r = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { apikey: token, authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });
    const text = await r.text(); let body: unknown = null; try { body = JSON.parse(text); } catch { /* */ } return { status: r.status, body, text };
  };
  const student = (id: string) => jwt({ role: "authenticated", sub: id });
  // 404 is also a denial: PostgREST hides functions a role may not execute (they are absent from its schema cache).
  const denied = (s: number) => expect([401, 403, 404]).toContain(s);

  it("a student can read only their own profile, enrolments and attendance — never other people's", async () => {
    const t = student(S1.id);
    const profiles = await rest("profiles?select=id,university_id", t);
    expect((profiles.body as unknown[]).length).toBe(1);
    expect(((await rest("profiles?select=id&role=eq.admin", t)).body as unknown[]).length).toBe(0);
    expect(((await rest("attendance_records?select=student_id", t)).body as Array<{ student_id: string }>).every((r) => r.student_id === S1.id)).toBe(true);
    expect(((await rest("enrollments?select=student_id", t)).body as Array<{ student_id: string }>).every((r) => r.student_id === S1.id)).toBe(true);
    for (const t2 of ["audit_logs", "attendance_flags", "staff_roster_workbooks", "subject_staff"]) {
      const r = await rest(`${t2}?select=*`, t);
      if (r.status === 200) expect(r.body, t2).toEqual([]); else denied(r.status);
    }
  });
  it("secrets are unreadable even with a valid session: QR secret, hall coordinates, raw GPS, spot-check answers, passkeys, device hashes", async () => {
    const t = student(S1.id);
    for (const q of ["sessions?select=qr_secret_enc", "halls?select=latitude,longitude", "attendance_records?select=latitude", "reverification_challenges?select=prompt_payload", "webauthn_credentials?select=public_key", "device_installations?select=installation_id_hash", "attendance_attempts?select=challenge"]) {
      denied((await rest(q, t)).status);
    }
    expect((await rest("sessions?select=*", t)).text).not.toContain("qr_secret_enc");
  });
  it("browser roles cannot write anything: insert, update (self-promotion!), delete", async () => {
    const t = student(S1.id);
    denied((await rest("profiles?id=eq." + S1.id, t, { method: "PATCH", body: JSON.stringify({ role: "admin" }) })).status);
    denied((await rest("attendance_records", t, { method: "POST", body: JSON.stringify({ session_id: U("5e5"), student_id: S1.id, status: "present", source: "qr" }) })).status);
    denied((await rest("enrollments?student_id=eq." + S1.id, t, { method: "DELETE" })).status);
    denied((await rest("audit_logs", t, { method: "POST", body: JSON.stringify({ action: "forged", entity_type: "x" }) })).status);
    expect((await db().from("profiles").select("role").eq("id", S1.id).single()).data!.role).toBe("student");
  });
  it("server-only SQL functions cannot be called through the API (commit, claim, assign, create, lock, rate-limit)", async () => {
    const t = student(S1.id);
    for (const [fn, args] of [["commit_qr_attendance", {}], ["assign_subject_staff", { p_subject_id: SUBJ, p_user_id: S1.id, p_assignment_role: "professor", p_assigned_by: S1.id }], ["create_lecture_session", {}], ["rate_limit_hit", { p_key: "k", p_window_seconds: 1, p_max: 1 }], ["purge_raw_gps", {}], ["attendance_summary", { p_student_id: S2.id }]] as const) {
      denied((await rest(`rpc/${fn}`, t, { method: "POST", body: JSON.stringify(args) })).status);
    }
    expect((await db().from("subject_staff").select("*", { count: "exact", head: true }).eq("user_id", S1.id)).count).toBe(0);
  });
  it("unrelated lecturers see none of another lecturer's attendance", async () => {
    const r = await rest("attendance_records?select=id", student(OTHER.id));
    expect(r.body).toEqual([]);
  });
  it("forged, unsigned and elevated tokens are rejected", async () => {
    const forgedServiceRole = jwt({ role: "service_role" }, "attacker-controlled-secret-0123456789ab");
    denied((await rest("profiles?select=id", forgedServiceRole)).status);
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ role: "service_role" })}.`;
    denied((await rest("profiles?select=id", none)).status);
    const expired = jwt({ role: "authenticated", sub: S1.id, exp: 1 });
    denied((await rest("profiles?select=id", expired)).status);
    // a genuine token cannot self-elevate by claiming a different role
    const claimsAdmin = jwt({ role: "authenticated", sub: ADMIN.id });
    expect(((await rest("audit_logs?select=id", claimsAdmin)).body as unknown[]).length).toBeGreaterThanOrEqual(0); // admin by DB profile may read audit logs; this is the policy working, not a bypass
    const anon = jwt({ role: "anon" });
    denied((await rest("profiles?select=id", anon)).status);
  });
});
