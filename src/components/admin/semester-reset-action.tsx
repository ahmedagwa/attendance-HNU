"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";

type ResetResult = {
  deleted_sessions: number;
  deleted_teaching_sessions: number;
  deleted_timetable_entries: number;
  deleted_workbooks: number;
  deleted_enrollments: number;
  storage_files_pending: number;
  enrollments_preserved: boolean;
};

export function SemesterResetAction() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [resetEnrollments, setResetEnrollments] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function runReset() {
    if (confirmation.trim().toUpperCase() !== "RESET SEMESTER") return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await api<ResetResult>("/api/admin/semester-reset", {
        method: "POST",
        body: { confirmation: "RESET SEMESTER", resetEnrollments },
      });
      const text = [
        `Semester activity reset completed: ${result.deleted_sessions} meeting(s), ${result.deleted_teaching_sessions} numbered session(s), ${result.deleted_timetable_entries} timetable entry(ies), and ${result.deleted_workbooks} workbook(s) removed.`,
        result.enrollments_preserved
          ? "Student enrollments and group/section assignments were preserved."
          : `${result.deleted_enrollments} student enrollment(s) were also removed.`,
        result.storage_files_pending > 0
          ? `${result.storage_files_pending} private workbook file(s) remain queued for automatic cleanup.`
          : "Private workbook files were cleaned up.",
        "Teaching staff must upload fresh university XLSX rosters before using workbook synchronization.",
      ].join(" ");
      setMessage({ ok: true, text });
      setConfirmation("");
      setOpen(false);
      setResetEnrollments(false);
      router.refresh();
    } catch (error) {
      setMessage({
        ok: false,
        text: error instanceof ApiFailure ? error.message : "The semester reset could not be completed.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel space-y-3 border border-bad/30 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="font-bold">Beginning-of-semester reset</h2>
          <p className="max-w-3xl text-sm text-ink-soft">
            Remove previous semester meetings, attendance, review data, timetables and staff workbook files while keeping the university setup.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-danger min-h-9 text-sm"
          disabled={busy}
          onClick={() => { setMessage(null); setOpen((value) => !value); }}
        >
          {open ? "Cancel reset" : "Reset semester data"}
        </button>
      </div>

      {open && (
        <div className="space-y-3 rounded-lg border border-bad/40 bg-bad-bg/30 p-3">
          <p className="text-sm font-semibold text-bad">This action permanently removes semester activity across every subject.</p>
          <div className="space-y-1 text-sm text-ink-soft">
            <p><strong>Will be removed:</strong> all active, paused and closed meetings; attendance records and attempts; review flags; spot-check challenges and responses; numbered teaching sessions; timetable entries; staff workbook records and stored XLSX files.</p>
            <p><strong>Will be kept:</strong> student/staff/admin accounts, passkeys and device bindings, subjects, professor/TA assignments, lecture halls, groups, sections, and append-only audit history.</p>
            <p>Staff must upload a fresh university XLSX roster for each subject after the reset.</p>
          </div>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1 size-4 accent-teal"
              checked={resetEnrollments}
              disabled={busy}
              onChange={(event) => setResetEnrollments(event.target.checked)}
            />
            <span>
              <strong>Also clear all student enrollments (optional).</strong>
              <span className="block text-xs text-ink-soft">This removes all subject enrollment and Group/Section assignments. You will need to enroll students again.</span>
            </span>
          </label>

          <label className="block text-sm font-semibold">
            Type <span className="font-mono">RESET SEMESTER</span> to confirm
            <input
              className="input mt-1"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder="RESET SEMESTER"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-quiet min-h-9 text-sm" disabled={busy} onClick={() => { setOpen(false); setConfirmation(""); }}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger min-h-9 text-sm disabled:opacity-50"
              disabled={busy || confirmation.trim().toUpperCase() !== "RESET SEMESTER"}
              onClick={runReset}
            >
              {busy ? "Resetting semester…" : "Confirm semester reset"}
            </button>
          </div>
        </div>
      )}

      {message && (
        <p role={message.ok ? "status" : "alert"} className={`rounded-lg p-2.5 text-sm ${message.ok ? "bg-ok-bg text-ok" : "bg-bad-bg text-bad"}`}>
          {message.text}
        </p>
      )}
    </section>
  );
}
