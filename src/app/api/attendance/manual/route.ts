import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { rateLimit } from "@/lib/rate-limit";
import { auditStrict } from "@/lib/audit";
import { reason } from "@/lib/validation";
import { guid } from "@/lib/ids";
import { broadcastToSession } from "@/lib/realtime";
import { requireSessionManager } from "@/lib/services/session-access";
import { logError } from "@/lib/log";

const schema = z.strictObject({
  sessionId: guid, studentId: guid, status: z.enum(["present", "late"]),
  reason: reason(5, 300),
});

/** Controlled recovery path: reasoned, attributed, visibly marked source=manual, and audited. */
export const POST = route(async (req) => {
  const actor = await requireActor("lecturer", "admin");
  await rateLimit(`manual:${actor.id}`, 60, 30);
  const body = await readBody(req, schema);
  const session = await requireSessionManager(actor, body.sessionId);
  const db = adminClient();

  let enrollmentQuery = db.from("enrollments").select("student_id", { head: true, count: "exact" })
    .eq("subject_id", session.subject_id).eq("student_id", body.studentId).in("group_id", session.groupIds);
  const sectionNumbers = session.sectionNumbers.length ? session.sectionNumbers : session.section_number == null ? [] : [session.section_number];
  if (sectionNumbers.length) enrollmentQuery = enrollmentQuery.in("section_number", sectionNumbers);
  const enrollmentResult = session.groupIds.length ? await enrollmentQuery : { count: 0, error: null };
  if (enrollmentResult.error) throw new ApiError(503, "attendance_unavailable", "Enrollment could not be checked. Try again.");
  if (!enrollmentResult.count) throw new ApiError(422, "not_enrolled", "That student is not enrolled in this session.");

  const { data: student, error: studentError } = await db.from("profiles")
    .select("full_name, university_id").eq("id", body.studentId).eq("role", "student").maybeSingle();
  if (studentError) throw new ApiError(503, "attendance_unavailable", "The student account could not be checked. Try again.");
  if (!student) throw new ApiError(404, "student_not_found", "That student account could not be found.");

  const { data: previous, error: previousError } = await db.from("attendance_records")
    .select("status, source").eq("session_id", session.id).eq("student_id", body.studentId).maybeSingle();
  if (previousError) throw new ApiError(503, "attendance_unavailable", "The previous attendance record could not be checked. Try again.");
  await auditStrict(actor.id, previous ? "attendance.manual_correction.requested" : "attendance.manual_override.requested", "attendance_record", null, {
    session_id: session.id, student_id: body.studentId, status: body.status, reason: body.reason, previous: previous ?? null,
  });
  const { data, error } = await db.rpc("manual_attendance_override", {
    p_session_id: session.id,
    p_student_id: body.studentId,
    p_actor_id: actor.id,
    p_status: body.status,
    p_reason: body.reason,
  });
  if (error) throw new ApiError(503, "attendance_unavailable", "The manual attendance change could not be saved. Try again.");
  const result = Array.isArray(data) ? data[0] : data;
  if (!result) throw new ApiError(503, "attendance_unavailable", "The manual attendance change could not be confirmed. Try again.");
  if (result.outcome === "not_found") throw new ApiError(404, "not_found");
  if (result.outcome === "forbidden") throw new ApiError(404, "not_found");
  if (result.outcome === "student_not_found") throw new ApiError(404, "student_not_found", "That student account could not be found.");
  if (result.outcome === "not_enrolled") throw new ApiError(422, "not_enrolled", "That student is not enrolled in this session.");
  if (result.outcome !== "updated") throw new ApiError(503, "attendance_unavailable", "The manual attendance change could not be confirmed. Try again.");

  await broadcastToSession(session.id, "attendance", {
    recordId: result.record_id, name: student.full_name, idSuffix: student.university_id.slice(-4), status: result.record_status, at: result.checked_in_at, manual: true,
  });
  let rosterWorkbookSync: { status: string; message?: string } | null = null;
  if (session.status === "closed") {
    try {
      const { syncAttendanceCorrectionToStaffWorkbook } = await import("@/lib/services/staff-roster-workbooks");
      rosterWorkbookSync = await syncAttendanceCorrectionToStaffWorkbook(session.id);
    } catch (syncError) {
      logError("roster_workbook.manual_correction_sync_failed", syncError, { sessionId: session.id });
      rosterWorkbookSync = { status: "failed", message: "The dashboard correction was saved, but its workbook update failed. Retry the Excel update from the closed session page." };
    }
  }
  return json({ ok: true, recordId: result.record_id, rosterWorkbookSync });
});
