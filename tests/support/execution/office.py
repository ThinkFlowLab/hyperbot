"""Generate synthetic inputs and read back downloaded Office documents without calculation."""
import json
import sys
from io import BytesIO
from zipfile import ZipFile

from docx import Document
from openpyxl import Workbook, load_workbook


def main():
    operation = sys.argv[1]
    if operation == "zip":
        with ZipFile(sys.stdout.buffer, "w") as archive:
            for name, value in json.load(sys.stdin).items():
                archive.writestr(name, value)
        return
    if operation == "make":
        book = Workbook()
        for index, (name, rows) in enumerate(json.load(sys.stdin).items()):
            sheet = book.create_sheet() if index else book.active
            sheet.title = name
            for row in rows:
                sheet.append(row)
        book.save(sys.stdout.buffer)
        return
    data = BytesIO(sys.stdin.buffer.read())
    if operation == "xlsx":
        book = load_workbook(data, read_only=True, data_only=False, keep_links=False)
        try:
            print(json.dumps({s.title: list(s.values) for s in book.worksheets}))
        finally:
            book.close()
    elif operation == "docx":
        doc = Document(data)
        print(json.dumps([[[c.text for c in r.cells] for r in t.rows] for t in doc.tables]))
    else:
        raise ValueError("Unexpected Office operation")


if __name__ == "__main__":
    main()
