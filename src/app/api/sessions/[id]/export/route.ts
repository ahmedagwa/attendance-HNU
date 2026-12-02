import { requireActor } from "@/lib/auth";
import { ApiError, route, type IdCtx } from "@/lib/http";
import { audit } from "@/lib/audit";
import { safeFilenamePart } from "@/lib/validation";
import { requireSessionManager } from "@/lib/services/session-access";
import { loadRoster } from "@/lib/services/roster";
import { csvCell } from "@/lib/csv";

export const GET = route<IdCtx>(async (_req, { params }) => {
  const actor = await requireActor("lecturer", "admin");
  const session = await requireSessionManager(actor, (await params).id);
  const roster = await loadRoster(session);
  if (!roster.length) throw new ApiError(404, "empty", "Nothing to export");
  const head = ["university_id", "full_name", "group", "section", "attendance"];
  const lines = [head.join(","), ...roster.map((r) => [
    r.universityId,
    r.fullName,
    r.groupCode,
    r.sectionNumber ?? "",
    r.status === "present" || r.status === "late" ? "1" : "0",
  ].map(csvCell).join(","))];
  await audit(actor.id, "attendance.exported", "session", session.id, { rows: roster.length });
  return new Response("\uFEFF" + lines.join("\r\n"), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="attendance-${safeFilenamePart(session.subject.code)}-${session.started_at.slice(0, 10).replace(/[^0-9-]/g, "")}.csv"`, "Cache-Control": "no-store" },
  });
});
