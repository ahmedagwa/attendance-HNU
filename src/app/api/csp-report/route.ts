import { logSecurity } from "@/lib/log";

/**
 * Receives browser CSP violation reports (OWASP A09). Unauthenticated by necessity, so it is: size-capped, rate-limited per client,
 * never reflects input, writes nothing to the database, and logs only a small allow-listed subset of fields.
 */
const WINDOW_MS = 60_000, MAX_PER_WINDOW = 30;
const hits = new Map<string, { n: number; reset: number }>();

export async function POST(req: Request) {
  const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim().slice(0, 64);
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || h.reset < now) hits.set(ip, { n: 1, reset: now + WINDOW_MS }); else if (++h.n > MAX_PER_WINDOW) return new Response(null, { status: 429 });
  if (hits.size > 5000) hits.clear();

  const raw = await req.text().catch(() => "");
  if (raw.length === 0 || raw.length > 8192) return new Response(null, { status: 204 });
  try {
    const body = JSON.parse(raw) as Record<string, Record<string, unknown>>;
    const r = body["csp-report"] ?? {};
    const path = (v: unknown) => { try { return new URL(String(v)).pathname; } catch { return String(v ?? "").slice(0, 80); } };
    logSecurity("csp.violation", {
      directive: String(r["effective-directive"] ?? r["violated-directive"] ?? "").slice(0, 60), blocked: String(r["blocked-uri"] ?? "").slice(0, 120),
      page: path(r["document-uri"]), source: path(r["source-file"]), line: Number(r["line-number"]) || undefined,
    });
  } catch { /* malformed report: ignore */ }
  return new Response(null, { status: 204 });
}
