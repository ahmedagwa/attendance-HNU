import { describe, expect, it } from "vitest";
import { academicYear, cleanText, email, groupCode, installationId, label, passwordIssues, personName, reason, safeFilenamePart, safeNextPath, subjectCode, universityId } from "@/lib/validation";

describe("cleanText (free-text sanitisation)", () => {
  it("strips control characters, bidi overrides and invisible characters, and collapses whitespace", () => {
    expect(cleanText("  Ahmed\u0000\u0007 \n\t Ali  ")).toBe("Ahmed Ali");
    expect(cleanText("abc\u202Edef\u2066ghi\u2069")).toBe("abcdefghi");          // RLO / isolates: spoofing and hidden text
    expect(cleanText("ad\u200Bmin\uFEFF\u2060")).toBe("admin");                  // zero-width look-alikes
    expect(cleanText("a\u2028b\u2029c")).toBe("abc");
  });
  it("normalises to NFC so composed and decomposed forms are one string", () => {
    expect(cleanText("e\u0301")).toBe("\u00e9");
  });
  it("keeps legitimate Arabic text and the joiners Arabic/Persian need", () => {
    expect(cleanText("منى حسن")).toBe("منى حسن");
    expect(cleanText("می\u200Cخواهم")).toContain("\u200C");
  });
});

describe("identifier allow-lists reject instead of cleaning", () => {
  it("university ids", () => {
    for (const ok of ["2026001", "A-0001", "0012345", "ab.c_d-9"]) expect(universityId.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["", "ab", "-abc", "abc-", "20 26", `a'b`, "a;b", "a\nb", "a/../b", "𝟐𝟎𝟐𝟔𝟎", "x".repeat(41), "١٢٣٤٥٦٧"]) expect(universityId.safeParse(bad).success, bad).toBe(false);
  });
  it("subject and group codes cannot carry quotes, CR/LF or path characters (header injection, filename break-out)", () => {
    for (const bad of ['NET"201', "NET\r\nSet-Cookie: x=1", "NET/201", "N", "a".repeat(21), "NET<201>"]) expect(subjectCode.safeParse(bad).success, bad).toBe(false);
    for (const ok of ["NET201", "CS 101", "CS-101.A"]) expect(subjectCode.safeParse(ok).success, ok).toBe(true);
    expect(groupCode.safeParse("G1").success).toBe(true);
    expect(groupCode.safeParse("G1\n").success).toBe(true); // trimmed, then validated
    expect(groupCode.safeParse("G'1").success).toBe(false);
  });
  it("academic year and installation id", () => {
    expect(academicYear.safeParse("2026/27").success).toBe(true);
    expect(academicYear.safeParse("2026'; --").success).toBe(false);
    expect(installationId.safeParse("3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f").success).toBe(true);
    expect(installationId.safeParse("../../etc/passwd....").success).toBe(false);
  });
  it("e-mail is trimmed, lower-cased and strictly shaped", () => {
    expect(email.parse("  Sara@Uni.EDU ")).toBe("sara@uni.edu");
    for (const bad of ["a@b", "a b@c.com", "a@b.com\r\nBcc: x@y.z", "x".repeat(250) + "@a.com"]) expect(email.safeParse(bad).success, bad).toBe(false);
  });
});

describe("labels and names", () => {
  it("refuse angle brackets (the XSS alphabet) after cleaning", () => {
    for (const evil of ["<script>alert(1)</script>", "x<img src=x onerror=alert(1)>", "a>b"]) expect(personName.safeParse(evil).success, evil).toBe(false);
  });
  it("enforce length AFTER cleaning, and bound work done on huge inputs", () => {
    expect(label(2, 10).safeParse("a\u200B").success).toBe(false);          // cleans to 1 char
    expect(label(1, 10).safeParse("x".repeat(100_000)).success).toBe(false); // refused before any heavy processing
  });
  it("accept real names, including punctuation and Arabic", () => {
    for (const ok of ["منى حسن", "Dr. Karim O'Brien-Smith Jr.", "José Núñez"]) expect(personName.safeParse(ok).success, ok).toBe(true);
  });
  it("reason text is cleaned and bounded", () => {
    expect(reason(5, 300).parse("phone\u0000 battery\n died")).toBe("phone battery died");
    expect(reason(5, 300).safeParse("abc").success).toBe(false);
  });
});

describe("password policy (NIST 800-63B style)", () => {
  it("accepts long passphrases", () => expect(passwordIssues("correct horse battery staple")).toEqual([]));
  it.each([["short1!", /12 characters/], ["aaaaaaaaaaaaaaaa", /repeat/], ["Password1234!", /common|sequence/], ["1234567890123", /sequence|digits/], ["1234567890123456", /sequence|digits/], ["zyxwvu-kLm9", /sequence|12 char/]])("rejects %s", (pw, why) => {
    expect(passwordIssues(pw).join(" ")).toMatch(why);
  });
  it("rejects passwords containing the user's own identifiers", () => {
    expect(passwordIssues("Sara-Ahmed-2026x!", { email: "sara@uni.edu" }).join()).toMatch(/e-mail/);
    expect(passwordIssues("my-id-is-2026001-ok", { universityId: "2026001" }).join()).toMatch(/university ID/);
  });
  it("enforces bcrypt's 72-byte limit on multibyte input", () => expect(passwordIssues("é".repeat(40)).join()).toMatch(/72 bytes/));
});

describe("safeNextPath (open-redirect allow-list)", () => {
  it("allows only same-origin paths under the three portals", () => {
    for (const ok of ["/student", "/admin/people", "/lecturer/sessions/abc-123", "/student?x=1"]) expect(safeNextPath(ok), ok).toBe(ok);
  });
  it.each(["//evil.com", "/\\evil.com", "/student//evil.com", "https://evil.com", "javascript:alert(1)", "/student/../..//x", "/evil", "evil.com", "/student\r\nSet-Cookie: a=b", "/student%0d%0a", "", null, undefined, "/" + "a".repeat(400)])("rejects %j", (v) => {
    expect(safeNextPath(v as string)).toBeNull();
  });
});

describe("safeFilenamePart", () => {
  it("never lets quotes, CR/LF or path separators reach a header or filesystem", () => {
    expect(safeFilenamePart('NET"201\r\nX: y/../z')).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(safeFilenamePart("../../etc/passwd")).not.toContain("/");
    expect(safeFilenamePart("")).toBe("file");
    expect(safeFilenamePart("é ü")).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});
