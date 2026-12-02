import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiError, assertSameOrigin, readBody, route } from "@/lib/http";

const req = (method: string, headers: Record<string, string> = {}, body?: string) =>
  new Request("https://attendance.example.edu/api/x", { method, headers: { host: "attendance.example.edu", ...headers }, body });
const blocked = (r: Request) => { try { assertSameOrigin(r); return false; } catch (e) { return e instanceof ApiError && e.status === 403; } };

describe("CSRF: same-origin enforcement on state-changing requests", () => {
  it("allows same-origin browser requests and non-browser clients (no ambient cookies)", () => {
    expect(blocked(req("POST", { origin: "https://attendance.example.edu", "sec-fetch-site": "same-origin" }))).toBe(false);
    expect(blocked(req("POST"))).toBe(false);
  });
  it("blocks cross-site and same-site (sibling subdomain) requests", () => {
    expect(blocked(req("POST", { "sec-fetch-site": "cross-site" }))).toBe(true);
    expect(blocked(req("DELETE", { "sec-fetch-site": "same-site" }))).toBe(true);
  });
  it("blocks a foreign, malformed or opaque ('null') Origin even without Fetch Metadata", () => {
    expect(blocked(req("POST", { origin: "https://evil.example.com" }))).toBe(true);
    expect(blocked(req("PATCH", { origin: "null" }))).toBe(true);
    expect(blocked(req("POST", { origin: "not a url" }))).toBe(true);
    expect(blocked(req("POST", { origin: "https://attendance.example.edu.evil.com" }))).toBe(true);
  });
  it("never blocks safe methods", () => expect(blocked(req("GET", { "sec-fetch-site": "cross-site" }))).toBe(false));
});

describe("readBody", () => {
  const schema = z.strictObject({ a: z.string().max(10) });
  const post = (body: string, type = "application/json", extra: Record<string, string> = {}) => req("POST", { "content-type": type, ...extra }, body);
  it("parses valid JSON (also with a charset parameter)", async () => {
    expect(await readBody(post('{"a":"x"}', "application/json; charset=utf-8"), schema)).toEqual({ a: "x" });
  });
  it("refuses non-JSON content types (text/plain form CSRF trick) with 415", async () => {
    for (const t of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", ""]) await expect(readBody(post('{"a":"x"}', t), schema)).rejects.toMatchObject({ status: 415 });
  });
  it("refuses oversized bodies by header and by actual size with 413", async () => {
    await expect(readBody(post('{"a":"x"}', "application/json", { "content-length": "999999" }), schema)).rejects.toMatchObject({ status: 413 });
    await expect(readBody(post(JSON.stringify({ a: "x".repeat(70_000) })), schema)).rejects.toMatchObject({ status: 413 });
    expect(await readBody(post(JSON.stringify({ a: "x" })), schema, { maxBytes: 10 })).toEqual({ a: "x" });
  });
  it("rejects malformed JSON, unknown keys (mass assignment) and wrong types", async () => {
    await expect(readBody(post("{nope"), schema)).rejects.toMatchObject({ status: 400 });
    await expect(readBody(post('{"a":"x","role":"admin"}'), schema)).rejects.toThrow();
    await expect(readBody(post('{"a":123}'), schema)).rejects.toThrow();
    await expect(readBody(post("null"), schema)).rejects.toThrow();
    await expect(readBody(post("[]"), schema)).rejects.toThrow();
  });
  it("is not fooled by prototype-pollution keys", async () => {
    await expect(readBody(post('{"a":"x","__proto__":{"admin":true}}'), schema)).rejects.toThrow();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });
});

describe("route() error handling fails closed and leaks nothing", () => {
  it("maps ApiError, validation errors and unknown errors; 5xx bodies carry no internals", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {}); const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const boom = route(async () => { throw new Error("connection to db at 10.0.0.5 with password hunter2 failed"); });
    const r = await boom(req("GET"), undefined as never);
    const text = await r.text();
    expect(r.status).toBe(500);
    expect(text).not.toMatch(/hunter2|10\.0\.0\.5|stack/i);
    expect(JSON.parse(text)).toMatchObject({ error: "server_error" });
    expect(r.headers.get("x-request-id")).toBeTruthy();
    expect(r.headers.get("cache-control")).toBe("no-store");

    const bad = route(async () => { z.strictObject({ a: z.string() }).parse({ a: 1, secret: "x" }); return new Response("ok"); });
    const v = await bad(req("GET"), undefined as never);
    expect(v.status).toBe(400);
    expect(JSON.stringify(await v.json())).not.toContain("secret");

    const csrf = route(async () => new Response("ok"));
    expect((await csrf(req("POST", { "sec-fetch-site": "cross-site" }), undefined as never)).status).toBe(403);
    spy.mockRestore(); warn.mockRestore();
  });
});
