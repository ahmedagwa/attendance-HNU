import { randomUUID } from "node:crypto";
import { requireActor } from "@/lib/auth";
import { ApiError, json, route } from "@/lib/http";
import { audit } from "@/lib/audit";
import { rateLimit } from "@/lib/rate-limit";
import { cleanText } from "@/lib/validation";
import { adminClient } from "@/lib/supabase/admin";
import { backfillClosedSessionsForStaff, STAFF_ROSTER_BUCKET, STAFF_ROSTER_CONTENT_TYPE } from "@/lib/services/staff-roster-workbooks";
import { inspectXlsxWorkbook, normalizeUniversityId, XlsxInputError } from "@/lib/xlsx-zip";

// Vercel rejects request bodies above ~4.5 MB at the platform edge (413 FUNCTION_PAYLOAD_TOO_LARGE) before this code runs,
// so the app limit sits safely below it. Real rosters are far smaller.
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export const POST = route(async (request) => {
  const actor = await requireActor("lecturer");
  await rateLimit(`roster-upload:${actor.id}`, 60, 20);
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("multipart/form-data")) throw new ApiError(415, "unsupported_media_type", "Upload the workbook as a form file.");
  // A malformed multipart body makes formData() throw a TypeError: that is the caller's mistake (400), not a server fault (500).
  const form = await request.formData().catch(() => { throw new ApiError(400, "invalid_request", "The upload could not be read."); });
  const subjectId = String(form.get("subjectId") ?? "").trim();
  const file = form.get("file");
  const forcedIdHeader = cleanText(String(form.get("idColumnHeader") ?? "").slice(0, 400)).slice(0, 100) || undefined;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(subjectId)) {
    throw new ApiError(400, "invalid_subject", "Choose a valid subject.");
  }
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
    throw new ApiError(400, "file_required", "Choose the university Excel workbook first.");
  }
  if (!file.name.toLowerCase().endsWith(".xlsx")) {
    throw new ApiError(415, "xlsx_required", "Upload an Excel .xlsx file. Older .xls files must first be saved as .xlsx.");
  }
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    throw new ApiError(413, "file_too_large", "The Excel file must be smaller than 4 MB.");
  }

  const db = adminClient();
  const { data: assignment, error: assignmentError } = await db.from("subject_staff")
    .select("subject_id")
    .eq("subject_id", subjectId)
    .eq("user_id", actor.id)
    .maybeSingle();
  if (assignmentError) throw new Error(`Could not verify teaching assignment: ${assignmentError.message}`);
  if (!assignment) throw new ApiError(403, "subject_not_assigned", "You can upload a roster only for a subject assigned to you.");

  const { data: existing, error: existingError } = await db.from("staff_roster_workbooks")
    .select("*")
    .eq("staff_user_id", actor.id)
    .eq("subject_id", subjectId)
    .maybeSingle();
  if (existingError) throw new Error(`Could not check the existing roster workbook: ${existingError.message}`);

  const buffer = Buffer.from(await file.arrayBuffer());
  // Cheap content sniff before the heavier parser: an .xlsx is a ZIP archive ("PK\x03\x04"). The extension alone proves nothing.
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw new ApiError(422, "invalid_roster_workbook", "That file is not a valid .xlsx workbook.");
  let inspection;
  try { inspection = inspectXlsxWorkbook(buffer, forcedIdHeader); }
  catch (error) {
    if (error instanceof XlsxInputError) throw new ApiError(422, "invalid_roster_workbook", error.message);
    throw error;
  }
  const { data: existingEnrollments, error: enrollmentError } = await db.from("enrollments")
    .select("student_id, group_id, student:profiles(university_id), group:student_groups(group_code)")
    .eq("subject_id", subjectId);
  if (enrollmentError) throw new Error(`Could not load current subject enrollment: ${enrollmentError.message}`);
  const enrollmentByUniversityId = new Map<string, { studentId: string; groupId: string; groupNumber: number | null }>();
  for (const row of (existingEnrollments ?? []) as unknown as Array<{
    student_id: string; group_id: string; student: { university_id: string } | null; group: { group_code: string } | null;
  }>) {
    const universityId = normalizeUniversityId(row.student?.university_id);
    if (!universityId) throw new ApiError(422, "student_id_missing", "Every enrolled student must have a university ID before importing the complete subject roster.");
    if (enrollmentByUniversityId.has(universityId)) throw new ApiError(422, "duplicate_enrollment_id", `More than one enrolled student has the normalized university ID ${universityId}. Correct the student records first.`);
    const digits = String(row.group?.group_code ?? "").match(/\d+/)?.[0];
    enrollmentByUniversityId.set(universityId, {
      studentId: row.student_id,
      groupId: row.group_id,
      groupNumber: digits ? Number(digits) : null,
    });
  }
  const { data: configuredGroups, error: groupError } = await db.from("student_groups")
    .select("id, group_code");
  if (groupError) throw new Error(`Could not load configured student groups: ${groupError.message}`);
  const groupIdsByNumber = new Map<number, Set<string>>();
  for (const row of (configuredGroups ?? []) as Array<{ id: string; group_code: string }>) {
    const digits = String(row.group_code ?? "").match(/\d+/)?.[0];
    if (!digits) continue;
    const number = Number(digits);
    if (number !== 1 && number !== 2) continue;
    const list = groupIdsByNumber.get(number) ?? new Set<string>();
    list.add(row.id);
    groupIdsByNumber.set(number, list);
  }
  const enrollmentUpdates: Array<{ subject_id: string; student_id: string; group_id: string; section_number: number }> = [];
  const notEnrolled: string[] = [];
  for (const rosterStudent of inspection.rosterAssignments) {
    const current = enrollmentByUniversityId.get(rosterStudent.universityId);
    if (!current) { notEnrolled.push(rosterStudent.universityId); continue; }
    let groupId = current.groupNumber === rosterStudent.groupNumber ? current.groupId : "";
    if (!groupId) {
      const candidates = [...(groupIdsByNumber.get(rosterStudent.groupNumber) ?? new Set<string>())];
      if (candidates.length !== 1) {
        throw new ApiError(422, "group_mapping_ambiguous", `Group ${rosterStudent.groupNumber} must match exactly one configured student group. Check the group codes on the Academics page.`);
      }
      groupId = candidates[0];
    }
    enrollmentUpdates.push({
      subject_id: subjectId,
      student_id: current.studentId,
      group_id: groupId,
      section_number: rosterStudent.sectionNumber,
    });
  }
  if (notEnrolled.length) {
    const shown = notEnrolled.slice(0, 8).join(", ");
    throw new ApiError(422, "roster_students_not_enrolled", `The workbook contains ${notEnrolled.length} student(s) who are not enrolled in this subject. Enrol them on the Academics page first. Examples: ${shown}${notEnrolled.length > 8 ? " …" : ""}`);
  }
  const uploadedIds = new Set(inspection.rosterAssignments.map((item) => item.universityId));
  const missingFromWorkbook = [...enrollmentByUniversityId.keys()].filter((id) => !uploadedIds.has(id));
  if (missingFromWorkbook.length) {
    const shown = missingFromWorkbook.slice(0, 8).join(", ");
    throw new ApiError(422, "roster_incomplete", `The workbook is missing ${missingFromWorkbook.length} student(s) enrolled in this subject. A complete roster is required. Examples: ${shown}${missingFromWorkbook.length > 8 ? " …" : ""}`);
  }
  const path = `${actor.id}/${subjectId}/${randomUUID()}.xlsx`;
  const safeName = cleanText(file.name).replace(/[\\/:*?"<>|]/g, "_").slice(0, 180) || "university-roster.xlsx";
  const lockToken = existing ? randomUUID() : null;
  let uploadedNewFile = false;
  let savedId = "";

  // Serialize replacement with session-close updates. Without this lock, a
  // session could write to the old workbook while this route swaps its file.
  if (existing && lockToken) {
    const { data: acquired, error: lockError } = await db.rpc("acquire_staff_roster_workbook_lock", {
      p_workbook_id: existing.id,
      p_lock_token: lockToken,
    });
    if (lockError) throw new Error(`Could not lock your existing Excel workbook: ${lockError.message}`);
    if (!acquired) throw new ApiError(409, "workbook_busy", "Your Excel workbook is currently being updated. Try replacing it again after that update finishes.");
  }

  try {
    const { error: storageError } = await db.storage.from(STAFF_ROSTER_BUCKET).upload(
      path,
      new Uint8Array(buffer),
      { contentType: STAFF_ROSTER_CONTENT_TYPE, upsert: false, cacheControl: "0" },
    );
    if (storageError) throw new Error(`Could not store the Excel workbook: ${storageError.message}`);
    uploadedNewFile = true;

    const workbookFields = {
      storage_path: path,
      original_filename: safeName,
      worksheet_name: inspection.sheetName,
      worksheet_path: inspection.worksheetPath,
      header_row: inspection.headerRow,
      id_column: inspection.idColumn,
      id_header: inspection.idHeader,
      next_column_number: inspection.maxColumn + 1,
      updated_at: new Date().toISOString(),
    };

    if (existing && lockToken) {
      const { data: updated, error: updateError } = await db.from("staff_roster_workbooks")
        .update(workbookFields)
        .eq("id", existing.id)
        .eq("sync_lock_token", lockToken)
        .select("id")
        .maybeSingle();
      if (updateError || !updated) throw new Error(`Could not replace your roster settings: ${updateError?.message ?? "The workbook update lock was lost."}`);
      savedId = updated.id;
    } else {
      const { data: inserted, error: insertError } = await db.from("staff_roster_workbooks")
        .insert({ staff_user_id: actor.id, subject_id: subjectId, ...workbookFields })
        .select("id")
        .single();
      if (insertError || !inserted) {
        if (insertError?.code === "23505") throw new ApiError(409, "workbook_already_uploaded", "A workbook was uploaded for this subject at the same time. Refresh the page and try again.");
        throw new Error(`Could not save the roster workbook settings: ${insertError?.message ?? "No workbook record was returned"}`);
      }
      savedId = inserted.id;
    }

    // Cohort updates and mapping-history reset happen in one database
    // transaction. An invalid student/group/section aborts the whole import.
    const { data: importedCount, error: importError } = await db.rpc("commit_staff_roster_import", {
      p_workbook_id: savedId,
      p_assignments: inspection.rosterAssignments.map((item) => ({
        universityId: item.universityId,
        groupNumber: item.groupNumber,
        sectionNumber: item.sectionNumber,
      })),
    });
    if (importError || Number(importedCount) !== enrollmentUpdates.length) {
      if (existing) {
        const { error: rollbackError } = await db.from("staff_roster_workbooks").update({
          storage_path: existing.storage_path,
          original_filename: existing.original_filename,
          worksheet_name: existing.worksheet_name,
          worksheet_path: existing.worksheet_path,
          header_row: existing.header_row,
          id_column: existing.id_column,
          id_header: existing.id_header,
          next_column_number: existing.next_column_number,
          updated_at: existing.updated_at,
        }).eq("id", existing.id).eq("sync_lock_token", lockToken);
        if (rollbackError) throw new Error(`Roster import failed and the previous workbook settings could not be restored: ${rollbackError.message}`);
      } else {
        const { error: deleteError } = await db.from("staff_roster_workbooks").delete().eq("id", savedId);
        if (deleteError) throw new Error(`Roster import failed and the new workbook record could not be removed: ${deleteError.message}`);
      }
      if (importError?.code === "22023" || importError?.code === "P0002") {
        throw new ApiError(422, "roster_cohort_import_failed", "The roster could not be imported. Check that every student is already enrolled and that each Group No. matches its Section No.");
      }
      throw new Error(`Could not import group and section numbers from the roster: ${importError?.message ?? "The database updated an unexpected number of students."}`);
    }

    if (existing?.storage_path && existing.storage_path !== path) {
      await db.storage.from(STAFF_ROSTER_BUCKET).remove([existing.storage_path]);
    }
  } catch (error) {
    if (uploadedNewFile) await db.storage.from(STAFF_ROSTER_BUCKET).remove([path]);
    throw error;
  } finally {
    if (existing && lockToken) {
      await db.rpc("release_staff_roster_workbook_lock", { p_workbook_id: existing.id, p_lock_token: lockToken });
    }
  }

  const backfill = await backfillClosedSessionsForStaff(actor.id, subjectId);
  await audit(actor.id, "roster_workbook.uploaded", "subject", subjectId, {
    workbook_id: savedId,
    filename: safeName,
    worksheet: inspection.sheetName,
    id_header: inspection.idHeader,
    students: inspection.studentIds.length,
    section_assignments_imported: enrollmentUpdates.length,
    historical_sessions_updated: backfill.updated,
    historical_sessions_failed: backfill.failed,
  });

  return json({
    ok: true,
    filename: safeName,
    subjectId,
    worksheet: inspection.sheetName,
    idHeader: inspection.idHeader,
    students: inspection.studentIds.length,
    cohortAssignmentsUpdated: enrollmentUpdates.length,
    sessionsFound: backfill.sessionsFound,
    sessionsUpdated: backfill.updated,
    sessionsFailed: backfill.failed,
    sessionsBusy: backfill.busy,
    finalizationsPending: backfill.finalizationsPending,
  }, 201);
});
