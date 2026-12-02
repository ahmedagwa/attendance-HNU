/**
 * Structured, redacted logging (OWASP A09 Logging & Alerting, A10 Exceptional Conditions).
 * One JSON object per line so Vercel log drains / alert rules can match on `type` and `event`.
 * Secrets, tokens, cookies, credentials and WebAuthn material are never written.
 */
const SENSITIVE_KEY = /pass(word)?|secret|token|authorization|cookie|signature|assertion|credential|api[-_]?key|jwt|otp|private|session_?id|qr_?payload|public_?key/i;
const MAX_STRING = 300;

export function redact(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > MAX_STRING ? value.slice(0, MAX_STRING) + "…" : value;
  if (depth >= 4) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 30).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? "[redacted]" : redact(v, depth + 1)]));
  }
  return String(value);
}

const safeErrorMessage = (message: string) => message
  .replace(/(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[redacted]")
  .replace(/(?:https?|postgres(?:ql)?:)\/\/[^\s"']+/gi, "[redacted-url]")
  .slice(0, MAX_STRING);

const errorInfo = (e: unknown) => {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    // Production logs keep the exception type/code but not provider messages that may
    // contain SQL fragments, hostnames, request URLs or credential-bearing connection strings.
    return {
      name: e.name,
      ...(typeof code === "string" ? { code } : {}),
      ...(process.env.NODE_ENV !== "production" ? { message: safeErrorMessage(e.message), stack: e.stack?.split("\n").slice(0, 6).join(" | ") } : {}),
    };
  }
  return process.env.NODE_ENV === "production" ? { name: "UnknownError" } : { message: safeErrorMessage(String(e)) };
};

const line = (level: "info" | "warn" | "error", type: string, event: string, fields: Record<string, unknown>) =>
  JSON.stringify({ level, type, event, ts: new Date().toISOString(), ...(redact(fields) as object) });

/** Security-relevant events an operator should alert on (authz denials, CSRF blocks, rate limits, validation abuse). */
export const logSecurity = (event: string, fields: Record<string, unknown> = {}) => console.warn(line("warn", "security", event, fields));
export const logError = (event: string, error: unknown, fields: Record<string, unknown> = {}) => console.error(line("error", "app", event, { ...fields, error: errorInfo(error) }));
export const logInfo = (event: string, fields: Record<string, unknown> = {}) => console.info(line("info", "app", event, fields));
