"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";

type ResourceType = "groups" | "halls" | "sections";

export function AcademicResourceAction({
  resource,
  id,
  label,
  active,
}: {
  resource: ResourceType;
  id: string;
  label: string;
  active: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function run() {
    const action = active ? "remove" : "restore";
    const prompt = active
      ? `Remove ${label}? If it is already used by students, timetables, or attendance history, it will be deactivated instead so existing records are preserved. If it is unused, it will be deleted permanently.`
      : `Restore ${label} so it can be selected again?`;
    if (!window.confirm(prompt)) return;

    setBusy(true);
    setMessage(null);
    try {
      if (active) {
        const result = await api<{ status: "deleted" | "deactivated"; referenceCount: number }>(`/api/admin/${resource}`, {
          method: "DELETE",
          body: { id },
        });
        setMessage(result.status === "deleted"
          ? `${label} was deleted.`
          : `${label} was deactivated because ${result.referenceCount} existing record reference(s) must be preserved.`);
      } else {
        await api(`/api/admin/${resource}`, { method: "PATCH", body: { id, is_active: true } });
        setMessage(`${label} was restored.`);
      }
      router.refresh();
    } catch (error) {
      setMessage(error instanceof ApiFailure ? error.message : "Could not update this resource.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button type="button" onClick={run} disabled={busy} className="text-xs font-semibold text-bad underline disabled:opacity-50">
        {busy ? "Working…" : active ? "Delete" : "Restore"}
      </button>
      {message && <span role="status" className="max-w-xs text-xs text-ink-soft">{message}</span>}
    </span>
  );
}
