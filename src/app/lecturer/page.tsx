import Link from "next/link";
import { requirePage } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { serverEnv } from "@/lib/env";
import { formatDateTime } from "@/lib/time";
import { RosterWorkbooks } from "@/components/lecturer/roster-workbooks";
import { closeExpiredSessions } from "@/lib/services/session-auto-close";

export const metadata = { title: "Dashboard" };
export const dynamic = "force-dynamic";

type Summary = { enrolled: number; present: number; late: number; review: number; absent: number; open_flags: number };
type SessionRecord = {
  id: string;
  status: string;
  started_at: string;
  subject_id: string;
  teaching_session_id: string | null;
  subject: { code: string; name: string };
  hall: { name: string };
};
type SessionRow = SessionRecord & {
  groupLabels: string[];
  sectionLabels: string[];
  sessionNumber: number | null;
};

export default async function LecturerDashboard() {
  const actor = await requirePage("lecturer");
  const db = adminClient();
  const tz = serverEnv().ATTENDANCE_TIMEZONE;

  const { data: assignments, error: assignmentsError } = await db.from("subject_staff")
    .select("subject_id, assignment_role")
    .eq("user_id", actor.id);
  if (assignmentsError) throw new Error(`Could not load your teaching assignments: ${assignmentsError.message}`);

  const assignmentRoleBySubject = new Map((assignments ?? []).map((row) => [row.subject_id, row.assignment_role]));
  const subjectIds = [...new Set((assignments ?? []).map((row) => row.subject_id))];
  const { data: subjects, error: subjectsError } = subjectIds.length
    ? await db.from("subjects").select("id, code, name").in("id", subjectIds).eq("is_active", true).order("code")
    : { data: [] as Array<{ id: string; code: string; name: string }>, error: null };
  if (subjectsError) throw new Error(`Could not load your subjects: ${subjectsError.message}`);

  const ids = (subjects ?? []).map((subject) => subject.id);
  await closeExpiredSessions({ staffUserId: actor.id, subjectIds: ids });
  const [{ data: enrol, error: enrolError }, { data: workbookRows, error: workbookError }] = await Promise.all([
    ids.length
      ? db.from("enrollments").select("subject_id, group_id, section_number, group:student_groups(group_code)").in("subject_id", ids)
      : Promise.resolve({ data: [] as never[], error: null }),
    ids.length
      ? db.from("staff_roster_workbooks").select("id, subject_id, original_filename, updated_at").eq("staff_user_id", actor.id).in("subject_id", ids)
      : Promise.resolve({ data: [] as never[], error: null }),
  ]);
  if (enrolError) throw new Error(`Could not load subject enrolments: ${enrolError.message}`);
  if (workbookError) throw new Error(`Could not load your Excel workbooks: ${workbookError.message}`);

  // Load every meeting for each subject in pages, without a history cap.
  const sessionsBySubject = await Promise.all(ids.map(async (subjectId) => {
    const subjectSessions: SessionRecord[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from("sessions")
        .select("id, status, started_at, subject_id, teaching_session_id, subject:subjects(code, name), hall:halls(name)")
        .eq("subject_id", subjectId)
        .eq("started_by", actor.id)
        .order("started_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, from + 999);
      if (error) throw new Error(`Could not load session history for ${subjectId}: ${error.message}`);
      const page = (data ?? []) as unknown as SessionRecord[];
      subjectSessions.push(...page);
      if (page.length < 1000) break;
    }
    return subjectSessions;
  }));
  const sessions = sessionsBySubject.flat();
  const sessionIds = sessions.map((session) => session.id);
  const teachingSessionIds = [...new Set(sessions.map((session) => session.teaching_session_id).filter((id): id is string => Boolean(id)))];

  const [
    { data: sessionGroupRows, error: sessionGroupsError },
    { data: sessionSectionRows, error: sessionSectionsError },
    { data: teachingSessionRows, error: teachingSessionsError },
  ] = await Promise.all([
    sessionIds.length
      ? db.from("session_groups").select("session_id, group:student_groups(group_code)").in("session_id", sessionIds)
      : Promise.resolve({ data: [] as Array<{ session_id: string; group: unknown }>, error: null }),
    sessionIds.length
      ? db.from("session_sections").select("session_id, section_number").in("session_id", sessionIds)
      : Promise.resolve({ data: [] as Array<{ session_id: string; section_number: number }>, error: null }),
    teachingSessionIds.length
      ? db.from("teaching_sessions").select("id, session_number").in("id", teachingSessionIds)
      : Promise.resolve({ data: [] as Array<{ id: string; session_number: number }>, error: null }),
  ]);
  if (sessionGroupsError) throw new Error(`Could not load the groups for your session history: ${sessionGroupsError.message}`);
  if (sessionSectionsError) throw new Error(`Could not load the sections for your session history: ${sessionSectionsError.message}`);
  if (teachingSessionsError) throw new Error(`Could not load the numbered session history: ${teachingSessionsError.message}`);

  const sessionGroups = new Map<string, string[]>();
  for (const row of (sessionGroupRows ?? []) as unknown as Array<{ session_id: string; group: { group_code: string } | null }>) {
    if (!row.group?.group_code) continue;
    const list = sessionGroups.get(row.session_id) ?? [];
    list.push(row.group.group_code);
    sessionGroups.set(row.session_id, list);
  }

  const sessionSections = new Map<string, number[]>();
  for (const row of sessionSectionRows ?? []) {
    const list = sessionSections.get(row.session_id) ?? [];
    list.push(row.section_number);
    sessionSections.set(row.session_id, list);
  }

  const teachingSessionNumbers = new Map((teachingSessionRows ?? []).map((row) => [row.id, row.session_number]));
  const groupCounts = new Map<string, Map<string, number>>();
  const sectionCounts = new Map<string, Map<number, number>>();
  for (const enrollment of (enrol ?? []) as unknown as Array<{
    subject_id: string;
    group: { group_code: string } | null;
    section_number: number | null;
  }>) {
    if (enrollment.group?.group_code) {
      const byGroup = groupCounts.get(enrollment.subject_id) ?? new Map<string, number>();
      byGroup.set(enrollment.group.group_code, (byGroup.get(enrollment.group.group_code) ?? 0) + 1);
      groupCounts.set(enrollment.subject_id, byGroup);
    }
    if (enrollment.section_number != null) {
      const bySection = sectionCounts.get(enrollment.subject_id) ?? new Map<number, number>();
      bySection.set(enrollment.section_number, (bySection.get(enrollment.section_number) ?? 0) + 1);
      sectionCounts.set(enrollment.subject_id, bySection);
    }
  }

  const rows: SessionRow[] = sessions.map((session) => ({
    ...session,
    subject: session.subject as unknown as { code: string; name: string },
    hall: session.hall as unknown as { name: string },
    groupLabels: sessionGroups.get(session.id) ?? [],
    sectionLabels: (sessionSections.get(session.id) ?? []).sort((a, b) => a - b).map((number) => `Section ${number}`),
    sessionNumber: session.teaching_session_id ? teachingSessionNumbers.get(session.teaching_session_id) ?? null : null,
  })).sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());

  const summaries = await Promise.all(rows.map(async (session) => {
    const { data, error } = await db.rpc("session_summary", { p_session_id: session.id });
    if (error) throw new Error(`Could not calculate the summary for a session: ${error.message}`);
    return (Array.isArray(data) ? data[0] : data) as Summary;
  }));
  const summaryBySession = new Map(rows.map((session, index) => [session.id, summaries[index]]));
  const open = rows.filter((session) => session.status !== "closed");
  const subjectOptions = (subjects ?? []).map((subject) => ({
    ...subject,
    assignmentRole: assignmentRoleBySubject.get(subject.id) === "professor" ? "professor" as const : "teaching_assistant" as const,
  }));

  return (
    <div className="space-y-8">
      {open.length > 0 && (
        <section className="space-y-3">
          {open.map((session) => (
            <div key={session.id} className="panel flex flex-wrap items-center justify-between gap-3 border-teal p-4">
              <div>
                <p className="text-sm text-ink-soft">{session.status === "paused" ? "Paused" : "In progress"} · {session.hall.name}</p>
                <p className="text-lg font-bold">{session.subject.name} <span className="font-normal text-ink-soft">· {[...session.groupLabels, ...session.sectionLabels].join(", ")}</span></p>
              </div>
              <div className="flex gap-2">
                <Link className="btn btn-primary" href={`/lecturer/sessions/${session.id}/projector`}>Open projector</Link>
                <Link className="btn btn-quiet" href={`/lecturer/sessions/${session.id}`}>Control room</Link>
              </div>
            </div>
          ))}
        </section>
      )}

      <section>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold">Your subjects</h2>
          <Link href="/lecturer/sessions/new" className="btn btn-primary">Start a session</Link>
        </div>
        {subjectOptions.length === 0 ? <p className="panel p-4 text-ink-soft">No subjects are assigned to you yet.</p> : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {subjectOptions.map((subject) => {
              const groupsForSubject = groupCounts.get(subject.id) ?? new Map<string, number>();
              const sectionsForSubject = sectionCounts.get(subject.id) ?? new Map<number, number>();
              return (
                <li key={subject.id} className="panel p-4">
                  <p className="font-bold">{subject.name}</p>
                  <p className="text-sm text-ink-soft">{subject.code} · {subject.assignmentRole === "professor" ? "Professor" : "Teaching assistant"}</p>
                  <p className="mt-2 text-sm">Groups: {[...groupsForSubject.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([group, count]) => `${group}: ${count}`).join(" · ") || "None assigned"}</p>
                  <p className="text-sm">Sections: {[...sectionsForSubject.entries()].sort(([a], [b]) => a - b).map(([section, count]) => `Section ${section}: ${count}`).join(" · ") || "None assigned"}</p>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <RosterWorkbooks subjects={subjectOptions} workbooks={(workbookRows ?? []) as Array<{ id: string; subject_id: string; original_filename: string; updated_at: string }>} />

      <section className="space-y-3">
        <h2 className="text-lg font-bold">Session history by subject</h2>
        {subjectOptions.length === 0 ? <p className="panel p-4 text-ink-soft">No subjects are assigned to you yet.</p> : (
          subjectOptions.map((subject) => {
            const subjectSessions = rows.filter((session) => session.subject_id === subject.id);
            return (
              <article key={subject.id} className="panel space-y-3 p-4">
                <div>
                  <h3 className="font-bold">{subject.name}</h3>
                  <p className="text-sm text-ink-soft">{subject.code} · {subject.assignmentRole === "professor" ? "Professor" : "Teaching assistant"}</p>
                </div>
                {subjectSessions.length === 0 ? <p className="text-sm text-ink-soft">No sessions have been started for this subject yet.</p> : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="border-b border-line text-ink-soft">
                        <tr><th className="p-3">When</th><th>Workbook session</th><th>Groups / sections</th><th>Present</th><th>Late</th><th>Review</th><th>Absent</th><th>Meeting</th></tr>
                      </thead>
                      <tbody>
                        {subjectSessions.map((session) => {
                          const summary = summaryBySession.get(session.id);
                          const cohortLabels = [...session.groupLabels, ...session.sectionLabels];
                          return (
                            <tr key={session.id} className="border-b border-line last:border-0">
                              <td className="whitespace-nowrap p-3">{formatDateTime(session.started_at, tz)}</td>
                              <td className="whitespace-nowrap">{session.sessionNumber ? `Session ${session.sessionNumber}` : "—"}</td>
                              <td>{cohortLabels.join(", ") || "—"}</td>
                              <td>{summary?.present ?? 0}</td>
                              <td>{summary?.late ?? 0}</td>
                              <td>{summary?.review ?? 0}</td>
                              <td>{summary?.absent ?? 0}</td>
                              <td className="p-3 text-right"><Link className="font-semibold text-teal underline" href={`/lecturer/sessions/${session.id}`}>Open</Link></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </article>
            );
          })
        )}
      </section>
    </div>
  );
}
