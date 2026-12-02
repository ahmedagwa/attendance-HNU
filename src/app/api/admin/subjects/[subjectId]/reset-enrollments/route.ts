import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { ApiError, json, readBody, route } from "@/lib/http";
import { guid } from "@/lib/ids";
import { logError } from "@/lib/log";
import { adminClient } from "@/lib/supabase/admin";

const confirmationSchema = z.strictObject({
  confirmSubjectCode: z.string().trim().min(1).max(40),
});
type Ctx = { params: Promise<{ subjectId: string }> };

export const POST = route<Ctx>(async (request, { params }) => {
  const actor = await requireActor("admin");
  const { subjectId } = await params;
  const parsedId = guid.safeParse(subjectId);
  if (!parsedId.success) throw new ApiError(400, "invalid_subject", "Choose a valid subject.");
  const { confirmSubjectCode } = await readBody(request, confirmationSchema);

  const { data, error } = await adminClient().rpc("admin_reset_subject_enrollments", {
    p_subject_id: parsedId.data,
    p_actor_id: actor.id,
    p_confirm_subject_code: confirmSubjectCode,
  });

  if (error) {
    if (error.code === "P0002") throw new ApiError(404, "subject_not_found", "This subject no longer exists.");
    if (error.code === "42501") throw new ApiError(403, "forbidden", "An active administrator account is required.");
    if (error.code === "22023") throw new ApiError(409, "confirmation_mismatch", "The confirmation code does not match the subject code.");
    logError("admin.subject_enrollment_reset_failed", error, { subject_id: parsedId.data, actor_id: actor.id });
    throw new ApiError(500, "enrollment_reset_failed", "Student enrollments could not be reset.");
  }

  return json({ ok: true, removedEnrollments: Number(data ?? 0) });
});
