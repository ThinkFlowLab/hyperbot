"""Bounded text extraction using Agent Core's local document parsers."""

import asyncio
from base64 import b64decode, b64encode
from collections import OrderedDict
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from io import BytesIO
from math import isfinite
from pathlib import Path, PurePosixPath
from stat import S_IFMT, S_IFREG
import sys
from tempfile import TemporaryDirectory
from time import monotonic
from typing import NamedTuple
from zipfile import ZipFile


MAX_FILE = 8 * 1024 * 1024
MAX_PDF = 32 * 1024 * 1024
MAX_TEXT = 100_000
MAX_SPREADSHEET_FILLS = 12_000
MAX_SPREADSHEET_FORMULAS = 12_000
PAGE_SIZE = 1000
WIDE_PAGE_SIZE = 6000
PARSERS = asyncio.Semaphore(2)
AUDIO_PARSERS = asyncio.Semaphore(2)
AUDIO_PROCESS_TIMEOUT = 110
EXTRACTION_CACHE = OrderedDict()
EXTRACTION_TTL = 240
MAX_CACHED_DOCUMENTS = 12
AUDIO_FORMATS = {"mp3", "wav"}
AUDIO_DISABLED = "Audio transcription requires a configured audio provider."
AUDIO_FAILED = "The audio provider could not transcribe this attachment."
UNREADABLE = "Unable to extract text from this document. It may be invalid, encrypted, or outside the reader limits."


@dataclass
class _PendingExtraction:
    task: asyncio.Task
    byte_count: int
    readers: int = 0


class _CachedExtraction(NamedTuple):
    deadline: float
    extracted: dict
    byte_count: int
    expiry: asyncio.TimerHandle


_pending = {}


def attachment_digest(encoded):
    # Hash the exact wire payload in chunks. Cache hits and concurrent readers
    # should not allocate a decoded file or a second full ASCII copy.
    digest = sha256()
    chunk = 256 * 1024
    for start in range(0, len(encoded), chunk):
        digest.update(encoded[start:start + chunk].encode("ascii"))
    return digest.digest()


async def read_attachment(request, *, complete_pdf=False, document_pages=False):
    limit = MAX_PDF if request.format == "pdf" else MAX_FILE
    if not request.data or len(request.data) > 4 * ((limit + 2) // 3) or not request.data.isascii():
        return {"text": UNREADABLE, "nextOffset": None}

    def decode():
        try:
            data = b64decode(request.data, validate=True)
        except ValueError:
            return None
        return data if 0 < len(data) <= limit else None

    def page(extracted, byte_count):
        large_pdf = request.format == "pdf" and byte_count > MAX_FILE
        short_pdf = complete_pdf and request.format == "pdf" and request.offset == 0 and fits_short_pdf(extracted)
        # Keep the cached extract independent of negotiated page size, including
        # when old and new hosts wait for the same parser.
        wide = large_pdf or short_pdf or (document_pages and request.format != "pdf")
        return document_page(extracted, request.offset, WIDE_PAGE_SIZE if wide else PAGE_SIZE)

    env = {"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
    audio = request.format in AUDIO_FORMATS
    if audio:
        if not os.environ.get("AUDIO_API_KEY") or not os.environ.get("AUDIO_TRANSCRIPTION_MODEL"):
            return {"text": AUDIO_DISABLED if decode() is not None else UNREADABLE, "nextOffset": None}
        env.update({name: os.environ[name] for name in
                    ("AUDIO_API_KEY", "AUDIO_BASE_URL", "AUDIO_TRANSCRIPTION_MODEL", "SSL_CERT_FILE")
                    if os.environ.get(name)})
    key = request.runId, request.format, request.member, attachment_digest(request.data)
    now = monotonic()
    while EXTRACTION_CACHE and next(iter(EXTRACTION_CACHE.values())).deadline <= now:
        EXTRACTION_CACHE.popitem(last=False)[1].expiry.cancel()
    cached = EXTRACTION_CACHE.get(key)
    if cached is not None:
        return page(cached.extracted, cached.byte_count)

    # Scope in-flight work exactly like the cache. Pagination and cancellation
    # belong to each reader, while the isolated subprocess belongs to the run.
    pending = _pending.get(key)
    if pending is None:
        data = decode()
        if data is None:
            return {"text": UNREADABLE, "nextOffset": None}
        pending = _PendingExtraction(asyncio.create_task(_extract(request, data, env, audio, key)), len(data))
        _pending[key] = pending
    pending.readers += 1
    try:
        extracted = await asyncio.shield(pending.task)
    finally:
        pending.readers -= 1
        if not pending.readers:
            del _pending[key]
            if not pending.task.done():
                pending.task.cancel()
                await asyncio.gather(pending.task, return_exceptions=True)
    if extracted is None:
        return {"text": AUDIO_FAILED if audio else UNREADABLE, "nextOffset": None}
    return page(extracted, pending.byte_count)


async def _extract(request, data, env, audio, key):
    async with AUDIO_PARSERS if audio else PARSERS:
        with TemporaryDirectory(prefix="hyperbot-attachment-") as directory:
            child = await asyncio.create_subprocess_exec(
                sys.executable, "-I", str(Path(__file__).resolve()), request.format,
                *([request.member] if request.member is not None else []),
                cwd=directory, env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                output, _ = await asyncio.wait_for(child.communicate(data), timeout=AUDIO_PROCESS_TIMEOUT if audio else 14)
                if child.returncode == 0:
                    extracted = json.loads(output)
                    # Drop idle previews even when no further tool call arrives.
                    expiry = asyncio.get_running_loop().call_later(EXTRACTION_TTL, EXTRACTION_CACHE.pop, key, None)
                    EXTRACTION_CACHE[key] = _CachedExtraction(monotonic() + EXTRACTION_TTL, extracted, len(data), expiry)
                    while len(EXTRACTION_CACHE) > MAX_CACHED_DOCUMENTS:
                        EXTRACTION_CACHE.popitem(last=False)[1].expiry.cancel()
                    return extracted
            except (TimeoutError, ValueError):
                pass
            finally:
                if child.returncode is None:
                    try:
                        child.kill()
                    except ProcessLookupError:
                        pass
                    await child.wait()
    return None


class PartialExtraction(NamedTuple):
    text: str


def bounded_text(content):
    partial = isinstance(content, PartialExtraction)
    text = (content.text if partial else content).strip()
    return text[:MAX_TEXT], partial or len(text) > MAX_TEXT


def fits_short_pdf(extracted):
    """Keep the escaped text within the existing PDF allowance in JS string units."""
    text = extracted["text"]
    if extracted.get("truncated") or not PAGE_SIZE < len(text) <= WIDE_PAGE_SIZE:
        return False
    encoded = json.dumps(text, ensure_ascii=False)[1:-1].encode("utf-16-le", errors="surrogatepass")
    return len(encoded) <= 2 * WIDE_PAGE_SIZE


def document_page(extracted, offset, page_size=PAGE_SIZE):
    text = extracted["text"]
    end = offset + page_size
    result = {"text": text[offset:end], "nextOffset": end if end < len(text) else None}
    if extracted.get("truncated"):
        result["truncated"] = True
    if offset == 0 and extracted.get("preview"):
        result["preview"] = extracted["preview"]
    return result


def check_office(path, kind):
    with ZipFile(path) as archive:
        entries = archive.infolist()
        if (len(entries) > 512 or sum(entry.file_size for entry in entries) > 32 * 1024 * 1024
                or any(entry.file_size > 8 * 1024 * 1024 or entry.flag_bits & 1 for entry in entries)):
            raise ValueError("Office archive exceeds the reader limits")
        archive.getinfo({"docx": "word/document.xml", "xlsx": "xl/workbook.xml",
                         "pptx": "ppt/presentation.xml"}[kind])
        if kind == "xlsx":
            return check_workbook_size(archive, entries)
        return False


def check_workbook_size(archive, entries):
    from lxml.etree import iterparse
    from openpyxl.utils.cell import range_boundaries

    cells = 0
    has_formulas = False
    for entry in entries:
        if not entry.filename.startswith("xl/worksheets/") or not entry.filename.endswith(".xml"):
            continue
        rows, columns = 0, 0
        with archive.open(entry) as xml:
            for _, node in iterparse(xml, events=("end",), resolve_entities=False, no_network=True):
                tag = node.tag.rsplit("}", 1)[-1]
                if tag == "f":
                    has_formulas = True
                elif tag in ("c", "dimension") and node.get("r" if tag == "c" else "ref"):
                    _, _, col, row = range_boundaries(node.get("r" if tag == "c" else "ref"))
                    rows, columns = max(rows, row or 0), max(columns, col or 0)
                elif tag == "row":
                    rows = max(rows, int(node.get("r", "0")))
                if cells + rows * max(columns, 1) > 50_000 or rows > 5000 or columns > 128:
                    raise ValueError("Workbook exceeds the reader grid limits")
                node.clear()
        cells += rows * max(columns, 1)
    return has_formulas


def pdf_preview(page):
    x0, top, x1, bottom = page.mediabox
    longest = max(x1 - x0, bottom - top)
    if not isfinite(longest) or longest <= 0:
        return None
    image = page.to_image(resolution=min(180, 1400 * 72 / longest), force_mediabox=True).original
    with BytesIO() as output:
        image.convert("RGB").save(output, format="JPEG", quality=82)
        data = output.getvalue()
    return b64encode(data).decode("ascii") if len(data) <= 1_500_000 else None


def spreadsheet_details(path, sheets_with_rows):
    """Supplement Agent Core rows and collect direct fills in the same scan."""
    from openpyxl import load_workbook

    book = load_workbook(path, read_only=True, data_only=True, keep_links=False)
    remaining = MAX_SPREADSHEET_FILLS
    sections = []
    unnamed = {}
    try:
        for sheet in book.worksheets:
            sheet.reset_dimensions()
            coordinates = {}
            named = set()
            supplement = sheet.title in sheets_with_rows
            for index, row in enumerate(sheet.iter_rows(), start=1):
                for cell in row:
                    # ExcelParser omits cells with no header from row documents.
                    # Sheets with only column documents already include these values.
                    if supplement and cell.value is not None and cell.column not in named:
                        value = str(cell.value).strip()
                        if index == 1 and value:
                            named.add(cell.column)
                        elif index > 1 and value:
                            unnamed.setdefault((sheet.title, index), []).append(f"{cell.coordinate}: {value}")
                    fill = getattr(cell, "fill", None)
                    if remaining < 0 or getattr(fill, "patternType", None) != "solid":
                        continue
                    color = fill.fgColor
                    if color.type == "rgb":
                        label = f"#{color.rgb[-6:]}"
                    else:
                        label = f"{color.type} {color.value}"
                    if color.tint:
                        label += f" (tint {color.tint:g})"
                    coordinates.setdefault(label, []).append(cell.coordinate)
            if not coordinates:
                continue
            heading = f"Solid cell fills in sheet {sheet.title!r}:"
            sections.append(heading)
            remaining -= len(heading) + 1
            for label, cells in coordinates.items():
                line = f"{label}: {' '.join(cells)}"
                if len(line) + 1 > remaining:
                    excerpt = line[:max(0, remaining - 1)].rpartition(" ")[0]
                    if excerpt.startswith(f"{label}: "):
                        sections.append(excerpt)
                    sections.append("[Solid cell fill listing reached the reader limit.]")
                    remaining = -1  # Stop listing fills, but keep collecting values on later sheets.
                    break
                sections.append(line)
                remaining -= len(line) + 1
    finally:
        book.close()
    return unnamed, sections


def spreadsheet_formulas(path):
    """Keep the native cached values and expose separately bounded, unevaluated formulas."""
    from openpyxl import load_workbook

    book = load_workbook(path, read_only=True, data_only=False, keep_links=False)
    remaining = MAX_SPREADSHEET_FORMULAS
    try:
        for sheet in book.worksheets:
            sheet.reset_dimensions()
            heading = f"Formulas in sheet {sheet.title!r} (not evaluated):"
            for row in sheet.iter_rows():
                for cell in row:
                    if cell.data_type != "f":
                        continue
                    formula = cell.value if isinstance(cell.value, str) else getattr(cell.value, "text", None)
                    if not formula:
                        continue
                    line = f"{cell.coordinate}: {formula}"
                    remaining -= len(line) + 1 + (len(heading) + 1 if heading else 0)
                    if remaining < 0:
                        yield "[Formula listing reached the reader limit.]"
                        return
                    if heading:
                        yield heading
                        heading = None
                    yield line
    finally:
        book.close()


async def parse(kind, path, *, has_formulas=False):
    if kind == "pptx":
        # Core ships this converter as a standalone worker. Importing the
        # whole harness here spends the reader's CPU budget on agent startup.
        from runpy import run_path
        import openjiuwen

        converter = Path(openjiuwen.__file__).parent / "harness/personal_context/fetch/local_markdown.py"
        render_document = run_path(str(converter))["render_document"]
        result = render_document(path.read_bytes(), ".pptx", "attachment.pptx", MAX_TEXT)
        text = result["content"]
        if result["content_truncated"]:
            notice = "\n[Presentation extraction reached the reader limit.]"
            return PartialExtraction(text[:MAX_TEXT - len(notice)] + notice)
        return text
    if kind == "pdf":
        # Use the same text extraction as Core's PDFParser without starting
        # retrieval and image captioning in this resource-limited process.
        import pdfplumber

        with pdfplumber.open(path) as document:
            if len(document.pages) > 200:
                raise ValueError("PDF exceeds the reader page limit")
            pages = (page.extract_text() or "" for page in document.pages)
            return "\n".join(text for text in pages if text.strip())
    if kind == "docx":
        from openjiuwen.core.retrieval.indexing.processor.parser.word_parser import WordParser

        class TextWord(WordParser):
            @staticmethod
            def _extract_images_from_paragraph(element, doc, paragraph_num, filename):
                return []

        parser = TextWord()
    else:
        from openjiuwen.core.retrieval.indexing.processor.parser.excel_parser import ExcelParser

        parser = ExcelParser()
    documents = await parser.parse(str(path), doc_id="attachment")
    if kind != "xlsx":
        return documents[0].text if documents else ""
    rows = []
    sheets = set()
    sheets_with_rows = {document.metadata.get("sheet_name") for document in documents
                        if document.metadata.get("source_type") == "row"}
    unnamed, fills = spreadsheet_details(path, sheets_with_rows)
    for document in documents:
        sheet = document.metadata.get("sheet_name")
        if document.metadata.get("source_type") != "row" and sheet in sheets_with_rows:
            continue
        if sheet not in sheets:
            rows.append(f"Sheet: {sheet}")
            sheets.add(sheet)
        extra = unnamed.get((sheet, document.metadata.get("row_index")), ())
        rows.append(", ".join([document.text, *extra]))
    if has_formulas:
        rows.extend(spreadsheet_formulas(path))
    if fills:
        rows.extend(["", *fills])
    return "\n".join(rows)


def readable_member(entry):
    name = entry.filename
    if (entry.is_dir() or len(name) > 512 or any(ord(char) < 32 or ord(char) == 127 for char in name)
            or name.startswith("/") or "\\" in name or ":" in name
            or any(part in {"", ".", ".."} for part in name.split("/"))):
        return False
    return S_IFMT(entry.external_attr >> 16) in (0, S_IFREG)


async def read_zip(data, member):
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 512:
            raise ValueError("ZIP exceeds the entry limit")
        if member is None:
            rows = ["ZIP entries (path and uncompressed bytes):"]
            rows.extend(f"{entry.filename} ({entry.file_size})" for entry in entries if readable_member(entry))
            return "\n".join(rows)
        matches = [entry for entry in entries if entry.filename == member]
        if len(matches) != 1 or not readable_member(matches[0]):
            return "The selected ZIP member is unavailable."
        entry = matches[0]
        if entry.flag_bits & 1 or not 0 < entry.file_size <= MAX_FILE:
            return "The selected ZIP member is empty, encrypted, or outside the reader limits."
        kind = PurePosixPath(entry.filename).suffix.lower().removeprefix(".")
        document = kind in {"pdf", "docx", "xlsx", "pptx"}
        json_text = kind in {"json", "jsonld", "geojson", "jsonl", "ndjson"}
        if not document and not json_text and kind not in {"txt", "md", "csv", "tsv", "xml", "html", "log", "py"}:
            return "The selected ZIP member has an unsupported format."
        with archive.open(entry) as stream:
            raw = stream.read(MAX_FILE + 1)
        if len(raw) != entry.file_size:
            raise ValueError("Invalid ZIP member length")
        if json_text:
            try:
                if b"\0" not in raw:
                    return raw.decode("utf-8-sig")
            except UnicodeDecodeError:
                pass
            return "The selected ZIP member is not valid UTF-8 text."
        if not document:
            return raw.decode("utf-8-sig", errors="replace")
        return await read_document(kind, raw)


async def read_document(kind, data):
    if kind == "pdf":
        if not data.startswith(b"%PDF-"):
            raise ValueError("Invalid PDF")
        if len(data) > MAX_FILE:
            return read_large_pdf(data)
    path = Path(f"attachment.{kind}")
    path.write_bytes(data)
    has_formulas = kind != "pdf" and check_office(path, kind)
    return await parse(kind, path, has_formulas=has_formulas)


def read_large_pdf(data):
    # PDFium is also used by pdfplumber for rendering. Extract text without
    # building and retaining pdfminer layout objects for the entire document.
    from pypdfium2 import PdfDocument

    text = ""
    with PdfDocument(data) as document:
        if len(document) > 200:
            raise ValueError("PDF exceeds the reader page limit")
        for index in range(len(document)):
            page = document[index]
            try:
                page_text = page.get_textpage()
                try:
                    text += page_text.get_text_bounded() + "\n"
                finally:
                    page_text.close()
            finally:
                page.close()
            if len(text) >= MAX_TEXT:
                # Stop at the existing resource bound even if subsequent pages are blank.
                if index + 1 < len(document) or len(text.rstrip()) > MAX_TEXT:
                    return PartialExtraction(text[:MAX_TEXT])
                return text[:MAX_TEXT]
    return text


async def transcribe(kind, data):
    from urllib.parse import urlsplit
    from openjiuwen.harness.schema.config import AudioModelConfig
    from openjiuwen.harness.tools.multimodal.audio import AudioTranscriptionTool

    if kind == "wav" and not (data.startswith(b"RIFF") and data[8:12] == b"WAVE"):
        raise ValueError("Invalid WAV")
    if kind == "mp3" and not (data.startswith(b"ID3") or
                              (len(data) > 3 and data[0] == 255 and data[1] & 224 == 224)):
        raise ValueError("Invalid MP3")
    config = AudioModelConfig.from_env()
    endpoint = urlsplit(config.base_url)
    secure = endpoint.scheme == "https" or (endpoint.scheme == "http" and
                                             endpoint.hostname in {"127.0.0.1", "::1", "localhost"})
    if not secure or not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment:
        raise ValueError("Invalid audio provider URL")
    config.max_retries = 2
    config.max_audio_bytes = MAX_FILE
    path = Path(f"speech.{kind}").resolve()
    path.write_bytes(data)
    outcome = await AudioTranscriptionTool(audio_model_config=config).invoke({"audio_path_or_url": str(path)})
    if not outcome.success:
        raise ValueError("Transcription failed")
    return outcome.data["text"]


def main(kind, member=None):
    import logging
    import resource

    file_limit = MAX_PDF if kind == "pdf" else MAX_FILE
    resource.setrlimit(resource.RLIMIT_CPU, (10, 11))
    resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit, file_limit))
    if sys.platform == "linux":
        memory = 1024 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    from openjiuwen.core.common.logging.log_config import configure_log_config

    configure_log_config({"level": logging.CRITICAL + 1, "output": [], "interface_output": [], "performance_output": []})
    data = sys.stdin.buffer.read(file_limit + 1)
    if len(data) > file_limit or (member is not None and kind != "zip"):
        raise ValueError("Invalid attachment")
    if kind in AUDIO_FORMATS:
        content = transcribe(kind, data)
    elif kind == "zip":
        content = read_zip(data, member)
    else:
        content = read_document(kind, data)
    text, truncated = bounded_text(asyncio.run(content))
    preview = None
    if kind == "pdf":
        try:
            import pdfplumber

            with pdfplumber.open(BytesIO(data)) as pdf:
                page = pdf.pages[0]
                if page.images or page.curves or not page.chars:
                    preview = pdf_preview(page)
        except (OSError, RuntimeError, ValueError, OverflowError, IndexError):
            pass
    if not text:
        text = "No readable text was extracted."
    print(json.dumps({"text": text, "preview": preview, "truncated": truncated}))


if __name__ == "__main__":
    main(sys.argv[1], *sys.argv[2:])
