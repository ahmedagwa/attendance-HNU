import "server-only";
import { randomUUID } from "node:crypto";
import { adminClient } from "../supabase/admin";
import { audit } from "../audit";
import { loadRoster } from "./roster";
import {
  findExistingSessionColumn,
  normalizeUniversityId,
  writeAttendanceColumn,
  fillBlankAttendanceWithZero,
  type XlsxInspection,
} from "../xlsx-zip";

export const STAFF_ROSTER_BUCKET = "staff-rosters";
export const STAFF_ROSTER_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type StaffRosterWorkbook = {
  id: string;
  staff_user_id: string;
  subject_id: string;
  storage_path: string;
  original_filename: string;
  worksheet_name: string;
  worksheet_path: string;
  header_row: number;
  id_column: number;
  id_header: string;
  next_column_number: number;
};

export type SyncResult = {
  status: "updated" | "not_configured" | "busy" | "failed";
  sessionNumber?: number;
  matched?: number;
  filled?: number;
  missingFromWorkbook?: number;
  message?: string;
};

function inspectionFromWorkbook(workbook: StaffRosterWorkbook): XlsxInspection {
  return {
    sheetName: workbook.worksheet_name,
    worksheetPath: workbook.worksheet_path,
    headerRow: workbook.header_row,
    idColumn: workbook.id_column,
    idHeader: workbook.id_header,
    maxColumn: workbook.next_column_number - 1,
    maxRow: 0,
    studentIds: [],
    rosterAssignments: [],
  };
}

async function loadStaffWorkbook(staffUserId: string, subjectId: string) {
  const db = adminClient();
  const { data, error } = await db.from("staff_roster_workbooks")
    .select("*")
    .eq("staff_user_id", staffUserId)
    .eq("subject_id", subjectId)
    .maybeSingle();
  if (error) throw new Error(`Could not load the staff Excel roster: ${error.message}`);
  return data ? data as StaffRosterWorkbook : null;
}

async function acquireWorkbookLock(workbookId: string) {
  const db = adminClient();
  const lockToken = randomUUID();
  const { data, error } = await db.rpc("acquire_staff_roster_workbook_lock", {
    p_workbook_id: workbookId,
    p_lock_token: lockToken,
  });
  if (error) throw new Error(`Could not lock the staff Excel roster: ${error.message}`);
  return data ? lockToken : null;
}

async function downloadWorkbook(workbook: StaffRosterWorkbook) {
  const db = adminClient();
  const { data, error } = await db.storage.from(STAFF_ROSTER_BUCKET).download(workbook.storage_path);
  if (error || !data) throw new Error(`Could not download the staff Excel workbook: ${error?.message ?? "File not found"}`);
  return Buffer.from(await data.arrayBuffer());
}

async function reserveTeachingSessionColumn(
  workbook: StaffRosterWorkbook,
  teachingSessionId: string,
  lockToken: string,
  original: Buffer,
) {
  const db = adminClient();
  const { data: teaching, error: teachingError } = await db.from("teaching_sessions")
    .select("session_number")
    .eq("id", teachingSessionId)
    .maybeSingle();
  if (teachingError || !teaching) throw new Error(`Could not load the workbook session number: ${teachingError?.message ?? "Teaching session not found"}`);
  const inspection = inspectionFromWorkbook(workbook);
  const { data, error } = await db.rpc("claim_staff_roster_workbook_teaching_session_column", {
    p_workbook_id: workbook.id,
    p_teaching_session_id: teachingSessionId,
    p_lock_token: lockToken,
    p_existing_column: findExistingSessionColumn(original, inspection, teaching.session_number),
  });
  if (error) throw new Error(`Could not reserve the Excel session column: ${error.message}`);
  const reservation = Array.isArray(data) ? data[0] : data;
  if (!reservation) throw new Error("The database did not return an Excel session column reservation.");
  return reservation as { session_number: number; column_number: number; sync_status: string };
}

/**
 * Write one physical meeting into its parent logical Session N column.
 * Only the students in this meeting's selected group/section are touched.
 */
export async function applySessionToStaffWorkbook(sessionId: string): Promise<SyncResult> {
  const db = adminClient();
  try {
    const { data: session, error: sessionError } = await db.from("sessions")
      .select("id, subject_id, group_id, section_number, teaching_session_id, started_by, status")
      .eq("id", sessionId)
      .maybeSingle();
    if (sessionError) throw new Error(`Could not load session for Excel update: ${sessionError.message}`);
    if (!session || session.status !== "closed") {
      return { status: "failed", message: "The meeting must be closed before its Excel attendance can be written." };
    }
    if (!session.started_by || !session.teaching_session_id) {
      return { status: "not_configured", message: "The original teaching staff or numbered session is unavailable." };
    }

    const workbook = await loadStaffWorkbook(session.started_by, session.subject_id);
    if (!workbook) return { status: "not_configured" };
    const lockToken = await acquireWorkbookLock(workbook.id);
    if (!lockToken) return { status: "busy", message: "This staff workbook is being updated by another meeting." };

    let reservation: { session_number: number; column_number: number; sync_status: string } | null = null;
    try {
      const original = await downloadWorkbook(workbook);
      const inspection = inspectionFromWorkbook(workbook);
      const { data: groupRows, error: groupError } = await db.from("session_groups")
        .select("group_id").eq("session_id", session.id);
      if (groupError) throw new Error(`Could not load meeting group: ${groupError.message}`);
      let groupIds = [...new Set((groupRows ?? []).map((row) => row.group_id))];
      if (!groupIds.length && session.group_id) groupIds = [session.group_id];
      if (!groupIds.length) throw new Error("No student group is attached to this meeting.");

      const { data: sectionRows, error: sectionError } = await db.from("session_sections")
        .select("section_number").eq("session_id", session.id);
      if (sectionError) throw new Error(`Could not load meeting sections: ${sectionError.message}`);
      const sectionNumbers = [...new Set((sectionRows ?? []).map((row) => Number(row.section_number)))];
      if (!sectionNumbers.length && session.section_number != null) sectionNumbers.push(Number(session.section_number));
      const roster = await loadRoster({
        id: session.id,
        subject_id: session.subject_id,
        groupIds,
        section_number: session.section_number,
        sectionNumbers,
      });
      const attendanceById = new Map<string, string>();
      for (const row of roster) {
        if (row.status === "present" || row.status === "late") attendanceById.set(normalizeUniversityId(row.universityId), "1");
        else if (row.status === "absent" || row.status === "rejected") attendanceById.set(normalizeUniversityId(row.universityId), "0");
        // A review item remains blank until it is approved/rejected or manually corrected.
      }

      reservation = await reserveTeachingSessionColumn(workbook, session.teaching_session_id, lockToken, original);
      const updated = writeAttendanceColumn(original, inspection, {
        sessionNumber: reservation.session_number,
        columnNumber: reservation.column_number,
        attendanceById,
      });
      const { error: uploadError } = await db.storage.from(STAFF_ROSTER_BUCKET).upload(
        workbook.storage_path,
        new Uint8Array(updated.buffer),
        { contentType: STAFF_ROSTER_CONTENT_TYPE, upsert: true, cacheControl: "0" },
      );
      if (uploadError) throw new Error(`Could not save the updated Excel workbook: ${uploadError.message}`);

      const { error: updateError } = await db.from("staff_roster_workbook_teaching_sessions").update({
        sync_status: "applied",
        matched_count: updated.matched,
        missing_count: updated.missingFromWorkbook,
        last_error: null,
        updated_at: new Date().toISOString(),
      }).eq("workbook_id", workbook.id).eq("teaching_session_id", session.teaching_session_id);
      if (updateError) throw new Error(`Workbook updated, but the sync record could not be saved: ${updateError.message}`);

      await audit(session.started_by, "roster_workbook.meeting_written", "session", session.id, {
        workbook_id: workbook.id,
        teaching_session_id: session.teaching_session_id,
        session_number: reservation.session_number,
        matched_count: updated.matched,
        missing_count: updated.missingFromWorkbook,
        section_number: session.section_number,
      });
      return {
        status: "updated",
        sessionNumber: reservation.session_number,
        matched: updated.matched,
        missingFromWorkbook: updated.missingFromWorkbook,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Excel roster update failed.";
      if (reservation) {
        await db.from("staff_roster_workbook_teaching_sessions").update({
          sync_status: "failed", last_error: message.slice(0, 500), updated_at: new Date().toISOString(),
        }).eq("workbook_id", workbook.id).eq("teaching_session_id", session.teaching_session_id);
      }
      await audit(session.started_by, "roster_workbook.meeting_write_failed", "session", session.id, {
        workbook_id: workbook.id,
        teaching_session_id: session.teaching_session_id,
        reason: message.slice(0, 300),
      });
      return { status: "failed", message };
    } finally {
      await db.rpc("release_staff_roster_workbook_lock", { p_workbook_id: workbook.id, p_lock_token: lockToken });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Excel roster update failed.";
    return { status: "failed", message };
  }
}

/**
 * Once a staff member starts a new numbered session, all still-empty cells in
 * the previous logical session column become numeric zero (absent). This only
 * closes the workbook column; detailed meeting records remain in the dashboard.
 */
export async function finalizeTeachingSessionWorkbook(teachingSessionId: string): Promise<SyncResult> {
  const db = adminClient();
  try {
    const { data: teaching, error: teachingError } = await db.from("teaching_sessions")
      .select("id, staff_user_id, subject_id, session_number, status")
      .eq("id", teachingSessionId).maybeSingle();
    if (teachingError) throw new Error(`Could not load numbered teaching session: ${teachingError.message}`);
    if (!teaching || teaching.status !== "closed") return { status: "failed", message: "The numbered session is not closed." };
    if (!teaching.staff_user_id) return { status: "not_configured", message: "The original teaching staff account no longer exists." };
    const workbook = await loadStaffWorkbook(teaching.staff_user_id, teaching.subject_id);
    if (!workbook) return { status: "not_configured" };
    const lockToken = await acquireWorkbookLock(workbook.id);
    if (!lockToken) return { status: "busy", message: "This staff workbook is being updated. Retry finalization shortly." };
    try {
      const original = await downloadWorkbook(workbook);
      const inspection = inspectionFromWorkbook(workbook);
      const reservation = await reserveTeachingSessionColumn(workbook, teaching.id, lockToken, original);
      const finalized = fillBlankAttendanceWithZero(original, inspection, {
        sessionNumber: reservation.session_number,
        columnNumber: reservation.column_number,
      });
      const { error: uploadError } = await db.storage.from(STAFF_ROSTER_BUCKET).upload(
        workbook.storage_path,
        new Uint8Array(finalized.buffer),
        { contentType: STAFF_ROSTER_CONTENT_TYPE, upsert: true, cacheControl: "0" },
      );
      if (uploadError) throw new Error(`Could not save the finalized workbook column: ${uploadError.message}`);

      const now = new Date().toISOString();
      const { error: mappingError } = await db.from("staff_roster_workbook_teaching_sessions").update({
        sync_status: "applied", finalized_at: now, last_error: null, updated_at: now,
      }).eq("workbook_id", workbook.id).eq("teaching_session_id", teaching.id);
      if (mappingError) throw new Error(`The workbook was written but its finalization record could not be saved: ${mappingError.message}`);
      const { error: teachingUpdateError } = await db.from("teaching_sessions")
        .update({ workbook_finalized_at: now }).eq("id", teaching.id).eq("status", "closed");
      if (teachingUpdateError) throw new Error(`The workbook was finalized but the session status could not be recorded: ${teachingUpdateError.message}`);
      await audit(teaching.staff_user_id, "roster_workbook.numbered_session_finalized", "teaching_session", teaching.id, {
        workbook_id: workbook.id, session_number: teaching.session_number, blank_cells_filled: finalized.filled,
      });
      return { status: "updated", sessionNumber: teaching.session_number, filled: finalized.filled };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The numbered session workbook could not be finalized.";
      await db.from("staff_roster_workbook_teaching_sessions").update({
        sync_status: "failed", last_error: message.slice(0, 500), updated_at: new Date().toISOString(),
      }).eq("workbook_id", workbook.id).eq("teaching_session_id", teaching.id);
      await audit(teaching.staff_user_id, "roster_workbook.numbered_session_finalization_failed", "teaching_session", teaching.id, {
        workbook_id: workbook.id, reason: message.slice(0, 300),
      });
      return { status: "failed", message };
    } finally {
      await db.rpc("release_staff_roster_workbook_lock", { p_workbook_id: workbook.id, p_lock_token: lockToken });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "The numbered session workbook could not be finalized.";
    return { status: "failed", message };
  }
}

/** Reapply the relevant meeting column after a manual dashboard correction or flag resolution. */
export async function syncAttendanceCorrectionToStaffWorkbook(sessionId: string): Promise<SyncResult> {
  return applySessionToStaffWorkbook(sessionId);
}

export async function backfillClosedSessionsForStaff(staffUserId: string, subjectId: string) {
  const db = adminClient();
  const { data: teachingSessions, error } = await db.from("teaching_sessions")
    .select("id, session_number, status")
    .eq("staff_user_id", staffUserId)
    .eq("subject_id", subjectId)
    .order("session_number", { ascending: true });
  if (error) throw new Error(`Could not load numbered sessions for workbook backfill: ${error.message}`);
  const results: SyncResult[] = [];
  let meetingsFound = 0;
  let finalizationsPending = 0;
  for (const teaching of teachingSessions ?? []) {
    const { data: meetings, error: meetingsError } = await db.from("sessions")
      .select("id")
      .eq("teaching_session_id", teaching.id)
      .eq("status", "closed")
      .order("started_at", { ascending: true });
    if (meetingsError) throw new Error(`Could not load meetings for workbook backfill: ${meetingsError.message}`);
    meetingsFound += meetings?.length ?? 0;
    const meetingResults: SyncResult[] = [];
    for (const meeting of meetings ?? []) {
      const result = await applySessionToStaffWorkbook(meeting.id);
      meetingResults.push(result);
      results.push(result);
    }
    // Never fill remaining workbook cells with zero until every physical
    // meeting for this numbered session has been synced successfully.
    const meetingSyncBlocked = meetingResults.some((result) => result.status === "failed" || result.status === "busy");
    if (teaching.status === "closed") {
      if (meetingSyncBlocked) {
        finalizationsPending++;
      } else {
        const finalization = await finalizeTeachingSessionWorkbook(teaching.id);
        results.push(finalization);
        if (finalization.status === "failed" || finalization.status === "busy") finalizationsPending++;
      }
    }
  }
  return {
    sessionsFound: meetingsFound,
    updated: results.filter((item) => item.status === "updated").length,
    failed: results.filter((item) => item.status === "failed").length,
    busy: results.filter((item) => item.status === "busy").length,
    finalizationsPending,
    results,
  };
}
