---
name: docx
description: Create an editable Word document with headings, paragraphs, bullet lists and tables for download.
---

# Create a Word document

Use `generate_docx` to create a new Word attachment. Read source attachments first when needed. Write in the user's language. Pass a plain filename ending in .docx, an optional title, and ordered blocks. Use plain text without Markdown markers.

Each text block uses `type` (heading, subheading, paragraph or bullet) and `text`. Use one bullet block per item. A table uses rows of strings with the same number of columns. Its first row is the header.

Example input is `{"filename":"report.docx","title":"Status","blocks":[{"type":"heading","text":"Results"},{"type":"paragraph","text":"All tests passed."},{"type":"table","rows":[["Check","Result"],["Export","Passed"]]}]}`.

Wait for approval and successful attachment before announcing delivery. To verify the contents, pass the returned artifact ID to the available attachment reader.
