"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiFailure } from "@/lib/client/api";

type Item = { id: string; number: number; subject: string; code: string };

export function PendingWorkbookFinalizations({ items }: { items: Item[] }) {
  const router = useRouter();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ id: string; text: string; error: boolean } | null>(null);

  if (!items.length) return null;

  async function retry(item: Item) {
    setBusyId(item.id);
    setMessage(null);
    try {
      await api(`/api/teaching-sessions/${item.id}/finalize-workbook`, { body: {} });
      setMessage({ id: item.id, text: `Session ${item.number} workbook column is finalized.`, error: false });
      router.refresh();
    } catch (error) {
      setMessage({ id: item.id, text: error instanceof ApiFailure ? error.message : "The workbook could not be finalized. Try again.", error: true });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="panel space-y-3 p-4">
      <div>
        <h2 className="font-bold">Workbook updates need attention</h2>
        <p className="mt-1 text-sm text-ink-soft">These numbered sessions are already closed, but their Excel columns still need a successful sync/finalization.</p>
      </div>
      <div className="space-y-2">
        {items.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line p-3">
            <div><p className="font-semibold">{item.code} · {item.subject}</p><p className="text-sm text-ink-soft">Session {item.number}</p></div>
            <button className="btn btn-quiet" disabled={busyId !== null} onClick={() => void retry(item)}>{busyId === item.id ? "Updating…" : "Retry workbook update"}</button>
            {message?.id === item.id && <p className={`w-full text-sm ${message.error ? "text-bad" : "text-ok"}`} role={message.error ? "alert" : "status"}>{message.text}</p>}
          </div>
        ))}
      </div>
    </section>
  );
}
