"""Dumps a workbook to JSON so tests can assert on what a spreadsheet application would actually read."""
import json, sys, openpyxl
wb = openpyxl.load_workbook(sys.argv[1])  # formulas kept as strings
out = {"sheets": wb.sheetnames, "data": {}}
for ws in wb.worksheets:
    rows = [[c.value for c in r] for r in ws.iter_rows()]
    hdr = {}
    for r in ws.iter_rows():
        for c in r:
            if c.value is not None and c.row <= 5:
                hdr[c.coordinate] = {"bold": bool(c.font.b), "fill": c.fill.fgColor.rgb if c.fill and c.fill.fill_type else None}
    out["data"][ws.title] = {"rows": rows, "merged": [str(m) for m in ws.merged_cells.ranges], "freeze": ws.freeze_panes, "styles": hdr, "dims": ws.dimensions}
print(json.dumps(out, ensure_ascii=False, default=str))
