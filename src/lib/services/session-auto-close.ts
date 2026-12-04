import "server-only";
import { adminClient } from "../supabase/admin";
import { audit } from "../audit";
import { logError } from "../log";
import { broadcastToSession } from "../realtime";
import { applySessionToStaffWorkbook } from "./staff-roster-workbooks";

type SessionForExpiry = {
  id: string;
  status: "active" | "paused" | "closed";
  started_at: string;
  started_by: string;
  auto_close_after_minutes: number | null;
};

/** Close an expired physical meeting once and sync its attendance to the starter's workbook. */
export async function closeSessionIfExpired(sessionId: string, now = new Date()): Promise<boolean> {
  const db = adminClient();
  const { data, error } = await db.from("sessions")
    .select("id, status, started_at, started_by, auto_close_after_minutes")
    .eq("id", sessionId)
    .maybeSingle();
  if (error) throw new Error(`Could not check the meeting close time: ${error.message}`);
  if (!data) return false;

  const session = data as SessionForExpiry;
  if (session.status === "closed" || session.auto_close_after_minutes == null) return false;
  const deadline = new Date(session.started_at).getTime() + session.auto_close_after_minutes * 60_000;
  if (!Number.isFinite(deadline) || now.getTime() < deadline) return false;

  const endedAt = now.toISOString();
  const { data: closed, error: closeError } = await db.from("sessions")
    .update({ status: "closed", ended_at: endedAt })
    .eq("id", session.id)
    .in("status", ["active", "paused"])
    .select("id")
    .maybeSingle();
  if (closeError) throw new Error(`Could not automatically close the meeting: ${closeError.message}`);
  if (!closed) return false;

  await audit(session.started_by, "session.auto_closed", "session", session.id, {
    auto_close_after_minutes: session.auto_close_after_minutes,
    started_at: session.started_at,
    ended_at: endedAt,
  });
  await broadcastToSession(session.id, "session", { status: "closed", reason: "automatic_timeout" })
    .catch((error) => logError("session.auto_close_broadcast_failed", error, { sessionId: session.id }));

  try {
    const result = await applySessionToStaffWorkbook(session.id);
    if (result.status === "failed" || result.status === "busy") {
      await audit(session.started_by, "roster_workbook.auto_close_sync_failed", "session", session.id, {
        reason: result.message ?? result.status,
      });
    }
  } catch (error) {
    logError("roster_workbook.auto_close_sync_failed", error, { sessionId: session.id });
    await audit(session.started_by, "roster_workbook.auto_close_sync_failed", "session", session.id, {
      reason: error instanceof Error ? error.message.slice(0, 300) : "Workbook sync failed",
    });
  }
  return true;
}

/** Process expired meetings, optionally limited to one staff member and/or subject set. */
export async function closeExpiredSessions(options: { staffUserId?: string; subjectIds?: string[] } = {}): Promise<number> {
  const db = adminClient();
  let query = db.from("sessions").select("id")
    .in("status", ["active", "paused"])
    .not("auto_close_after_minutes", "is", null);
  if (options.staffUserId) query = query.eq("started_by", options.staffUserId);
  if (options.subjectIds) {
    if (!options.subjectIds.length) return 0;
    query = query.in("subject_id", options.subjectIds);
  }
  const { data, error } = await query;
  if (error) throw new Error(`Could not load meetings due for automatic closure: ${error.message}`);

  let closed = 0;
  for (const row of data ?? []) {
    if (await closeSessionIfExpired(row.id)) closed++;
  }
  return closed;
}
