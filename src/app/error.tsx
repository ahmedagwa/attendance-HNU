"use client";

/** Last-resort error boundary: friendly message, never a stack trace or internal detail (OWASP A10). */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto max-w-md p-8 pt-24 text-center">
      <h1 className="text-2xl font-bold">Something went wrong</h1>
      <p className="mt-3 text-ink-soft">Please try again. If it keeps happening, tell your administrator what you were doing.</p>
      <button className="btn btn-primary mt-6" onClick={reset}>Try again</button>
    </main>
  );
}
