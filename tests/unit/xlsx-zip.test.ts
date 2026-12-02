import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  fillBlankAttendanceWithZero,
  findExistingSessionColumn,
  inspectXlsxWorkbook,
  readZip,
  writeAttendanceColumn,
  XlsxInputError,
} from "@/lib/xlsx-zip";

const fixture = (name: string) => readFileSync(path.resolve("tests/fixtures", name));
const sheetXml = (buffer: Buffer, name: string) => readZip(buffer).get(name)!.data.toString("utf8");
const write = (buffer: Buffer, sessionNumber = 1) => {
  const inspection = inspectXlsxWorkbook(buffer);
  const out = writeAttendanceColumn(buffer, inspection, {
    sessionNumber,
    columnNumber: inspection.maxColumn + 1,
    attendanceById: new Map([["2026001", "1"]]),
  });
  return { inspection, out };
};

describe("inspectXlsxWorkbook", () => {
  it("finds student IDs in a university roster", () => {
    const inspection = inspectXlsxWorkbook(fixture("roster-basic.xlsx"));
    expect(inspection).toMatchObject({ sheetName: "Roster", headerRow: 1, idColumn: 1, idHeader: "Student ID", maxColumn: 5 });
    expect(inspection.studentIds).toHaveLength(6);
    expect(inspection.studentIds[0]).toBe("2026001");
    expect(inspection.studentIds[3]).toBe("2026004");
  });

  it("requires only a student ID column and treats partial cohort columns as optional", () => {
    const idOnly = inspectXlsxWorkbook(fixture("roster-id-only.xlsx"));
    expect(idOnly.studentIds).toHaveLength(6);
    expect(idOnly.studentIds[0]).toBe("2026001");

    // A lone Section No. column does not trigger a missing-Group error or update cohort data.
    const sectionOnly = inspectXlsxWorkbook(fixture("roster-section-only.xlsx"));
    expect(sectionOnly.studentIds).toHaveLength(6);
    expect(sectionOnly.rosterAssignments).toHaveLength(0);
  });

  it("finds the Arabic university ID header after title rows", () => {
    expect(inspectXlsxWorkbook(fixture("roster-university.xlsx"))).toMatchObject({
      sheetName: "الطلاب", headerRow: 4, idColumn: 3, idHeader: "رقم الطالب",
    });
  });

  it("finds the Arabic ID header even when other columns are present", () => {
    const inspection = inspectXlsxWorkbook(fixture("roster-screenshot-layout.xlsx"));
    expect(inspection).toMatchObject({ sheetName: "EEC2601", headerRow: 3, idColumn: 2, idHeader: "كود الطالب" });
    expect(inspection.studentIds).toHaveLength(6);
    expect(inspection.studentIds[0]).toBe("2026001");
    expect(inspection.studentIds[5]).toBe("2026006");
  });

  it("restores leading zeroes from a 0000000 number format", () => {
    expect(inspectXlsxWorkbook(fixture("roster-numfmt.xlsx")).studentIds).toContain("0012345");
  });

  it.each([
    ["bad-duplicate-ids.xlsx", /duplicate/i],
    ["bad-group-section.xlsx", /belongs to Group/i],
    ["bad-no-id-column.xlsx", /ID column/i],
    ["bad-not-a-zip.xlsx", /not a valid|damaged/i],
    ["bad-zip-bomb.xlsx", /too large/i],
  ])("rejects %s with a readable message", (name, message) => {
    expect(() => inspectXlsxWorkbook(fixture(name))).toThrow(XlsxInputError);
    expect(() => inspectXlsxWorkbook(fixture(name))).toThrow(message);
  });

  it("turns malformed ZIP structures into XlsxInputError, never a raw RangeError", () => {
    const corrupt = Buffer.from(fixture("roster-basic.xlsx"));
    corrupt.writeUInt32LE(0x00ffffff, corrupt.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    expect(() => inspectXlsxWorkbook(corrupt)).toThrow(XlsxInputError);
    const original = fixture("roster-basic.xlsx");
    expect(() => inspectXlsxWorkbook(original.subarray(0, original.length >> 1))).toThrow(XlsxInputError);
  });
});

describe("writeAttendanceColumn", () => {
  it("preserves dollar sequences, formulas and XML safely", () => {
    const original = fixture("roster-dollar.xlsx");
    const { out } = write(original);
    const xml = sheetXml(out.buffer, "xl/worksheets/sheet1.xml");
    const variants = (value: string) => [value, value.replace(/&/g, "&amp;"), value.replace(/&/g, "&amp;").replace(/'/g, "&apos;")];
    for (const value of ["costs $$5", "tag $& tag", "quote $' mark", "back $` tick", "plain", "$1 and $2", "=$A$2*2"])
      expect(variants(value).some((variant) => xml.includes(variant)), value).toBe(true);
    expect(xml.match(/<\?xml/g)).toHaveLength(1);
    expect(inspectXlsxWorkbook(out.buffer).maxColumn).toBe(7);
  });

  it("writes attendance to the row found by student ID, not the spreadsheet row order", () => {
    const original = fixture("roster-reordered-id-only.xlsx");
    const inspection = inspectXlsxWorkbook(original);
    const result = writeAttendanceColumn(original, inspection, {
      sessionNumber: 1,
      columnNumber: inspection.maxColumn + 1,
      attendanceById: new Map([["2026001", "1"], ["2026004", "0"]]),
    });
    const xml = sheetXml(result.buffer, "xl/worksheets/sheet1.xml");
    expect(xml).toContain('<c r="C2"><v>0</v></c>');
    expect(xml).toContain('<c r="C3"><v>1</v></c>');
    expect(xml).not.toMatch(/<c r="C4"[^>]*><v>[01]<\/v>/);
  });

  it("reuses the same Session N column when another cohort meeting is added", () => {
    const first = write(fixture("roster-basic.xlsx")).out;
    const inspection = inspectXlsxWorkbook(first.buffer);
    const existingColumn = findExistingSessionColumn(first.buffer, inspection, 1);
    expect(existingColumn).toBe(6);
    const again = writeAttendanceColumn(first.buffer, inspection, {
      sessionNumber: 1,
      columnNumber: 12,
      attendanceById: new Map([["2026004", "1"]]),
    });
    expect(again.columnNumber).toBe(6);
    const xml = sheetXml(again.buffer, "xl/worksheets/sheet1.xml");
    expect(xml.match(/Session 1/g)).toHaveLength(1);
    expect(xml).toContain('<c r="F2"');
    expect(xml).toContain('<c r="F5"');
  });

  it("writes binary numeric cells and leaves other cohorts blank until the numbered session closes", () => {
    const original = fixture("roster-basic.xlsx");
    const inspection = inspectXlsxWorkbook(original);
    const first = writeAttendanceColumn(original, inspection, {
      sessionNumber: 1, columnNumber: 6, attendanceById: new Map([["2026001", "1"], ["2026002", "0"]]),
    });
    let xml = sheetXml(first.buffer, "xl/worksheets/sheet1.xml");
    expect(xml).toContain('<c r="F2" s="');
    expect(xml).toContain('<v>1</v>');
    expect(xml).toContain('<v>0</v>');
    expect(xml).not.toMatch(/<c r="F5"[^>]*><v>/);

    const finalized = fillBlankAttendanceWithZero(first.buffer, inspection, { sessionNumber: 1, columnNumber: 6 });
    xml = sheetXml(finalized.buffer, "xl/worksheets/sheet1.xml");
    expect(finalized.filled).toBeGreaterThan(0);
    expect(xml.match(/<c r="F\d+"[^>]*><v>0<\/v><\/c>/g)?.length).toBeGreaterThan(0);
  });

  it("drops stale row spans hints from extended rows", () => {
    const source = fixture("roster-numfmt.xlsx");
    expect(sheetXml(source, "xl/worksheets/sheet1.xml")).toMatch(/<row r="2"[^>]*spans=/);
    const { out } = write(source);
    expect(sheetXml(out.buffer, "xl/worksheets/sheet1.xml")).not.toMatch(/<row r="1"[^>]*spans=/);
  });

  it("reports matched and missing IDs in the uploaded workbook", () => {
    const inspection = inspectXlsxWorkbook(fixture("roster-basic.xlsx"));
    const result = writeAttendanceColumn(fixture("roster-basic.xlsx"), inspection, {
      sessionNumber: 1, columnNumber: inspection.maxColumn + 1,
      attendanceById: new Map([["2026001", "1"], ["2099998", "0"]]),
    });
    expect(result).toMatchObject({ matched: 1, missingFromWorkbook: 1 });
  });
});
