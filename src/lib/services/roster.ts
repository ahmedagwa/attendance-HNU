import "server-only";

import { adminClient } from "../supabase/admin";
import type { SessionRow } from "./session-access";

export type RosterRow = {
  studentId: string; universityId: string; fullName: string; groupCode: string; sectionNumber: number | null;
  status: "present" | "late" | "review" | "rejected" | "absent";
  source: "qr" | "manual" | null; checkedInAt: string | null; manualReason: string | null;
};

/** Every enrolled student in any selected session group, with their attendance state. */
export async function loadRoster(session: Pick<SessionRow, "id" | "subject_id" | "groupIds" | "section_number" | "sectionNumbers">): Promise<RosterRow[]> {
  const db = adminClient();
  if (!session.groupIds.length) return [];
  let enrollmentQuery = db.from("enrollments")
    .select("student_id, section_number, group:student_groups(group_code), student:profiles(university_id, full_name)")
    .eq("subject_id", session.subject_id)
    .in("group_id", session.groupIds);
  const sectionNumbers = session.sectionNumbers.length ? session.sectionNumbers : session.section_number == null ? [] : [session.section_number];
  if (sectionNumbers.length) enrollmentQuery = enrollmentQuery.in("section_number", sectionNumbers);
  const [{ data: enrolled, error: enrollmentError }, { data: records, error: attendanceError }] = await Promise.all([
    enrollmentQuery,
    db.from("attendance_records").select("student_id, status, source, checked_in_at, manual_reason").eq("session_id", session.id),
  ]);
  if (enrollmentError) throw new Error(`Could not load session enrollment: ${enrollmentError.message}`);
  if (attendanceError) throw new Error(`Could not load session attendance: ${attendanceError.message}`);
  const byStudent = new Map((records ?? []).map((record) => [record.student_id, record]));
  return (enrolled ?? []).map((entry) => {
    const record = byStudent.get(entry.student_id);
    const student = entry.student as unknown as { university_id: string; full_name: string };
    const group = entry.group as unknown as { group_code: string };
    return {
      studentId: entry.student_id, universityId: student.university_id, fullName: student.full_name, groupCode: group.group_code,
      sectionNumber: entry.section_number ?? null,
      status: (record?.status ?? "absent") as RosterRow["status"], source: (record?.source ?? null) as RosterRow["source"],
      checkedInAt: record?.checked_in_at ?? null, manualReason: record?.manual_reason ?? null,
    };
  }).sort((a, b) => a.universityId.localeCompare(b.universityId, undefined, { numeric: true }));
}
