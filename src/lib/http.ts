import "server-only";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { ZodError, type ZodType } from "zod";
import { logError, logSecurity } from "./log";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message?: string, public extra?: Record<string, unknown>) {
    super(message ?? code);
  }
}

export const json = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });

/** Default cap for JSON bodies. Platform limit on Vercel is ~4.5 MB; legitimate API bodies here are a few KB. */
export const MAX_JSON_BYTES = 64 * 1024;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence in depth (OWASP A01). Session cookies are SameSite=Lax, and on top of that every state-changing request must be
 * same-origin: browsers always attach `Sec-Fetch-Site` / `Origin` to cross-site requests, and attackers cannot forge them.
 * Requests with neither header come from non-browser clients, which have no ambient cookies to abuse.
 */
export function assertSameOrigin(req: Request) {
  if (SAFE_METHODS.has(req.method)) return;
  const site = req.headers.get("sec-fetch-site");
  if (site === "cross-site" || site === "same-site") throw new ApiError(403, "csrf_blocked", "Cross-site requests are not allowed.");

  const origin = req.headers.get("origin");
  if (origin === null) return;
  let host: string;
  try { host = new URL(origin).host; } catch { throw new ApiError(403, "csrf_blocked", "Cross-site requests are not allowed."); }
  const own = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "").split(",")[0].trim().toLowerCase();
  const configured = [process.env.NEXT_PUBLIC_APP_URL, process.env.WEBAUTHN_ORIGIN].flatMap((u) => { try { return u ? [new URL(u).host.toLowerCase()] : []; } catch { return []; } });
  if (origin === "null" || (host.toLowerCase() !== own && !configured.includes(host.toLowerCase()))) throw new ApiError(403, "csrf_blocked", "Cross-site requests are not allowed.");
}

/** Reads, size-limits, content-type-checks, parses and validates a JSON body in one place. */
export async function readBody<T>(req: Request, schema: ZodType<T>, opts: { maxBytes?: number } = {}): Promise<T> {
  const max = opts.maxBytes ?? MAX_JSON_BYTES;
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new ApiError(415, "unsupported_media_type", "Send the request body as JSON.");
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > max) throw new ApiError(413, "payload_too_large", "The request is too large.");

  let raw: string;
  try { raw = await req.text(); } catch { throw new ApiError(400, "invalid_request", "Could not read the request body."); }
  if (new TextEncoder().encode(raw).length > max) throw new ApiError(413, "payload_too_large", "The request is too large.");

  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new ApiError(400, "invalid_request", "Body must be valid JSON."); }
  return schema.parse(parsed);
}

type Handler<C> = (req: Request, ctx: C) => Promise<Response>;

/**
 * Wraps every route handler: same-origin enforcement, request id, uniform error mapping, and no internals in 5xx responses.
 * Unknown failures fail CLOSED with a generic 500 (OWASP A10).
 */
export function route<C = unknown>(fn: Handler<C>): Handler<C> {
  return async (req, ctx) => {
    const requestId = req.headers.get("x-vercel-id") ?? randomUUID();
    const path = new URL(req.url).pathname;
    const finish = (res: Response) => { try { res.headers.set("X-Request-Id", requestId); } catch { /* immutable response */ } return res; };
    try {
      assertSameOrigin(req);
      return finish(await fn(req, ctx));
    } catch (e) {
      if (e instanceof ApiError) {
        if ([401, 403, 413, 415, 429].includes(e.status)) logSecurity("request.rejected", { status: e.status, code: e.code, method: req.method, path, requestId });
        return finish(json({ error: e.code, message: e.message, ...e.extra }, e.status));
      }
      if (e instanceof ZodError) {
        logSecurity("request.validation_failed", { method: req.method, path, requestId, fields: e.issues.slice(0, 10).map((i) => i.path.join(".")) });
        return finish(json({ error: "invalid_request", message: "Request validation failed", issues: e.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: publicIssueMessage(i) })) }, 400));
      }
      logError("api.unhandled", e, { method: req.method, path, requestId });
      return finish(json({ error: "server_error", message: "Something went wrong", requestId }, 500));
    }
  };
}

/** Messages come from OUR schemas; the one zod default that echoes caller input (unknown key names) is replaced. */
const publicIssueMessage = (i: { code: string; message: string }) => (i.code === "unrecognized_keys" ? "Unexpected field" : i.message);

export type IdCtx = { params: Promise<{ id: string }> };
