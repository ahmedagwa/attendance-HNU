"use client";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";

type GroupOption = { id: string; label: string };
type SectionOption = { number: number; groupId: string; label: string };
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
  const [selectedGroup, setSelectedGroup] = useState<Record<string, string>>({});
  const [selectedSection, setSelectedSection] = useState<Record<string, string>>({});
  const [sessionChoice, setSessionChoice] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const currentSubject = useMemo(() => subjects.find((subject) => subject.id === subjectId) ?? subjects[0], [subjects, subjectId]);
  const isTA = currentSubject?.assignmentRole === "teaching_assistant";
  const currentGroups = groups[subjectId] ?? [];
  const currentSections = sections[subjectId] ?? [];
  const currentLogicalSessions = logicalSessions[subjectId] ?? [];
  const selectedLogicalId = sessionChoice[subjectId] ?? currentLogicalSessions.at(-1)?.id ?? "new";
  const startNew = selectedLogicalId === "new" || currentLogicalSessions.length === 0;
  const selectedSectionValue = selectedSection[subjectId]
    ?? (currentSections[0] ? `${currentSections[0].groupId}:${currentSections[0].number}` : "");
  const selectedSectionOption = currentSections.find(
    (section) => `${section.groupId}:${section.number}` === selectedSectionValue,
  );
  const selectedGroupId = isTA
    ? (selectedSectionOption?.groupId ?? "")
    : (selectedGroup[subjectId] ?? currentGroups[0]?.id ?? "");
  const selectedSectionNumber = isTA ? (selectedSectionOption?.number ?? null) : null;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!selectedGroupId) { setError(isTA ? "Select a section." : "Select a group."); return; }
    if (isTA && (!selectedSectionNumber || selectedSectionNumber < 1 || selectedSectionNumber > 6)) { setError("Select a valid section."); return; }
    setBusy(true); setError(null);
    const form = new FormData(e.currentTarget);
    try {
      const { id, workbookFinalizationPending } = await api<{ id: string; workbookFinalizationPending: boolean }>("/api/sessions", {
        body: {
          subjectId,
          groupId: selectedGroupId,
          sectionNumber: selectedSectionNumber,
          hallId: String(form.get("hallId") ?? ""),
          lateThresholdMinutes: Number(form.get("late")),
          teachingSessionId: startNew ? null : selectedLogicalId,
          startNewTeachingSession: startNew,
        },
      });
      router.push(`/lecturer/sessions/${id}/projector${workbookFinalizationPending ? "?workbook=pending" : ""}`);
    } catch (err) {
      if (err instanceof ApiFailure && err.code === "session_already_open") {
        setError("An active meeting already covers this group or section. Close that meeting first, or coordinate with the other teaching staff member.");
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

      <label className="block">
        <span className="mb-1 block text-sm font-semibold">{isTA ? "Section" : "Group"}</span>
        {isTA ? (
          <select className="input" value={selectedSectionValue} onChange={(event) => setSelectedSection((all) => ({ ...all, [subjectId]: event.target.value }))} required>
            {currentSections.map((section) => <option key={`${section.groupId}-${section.number}`} value={`${section.groupId}:${section.number}`}>{section.label}</option>)}
          </select>
        ) : (
          <select className="input" value={selectedGroup[subjectId] ?? currentGroups[0]?.id ?? ""} onChange={(event) => setSelectedGroup((all) => ({ ...all, [subjectId]: event.target.value }))} required>
            {currentGroups.map((group) => <option key={group.id} value={group.id}>{group.label}</option>)}
          </select>
        )}
        {isTA
          ? <p className="mt-1 text-xs text-ink-soft">The selected section includes only students assigned to this group and section.</p>
          : <p className="mt-1 text-xs text-ink-soft">A professor's meeting includes all students assigned to the selected group, regardless of section number.</p>}
      </label>

      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold">Numbered workbook session</legend>
        {currentLogicalSessions.map((item) => (
          <label key={item.id} className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3">
            <input type="radio" name="logical-session" className="size-4 accent-teal" checked={selectedLogicalId === item.id} onChange={() => setSessionChoice((all) => ({ ...all, [subjectId]: item.id }))}/>
            <span className="font-semibold">Continue Session {item.number}</span>
            <span className="ml-auto text-xs text-ink-soft">Same Excel column</span>
          </label>
        ))}
        <label className="flex min-h-11 items-start gap-3 rounded-lg border border-line px-3 py-2">
          <input type="radio" name="logical-session" className="mt-1 size-4 accent-teal" checked={startNew} onChange={() => setSessionChoice((all) => ({ ...all, [subjectId]: "new" }))}/>
          <span><span className="block font-semibold">Start a new numbered session</span><span className="block text-xs text-ink-soft">Closes the previous session for this subject and fills its remaining blank workbook cells with 0.</span></span>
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
        <div className="flex items-center gap-2"><input name="late" type="number" min={0} max={180} defaultValue={15} className="input w-28"/><span>minutes</span></div>
      </label>

      {error && <p role="alert" className="rounded-lg bg-bad-bg p-3 text-sm text-bad">{error}</p>}
      <button className="btn btn-primary w-full" disabled={busy || !halls.length || (isTA ? !currentSections.length : !currentGroups.length)}>
        {busy ? "Starting…" : "Start meeting and open projector"}
      </button>
    </form>
  );
}
