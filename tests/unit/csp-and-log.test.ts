import { describe, expect, it } from "vitest";
import { buildCsp, cspHeaderName } from "@/lib/csp";
import { redact } from "@/lib/log";

describe("Content-Security-Policy", () => {
  const csp = buildCsp("NONCE123", { supabaseUrl: "https://abc.supabase.co" });
  const dir = (name: string) => csp.split("; ").find((d) => d.startsWith(name + " "))!;
  it("script-src is nonce-based with NO 'unsafe-inline' and NO 'unsafe-eval' in production", () => {
    expect(dir("script-src")).toContain("'nonce-NONCE123'");
    expect(dir("script-src")).not.toMatch(/unsafe-inline|unsafe-eval/);
  });
  it("blocks framing, plugins, base-tag hijacking and off-site form posts; upgrades to https", () => {
    expect(csp).toContain("frame-ancestors 'none'"); expect(csp).toContain("object-src 'none'"); expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'"); expect(csp).toContain("upgrade-insecure-requests");
  });
  it("only allows our own origin and the configured Supabase host (https + wss) for connections", () => {
    expect(dir("connect-src")).toBe("connect-src 'self' https://abc.supabase.co wss://abc.supabase.co");
    expect(buildCsp("n", { supabaseUrl: "not a url" })).toContain("connect-src 'self'");
  });
  it("allows the camera preview (blob media) and nothing remote for images/fonts", () => {
    expect(dir("media-src")).toContain("blob:"); expect(dir("img-src")).not.toMatch(/https?:/); expect(dir("font-src")).not.toMatch(/https?:/);
  });
  it("only dev builds relax eval (React refresh)", () => expect(buildCsp("n", { dev: true })).toContain("'unsafe-eval'"));
  it("enforces by default; report-only is opt-in", () => { expect(cspHeaderName(undefined)).toBe("Content-Security-Policy"); expect(cspHeaderName("report-only")).toBe("Content-Security-Policy-Report-Only"); });
});

describe("log redaction", () => {
  it("never emits credentials, tokens, cookies or WebAuthn material", () => {
    const out = JSON.stringify(redact({ user: "u1", password: "hunter2", accessToken: "eyJabc", cookie: "sb=1", assertion: { signature: "xx" }, nested: { apiKey: "k", ok: 1 }, qrPayload: "v1.a.b.c" }));
    for (const secret of ["hunter2", "eyJabc", "sb=1", '"xx"', '"k"', "v1.a.b.c"]) expect(out).not.toContain(secret);
    expect(out).toContain('"user":"u1"'); expect(out).toContain('"ok":1');
  });
  it("bounds string length, depth and array size (log flooding)", () => {
    const r = redact({ big: "x".repeat(10_000), deep: { a: { b: { c: { d: { e: 1 } } } } }, arr: Array.from({ length: 500 }, (_, i) => i) }) as Record<string, unknown>;
    expect((r.big as string).length).toBeLessThan(400); expect((r.arr as unknown[]).length).toBe(20); expect(JSON.stringify(r.deep)).toContain("truncated");
  });
});
