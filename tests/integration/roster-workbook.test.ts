import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/* End-to-end workbook/session tests against a real PostgreSQL + PostgREST test stack. */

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
    getActor: async () => actor,
    homeFor: (role: string) => `/${role}`,
  };
});

import { POST as uploadRoster } from "@/app/api/lecturer/rosters/route";
import { GET as downloadRoster } from "@/app/api/lecturer/rosters/[subjectId]/route";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as closeSession } from "@/app/api/sessions/[id]/close/route";
import { POST as syncSession } from "@/app/api/sessions/[id]/roster-workbook/sync/route";
import { POST as manualAttendance } from "@/app/api/attendance/manual/route";
import { GET as exportSession } from "@/app/api/sessions/[id]/export/route";
import { adminClient } from "@/lib/supabase/admin";

const U = (n: string) => `00000000-0000-4000-8000-${n.padStart(12, "0")}`;
const PROF: Actor = { id: U("b1"), role: "lecturer", fullName: "Prof One", universityId: "L1" };
const TA: Actor = { id: U("b2"), role: "lecturer", fullName: "TA Two", universityId: "L2" };
const OTHER: Actor = { id: U("b3"), role: "lecturer", fullName: "Unassigned", universityId: "L3" };
const STUDENT: Actor = { id: U("c001"), role: "student", fullName: "Student 1", universityId: "2026001" };
const SUBJ = U("e001"), SUBJ2 = U("e002"), G1 = U("f001"), G2 = U("f002"), HALL = U("d001");
const stu = (n: number) => U(`c00${n}`);
const FIX = (name: string) => path.resolve("tests/fixtures", name);
const STORE = process.env.STORE_DIR!;
const db = () => adminClient();

async function call(handler: (request: Request, context?: never) => Promise<Response>, request: Request, context?: unknown) {
  const response = await handler(request, context as never);
  const raw = await response.text();
  let body: Record<string, any> = {};
  try { body = JSON.parse(raw); } catch { /* CSV or binary response */ }
  return { status: response.status, body, raw, response };
}

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const uploadRequest = (subjectId: string, filename: string) => {
  const form = new FormData();
  form.set("subjectId", subjectId);
  form.set("file", new File([new Uint8Array(readFileSync(FIX(filename)))], filename));
  return new Request("http://test/api/lecturer/rosters", { method: "POST", body: form });
};
const upload = (as: Actor | null, subjectId: string, filename: string) => {
  actor = as;
  return call(uploadRoster as never, uploadRequest(subjectId, filename));
};

async function openMeeting(
  as: Actor,
  groupId: string,
  sectionNumber: number | null,
  teachingSessionId: string | null,
  startNewTeachingSession: boolean,
  subjectId = SUBJ,
) {
  actor = as;
  const result = await call(createSession as never, new Request("http://test/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      subjectId, groupId, sectionNumber, hallId: HALL, lateThresholdMinutes: 15,
      teachingSessionId, startNewTeachingSession,
    }),
  }));
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  return result.body as { id: string; teachingSessionId: string; sessionNumber: number; workbookFinalizationPending: boolean };
}

const checkIn = async (sessionId: string, studentNumber: number, status: "present" | "late" | "review") => {
  const { error } = await db().from("attendance_records").upsert({
    session_id: sessionId, student_id: stu(studentNumber), status, source: "qr",
  }, { onConflict: "session_id,student_id" });
  expect(error).toBeNull();
};
const close = (as: Actor, id: string) => {
  actor = as;
  return call(closeSession as never, new Request("http://test/api/sessions/close", { method: "POST" }), context(id));
};
const sync = (as: Actor, id: string) => {
  actor = as;
  return call(syncSession as never, new Request("http://test/api/sessions/sync", { method: "POST" }), context(id));
};

async function workbookPath(staffId: string, subjectId: string) {
  const { data, error } = await db().from("staff_roster_workbooks")
    .select("storage_path").eq("staff_user_id", staffId).eq("subject_id", subjectId).single();
  expect(error).toBeNull();
  return path.join(STORE, "staff-rosters", ...data!.storage_path.split("/"));
}

type WorkbookDump = { sheets: string[]; data: Record<string, { rows: unknown[][]; freeze: string | null }> };
const dump = (file: string): WorkbookDump => JSON.parse(execFileSync("python3", ["tests/integration/dump_xlsx.py", file], { maxBuffer: 100e6 }).toString());
const idRows = (rows: unknown[][]) => new Map(rows.slice(1).filter((row) => row[0] != null).map((row) => [String(row[0]), row]));
const cellByStudent = (file: string, sessionNumber: number) => {
  const rows = dump(file).data.Roster.rows;
  const column = rows[0].findIndex((value) => value === `Session ${sessionNumber}`);
  expect(column).toBeGreaterThanOrEqual(0);
  return new Map([...idRows(rows)].map(([id, row]) => [id, row[column]]));
};

describe("section/group numbered workbook workflow", () => {
  let taFile = "";
  let profFile = "";
  let sectionOneMeeting = "";
  let taTeachingSession = "";

  it("still rejects contradictory cohort values when both optional columns are supplied", async () => {
    const invalid = await upload(TA, SUBJ, "bad-group-section.xlsx");
    expect(invalid.status).toBe(422);
    expect(invalid.body.error).toBe("invalid_roster_workbook");
    const { data } = await db().from("staff_roster_workbooks").select("id")
      .eq("staff_user_id", TA.id).eq("subject_id", SUBJ).maybeSingle();
    expect(data).toBeNull();
  });

  it("rejects a roster that omits enrolled students", async () => {
    const incomplete = await upload(TA, SUBJ, "roster-incomplete.xlsx");
    expect(incomplete.status).toBe(422);
    expect(incomplete.body.error).toBe("roster_incomplete");
    const { data } = await db().from("staff_roster_workbooks").select("id")
      .eq("staff_user_id", TA.id).eq("subject_id", SUBJ).maybeSingle();
    expect(data).toBeNull();
  });

  it("matches all students by ID only and preserves their existing group and section assignments", async () => {
    const result = await upload(TA, SUBJ, "roster-id-only.xlsx");
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({ ok: true, students: 6, studentsMatched: 6, sessionsFound: 0 });
    taFile = await workbookPath(TA.id, SUBJ);
    expect(existsSync(taFile)).toBe(true);
    const { data, error } = await db().from("enrollments")
      .select("student_id, section_number, group:student_groups(group_code)").eq("subject_id", SUBJ);
    expect(error).toBeNull();
    const byStudent = new Map((data ?? []).map((row) => [row.student_id, row]));
    expect(byStudent.get(stu(1))?.section_number).toBe(1);
    expect(byStudent.get(stu(2))?.section_number).toBe(2);
    expect(byStudent.get(stu(3))?.section_number).toBe(3);
    expect(byStudent.get(stu(4))?.section_number).toBe(4);
    expect(byStudent.get(stu(5))?.section_number).toBe(5);
    expect(byStudent.get(stu(6))?.section_number).toBe(6);
  });

  it("TA takes Section 1 and records 1/0 while leaving other sections blank", async () => {
    const meeting = await openMeeting(TA, G1, 1, null, true);
    expect(meeting.sessionNumber).toBe(1);
    taTeachingSession = meeting.teachingSessionId;
    sectionOneMeeting = meeting.id;
    await checkIn(meeting.id, 1, "present");
    await checkIn(meeting.id, 2, "late");
    const closed = await close(TA, meeting.id);
    expect(closed.status).toBe(200);
    expect(closed.body.rosterWorkbook).toMatchObject({ status: "updated", sessionNumber: 1, matched: 3 });
    const cells = cellByStudent(taFile, 1);
    expect(cells.get("2026001")).toBe(1);
    expect(cells.get("2026002")).toBe(1);
    expect(cells.get("2026003")).toBe(0);
    expect(cells.get("2026004")).toBeNull();
    expect(cells.get("2026005")).toBeNull();
    expect(cells.get("2026006")).toBeNull();

    const csv = await (async () => {
      actor = TA;
      return call(exportSession as never, new Request("http://test/api/export"), context(meeting.id));
    })();
    expect(csv.status).toBe(200);
    expect(csv.raw).toContain("2026001,Student 1,G1,1,1");
    expect(csv.raw).toContain("2026002,Student 2,G1,2,1");
    expect(csv.raw).toContain("2026003,Student 3,G1,3,0");
    expect(csv.raw).not.toContain(",Late");
  });

  it("continues Session 1 for Section 4 and reuses the same Excel column", async () => {
    const meeting = await openMeeting(TA, G2, 4, taTeachingSession, false);
    expect(meeting.sessionNumber).toBe(1);
    await checkIn(meeting.id, 4, "present");
    await checkIn(meeting.id, 5, "late");
    const closed = await close(TA, meeting.id);
    expect(closed.body.rosterWorkbook).toMatchObject({ status: "updated", sessionNumber: 1, matched: 3 });
    const rows = dump(taFile).data.Roster.rows;
    expect(rows[0].filter((value) => value === "Session 1")).toHaveLength(1);
    const cells = cellByStudent(taFile, 1);
    expect(cells.get("2026004")).toBe(1);
    expect(cells.get("2026005")).toBe(1);
    expect(cells.get("2026006")).toBe(0);
    expect(cells.get("2026001")).toBe(1);
    const { data: logical } = await db().from("teaching_sessions").select("status, session_number").eq("id", taTeachingSession).single();
    expect(logical).toMatchObject({ status: "open", session_number: 1 });
  });

  it("does not allow the same cohort to be added twice to one numbered session", async () => {
    const repeated = await call(createSession as never, new Request("http://test/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subjectId: SUBJ, groupId: G1, sectionNumber: 1, hallId: HALL, lateThresholdMinutes: 15,
        teachingSessionId: taTeachingSession, startNewTeachingSession: false,
      }),
    }));
    expect(repeated.status).toBe(422);
    expect(repeated.body.error).toBe("session_create_failed");
  });

  it("opening Session 2 closes Session 1, fills remaining blanks with zero, and removes Continue Session 1", async () => {
    const next = await openMeeting(TA, G1, 2, null, true);
    expect(next.sessionNumber).toBe(2);
    const { data: previous } = await db().from("teaching_sessions").select("status, workbook_finalized_at")
      .eq("id", taTeachingSession).single();
    expect(previous?.status).toBe("closed");
    expect(previous?.workbook_finalized_at).not.toBeNull();
    const pendingOrOpen = await db().from("teaching_sessions").select("id, session_number")
      .eq("staff_user_id", TA.id).eq("subject_id", SUBJ).eq("status", "open");
    expect(pendingOrOpen.error).toBeNull();
    expect(pendingOrOpen.data).toEqual([{ id: next.teachingSessionId, session_number: 2 }]);
    const cells = cellByStudent(taFile, 1);
    expect([...cells.values()]).toEqual([1, 1, 0, 1, 1, 0]);

    const { error: closeError } = await db().from("sessions").update({ status: "closed", ended_at: new Date().toISOString() }).eq("id", next.id);
    expect(closeError).toBeNull();
  });

  it("a manual dashboard correction after logical-session closure updates the same binary cell", async () => {
    actor = TA;
    const correction = await call(manualAttendance as never, new Request("http://test/api/attendance/manual", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sectionOneMeeting, studentId: stu(3), status: "present", reason: "Verified by teaching staff" }),
    }));
    expect(correction.status, JSON.stringify(correction.body)).toBe(200);
    expect(cellByStudent(taFile, 1).get("2026003")).toBe(1);
    const { data: record } = await db().from("attendance_records").select("status, source")
      .eq("session_id", sectionOneMeeting).eq("student_id", stu(3)).single();
    expect(record).toMatchObject({ status: "present", source: "manual" });
  });

  it("professor meetings cover an entire group; two groups share Session 1 in the professor's private workbook", async () => {
    const uploaded = await upload(PROF, SUBJ, "roster-basic.xlsx");
    expect(uploaded.status).toBe(201);
    profFile = await workbookPath(PROF.id, SUBJ);
    const first = await openMeeting(PROF, G1, null, null, true);
    expect(first.sessionNumber).toBe(1);
    await checkIn(first.id, 1, "present");
    await checkIn(first.id, 2, "late");
    expect((await close(PROF, first.id)).body.rosterWorkbook).toMatchObject({ status: "updated", sessionNumber: 1, matched: 3 });

    const second = await openMeeting(PROF, G2, null, first.teachingSessionId, false);
    expect(second.sessionNumber).toBe(1);
    await checkIn(second.id, 4, "present");
    expect((await close(PROF, second.id)).body.rosterWorkbook).toMatchObject({ status: "updated", sessionNumber: 1, matched: 3 });
    const cells = cellByStudent(profFile, 1);
    expect([...cells.values()]).toEqual([1, 1, 0, 1, 0, 0]);
    expect(profFile).not.toBe(taFile);
  });

  it("numbering is independent per staff member and per subject", async () => {
    const uploaded = await upload(TA, SUBJ2, "roster-basic.xlsx");
    expect(uploaded.status).toBe(201);
    const first = await openMeeting(TA, G1, 1, null, true, SUBJ2);
    expect(first.sessionNumber).toBe(1);
    expect(first.teachingSessionId).not.toBe(taTeachingSession);
    await close(TA, first.id);
    const { data: rows, error } = await db().from("teaching_sessions")
      .select("subject_id, session_number").eq("staff_user_id", TA.id).eq("session_number", 1);
    expect(error).toBeNull();
    expect(rows?.map((row) => row.subject_id)).toEqual(expect.arrayContaining([SUBJ, SUBJ2]));
  });

  it("workbooks and session access remain private to the staff member who uploaded/started them", async () => {
    actor = PROF;
    const professorDownload = await downloadRoster(new Request("http://test/api/download"), { params: Promise.resolve({ subjectId: SUBJ }) });
    expect(professorDownload.status).toBe(200);
    expect(professorDownload.headers.get("content-type")).toContain("spreadsheetml.sheet");
    expect(Buffer.from(await professorDownload.arrayBuffer()).equals(readFileSync(profFile))).toBe(true);

    expect((await upload(OTHER, SUBJ, "roster-basic.xlsx")).body.error).toBe("subject_not_assigned");
    expect((await upload(STUDENT, SUBJ, "roster-basic.xlsx")).status).toBe(403);
    expect((await upload(null, SUBJ, "roster-basic.xlsx")).status).toBe(401);
    actor = OTHER;
    const forbiddenDownload = await downloadRoster(new Request("http://test/api/download"), { params: Promise.resolve({ subjectId: SUBJ }) });
    expect(forbiddenDownload.status).toBe(403);
  });

  it("an unclosed physical meeting is closed when a new numbered session is opened", async () => {
    const old = await openMeeting(TA, G1, 1, null, true, SUBJ2);
    const next = await openMeeting(TA, G2, 4, null, true, SUBJ2);
    expect(next.sessionNumber).toBe(3);
    const { data: oldMeeting } = await db().from("sessions").select("status, ended_at").eq("id", old.id).single();
    expect(oldMeeting).toMatchObject({ status: "closed" });
    expect(oldMeeting?.ended_at).not.toBeNull();
  });
});
