import { z } from "zod";

/**
 * Central input validation + sanitisation (OWASP A05 Injection, A06 Insecure Design).
 *
 * Two rules:
 *  1. IDENTIFIERS (codes, university IDs, e-mails) are validated against a strict allow-list and REJECTED if they do not match.
 *     They are never "cleaned": silently changing an identifier would match the wrong record.
 *  2. FREE TEXT (names, reasons, notes) is normalised (NFC), stripped of control characters, invisible characters and Unicode
 *     bidi overrides ("Trojan Source" / name spoofing), whitespace-collapsed, then length-checked AFTER cleaning.
 * Output encoding is still done by React/CSV/XLSX writers; this layer reduces what can ever be stored.
 */

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
/** Embeddings, overrides and isolates: they visually reorder text (spoofed names, hidden text). */
const BIDI_OVERRIDES = /[\u202A-\u202E\u2066-\u2069]/g;
/** Zero-width / invisible characters that make two different strings look identical. ZWJ/ZWNJ are kept (needed for Arabic/Persian). */
const INVISIBLES = /[\u00AD\u180E\u200B\u2060\u2028\u2029\uFEFF]/g;

export function cleanText(input: string): string {
  return input.normalize("NFC").replace(CONTROL_CHARS, " ").replace(BIDI_OVERRIDES, "").replace(INVISIBLES, "").replace(/\s+/g, " ").trim();
}

/** Single-line free text. The pre-clean cap bounds work done on hostile input; the post-clean bounds are what is stored. */
export const text = (min: number, max: number) =>
  z.string().max(max * 4, `Must be at most ${max} characters`).transform(cleanText).pipe(z.string().min(min, `Must be at least ${min} characters`).max(max, `Must be at most ${max} characters`));

/** Display labels (names, titles). Angle brackets are refused outright: they have no place in a name and are the XSS alphabet. */
export const label = (min: number, max: number) =>
  text(min, max).pipe(z.string().regex(/^[^<>]*$/, "Must not contain < or >"));

export const personName = label(2, 120);

/** Institutional identifiers are ASCII-only so two IDs can never differ by look-alike characters. */
export const universityId = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,38}[A-Za-z0-9]$/, "3-40 characters: letters, digits, . _ -");
export const subjectCode = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,18}[A-Za-z0-9]$/, "2-20 characters: letters, digits, space, . _ -");
export const groupCode = z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,18}[A-Za-z0-9])?$/, "1-20 characters: letters, digits, space, . _ -");
export const academicYear = z.string().trim().regex(/^\d{4}(?:[/-]\d{2,4})?$/, "Use a format like 2026/27");
/** Random per-browser installation id (a UUID generated client-side). */
export const installationId = z.string().regex(/^[A-Za-z0-9-]{16,64}$/, "Invalid installation id");
export const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** A reason/note typed by staff: free text, single line, cleaned. */
export const reason = (min = 5, max = 300) => text(min, max);

// ---------------------------------------------------------------------------------------------------------------------
// Passwords (OWASP A07). NIST 800-63B: favour length and a deny-list over composition rules.
// ---------------------------------------------------------------------------------------------------------------------
const COMMON = new Set(["password", "password1", "passw0rd", "qwertyuiop", "1q2w3e4r5t", "iloveyou", "welcome", "letmein", "admin", "administrator", "changeme", "abc123", "monkey", "dragon", "football", "baseball", "master", "sunshine", "princess", "helwan", "university", "attendance"]);

/** Longest run of ascending or descending consecutive characters (e.g. "123456", "fedcba"). */
function longestRun(v: string): number {
  let best = 1, up = 1, down = 1;
  for (let i = 1; i < v.length; i++) {
    const d = v.charCodeAt(i) - v.charCodeAt(i - 1);
    up = d === 1 ? up + 1 : 1; down = d === -1 ? down + 1 : 1;
    best = Math.max(best, up, down);
  }
  return best;
}

export function passwordIssues(pw: string, ctx: { email?: string; universityId?: string; fullName?: string } = {}): string[] {
  const issues: string[] = [];
  const lower = pw.toLowerCase();
  if (pw.length < 12) issues.push("must be at least 12 characters");
  if (new TextEncoder().encode(pw).length > 72) issues.push("must be at most 72 bytes");
  if (/^(.)\1+$/.test(pw)) issues.push("must not repeat one character");
  if (longestRun(lower) >= 6) issues.push("must not contain a long sequence (like 123456 or abcdef)");
  else if (/(?:0123|1234|2345|3456|4567|5678|6789|abcd|bcde|cdef|qwer|asdf|zxcv)/i.test(pw) && pw.length < 16) issues.push("must not contain an obvious sequence");
  if (/^\d+$/.test(pw) && pw.length < 20) issues.push("must not be digits only");
  for (const word of COMMON) if (lower.includes(word) && pw.length < 20) { issues.push("is too common or guessable"); break; }
  const local = ctx.email?.split("@")[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) issues.push("must not contain the e-mail name");
  if (ctx.universityId && ctx.universityId.length >= 4 && lower.includes(ctx.universityId.toLowerCase())) issues.push("must not contain the university ID");
  return issues;
}

/** Same-origin relative paths only (post-login redirect allow-list). Rejects `//host`, `/\host`, schemes, traversal and control characters. */
export function safeNextPath(next: string | null | undefined, allowedRoots: readonly string[] = ["admin", "lecturer", "student"]): string | null {
  if (!next || next.length > 300 || /[\u0000-\u001F\u007F\\]/.test(next) || next.includes("//") || next.includes("..")) return null;
  const root = allowedRoots.join("|");
  return new RegExp(`^/(?:${root})(?:/[A-Za-z0-9._~%/-]*)?(?:\\?[A-Za-z0-9._~%&=/-]*)?$`).test(next) ? next : null;
}

/** Safe fragment for a download filename: ASCII letters, digits, dot, dash and underscore only. */
export const safeFilenamePart = (v: string, max = 40) => v.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, max) || "file";
