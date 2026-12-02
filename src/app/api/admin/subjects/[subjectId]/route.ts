import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { ApiError, json, readBody, route } from "@/lib/http";
import { guid } from "@/lib/ids";
import { logError } from "@/lib/log";
import { adminClient } from "@/lib/supabase/admin";
import { processSubjectStorageCleanup } from "@/lib/services/subject-storage-cleanup";

const confirmationSchema = z.strictObject({
  confirmSubjectCode: z.string().trim().min(1).max(40),
});
type Ctx = { params: Promise<{ subjectId: string }> };

export const DELETE = route<Ctx>(async (request, { params }) => {
  const actor = await requireActor("admin");
  const { subjectId } = await params;
  const parsedId = guid.safeParse(subjectId);
  if (!parsedId.success) throw new ApiError(400, "invalid_subject", "Choose a valid subject.");
  const { confirmSubjectCode } = await readBody(request, confirmationSchema);

  const db = adminClient();
  const { data, error } = await db.rpc("admin_delete_subject_complete", {
    p_subject_id: parsedId.data,
    p_actor_id: actor.id,
    p_confirm_subject_code: confirmSubjectCode,
  });

  if (error) {
    if (error.code === "P0002") throw new ApiError(404, "subject_not_found", "This subject no longer exists.");
    if (error.code === "42501") throw new ApiError(403, "forbidden", "An active administrator account is required.");
    if (error.code === "22023") throw new ApiError(409, "confirmation_mismatch", "The confirmation code does not match the subject code.");
    logError("admin.subject_delete_failed", error, { subject_id: parsedId.data, actor_id: actor.id });
    throw new ApiError(500, "subject_delete_failed", "The subject could not be deleted. No partial database deletion was committed.");
  }

  const summary = data as Record<string, unknown>;
  const jobId = typeof summary?.job_id === "string" ? summary.job_id : null;
  let storageCleanupPending = Number(summary?.queued_storage_files ?? 0);
  if (jobId) {
    try {
      const cleanup = await processSubjectStorageCleanup(db, { jobId, limit: 100 });
      storageCleanupPending = cleanup.pending;
    } catch (cleanupError) {
      logError("admin.subject_storage_cleanup_deferred", cleanupError, { job_id: jobId });
    }
  }

  return json({
    ok: true,
    subjectCode: String(summary?.subject_code ?? ""),
    deletedEnrollments: Number(summary?.deleted_enrollments ?? 0),
    deletedMeetings: Number(summary?.deleted_meetings ?? 0),
    deletedTeachingSessions: Number(summary?.deleted_teaching_sessions ?? 0),
    deletedWorkbooks: Number(summary?.deleted_workbooks ?? 0),
    storageCleanupPending,
  });
});
