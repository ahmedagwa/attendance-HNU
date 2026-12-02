import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route, type IdCtx } from "@/lib/http";
import { auditStrict } from "@/lib/audit";
import { broadcastToSession } from "@/lib/realtime";
import { requireSessionManager } from "@/lib/services/session-access";

export const POST = route<IdCtx>(async (req, { params }) => {
  const actor = await requireActor("lecturer", "admin");
  const { paused } = await readBody(req, z.strictObject({ paused: z.boolean() }));
  const session = await requireSessionManager(actor, (await params).id);
  if (session.status === "closed") throw new ApiError(409, "session_closed", "This session is closed.");

  await auditStrict(actor.id, paused ? "session.pause.requested" : "session.resume.requested", "session", session.id);
  const { data, error } = await adminClient().rpc("set_session_paused", {
    p_session_id: session.id,
    p_actor_id: actor.id,
    p_paused: paused,
  });
  if (error) throw new ApiError(503, "session_update_failed", "The session status could not be updated. Try again.");
  const result = Array.isArray(data) ? data[0] : data;
  if (!result) throw new ApiError(503, "session_update_failed", "The session status could not be confirmed. Try again.");
  if (result.outcome === "closed") throw new ApiError(409, "session_closed", "This session is closed.");
  if (result.outcome === "not_found" || result.outcome === "forbidden") throw new ApiError(404, "not_found");
  if (result.outcome !== "updated") throw new ApiError(503, "session_update_failed", "The session status could not be confirmed. Try again.");

  await broadcastToSession(session.id, "session", { status: result.new_status });
  return json({ ok: true, status: result.new_status });
});
