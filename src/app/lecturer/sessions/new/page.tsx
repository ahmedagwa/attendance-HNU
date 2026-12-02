import { requirePage } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { NewSessionForm } from "@/components/lecturer/new-session-form";
import { PendingWorkbookFinalizations } from "@/components/lecturer/pending-workbook-finalizations";

export const metadata = { title: "Start session" };
export const dynamic = "force-dynamic";

type GroupOption = { id: string; label: string };
type SectionOption = { number: number; label: string };
type LogicalSessionOption = { id: string; number: number };

export default async function NewSession() {
  const actor = await requirePage("lecturer");
  const db = adminClient();
  const { data: assignments, error: assignmentsError } = await db.from("subject_staff")
    .select("subject_id, assignment_role")
    .eq("user_id", actor.id);
  if (assignmentsError) throw new Error(`Could not load your teaching assignments: ${assignmentsError.message}`);
  const roleBySubject = new Map((assignments ?? []).map((row) => [row.subject_id, row.assignment_role]));
  const subjectIds = [...roleBySubject.keys()];
  const [{ data: subjects, error: subjectsError }, { data: halls, error: hallsError }, { data: enrollments, error: enrollmentsError }, { data: logicalRows, error: logicalError }] = await Promise.all([
    subjectIds.length
      ? db.from("subjects").select("id, code, name").in("id", subjectIds).eq("is_active", true).order("code")
      : Promise.resolve({ data: [] as Array<{ id: string; code: string; name: string }>, error: null }),
    db.from("halls").select("id, name").eq("is_active", true).order("name"),
    subjectIds.length
      ? db.from("enrollments").select("subject_id, group_id, section_number").in("subject_id", subjectIds)
      : Promise.resolve({ data: [] as Array<{ subject_id: string; group_id: string | null; section_number: number | null }>, error: null }),
    subjectIds.length
      ? db.from("teaching_sessions").select("id, subject_id, session_number, opened_at").eq("staff_user_id", actor.id).eq("status", "open").order("session_number", { ascending: true })
      : Promise.resolve({ data: [] as Array<{ id: string; subject_id: string; session_number: number; opened_at: string }>, error: null }),
  ]);
  for (const [resource, error] of [["subjects", subjectsError], ["halls", hallsError], ["enrollments", enrollmentsError], ["numbered sessions", logicalError]] as const) {
    if (error) throw new Error(`Could not load ${resource} for session creation: ${error.message}`);
  }

  const enrolledGroupIds = [...new Set((enrollments ?? []).map((row) => row.group_id).filter((id): id is string => Boolean(id)))];
  const { data: groupRows, error: groupsError } = enrolledGroupIds.length
    ? await db.from("student_groups").select("id, group_code, name").in("id", enrolledGroupIds)
    : { data: [] as Array<{ id: string; group_code: string; name: string }>, error: null };
  if (groupsError) throw new Error(`Could not load enrolled student groups: ${groupsError.message}`);
  const groupById = new Map((groupRows ?? []).map((group) => [group.id, group]));

  const groups: Record<string, GroupOption[]> = {};
  const sectionGroups: Record<string, Map<number, Set<string>>> = {};
  for (const enrollment of enrollments ?? []) {
    if (enrollment.group_id) {
      const group = groupById.get(enrollment.group_id);
      if (group) {
        const groupList = (groups[enrollment.subject_id] ??= []);
        if (!groupList.some((item) => item.id === group.id)) {
          groupList.push({ id: group.id, label: `${group.group_code} · ${group.name}` });
        }
        if (enrollment.section_number != null) {
          const bySection = (sectionGroups[enrollment.subject_id] ??= new Map());
          const names = bySection.get(enrollment.section_number) ?? new Set<string>();
          names.add(group.group_code);
          bySection.set(enrollment.section_number, names);
        }
      }
    }
    if (enrollment.section_number != null) {
      sectionGroups[enrollment.subject_id] ??= new Map();
      sectionGroups[enrollment.subject_id].set(enrollment.section_number, sectionGroups[enrollment.subject_id].get(enrollment.section_number) ?? new Set<string>());
    }
  }
  const sections: Record<string, SectionOption[]> = {};
  for (const [subjectId, bySection] of Object.entries(sectionGroups)) {
    sections[subjectId] = [...bySection.entries()].map(([number, groupCodes]) => ({
      number,
      label: `Section ${number}${groupCodes.size ? ` · ${[...groupCodes].sort().join(", ")}` : ""}`,
    }));
  }
  for (const list of Object.values(groups)) list.sort((a, b) => a.label.localeCompare(b.label));
  for (const list of Object.values(sections)) list.sort((a, b) => a.number - b.number);

  const subjectOptions = (subjects ?? []).map((subject) => ({
    ...subject,
    assignmentRole: roleBySubject.get(subject.id) === "professor" ? "professor" as const : "teaching_assistant" as const,
  }));
  const logicalSessions: Record<string, LogicalSessionOption[]> = {};
  for (const item of logicalRows ?? []) {
    (logicalSessions[item.subject_id] ??= []).push({ id: item.id, number: item.session_number });
  }

  const [{ data: pendingRows, error: pendingError }, { data: workbookRows, error: workbookError }] = await Promise.all([
    subjectIds.length
      ? db.from("teaching_sessions").select("id, subject_id, session_number").eq("staff_user_id", actor.id).eq("status", "closed").is("workbook_finalized_at", null).in("subject_id", subjectIds).order("session_number")
      : Promise.resolve({ data: [] as Array<{ id: string; subject_id: string; session_number: number }>, error: null }),
    subjectIds.length
      ? db.from("staff_roster_workbooks").select("subject_id").eq("staff_user_id", actor.id).in("subject_id", subjectIds)
      : Promise.resolve({ data: [] as Array<{ subject_id: string }>, error: null }),
  ]);
  if (pendingError) throw new Error(`Could not load pending workbook finalizations: ${pendingError.message}`);
  if (workbookError) throw new Error(`Could not load workbook configuration: ${workbookError.message}`);
  const workbookSubjects = new Set((workbookRows ?? []).map((row) => row.subject_id));
  const subjectById = new Map((subjects ?? []).map((subject) => [subject.id, subject]));
  const pendingFinalizations = (pendingRows ?? []).filter((item) => workbookSubjects.has(item.subject_id)).map((item) => ({
    id: item.id,
    number: item.session_number,
    subject: subjectById.get(item.subject_id)?.name ?? "Subject",
    code: subjectById.get(item.subject_id)?.code ?? "",
  }));

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <h1 className="text-2xl font-bold">Start a session</h1>
      <p className="text-sm text-ink-soft">
        Professors can include one or more whole groups. Teaching assistants can include one or more sections. Each meeting uses one shared QR code, and meetings for the same numbered session share one Excel column.
      </p>
      <PendingWorkbookFinalizations items={pendingFinalizations} />
      <NewSessionForm
        subjects={subjectOptions}
        halls={halls ?? []}
        groups={groups}
        sections={sections}
        logicalSessions={logicalSessions}
      />
    </div>
  );
}
