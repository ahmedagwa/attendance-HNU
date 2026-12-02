import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route, type IdCtx } from "@/lib/http";
import { auditStrict } from "@/lib/audit";
import { text } from "@/lib/validation";
import { isUuid } from "@/lib/ids";
import { broadcastToSession } from "@/lib/realtime";
import { requireSessionManager } from "@/lib/services/session-access";
import { syncAttendanceCorrectionToStaffWorkbook } from "@/lib/services/staff-roster-workbooks";
import { logError } from "@/lib/log";

const schema = z.strictObject({ decision: z.enum(["approve", "dismiss", "reject"]), note: text(0, 300).optional() });

export const POST = route<IdCtx>(async (req, { params }) => {
  const actor = await requireActor("lecturer", "admin");
  const id = (await params).id;
  const { decision, note } = await readBody(req, schema);
  if (!isUuid(id)) throw new ApiError(404, "not_found");

  const db = adminClient();
  const { data: flag, error: lookupError } = await db.from("attendance_flags")
    .select("id, session_id, status").eq("id", id).maybeSingle();
  if (lookupError) throw new ApiError(503, "review_unavailable", "The review item could not be loaded. Try again.");
  if (!flag) throw new ApiError(404, "not_found");
  const session = await requireSessionManager(actor, flag.session_id);
  if (flag.status !== "open") throw new ApiError(409, "already_resolved", "This flag was already resolved.");

  await auditStrict(actor.id, "flag.resolve.requested", "attendance_flag", id, { decision });
  const { data, error } = await db.rpc("resolve_attendance_flag", {
    p_flag_id: id,
    p_actor_id: actor.id,
    p_decision: decision,
    p_note: note ?? null,
  });
  if (error) throw new ApiError(503, "review_unavailable", "The review decision could not be saved. Try again.");
  const result = Array.isArray(data) ? data[0] : data;
  if (!result) throw new ApiError(503, "review_unavailable", "The review decision could not be confirmed. Try again.");

  if (result.outcome === "not_found") throw new ApiError(404, "not_found");
  if (result.outcome === "forbidden") throw new ApiError(404, "not_found");
  if (result.outcome === "already_resolved") throw new ApiError(409, "already_resolved", "This flag was already resolved.");
  if (result.outcome !== "resolved") throw new ApiError(503, "review_unavailable", "The review decision could not be confirmed. Try again.");

  let rosterWorkbookSync: { status: string; message?: string } | null = null;
  if (result.record_id && result.record_status) {
    await broadcastToSession(result.session_id, "attendance", {
      recordId: result.record_id,
      status: result.record_status,
      resolved: true,
    });
    if (session.status === "closed") {
      try {
        rosterWorkbookSync = await syncAttendanceCorrectionToStaffWorkbook(session.id);
      } catch (syncError) {
        logError("roster_workbook.flag_resolution_sync_failed", syncError, { sessionId: session.id, flagId: id });
        rosterWorkbookSync = { status: "failed", message: "The review decision was saved, but the workbook could not be updated. Retry the Excel update from the closed session page." };
      }
    }
  }
  return json({
    ok: true,
    status: decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "dismissed",
    rosterWorkbookSync,
  });
});
