"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";
import { parseUserCsv } from "@/lib/csv-users";

const HEADER = "email,full_name,university_id,role,password";

type ValidationIssue = { path?: unknown; message?: unknown };

function getValidationIssues(error: ApiFailure): string[] {
  if (!Array.isArray(error.data.issues)) return [];
  return (error.data.issues as ValidationIssue[]).flatMap((issue) => {
    if (!issue || typeof issue !== "object" || typeof issue.message !== "string") return [];
    const path = typeof issue.path === "string" && issue.path ? `${issue.path}: ` : "";
    return [`${path}${issue.message}`];
  });
}

export function BulkUsers() {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ ok: boolean; text: string; failures?: string[] } | null>(null);

  async function submit() {
    setBusy(true);
    setOut(null);

    let users;
    try {
      users = parseUserCsv(text);
    } catch (error) {
      setOut({ ok: false, text: error instanceof Error ? error.message : "Check the CSV format." });
      setBusy(false);
      return;
    }

    try {
      const r = await api<{ created: number; results: { email: string; ok: boolean; error?: string }[] }>("/api/admin/users", { body: { users } });
      setOut({
        ok: r.created === users.length,
        text: `Created ${r.created} of ${users.length} accounts.`,
        failures: r.results.filter((x) => !x.ok).map((x) => `${x.email}: ${x.error}`),
      });
      if (r.created) {
        setText("");
        router.refresh();
      }
    } catch (error) {
      if (error instanceof ApiFailure) {
        const issues = getValidationIssues(error);
        setOut({
          ok: false,
          text: error.message,
          failures: issues.length ? issues : undefined,
        });
      } else {
        setOut({ ok: false, text: "Could not create accounts. Check the CSV format and your connection." });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="mb-1 block text-sm font-semibold">Accounts (one per line)</span>
        <textarea
          className="input min-h-36 font-mono text-sm"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={`${HEADER}\nsara@uni.edu,Sara Ahmed,2026001,student,Strong-Unique-Pass-2026`}
        />
      </label>
      <p className="text-xs text-ink-soft">
        Use five columns: email, full name, university ID, role, and password. Roles are student, lecturer, or admin. Passwords must be at least 10 characters and no more than 72 UTF-8 bytes. Common passwords and obvious sequences are rejected. For student testing accounts only, the initial password may contain the student's university ID or email name; replace it before real use. Staff passwords must not contain those identifiers. Quoted names may contain commas.
      </p>
      <button className="btn btn-primary" onClick={submit} disabled={busy || !text.trim()}>
        {busy ? "Creating…" : "Create accounts"}
      </button>
      {out && (
        <div role={out.ok ? "status" : "alert"} className={`rounded-lg p-3 text-sm ${out.ok ? "bg-ok-bg text-ok" : "bg-warn-bg text-warn"}`}>
          <p className="font-semibold">{out.text}</p>
          {out.failures?.map((failure, index) => <p key={`${index}-${failure}`} className="mt-1 break-words">{failure}</p>)}
        </div>
      )}
    </div>
  );
}
