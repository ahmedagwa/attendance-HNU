"use client";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";

type GroupOption = { id: string; label: string };
type SectionOption = { number: number; label: string };
type LogicalSessionOption = { id: string; number: number };
type SubjectOption = { id: string; code: string; name: string; assignmentRole: "professor" | "teaching_assistant" };
type Props = {
  subjects: SubjectOption[];
  halls: { id: string; name: string }[];
  groups: Record<string, GroupOption[]>;
  sections: Record<string, SectionOption[]>;
  logicalSessions: Record<string, LogicalSessionOption[]>;
};

export function NewSessionForm({ subjects, halls, groups, sections, logicalSessions }: Props) {
  const router = useRouter();
  const [subjectId, setSubjectId] = useState(subjects[0]?.id ?? "");
  const [selectedGroupsBySubject, setSelectedGroupsBySubject] = useState<Record<string, string[]>>({});
  const [selectedSectionsBySubject, setSelectedSectionsBySubject] = useState<Record<string, number[]>>({});
  const [sessionChoice, setSessionChoice] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const currentSubject = useMemo(() => subjects.find((subject) => subject.id === subjectId) ?? subjects[0], [subjects, subjectId]);
  const isTA = currentSubject?.assignmentRole === "teaching_assistant";
  const currentGroups = groups[subjectId] ?? [];
  const currentSections = sections[subjectId] ?? [];
  const selectedGroupIds = selectedGroupsBySubject[subjectId] ?? [];
  const selectedSectionNumbers = selectedSectionsBySubject[subjectId] ?? [];
  const currentLogicalSessions = logicalSessions[subjectId] ?? [];
  const selectedLogicalId = sessionChoice[subjectId] ?? currentLogicalSessions.at(-1)?.id ?? "new";
  const startNew = selectedLogicalId === "new" || currentLogicalSessions.length === 0;

  function toggleGroup(groupId: string, checked: boolean) {
    setSelectedGroupsBySubject((all) => {
      const current = all[subjectId] ?? [];
      return { ...all, [subjectId]: checked ? [...new Set([...current, groupId])] : current.filter((id) => id !== groupId) };
    });
  }

  function toggleSection(sectionNumber: number, checked: boolean) {
    setSelectedSectionsBySubject((all) => {
      const current = all[subjectId] ?? [];
      return { ...all, [subjectId]: checked ? [...new Set([...current, sectionNumber])].sort((a, b) => a - b) : current.filter((number) => number !== sectionNumber) };
    });
  }

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isTA ? !selectedSectionNumbers.length : !selectedGroupIds.length) {
      setError(isTA ? "Select at least one section." : "Select at least one group.");
      return;
    }
    setBusy(true); setError(null);
    const form = new FormData(e.currentTarget);
    try {
      const { id, workbookFinalizationPending } = await api<{ id: string; workbookFinalizationPending: boolean }>("/api/sessions", {
        body: {
          subjectId,
          groupIds: isTA ? [] : selectedGroupIds,
          sectionNumbers: isTA ? selectedSectionNumbers : [],
          hallId: String(form.get("hallId") ?? ""),
          lateThresholdMinutes: Number(form.get("late")),
          teachingSessionId: startNew ? null : selectedLogicalId,
          startNewTeachingSession: startNew,
        },
      });
      router.push(`/lecturer/sessions/${id}/projector${workbookFinalizationPending ? "?workbook=pending" : ""}`);
    } catch (err) {
      if (err instanceof ApiFailure && err.code === "session_already_open") {
        setError("An active meeting already overlaps one or more selected students. Close that meeting first, or select different cohorts.");
      } else {
        setError(err instanceof ApiFailure ? err.message : "Could not start the meeting.");
      }
      setBusy(false);
    }
  }

  if (!subjects.length) return <p className="panel p-4 text-ink-soft">No subjects are assigned to you yet. Ask your administrator.</p>;

  return (
    <form onSubmit={submit} className="panel space-y-4 p-5">
      <label className="block">
        <span className="mb-1 block text-sm font-semibold">Subject</span>
        <select className="input" value={subjectId} onChange={(event) => setSubjectId(event.target.value)} required>
          {subjects.map((subject) => <option key={subject.id} value={subject.id}>{subject.name} ({subject.code}) · {subject.assignmentRole === "professor" ? "Professor" : "Teaching assistant"}</option>)}
        </select>
      </label>

      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold">{isTA ? "Sections included in this meeting" : "Groups included in this meeting"}</legend>
        {isTA ? (
          currentSections.length ? currentSections.map((section) => (
            <label key={section.number} className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3">
              <input type="checkbox" className="size-5 accent-teal" checked={selectedSectionNumbers.includes(section.number)} onChange={(event) => toggleSection(section.number, event.target.checked)} />
              <span>{section.label}</span>
            </label>
          )) : <p className="rounded-lg bg-warn-bg p-3 text-sm text-warn">No section assignments were found for this subject. Ask the administrator to assign Section No. values under Admin → Academics → Enrol students / update group and section.</p>
        ) : (
          currentGroups.length ? currentGroups.map((group) => (
            <label key={group.id} className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3">
              <input type="checkbox" className="size-5 accent-teal" checked={selectedGroupIds.includes(group.id)} onChange={(event) => toggleGroup(group.id, event.target.checked)} />
              <span>{group.label}</span>
            </label>
          )) : <p className="rounded-lg bg-warn-bg p-3 text-sm text-warn">No groups have enrolled students in this subject yet.</p>
        )}
        {isTA && currentGroups.length > 0 && (
          <p className="rounded-lg bg-chalk p-3 text-xs text-ink-soft">
            Groups represented in this subject (reference only): {currentGroups.map((group) => group.label).join(", ")}. Teaching assistants select sections; group information is shown for reference and does not restrict the section selection.
          </p>
        )}
        <p className="text-xs text-ink-soft">One QR code and one dashboard will cover every selected cohort. Student eligibility is matched using the stored group and section assignments.</p>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold">Numbered workbook session</legend>
        {currentLogicalSessions.map((item) => (
          <label key={item.id} className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3">
            <input type="radio" name="logical-session" className="size-4 accent-teal" checked={selectedLogicalId === item.id} onChange={() => setSessionChoice((all) => ({ ...all, [subjectId]: item.id }))} />
            <span className="font-semibold">Continue Session {item.number}</span>
            <span className="ml-auto text-xs text-ink-soft">Same Excel column</span>
          </label>
        ))}
        <label className="flex min-h-11 items-start gap-3 rounded-lg border border-line px-3 py-2">
          <input type="radio" name="logical-session" className="mt-1 size-4 accent-teal" checked={startNew} onChange={() => setSessionChoice((all) => ({ ...all, [subjectId]: "new" }))} />
          <span><span className="block font-semibold">Start a new numbered session</span><span className="block text-xs text-ink-soft">Closes the previous numbered session for this staff member and subject, then fills its remaining blank workbook cells with 0.</span></span>
        </label>
      </fieldset>

      <label className="block">
        <span className="mb-1 block text-sm font-semibold">Lecture hall</span>
        <select name="hallId" className="input" required>
          {halls.map((hall) => <option key={hall.id} value={hall.id}>{hall.name}</option>)}
        </select>
      </label>

      <label className="block">
        <span className="mb-1 block text-sm font-semibold">Mark students late after</span>
        <div className="flex items-center gap-2"><input name="late" type="number" min={0} max={180} defaultValue={15} className="input w-28" /><span>minutes</span></div>
      </label>

      <div className="rounded-lg bg-chalk p-3 text-sm">
        <span className="font-semibold">Selected: </span>
        {isTA
          ? selectedSectionNumbers.map((number) => `Section ${number}`).join(", ") || "No sections selected"
          : currentGroups.filter((group) => selectedGroupIds.includes(group.id)).map((group) => group.label).join(", ") || "No groups selected"}
      </div>
      {error && <p role="alert" className="rounded-lg bg-bad-bg p-3 text-sm text-bad">{error}</p>}
      <button className="btn btn-primary w-full" disabled={busy || !halls.length || (isTA ? !selectedSectionNumbers.length : !selectedGroupIds.length)}>
        {busy ? "Starting…" : "Start meeting and open projector"}
      </button>
    </form>
  );
}
