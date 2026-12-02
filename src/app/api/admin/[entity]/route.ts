import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { guid } from "@/lib/ids";
import { ENTITIES, enrollSchema, isEntity, unenrollSchema } from "@/lib/admin-entities";

type Ctx = { params: Promise<{ entity: string }> };

/** Administrator data management. `enrollments` is special-cased (bulk enrol by university ID). */
export const POST = route<Ctx>(async (req, { params }) => {
  const actor = await requireActor("admin");
  const entity = (await params).entity;
  const db = adminClient();

  if (entity === "enrollments") {
    const { subjectId, groupId, sectionNumber, universityIds } = await readBody(req, enrollSchema);
    const { data: students, error: studentsError } = await db.from("profiles")
      .select("id, university_id")
      .eq("role", "student")
      .in("university_id", universityIds);
    if (studentsError) throw new Error(`Could not find students for enrollment: ${studentsError.message}`);

    const found = new Map((students ?? []).map((student) => [student.university_id, student.id]));
    const studentIds = [...new Set(found.values())];
    let enrolled = 0;
    if (studentIds.length) {
      const { data, error } = await db.rpc("admin_update_subject_enrollments", {
        p_subject_id: subjectId,
        p_student_ids: studentIds,
        p_group_id: groupId ?? null,
        p_section_number: sectionNumber ?? null,
        p_set_group: groupId != null,
        p_set_section: sectionNumber != null,
      });
      if (error) {
        const detail = error.code === "22023" || error.code === "P0002" || error.code === "P0001"
          ? error.message
          : "Could not update the subject enrollments. Try again.";
        throw new ApiError(422, "enroll_failed", detail);
      }
      enrolled = Number(data ?? 0);
    }

    await audit(actor.id, "enrollment.bulk", "subject", subjectId, {
      group_id: groupId ?? null,
      section_number: sectionNumber ?? null,
      group_updated: groupId != null,
      section_updated: sectionNumber != null,
      students_updated: enrolled,
    });
    return json({ enrolled, unknown: universityIds.filter((universityId) => !found.has(universityId)) });
  }

  if (!isEntity(entity)) throw new ApiError(404, "not_found");
  const cfg = ENTITIES[entity];
  const body = await readBody(req, cfg.create as unknown as z.ZodType<Record<string, unknown>>);
  let data: { id: string } | null = null;
  let error: { code: string } | null = null;
  if (entity === "sections") {
    const result = await db.from("academic_sections").upsert(body as never, { onConflict: "section_number" }).select("id").single();
    data = result.data;
    error = result.error;
  } else {
    const result = await db.from(cfg.table).insert(body as never).select("id").single();
    data = result.data;
    error = result.error;
  }
  if (error || !data) throw new ApiError(error?.code === "23505" ? 409 : 422, "create_failed", error?.code === "23505" ? "That already exists." : "Could not save. Check the values and try again.");
  await audit(actor.id, `${entity}.created_or_restored`, cfg.table, data.id, body as Record<string, unknown>);
  return json({ id: data.id }, 201);
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  const actor = await requireActor("admin");
  const entity = (await params).entity;
  if (!isEntity(entity)) throw new ApiError(404, "not_found");
  const cfg = ENTITIES[entity];
  const { id, ...patch } = await readBody(req, (cfg.create as unknown as z.ZodObject).partial().extend({ id: guid }).strict());
  if (!Object.keys(patch).length) throw new ApiError(400, "invalid_request", "Nothing to update");
  const { error } = await adminClient().from(cfg.table).update(patch).eq("id", id);
  if (error) throw new ApiError(422, "update_failed", "Could not save. Check the values and try again.");
  await audit(actor.id, `${entity}.updated`, cfg.table, id, patch as Record<string, unknown>);
  return json({ ok: true });
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const actor = await requireActor("admin");
  const entity = (await params).entity;
  const db = adminClient();

  if (entity === "enrollments") {
    const { subjectId, studentId } = await readBody(req, unenrollSchema);
    const { error } = await db.from("enrollments").delete().eq("subject_id", subjectId).eq("student_id", studentId);
    if (error) throw new ApiError(422, "enrollment_delete_failed", "Could not remove this enrollment.");
    await audit(actor.id, "enrollment.removed", "subject", subjectId, { student_id: studentId });
    return json({ ok: true });
  }

  if (entity !== "groups" && entity !== "halls" && entity !== "sections") {
    throw new ApiError(405, "method_not_allowed", "This resource cannot be deleted here.");
  }
  const { id } = await readBody(req, z.strictObject({ id: guid }));
  const { data, error } = await db.rpc("admin_remove_academic_resource", {
    p_resource_type: entity,
    p_resource_id: id,
  });
  if (error) {
    if (error.code === "P0002") throw new ApiError(404, "resource_not_found", "This academic resource no longer exists.");
    throw new ApiError(422, "resource_delete_failed", "Could not remove this resource. Refresh and try again.");
  }
  const result = data as { status?: string; reference_count?: number } | null;
  const status = result?.status ?? "deactivated";
  await audit(actor.id, `${entity}.${status}`, entity, id, { reference_count: result?.reference_count ?? 0 });
  return json({ status, referenceCount: result?.reference_count ?? 0 });
});
