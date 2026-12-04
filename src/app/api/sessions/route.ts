import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { rateLimit } from "@/lib/rate-limit";
import { guid } from "@/lib/ids";
import { logError } from "@/lib/log";
import { serverEnv } from "@/lib/env";
import { encryptSecret, generateSessionSecret, parseMasterKey } from "@/lib/qr";
import { applySessionToStaffWorkbook, finalizeTeachingSessionWorkbook } from "@/lib/services/staff-roster-workbooks";
import { broadcastToSession } from "@/lib/realtime";
import { closeExpiredSessions } from "@/lib/services/session-auto-close";

const schema = z.strictObject({
  subjectId: guid,
  groupIds: z.array(guid).max(20),
  sectionNumbers: z.array(z.number().int().min(1).max(6)).max(6),
  hallId: guid,
  closeAfterMinutes: z.number().int().min(1).max(180).default(10),
  teachingSessionId: guid.nullable(),
  startNewTeachingSession: z.boolean(),
}).refine((value) => value.startNewTeachingSession ? value.teachingSessionId === null : value.teachingSessionId !== null, {
  message: "Choose either a new numbered session or an existing numbered session to continue.",
}).refine((value) => new Set(value.groupIds).size === value.groupIds.length, "Groups must be unique")
  .refine((value) => new Set(value.sectionNumbers).size === value.sectionNumbers.length, "Sections must be unique")
  .refine((value) => (value.groupIds.length > 0) !== (value.sectionNumbers.length > 0), "Select groups for professors or sections for teaching assistants, not both.");

export const POST = route(async (req) => {
  const actor = await requireActor("lecturer");
  await rateLimit(`session-create:${actor.id}`, 60, 15);
  const body = await readBody(req, schema);
  const db = adminClient();
  await closeExpiredSessions({ staffUserId: actor.id, subjectIds: [body.subjectId] });
  const secret = generateSessionSecret();
  const { data, error } = await db.rpc("create_lecture_meeting_multi", {
    p_subject_id: body.subjectId,
    p_group_ids: body.groupIds,
    p_section_numbers: body.sectionNumbers,
    p_hall_id: body.hallId,
    p_started_by: actor.id,
    // The RPC argument name remains unchanged for deployed signature compatibility.
    p_late_threshold_minutes: body.closeAfterMinutes,
    p_qr_period_seconds: 10,
    p_qr_secret_enc: encryptSecret(secret, parseMasterKey(serverEnv().QR_MASTER_KEY)),
    p_teaching_session_id: body.teachingSessionId,
    p_start_new_teaching_session: body.startNewTeachingSession,
  });
  if (error) {
    if (error.code === "42501") throw new ApiError(403, "forbidden", "You are not assigned to this subject or the selected cohort is unavailable.");
    logError("session.create_failed", error, { code: error.code });
    throw new ApiError(422, "session_create_failed", "Could not create the lecture meeting. Check the subject, group/section and hall.");
  }

  const result = Array.isArray(data) ? data[0] : data;
  if (!result || typeof result !== "object") throw new Error("meeting creation RPC returned no result");
  const row = result as {
    session_id?: string; teaching_session_id?: string; session_number?: number;
    closed_teaching_session_ids?: string[]; closed_session_ids?: string[]; outcome?: string;
  };
  if (row.outcome === "session_already_open") {
    throw new ApiError(409, "session_already_open", "You already have an active meeting for this staff account and subject. Close it before continuing a numbered session, or start a new numbered session to close the previous one.");
  }
  if (row.outcome !== "created" || !row.session_id || !row.teaching_session_id) {
    throw new ApiError(422, "session_create_failed", "Could not create the lecture meeting.");
  }

  const closedMeetings = row.closed_session_ids ?? [];
  const closedTeachingSessions = row.closed_teaching_session_ids ?? [];
  for (const closedId of closedMeetings) {
    await broadcastToSession(closedId, "session", { status: "closed", reason: "new_numbered_session_started" }).catch((broadcastError) => {
      logError("session.auto_close_broadcast_failed", broadcastError, { sessionId: closedId });
    });
  }

  const workbookResults = [];
  let meetingSyncFailed = false;
  // Re-sync every closed meeting in each logical session, not only meetings
  // auto-closed by this request. A previously failed workbook write must not
  // be turned into zeroes by finalization.
  for (const closedTeachingId of closedTeachingSessions) {
    const { data: oldMeetings, error: oldMeetingsError } = await db.from("sessions")
      .select("id").eq("teaching_session_id", closedTeachingId).eq("status", "closed").order("started_at");
    if (oldMeetingsError) {
      meetingSyncFailed = true;
      workbookResults.push({ status: "failed" as const, message: "Could not reload all meetings for the previous numbered session." });
      continue;
    }
    for (const oldMeeting of oldMeetings ?? []) {
      const sync = await applySessionToStaffWorkbook(oldMeeting.id);
      workbookResults.push(sync);
      if (sync.status === "failed" || sync.status === "busy") meetingSyncFailed = true;
    }
  }
  const finalizationResults = [];
  if (!meetingSyncFailed) {
    for (const closedTeachingId of closedTeachingSessions) {
      finalizationResults.push(await finalizeTeachingSessionWorkbook(closedTeachingId));
    }
  }

  return json({
    id: row.session_id,
    teachingSessionId: row.teaching_session_id,
    sessionNumber: row.session_number,
    closedMeetings: closedMeetings.length,
    workbookFinalizationPending: meetingSyncFailed || finalizationResults.some((item) => item.status === "failed" || item.status === "busy"),
    workbookResults: [...workbookResults, ...finalizationResults],
  }, 201);
});
