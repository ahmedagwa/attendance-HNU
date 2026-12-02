"""Generates the .xlsx fixtures used by the roster tests. Run: python3 tests/fixtures/make_fixtures.py
Uses real spreadsheet libraries (openpyxl / xlsxwriter) so the app is tested against files Excel-compatible tools wrote."""
import os, zipfile, io
import openpyxl, xlsxwriter
from openpyxl.styles import Font, PatternFill
from openpyxl.worksheet.table import Table

OUT = os.path.dirname(os.path.abspath(__file__))
IDS = [2026001, 2026002, 2026003, 2026004, 2026005, 2026006]

# 1. Basic: numeric student IDs with the university group/section columns.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "Roster"
ws.append(["Student ID", "Name", "Notes", "Group No.", "Section No."])
for c in ws[1]: c.font = Font(bold=True, color="FFFFFF"); c.fill = PatternFill("solid", fgColor="1F4E78")
for i, sid in enumerate(IDS, 1):
    section = i
    group = 1 if section <= 3 else 2
    ws.append([sid, f"Student {i}", "note", group, section])
ws.column_dimensions["B"].width = 28; ws.freeze_panes = "A2"
wb.save(f"{OUT}/roster-basic.xlsx")

# Roster workbook matching uses student ID only; cohort information is managed
# separately in subject enrollment and is not imported from this file.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "Roster"
ws.append(["University ID", "Student Name"])
for i, sid in enumerate(IDS, 1):
    ws.append([sid, f"Student {i}"])
wb.save(f"{OUT}/roster-id-only.xlsx")

# A Section No. column without Group No. is optional metadata and does not
# trigger a requirement error or change existing enrollment assignments.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "Roster"
ws.append(["Student ID", "Student Name", "Section No."])
for i, sid in enumerate(IDS, 1):
    ws.append([sid, f"Student {i}", i])
wb.save(f"{OUT}/roster-section-only.xlsx")

# Reordered roster: attendance cells must follow the student ID, not row order.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "Roster"
ws.append(["Student ID", "Student Name"])
for sid in [2026004, 2026001, 2026006, 2026002, 2026005, 2026003]:
    ws.append([sid, f"Student {sid}"])
wb.save(f"{OUT}/roster-reordered-id-only.xlsx")

# 2. Messy "university" layout: title rows, header on row 4, Arabic header, shared strings, text IDs with leading zeros,
#    merged title, a formula column, a second sheet, columns AFTER the ID column.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "الطلاب"
ws["A1"] = "Helwan National University — Computer Networks"; ws.merge_cells("A1:G1")
ws["A2"] = "Spring 2027"
ws.append([]); ws.append(["م", "الاسم", "رقم الطالب", "Grade", "Total", "Group No.", "Section No."])
for c in ws[4]: c.font = Font(bold=True)
for i, sid in enumerate(IDS, 1):
    section = i
    group = 1 if section <= 3 else 2
    ws.append([i, f"طالب {i}", str(sid) if i % 2 else sid, 80 + i, None, group, section]); ws.cell(row=4 + i, column=5).value = f"=D{4+i}*2"
ws2 = wb.create_sheet("Other"); ws2.append(["nothing", "here"])
wb.save(f"{OUT}/roster-university.xlsx")

# 3. xlsxwriter file with number format 0000000 (IDs stored as numbers, displayed with leading zeros) + shared strings.
wbx = xlsxwriter.Workbook(f"{OUT}/roster-numfmt.xlsx"); w = wbx.add_worksheet("Sheet1")
fmt = wbx.add_format({"num_format": "0000000"}); bold = wbx.add_format({"bold": True})
w.write_row(0, 0, ["University ID", "Name", "Group No.", "Section No."], bold)
for i, sid in enumerate(IDS + [12345], 1):
    section = min(i, 6)
    group = 1 if section <= 3 else 2
    w.write_number(i, 0, sid, fmt); w.write_string(i, 1, f"Student {i}")
    w.write_number(i, 2, group); w.write_number(i, 3, section)
wbx.close()

# 4. Inline strings (xlsxwriter constant_memory writes them into the sheet XML) containing '$' sequences that
#    JavaScript String.replace treats specially ($$, $&, $\', $`). A formula with absolute references is included too.
wbx = xlsxwriter.Workbook(f"{OUT}/roster-dollar.xlsx", {"constant_memory": True}); w = wbx.add_worksheet("R")
w.write_row(0, 0, ["ID", "Name", "Remark", "Calc", "Group No.", "Section No."])
rem = ["costs $$5", "tag $& tag", "quote $' mark", "back $` tick", "plain", "$1 and $2"]
for i, (sid, r) in enumerate(zip(IDS, rem), 1):
    section = i
    group = 1 if section <= 3 else 2
    w.write_number(i, 0, sid); w.write_string(i, 1, f"S {sid}"); w.write_string(i, 2, r); w.write_formula(i, 3, f"=$A${i+1}*2", None, sid * 2)
    w.write_number(i, 4, group); w.write_number(i, 5, section)
wbx.close()

# 5. Screenshot-like university roster: Arabic ID/name headers and Group/Section columns in the order shown by staff.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "EEC2601"
ws.merge_cells("A1:E1"); ws["A1"] = "EEC2601-Digital Signal Processing"
ws.append([]); ws.append(["م", "كود الطالب", "اسم الطالب", "Section No.", "Group No."])
for i, sid in enumerate(IDS, 1):
    section = i
    group = 1 if section <= 3 else 2
    ws.append([i, sid, f"طالب {i}", section, group])
wb.save(f"{OUT}/roster-screenshot-layout.xlsx")

# 6. Incomplete roster: one enrolled student is intentionally missing.
wb = openpyxl.Workbook(); ws = wb.active; ws.title = "Roster"
ws.append(["Student ID", "Name", "Group No.", "Section No."])
for i, sid in enumerate(IDS[:-1], 1):
    ws.append([sid, f"Student {i}", 1 if i <= 3 else 2, i])
wb.save(f"{OUT}/roster-incomplete.xlsx")

# 7. Invalid inputs.
wb = openpyxl.Workbook(); ws = wb.active; ws.append(["Student ID", "Name", "Group No.", "Section No."]); ws.append([1, "a", 1, 1]); ws.append([1, "b", 1, 1]); wb.save(f"{OUT}/bad-duplicate-ids.xlsx")
wb = openpyxl.Workbook(); ws = wb.active; ws.append(["Student ID", "Name", "Group No.", "Section No."]); ws.append([1, "a", 1, 6]); wb.save(f"{OUT}/bad-group-section.xlsx")
wb = openpyxl.Workbook(); ws = wb.active; ws.append(["Name", "Age"]); ws.append(["a", 1]); wb.save(f"{OUT}/bad-no-id-column.xlsx")
open(f"{OUT}/bad-not-a-zip.xlsx", "wb").write(b"this is not a spreadsheet")
# zip bomb: 200 MB of zeros compresses to ~200 KB; the parser must refuse it without exhausting memory.
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", "<Types/>"); z.writestr("xl/workbook.xml", "<workbook/>"); z.writestr("xl/bomb.bin", b"\0" * (200 * 1024 * 1024))
open(f"{OUT}/bad-zip-bomb.xlsx", "wb").write(buf.getvalue())
print("fixtures written")
