---
name: xlsx
description: Create an editable Excel workbook with one or more worksheets for download.
---

# Create a workbook

Use `generate_xlsx` for a new downloadable workbook. Use the user's language and supplied values. If an attachment supplies the data, read it first. Keep identifiers with leading zeros as text. Use numbers for amounts and null for blank cells. Strings beginning with an equals sign remain literal text.

Rows start at A1. Keep requested cell positions exact. For example, to put "Ready" in A1 send `{"filename":"status.xlsx","sheets":[{"name":"Status","rows":[["Ready"]]}]}`. For a table, include column names in the first row and set `header` to true. Use distinct sheet names and at most 20,000 cells across the workbook.

The tool attaches the file after approval. Only announce delivery once the tool confirms it. For verification, use the returned artifact ID with the available attachment reader and check the requested values.
