"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";

type ActionMode = "reset" | "delete" | null;

type SubjectActionResult = {
  removedEnrollments?: number;
  subjectCode?: string;
  deletedEnrollments?: number;
  deletedMeetings?: number;
  deletedTeachingSessions?: number;
  deletedWorkbooks?: number;
  storageCleanupPending?: number;
};

export function SubjectActions({ subjectId, subjectCode, subjectName }: {
  subjectId: string;
  subjectCode: string;
  subjectName: string;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<ActionMode>(null);
  const [typedCode, setTypedCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function closeConfirmation() {
    if (busy) return;
    setMode(null);
    setTypedCode("");
  }

  async function confirmAction() {
    if (!mode || typedCode.trim().toLocaleUpperCase() !== subjectCode.toLocaleUpperCase()) return;
    setBusy(true);
    setMessage(null);
    try {
      if (mode === "reset") {
        const result = await api<SubjectActionResult>(`/api/admin/subjects/${subjectId}/reset-enrollments`, {
          method: "POST",
          body: { confirmSubjectCode: typedCode.trim() },
        });
        setMessage({
          ok: true,
          text: `Removed ${Number(result.removedEnrollments ?? 0)} enrollment(s). Sessions, attendance history, teaching assignments, schedules and workbooks were preserved.`,
        });
      } else {
        const result = await api<SubjectActionResult>(`/api/admin/subjects/${subjectId}`, {
          method: "DELETE",
          body: { confirmSubjectCode: typedCode.trim() },
        });
        const cleanup = Number(result.storageCleanupPending ?? 0);
        const deletedMessage = `Deleted ${result.subjectCode || subjectCode}: ${Number(result.deletedEnrollments ?? 0)} enrollment(s), ${Number(result.deletedMeetings ?? 0)} meeting(s), ${Number(result.deletedTeachingSessions ?? 0)} numbered session(s), and ${Number(result.deletedWorkbooks ?? 0)} workbook(s).${cleanup ? ` ${cleanup} private workbook file(s) remain queued for automatic cleanup.` : " Private workbook files were removed."}`;
        window.alert(deletedMessage);
      }
      setMode(null);
      setTypedCode("");
      router.refresh();
    } catch (error) {
      setMessage({
        ok: false,
        text: error instanceof ApiFailure ? error.message : "The subject action could not be completed.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-2 border-t border-line pt-3">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-quiet min-h-9 text-sm"
          disabled={busy}
          onClick={() => { setMessage(null); setTypedCode(""); setMode("reset"); }}
        >
          Reset student enrollments
        </button>
        <button
          type="button"
          className="btn btn-quiet min-h-9 text-sm text-bad"
          disabled={busy}
          onClick={() => { setMessage(null); setTypedCode(""); setMode("delete"); }}
        >
          Delete full subject
        </button>
      </div>

      {mode && (
        <div className="space-y-3 rounded-lg border border-bad/40 bg-bad-bg/30 p-3" role="group" aria-label={mode === "delete" ? "Confirm subject deletion" : "Confirm enrollment reset"}>
          {mode === "reset" ? (
            <>
              <p className="text-sm font-semibold">Reset enrollments for {subjectCode} · {subjectName}?</p>
              <p className="text-sm text-ink-soft">All students will be unenrolled and their group/section assignments for this subject will be cleared. Existing sessions, attendance history, teaching staff, timetable entries and private workbooks will remain. Students cannot check in again until re-enrolled.</p>
            </>
          ) : (
            <>
              <p className="text-sm font-semibold text-bad">Permanently delete {subjectCode} · {subjectName} and all related subject data?</p>
              <p className="text-sm text-ink-soft">This removes enrollments, teaching-team assignments, timetable entries, physical meetings, numbered teaching sessions, attendance records, review flags, spot-check history and private workbook records/files. Student and staff accounts, lecture halls, and append-only audit history are retained.</p>
            </>
          )}
          <label className="block text-sm font-semibold">
            Type <span className="font-mono">{subjectCode}</span> to confirm
            <input
              className="input mt-1"
              value={typedCode}
              onChange={(event) => setTypedCode(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-quiet min-h-9 text-sm" disabled={busy} onClick={closeConfirmation}>Cancel</button>
            <button
              type="button"
              className="btn btn-danger min-h-9 text-sm disabled:opacity-50"
              disabled={busy || typedCode.trim().toLocaleUpperCase() !== subjectCode.toLocaleUpperCase()}
              onClick={confirmAction}
            >
              {busy ? "Processing…" : mode === "reset" ? "Confirm enrollment reset" : "Permanently delete subject"}
            </button>
          </div>
        </div>
      )}

      {message && (
        <p role={message.ok ? "status" : "alert"} className={`rounded-lg p-2.5 text-sm ${message.ok ? "bg-ok-bg text-ok" : "bg-bad-bg text-bad"}`}>
          {message.text}
        </p>
      )}
    </div>
  );
}
