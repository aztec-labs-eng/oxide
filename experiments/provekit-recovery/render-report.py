#!/usr/bin/env python3
"""Render the report as a portable HTML artifact, with no external assets."""

import html
import pathlib
import re

root = pathlib.Path(__file__).resolve().parent


def inline(text):
    text = html.escape(text)
    text = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    return re.sub(r"`([^`]+)`", r"<code>\1</code>", text)


lines = (root / "REPORT.md").read_text().splitlines()
blocks = []
i = 0
while i < len(lines):
    line = lines[i]
    if not line:
        i += 1
        continue
    if line.startswith("#"):
        level = len(line) - len(line.lstrip("#"))
        blocks.append(f"<h{level}>{inline(line[level:].strip())}</h{level}>")
    elif line.startswith("| "):
        rows = []
        while i < len(lines) and lines[i].startswith("| "):
            cells = [cell.strip() for cell in lines[i].strip("|").split("|")]
            if not all(re.fullmatch(r"[- :]+", cell) for cell in cells):
                tag = "th" if not rows else "td"
                rows.append("<tr>" + "".join(f"<{tag}>{inline(cell)}</{tag}>" for cell in cells) + "</tr>")
            i += 1
        blocks.append('<div class="table"><table>' + "".join(rows) + "</table></div>")
        continue
    elif line.startswith("- "):
        items = []
        while i < len(lines) and lines[i].startswith("- "):
            items.append("<li>" + inline(lines[i][2:]) + "</li>")
            i += 1
        blocks.append("<ul>" + "".join(items) + "</ul>")
        continue
    else:
        blocks.append("<p>" + inline(line) + "</p>")
    i += 1

document = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Delayed proof-only refund path spike — Oxide</title>
<style>
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #14243a; background: #f3f6fa; }
body { margin: 0; padding: 32px 18px; } main { max-width: 1050px; margin: auto; background: white; padding: 40px; border-radius: 12px; }
.label { color: #376388; font-size: 13px; letter-spacing: .08em; text-transform: uppercase; }
h1 { font-size: 34px; margin: 12px 0 24px; } h2 { margin-top: 36px; font-size: 23px; }
p, li { line-height: 1.6; } li { margin: 10px 0; } a { color: #1457a4; } code { background: #edf2f7; border-radius: 3px; padding: 1px 4px; overflow-wrap: anywhere; }
.table { overflow-x: auto; margin: 24px 0; } table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; border-bottom: 1px solid #dce4ec; padding: 12px 14px; } th { background: #eaf0f7; } tr:nth-child(even) { background: #f8fafc; }
@media(max-width:650px) { main { padding: 22px; } h1 { font-size: 28px; } }
@media print { body { padding: 0; background: white; } main { padding: 0; } h2 { break-after: avoid; } tr { break-inside: avoid; } }
</style><main><div class="label">Oxide · Isolated experiment · 12 November 2026</div>
""" + "\n".join(blocks) + "\n</main></html>\n"
(root / "REPORT.html").write_text(document)
print(root / "REPORT.html")
