import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, route, type IdCtx } from "@/lib/http";
import {
  applySessionToStaffWorkbook,
  finalizeTeachingSessionWorkbook,
} from "@/lib/services/staff-roster-workbooks";

/** Retry a closed numbered session's workbook sync; only its original owner may do this. */
export const POST = route<IdCtx>(async (_request, { params }) => {
  const actor = await requireActor("lecturer");
  const id = (await params).id;
  const db = adminClient();
  const { data: teaching, error: teachingError } = await db.from("teaching_sessions")
    .select("id, staff_user_id, subject_id, session_number, status")
    .eq("id", id)
    .eq("staff_user_id", actor.id)
    .maybeSingle();
  if (teachingError) throw new ApiError(503, "workbook_unavailable", "The numbered session could not be loaded.");
  if (!teaching) throw new ApiError(404, "not_found");
  if (teaching.status !== "closed") throw new ApiError(409, "session_not_closed", "Start a new numbered session before finalizing this workbook column.");

  const { data: meetings, error: meetingsError } = await db.from("sessions")
    .select("id")
    .eq("teaching_session_id", teaching.id)
    .eq("status", "closed")
    .order("started_at", { ascending: true });
  if (meetingsError) throw new ApiError(503, "workbook_unavailable", "The numbered session's meetings could not be loaded.");

  const results = [];
  for (const meeting of meetings ?? []) {
    const result = await applySessionToStaffWorkbook(meeting.id);
    results.push(result);
    if (result.status === "failed") {
      throw new ApiError(503, "workbook_sync_failed", result.message ?? "A meeting could not be written to your workbook. Try again.");
    }
    if (result.status === "busy") {
      throw new ApiError(409, "workbook_busy", result.message ?? "Your workbook is being updated. Try again shortly.");
    }
  }

  const finalized = await finalizeTeachingSessionWorkbook(teaching.id);
  if (finalized.status === "failed") throw new ApiError(503, "workbook_finalize_failed", finalized.message ?? "The workbook column could not be finalized.");
  if (finalized.status === "busy") throw new ApiError(409, "workbook_busy", finalized.message ?? "Your workbook is being updated. Try again shortly.");
  return json({ ok: true, sessionNumber: teaching.session_number, meetings: results.length, workbook: finalized });
});
