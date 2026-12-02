import "server-only";
import { logError } from "@/lib/log";
import type { adminClient } from "@/lib/supabase/admin";

const SUBJECT_ROSTER_BUCKET = "staff-rosters";
type AdminDb = ReturnType<typeof adminClient>;

/** Removes queued private roster files. Failed rows remain for the daily cron retry. */
export async function processSubjectStorageCleanup(
  db: AdminDb,
  options: { jobId?: string; limit?: number } = {},
): Promise<{ removed: number; pending: number }> {
  let query = db.from("subject_storage_cleanup_queue").select("id, storage_path");
  if (options.jobId) query = query.eq("job_id", options.jobId);

  const { data, error } = await query
    .order("created_at", { ascending: true })
    .limit(options.limit ?? 100);
  if (error) throw new Error(`Could not read subject storage cleanup queue: ${error.message}`);
  const rows = data ?? [];
  if (!rows.length) return { removed: 0, pending: 0 };

  const ids = rows.map((row) => row.id);
  const paths = rows.map((row) => row.storage_path);
  const countPending = async (fallback: number) => {
    let countQuery = db.from("subject_storage_cleanup_queue").select("id", { count: "exact", head: true });
    if (options.jobId) countQuery = countQuery.eq("job_id", options.jobId);
    const { count, error: countError } = await countQuery;
    return countError ? fallback : (count ?? 0);
  };
  const { error: storageError } = await db.storage.from(SUBJECT_ROSTER_BUCKET).remove(paths);

  if (storageError) {
    const { error: updateError } = await db
      .from("subject_storage_cleanup_queue")
      .update({ last_error: "Storage removal failed; the daily maintenance job will retry." })
      .in("id", ids);
    if (updateError) logError("subject.storage_cleanup_queue_update_failed", updateError, { count: ids.length });
    logError("subject.storage_cleanup_failed", storageError, { count: paths.length, job_id: options.jobId ?? null });
    return { removed: 0, pending: await countPending(rows.length) };
  }

  const { error: queueError } = await db
    .from("subject_storage_cleanup_queue")
    .delete()
    .in("id", ids);
  if (queueError) {
    // Storage objects have already been removed. Retrying removal is safe, so
    // leave the queue rows for the next cron run rather than losing the trail.
    logError("subject.storage_cleanup_queue_delete_failed", queueError, { count: ids.length });
    return { removed: paths.length, pending: await countPending(rows.length) };
  }

  return { removed: paths.length, pending: await countPending(0) };
}
