/**
 * Content-Security-Policy with a per-request nonce (OWASP A02 Security Misconfiguration, A05 Injection / XSS defence in depth).
 *
 * `script-src` has NO 'unsafe-inline': only scripts carrying this request's nonce (Next.js adds it to its own bootstrap scripts)
 * and the scripts those load ('strict-dynamic') may run. An injected `<script>` or `onerror=` handler is refused by the browser.
 * `style-src` keeps 'unsafe-inline' because React renders inline `style` attributes; CSS cannot execute code.
 */
export function buildCsp(nonce: string, opts: { dev?: boolean; supabaseUrl?: string; upgradeInsecure?: boolean } = {}): string {
  const connect = ["'self'"];
  if (opts.supabaseUrl) {
    try { const u = new URL(opts.supabaseUrl); connect.push(u.origin, `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}`); } catch { /* ignore invalid URL */ }
  }
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:", // camera preview for the QR scanner
    "font-src 'self' data:",
    `connect-src ${connect.join(" ")}`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "report-uri /api/csp-report",
    ...((opts.upgradeInsecure ?? !opts.dev) ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

export const cspHeaderName = (mode = process.env.CSP_MODE) => (mode === "report-only" ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy");
