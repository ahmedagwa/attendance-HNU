import { requirePage } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { NewSessionForm } from "@/components/lecturer/new-session-form";
import { PendingWorkbookFinalizations } from "@/components/lecturer/pending-workbook-finalizations";

export const metadata = { title: "Start session" };
export const dynamic = "force-dynamic";

type GroupOption = { id: string; label: string };
type SectionOption = { number: number; groupId: string; label: string };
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
  const [{ data: subjects }, { data: halls }, { data: enrollments }, { data: logicalRows }] = await Promise.all([
    subjectIds.length
      ? db.from("subjects").select("id, code, name").in("id", subjectIds).eq("is_active", true).order("code")
      : Promise.resolve({ data: [] as Array<{ id: string; code: string; name: string }> }),
    db.from("halls").select("id, name").eq("is_active", true).order("name"),
    subjectIds.length
      ? db.from("enrollments").select("subject_id, group_id, section_number, group:student_groups(id, group_code, name)").in("subject_id", subjectIds)
      : Promise.resolve({ data: [] as Array<{ subject_id: string; group_id: string; section_number: number | null; group: unknown }> }),
    subjectIds.length
      ? db.from("teaching_sessions").select("id, subject_id, session_number, opened_at").eq("staff_user_id", actor.id).eq("status", "open").order("session_number", { ascending: true })
      : Promise.resolve({ data: [] as Array<{ id: string; subject_id: string; session_number: number; opened_at: string }> }),
  ]);

  const groups: Record<string, GroupOption[]> = {};
  const sections: Record<string, SectionOption[]> = {};
  for (const enrollment of (enrollments ?? []) as unknown as Array<{ subject_id: string; group_id: string; section_number: number | null; group: { id: string; group_code: string; name: string } }>) {
    const groupList = (groups[enrollment.subject_id] ??= []);
    if (!groupList.some((group) => group.id === enrollment.group.id)) {
      groupList.push({ id: enrollment.group.id, label: `${enrollment.group.group_code} · ${enrollment.group.name}` });
    }
    if (enrollment.section_number != null) {
      const sectionList = (sections[enrollment.subject_id] ??= []);
      if (!sectionList.some((section) => section.number === enrollment.section_number && section.groupId === enrollment.group.id)) {
        sectionList.push({
          number: enrollment.section_number,
          groupId: enrollment.group.id,
          label: `Section ${enrollment.section_number} · ${enrollment.group.group_code}`,
        });
      }
    }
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
        Professors take attendance for one whole group. Teaching assistants take attendance for one section. You can continue the same numbered session for other cohorts on different days; all of its meetings share one Excel column.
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
