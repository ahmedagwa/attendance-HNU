import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** A permanent guard for OWASP A01: no API route may ship without an authorization decision. New routes fail this test until reviewed. */
const ROOT = path.resolve("src/app/api");
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith("route.ts") ? [p] : []; });

// Deliberately unauthenticated or not session-based. Each entry needs a written reason.
const EXCEPTIONS: Record<string, string> = {
  "health/route.ts": "liveness probe; reveals only ok/db booleans",
  "cron/maintenance/route.ts": "Bearer CRON_SECRET with constant-time comparison",
  "csp-report/route.ts": "browser-sent violation reports; capped, rate-limited, log-only",
};

describe("every API route enforces authorization and uses the hardened wrapper", () => {
  for (const file of walk(ROOT)) {
    const rel = path.relative(ROOT, file).replaceAll("\\", "/");
    const src = readFileSync(file, "utf8");
    it(rel, () => {
      if (EXCEPTIONS[rel]) {
        if (rel !== "csp-report/route.ts") expect(src).toContain("route(");
        return;
      }
      expect(src, "must call requireActor(...)").toMatch(/requireActor\(/);
      expect(src, "must be wrapped in route(...)").toMatch(/route(<[^>]*>)?\(/);
      expect(src, "must not read the body without validation").not.toMatch(/\.json\(\)\.catch|req\.json\(\)|request\.json\(\)/);
      expect(src, "must not interpolate user input into PostgREST filters").not.toMatch(/\.(or|filter|ilike|like)\(\s*`/);
      // XlsxInputError messages are curated, user-facing validation text (never database or runtime errors).
      const withoutCurated = src.split("\n").filter((l) => !l.includes("XlsxInputError")).join("\n");
      expect(withoutCurated, "must not return raw database error text").not.toMatch(/ApiError\([^)]*\b(error|err|e)\??\.message/);
    });
  }
  it("cron compares its secret in constant time", () => expect(readFileSync(path.join(ROOT, "cron/maintenance/route.ts"), "utf8")).toContain("timingSafeEqual"));
});
