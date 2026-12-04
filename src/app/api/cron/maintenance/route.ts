import { createHash, timingSafeEqual } from "node:crypto";
import { adminClient } from "@/lib/supabase/admin";
import { serverEnv } from "@/lib/env";
import { ApiError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { logError } from "@/lib/log";
import { processSubjectStorageCleanup } from "@/lib/services/subject-storage-cleanup";
import { closeExpiredSessions } from "@/lib/services/session-auto-close";

/** Daily job (Vercel Cron): purge raw GPS past the retention window and stale rate-limit rows. */
export const GET = route(async (req) => {
  const secret = serverEnv().CRON_SECRET;
  const header = req.headers.get("authorization") ?? "";
  // Only the exact "Bearer <secret>" scheme is accepted. Both sides are hashed first so the comparison is constant-time
  // regardless of length (a plain length check would leak the secret's length).
  const given = header.startsWith("Bearer ") ? header.slice(7) : null;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  if (!secret || secret.length < 16 || given === null || !timingSafeEqual(digest(given), digest(secret))) throw new ApiError(401, "unauthenticated");

  const db = adminClient();
  const sessionsAutoClosed = await closeExpiredSessions();
  const days = serverEnv().GPS_RETENTION_DAYS;
  const { data: purged, error: gpsErr } = await db.rpc("purge_raw_gps", { p_retention: `${days} days` });
  const { data: limits, error: limitErr } = await db.rpc("purge_rate_limits");
  // Fail loudly so Vercel marks the cron run as failed instead of silently skipping retention.
  if (gpsErr || limitErr) throw new Error("maintenance failed: " + (gpsErr ?? limitErr)?.message);
  let subjectStorageFilesRemoved = 0;
  let subjectStorageFilesPending: number | null = 0;
  try {
    const cleanup = await processSubjectStorageCleanup(db, { limit: 100 });
    subjectStorageFilesRemoved = cleanup.removed;
    subjectStorageFilesPending = cleanup.pending;
  } catch (cleanupError) {
    subjectStorageFilesPending = null;
    logError("maintenance.subject_storage_cleanup_failed", cleanupError);
  }

  await audit(null, "maintenance.ran", "system", null, {
    sessions_auto_closed: sessionsAutoClosed,
    gps_rows_purged: purged,
    rate_limit_rows_purged: limits,
    subject_storage_files_removed: subjectStorageFilesRemoved,
    subject_storage_files_pending: subjectStorageFilesPending,
    retention_days: days,
  });
  return json({ sessionsAutoClosed, gpsRowsPurged: purged, rateLimitRowsPurged: limits, subjectStorageFilesRemoved, subjectStorageFilesPending });
});
