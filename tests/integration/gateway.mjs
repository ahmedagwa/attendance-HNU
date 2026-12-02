// Minimal Supabase stand-in for integration tests:
//   /rest/v1/*     -> forwarded to a real PostgREST
//   /storage/v1/*  -> tiny file store on disk (upload / download / remove), same wire format storage-js uses
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const [, , PORT, POSTGREST_PORT, STORE] = process.argv;
fs.mkdirSync(STORE, { recursive: true });
const send = (res, code, body, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
const readBody = (req) => new Promise((ok) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => ok(Buffer.concat(c))); });
const file = (bucket, p) => path.join(STORE, bucket, ...p.split("/").map((s) => s.replace(/\.\./g, "_")));

// ---- minimal GoTrue stand-in so the real login flow works in browser tests (tokens signed with the same secret PostgREST trusts)
const JWT_SECRET = process.env.JWT_SECRET ?? "";
const USERS = JSON.parse(process.env.AUTH_USERS ?? "[]"); // [{ id, email, password }]
const b64u = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
const sign = (payload) => { const h = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(payload)}`; return `${h}.${crypto.createHmac("sha256", JWT_SECRET).update(h).digest("base64url")}`; };
const verify = (token) => { try { const [h, p, sig] = token.split("."); const ok = crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(crypto.createHmac("sha256", JWT_SECRET).update(`${h}.${p}`).digest("base64url"))); const c = JSON.parse(Buffer.from(p, "base64url")); return ok && c.exp > Date.now() / 1000 ? c : null; } catch { return null; } };
const userJson = (u) => ({ id: u.id, aud: "authenticated", role: "authenticated", email: u.email, email_confirmed_at: "2026-01-01T00:00:00Z", phone: "", app_metadata: { provider: "email", providers: ["email"] }, user_metadata: {}, identities: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", is_anonymous: false });
const session = (u) => { const now = Math.floor(Date.now() / 1000); const claims = { aud: "authenticated", role: "authenticated", sub: u.id, email: u.email, iat: now, exp: now + 3600, aal: "aal1", session_id: crypto.randomUUID(), amr: [{ method: "password", timestamp: now }], is_anonymous: false };
  return { access_token: sign(claims), token_type: "bearer", expires_in: 3600, expires_at: now + 3600, refresh_token: `r.${u.id}.${crypto.randomBytes(6).toString("hex")}`, user: userJson(u) }; };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  // CORS (Supabase answers browsers from other origins; the app calls it from the page)
  res.setHeader("access-control-allow-origin", req.headers.origin ?? "*"); res.setHeader("vary", "Origin");
  res.setHeader("access-control-allow-headers", "authorization, apikey, content-type, x-client-info, x-supabase-api-version, prefer, accept-profile, content-profile");
  res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (url.pathname.startsWith("/auth/v1/")) {
    try {
      if (url.pathname === "/auth/v1/token" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)).toString() || "{}"); const grant = url.searchParams.get("grant_type");
        const u = grant === "password" ? USERS.find((x) => x.email === body.email && x.password === body.password) : grant === "refresh_token" ? USERS.find((x) => String(body.refresh_token).startsWith(`r.${x.id}.`)) : null;
        return u ? send(res, 200, session(u)) : send(res, 400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
      }
      if (url.pathname === "/auth/v1/user" && req.method === "GET") {
        const c = verify((req.headers.authorization ?? "").replace(/^Bearer /, "")); const u = c && USERS.find((x) => x.id === c.sub);
        return u ? send(res, 200, userJson(u)) : send(res, 401, { code: 401, error_code: "bad_jwt", msg: "invalid JWT" });
      }
      if (url.pathname === "/auth/v1/logout") { res.writeHead(204); return res.end(); }
    } catch (e) { return send(res, 500, { msg: String(e) }); }
    return send(res, 404, { msg: "not found" });
  }
  if (url.pathname.startsWith("/rest/v1/")) {
    const upstream = http.request({ host: "127.0.0.1", port: POSTGREST_PORT, path: url.pathname.replace("/rest/v1", "") + url.search, method: req.method, headers: { ...req.headers, host: "127.0.0.1" } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    upstream.on("error", (e) => send(res, 502, { message: String(e) }));
    req.pipe(upstream); return;
  }
  const m = url.pathname.match(/^\/storage\/v1\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/);
  try {
    if (req.method === "DELETE" && url.pathname.startsWith("/storage/v1/object/")) {
      const bucket = url.pathname.split("/")[4]; const { prefixes = [] } = JSON.parse((await readBody(req)).toString() || "{}");
      for (const p of prefixes) fs.rmSync(file(bucket, p), { force: true });
      return send(res, 200, prefixes.map((name) => ({ name })));
    }
    if (m && req.method === "GET") {
      const f = file(m[1], decodeURIComponent(m[2]));
      if (!fs.existsSync(f)) return send(res, 400, { statusCode: "404", error: "not_found", message: "Object not found" });
      return send(res, 200, fs.readFileSync(f), { "content-type": "application/octet-stream" });
    }
    if (m && (req.method === "POST" || req.method === "PUT")) {
      const f = file(m[1], decodeURIComponent(m[2]));
      if (fs.existsSync(f) && req.headers["x-upsert"] !== "true") return send(res, 400, { statusCode: "409", error: "Duplicate", message: "The resource already exists" });
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, await readBody(req));
      return send(res, 200, { Key: `${m[1]}/${m[2]}`, Id: "x" });
    }
  } catch (e) { return send(res, 500, { message: String(e) }); }
  send(res, 404, { message: "not found", path: url.pathname });
}).listen(Number(PORT), "127.0.0.1", () => console.log("gateway up"));
