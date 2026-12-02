import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { logError } from "@/lib/log";
import { processSubjectStorageCleanup } from "@/lib/services/subject-storage-cleanup";

const schema = z.strictObject({
  confirmation: z.literal("RESET SEMESTER"),
  resetEnrollments: z.boolean().default(false),
});

type ResetResult = {
  job_id: string;
  deleted_sessions: number;
  deleted_teaching_sessions: number;
  deleted_timetable_entries: number;
  deleted_workbooks: number;
  queued_workbook_files: number;
  deleted_enrollments: number;
  enrollments_preserved: boolean;
};

export const POST = route(async (req) => {
  const actor = await requireActor("admin");
  const body = await readBody(req, schema);
  const db = adminClient();

  const { data, error } = await db.rpc("admin_reset_semester", {
    p_actor_id: actor.id,
    p_confirmation: body.confirmation,
    p_reset_enrollments: body.resetEnrollments,
  });

  if (error) {
    if (error.code === "42501") throw new ApiError(403, "forbidden", "An active administrator is required.");
    if (error.code === "22023") throw new ApiError(422, "reset_confirmation_invalid", error.message);
    logError("semester_reset.database_failed", error, { code: error.code });
    throw new ApiError(500, "semester_reset_failed", "The server could not confirm the reset. Refresh the dashboard and check the audit log before trying again.");
  }

  const result = data as ResetResult;
  let storageFilesRemoved = 0;
  let storageFilesPending = Number(result.queued_workbook_files ?? 0);

  if (result.job_id) {
    try {
      const cleanup = await processSubjectStorageCleanup(db, { jobId: result.job_id, limit: 100 });
      storageFilesRemoved = cleanup.removed;
      storageFilesPending = cleanup.pending;
    } catch (cleanupError) {
      // The database reset is already committed. Keep the cleanup queue rows so
      // the daily maintenance job can retry without reporting a false reset failure.
      logError("semester_reset.storage_cleanup_failed", cleanupError, { job_id: result.job_id });
    }
  }

  return json({
    ...result,
    storage_files_removed: storageFilesRemoved,
    storage_files_pending: storageFilesPending,
  });
});
