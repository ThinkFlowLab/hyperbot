"""Unit tests for native-reader boundaries without networking or credentials."""

import asyncio
import json
import os
from io import BytesIO
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from zipfile import ZipFile, ZipInfo

from aiohttp import web
from aiohttp.test_utils import TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "agent-core" / "worker"))
from attachment_parser import MAX_TEXT, PartialExtraction, bounded_text, document_page, readable_member, read_zip
import attachment_parser
import webpage_reader
from webpage_reader import HtmlParsers, PublicResolver, download_public_file, extract_page, public_address, public_url, read_webpage


class ReaderBoundaries(unittest.IsolatedAsyncioTestCase):
    async def test_attachment_waiters_share_extraction_but_not_pages_or_run_scope(self):
        started, release = asyncio.Event(), asyncio.Event()
        async def communicate(data):
            started.set()
            await release.wait()
            return json.dumps({"text": "a" * 1000 + "b" * 500}).encode(), None

        def read(run="first", offset=0, complete=False):
            request = SimpleNamespace(runId=run, format="pdf", data="YWJj", member=None, offset=offset)
            return attachment_parser.read_attachment(request, complete_pdf=complete)

        child = SimpleNamespace(returncode=0, communicate=communicate)
        slots = asyncio.Semaphore(2)
        with (patch.object(attachment_parser, "PARSERS", slots),
              patch.object(attachment_parser, "EXTRACTION_CACHE", attachment_parser.OrderedDict()),
              patch.object(attachment_parser, "b64decode", wraps=attachment_parser.b64decode) as decode,
              patch("asyncio.create_subprocess_exec", return_value=child) as spawn):
            cancelled = asyncio.create_task(read())
            await started.wait()
            page = asyncio.create_task(read(offset=1000))
            full = asyncio.create_task(read(complete=True))
            await asyncio.sleep(0)
            cancelled.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await cancelled
            release.set()
            self.assertEqual((await page)["text"], "b" * 500)
            self.assertEqual(len((await full)["text"]), 1500)
            self.assertEqual(spawn.await_count, 1)
            # A cache hit must complete even when every parser slot is occupied.
            async with slots, slots, asyncio.timeout(1):
                self.assertEqual((await read())["nextOffset"], 1000)
            self.assertEqual(decode.call_count, 1)
            await read(run="second")
            self.assertEqual(decode.call_count, 2)
            self.assertEqual(spawn.await_count, 2)
            self.assertFalse(attachment_parser._pending)

    async def test_document_page_negotiation_does_not_change_a_shared_extract(self):
        child = SimpleNamespace(returncode=0, communicate=AsyncMock(
            return_value=(json.dumps({"text": "🐬" * 6100}).encode(), None)))
        request = SimpleNamespace(runId="doc", format="docx", member=None, data="YWJj", offset=0)
        with (patch.object(attachment_parser, "PARSERS", asyncio.Semaphore(1)),
              patch.object(attachment_parser, "EXTRACTION_CACHE", attachment_parser.OrderedDict()),
              patch("asyncio.create_subprocess_exec", return_value=child) as spawn):
            for wide, length in [(True, 6000), (False, 1000)]:
                page = await attachment_parser.read_attachment(request, document_pages=wide)
                self.assertEqual(page, {"text": "🐬" * length, "nextOffset": length})
            request.offset = 6000
            self.assertEqual(await attachment_parser.read_attachment(request), {"text": "🐬" * 100, "nextOffset": None})
            self.assertEqual(spawn.await_count, 1)

    async def test_cached_pdf_pages_keep_byte_limits_and_reject_invalid_data(self):
        from base64 import b64encode
        child = SimpleNamespace(returncode=0, communicate=AsyncMock(
            return_value=(json.dumps({"text": "a" * 8000}).encode(), None)))

        async def read(data, offset=0):
            request = SimpleNamespace(runId="limits", format="pdf", member=None, data=data, offset=offset)
            return await attachment_parser.read_attachment(request)

        with (patch.object(attachment_parser, "MAX_FILE", 4), patch.object(attachment_parser, "MAX_PDF", 5),
              patch.object(attachment_parser, "EXTRACTION_CACHE", attachment_parser.OrderedDict()),
              patch("asyncio.create_subprocess_exec", return_value=child) as spawn):
            for raw, size in [(b"abcd", 1000), (b"abcde", 6000)]:
                data = b64encode(raw).decode()
                self.assertEqual((await read(data))["nextOffset"], size)
                self.assertEqual((await read(data, 10))["nextOffset"], size + 10)
            for data in ("YWJjZGVm", "YWJjZGVmZw==", "AA=A", "文ABC", ""):
                self.assertEqual((await read(data))["text"], attachment_parser.UNREADABLE)
            self.assertEqual(spawn.await_count, 2)
            self.assertFalse(attachment_parser._pending)

    async def test_disabled_audio_still_rejects_malformed_input(self):
        with (patch.dict(os.environ, {"AUDIO_API_KEY": "", "AUDIO_TRANSCRIPTION_MODEL": ""}),
              patch("asyncio.create_subprocess_exec") as spawn):
            for data, message in [("AAAAA", attachment_parser.UNREADABLE), ("YWJj", attachment_parser.AUDIO_DISABLED)]:
                request = SimpleNamespace(runId="audio", format="mp3", member=None, data=data, offset=0)
                self.assertEqual((await attachment_parser.read_attachment(request))["text"], message)
            spawn.assert_not_awaited()

    async def test_attachment_expiry_clears_idle_data_and_cancels_evicted_timers(self):
        cache = attachment_parser.OrderedDict()
        child = SimpleNamespace(returncode=0, communicate=AsyncMock(
            return_value=(json.dumps({"text": "ok"}).encode(), None)))

        async def read(scope):
            request = SimpleNamespace(runId=scope, format="pdf", member=None, data="YWJj", offset=0)
            return await attachment_parser.read_attachment(request)

        with (patch.object(attachment_parser, "MAX_CACHED_DOCUMENTS", 1),
              patch.object(attachment_parser, "EXTRACTION_CACHE", cache),
              patch("asyncio.create_subprocess_exec", return_value=child)):
            await read("first")
            expiry = next(iter(cache.values())).expiry
            await read("second")
            self.assertTrue(expiry.cancelled())
            self.assertEqual(len(cache), 1)
            with patch.object(attachment_parser, "EXTRACTION_TTL", 0):
                await read("first")
                await asyncio.sleep(0)
                await asyncio.sleep(0)
                self.assertFalse(cache)

    async def test_last_cancelled_attachment_reader_stops_child_and_releases_slot(self):
        from unittest.mock import Mock
        started = asyncio.Event()
        async def communicate(data):
            started.set()
            await asyncio.Future()

        child = SimpleNamespace(returncode=None, communicate=communicate, kill=Mock(), wait=AsyncMock())
        request = SimpleNamespace(runId="cancel", format="pdf", data="YWJj", member=None, offset=0)
        slot = asyncio.Semaphore(1)
        with (patch.object(attachment_parser, "PARSERS", slot),
              patch("asyncio.create_subprocess_exec", return_value=child)):
            reader = asyncio.create_task(attachment_parser.read_attachment(request))
            await started.wait()
            reader.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await reader
            child.kill.assert_called_once()
            child.wait.assert_awaited_once()
            self.assertFalse(slot.locked())
            self.assertFalse(attachment_parser._pending)

    async def test_xlsx_formula_supplement_preserves_cached_values_and_respects_limits(self):
        from attachment_parser import check_office, parse, spreadsheet_formulas
        from openpyxl import Workbook

        book = Workbook()
        book.active.append(["Units", "Rate", "Total", "Note"])
        book.active.append([4, 17, "=A2*B2-3", "=literal"])
        book.active["D2"].data_type = "s"
        book.create_sheet("Uncached")["C5"] = "=Sheet!C2+5"
        raw = BytesIO()
        book.save(raw)
        with TemporaryDirectory() as folder:
            path = Path(folder) / "report.xlsx"
            with ZipFile(raw) as source, ZipFile(path, "w") as target:
                for name in source.namelist():
                    data = source.read(name)
                    if name == "xl/worksheets/sheet1.xml":
                        data = data.replace(b"</f><v></v>", b"</f><v>65</v>")
                    target.writestr(name, data)
            self.assertTrue(check_office(path, "xlsx"))
            text = await parse("xlsx", path, has_formulas=True)
            self.assertIn("65", text)
            self.assertIn("C2: =A2*B2-3", text)
            self.assertIn("C5: =Sheet!C2+5", text)
            self.assertNotIn("D2: =literal", text)
            with patch("attachment_parser.MAX_SPREADSHEET_FORMULAS", 1):
                self.assertEqual(list(spreadsheet_formulas(path)), ["[Formula listing reached the reader limit.]"])

    def test_fill_limit_does_not_hide_values_on_later_sheets(self):
        from attachment_parser import spreadsheet_details
        from openpyxl import Workbook
        from openpyxl.styles import PatternFill

        book = Workbook()
        book.active["A1"].fill = PatternFill("solid", fgColor="FFFF0000")
        mixed = book.create_sheet("Mixed")
        mixed.append(["Line", None])
        mixed.append([4, "later-value"])
        with TemporaryDirectory() as folder, patch("attachment_parser.MAX_SPREADSHEET_FILLS", 1):
            path = Path(folder) / "report.xlsx"
            book.save(path)
            extra, fills = spreadsheet_details(path, {"Mixed"})
        self.assertIn("[Solid cell fill listing reached the reader limit.]", fills)
        self.assertEqual(extra, {("Mixed", 2): ["B2: later-value"]})

    def test_partial_extraction_is_independent_of_page_continuation(self):
        body = "🐬" * MAX_TEXT
        self.assertEqual(bounded_text(body + "\n"), (body, False))
        self.assertEqual(bounded_text(body + "x"), (body, True))
        self.assertEqual(bounded_text(PartialExtraction("first")), ("first", True))
        cached = {"text": body, "truncated": True}
        self.assertEqual(document_page(cached, 96000, 6000),
                         {"text": body[-4000:], "nextOffset": None, "truncated": True})
        self.assertEqual(document_page(cached, 0),
                         {"text": body[:1000], "nextOffset": 1000, "truncated": True})

    def test_short_pdf_budget_counts_json_escapes_and_utf16_units(self):
        from attachment_parser import fits_short_pdf

        for char, count in (("x", 6000), ("🐬", 3000), ("\n", 3000), ('"', 3000), ("\0", 1000)):
            self.assertFalse(fits_short_pdf({"text": char * (count + 1)}))
            if count > 1000:
                self.assertTrue(fits_short_pdf({"text": char * count}))
        self.assertFalse(fits_short_pdf({"text": "x" * 3000, "truncated": True}))

    def test_isolated_bundled_html_parser_can_load_sibling_dependencies(self):
        with TemporaryDirectory() as directory:
            worker = Path(directory)
            script = worker / "webpage_reader.py"
            shutil.copyfile(webpage_reader.__file__, script)
            dependency = worker / "site-packages" / "aiohttp"
            dependency.mkdir(parents=True)
            (dependency / "__init__.py").write_text("", encoding="utf-8")
            (dependency / "abc.py").write_text("class AbstractResolver: pass\n", encoding="utf-8")
            result = subprocess.run([sys.executable, "-I", "-S", str(script)], input=b"", capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_isolated_parser_needs_no_writable_installation_or_user_home(self):
        with TemporaryDirectory() as directory:
            worker = Path(directory)
            # Even a privileged test runner cannot create logs/run below a regular file.
            (worker / "logs").write_text("reserved", encoding="utf-8")
            body = b"<html><title>Fixture</title><body><p>Hosted reader content for a test.</p></body></html>"
            header = json.dumps([len(body), "text/html", "https://example.org/", 200, False]).encode()
            frames = (header + b"\n" + body) * 2
            result = subprocess.run(
                [sys.executable, "-I", str(Path(webpage_reader.__file__).resolve())],
                input=frames, capture_output=True, timeout=60, cwd=worker,
                env={"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "TMPDIR": directory},
            )
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            replies = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual(len(replies), 2)
            for _, text, _ in replies:
                self.assertIn("Hosted reader content", text)
            self.assertEqual(list(worker.iterdir()), [worker / "logs"])

    async def test_public_download_keeps_binary_bytes_and_checks_redirects_and_size(self):
        body = b"%PDF-1.6\n" + b"\0" * (9 * 1024 * 1024)

        async def file(request):
            return web.Response(body=body, content_type="application/pdf",
                                headers={"Content-Disposition": "attachment; filename*=UTF-8''file%20name.pdf"})

        async def redirect(request):
            raise web.HTTPFound(location="http://169.254.169.254/")

        app = web.Application()
        app.router.add_get("/file", file)
        app.router.add_get("/redirect", redirect)
        async with TestServer(app) as fixture:
            file_url = str(fixture.make_url("/file"))
            redirect_url = str(fixture.make_url("/redirect"))

            def validate(url):
                if url not in (file_url, redirect_url):
                    public_url(url)

            with patch("webpage_reader.public_url", side_effect=validate):
                self.assertEqual(await download_public_file(file_url), ("file name.pdf", body))
                self.assertEqual(await download_public_file(redirect_url), ("unavailable", None))
                with patch("webpage_reader._FILE_LIMIT", 128):
                    self.assertEqual(await download_public_file(file_url), ("too_large", None))

    async def test_download_names_preserve_suffix_and_use_only_known_data_types_for_unnamed_exports(self):
        body = b"record\x00"

        async def file(request):
            headers = {"Content-Type": request.query["type"]}
            if "name" in request.query:
                headers["Content-Disposition"] = 'attachment; filename="' + request.query["name"] + '"'
            return web.Response(body=body, headers=headers)

        app = web.Application()
        app.router.add_get("/{path:.*}", file)
        async with TestServer(app) as fixture:
            async def check(path, mime, expected, name=None):
                query = {"type": mime}
                if name:
                    query["name"] = name
                url = str(fixture.make_url(path).with_query(query))
                with self.subTest(path=path, mime=mime, name=name), patch("webpage_reader.public_url"):
                    self.assertEqual(await download_public_file(url), (expected, body))

            await check("/export", "application/json; charset=utf-8", "export.json")
            await check("/", "text/csv", "download.csv")
            await check("/list", "text/tab-separated-values", "list.tsv")
            await check("/map", "application/geo+json", "map.geojson")
            await check("/links", "application/ld+json", "links.jsonld")
            await check("/rows", "application/x-ndjson", "rows.ndjson")
            await check("/export", "application/octet-stream", "export")
            await check("/export", "text/csv", "custom", "custom")
            await check("/export.bin", "text/csv", "export.bin")
            await check("/export", "application/json", "x" * 56 + ".CSV", "x" * 80 + ".CSV")
            await check("/" + "港" * 60 + ".pdf", "application/pdf", "港" * 56 + ".pdf")
            await check("/" + "y" * 60, "application/json", "y" * 55 + ".json")
            await check("/bin", "image/png", "bin")
            await check("/" + "a" * 56 + ".csv" + "b" * 60, "text/csv", "a" * 56 + "_csv")

    async def test_extended_page_preserves_the_tail_and_reports_truncation(self):
        async def article(request):
            return web.Response(text="a" * 20000 + "end")

        app = web.Application()
        app.router.add_get("/long", article)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"):
                url = str(fixture.make_url("/long"))
                preview = await read_webpage(url)
                extended = await read_webpage(url, extended=True)
        self.assertTrue(preview["truncated"])
        self.assertEqual(len(preview["text"]), 12000)
        self.assertFalse(extended["truncated"])
        self.assertTrue(extended["text"].endswith("end"))

    async def test_native_fetch_identifies_the_bot_to_public_sources(self):
        async def article(request):
            agent = request.headers.get("User-Agent", "")
            if "Hyperbot/" not in agent or "https://github.com/ThinkFlowLab/hyperbot" not in agent:
                raise web.HTTPForbidden()
            return web.Response(text="Public article text")

        app = web.Application()
        app.router.add_get("/article", article)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"):
                page = await read_webpage(str(fixture.make_url("/article")))
        self.assertEqual((page["status"], page["text"]), ("ok", "Public article text"))

    async def test_malformed_link_keeps_readable_evidence_without_another_request(self):
        requests = []

        async def article(request):
            requests.append(request.path)
            return web.Response(content_type="text/html", text="""
                <title>Archive</title><nav>Menu</nav>
                <main>Records <a href="//[broken">Summary</a>
                <a href="https://example.org：8080/">Previous</a>
                <a href="index.csv">Data</a></main>
                <script>ignored()</script>""")

        app = web.Application()
        app.router.add_get("/reports/page", article)
        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"), patch("webpage_reader.html_parsers", pool):
                page = await read_webpage(str(fixture.make_url("/reports/page")))
            self.assertEqual(page["status"], "ok", page.get("reason"))
            self.assertEqual(page["title"], "Archive")
            self.assertEqual(page["text"].split(), [
                "Records", "Summary", "Previous", f'[Data]({fixture.make_url("/reports/index.csv")})'])
            self.assertEqual(requests, ["/reports/page"])

    def test_link_recovery_keeps_empty_and_challenge_pages_unavailable(self):
        url = "https://example.org/"
        for body in (b'<main><a href="//[broken"></a></main>',
                     b'<title>Access denied</title><main><a href="//[broken">Help</a></main>'):
            with self.subTest(body=body), self.assertRaisesRegex(ValueError, "usable text"):
                extract_page(body, "text/html", url, 200)

    async def test_native_html_read_yields_to_worker_while_parser_is_busy(self):
        entered = asyncio.Event()
        release = asyncio.Event()

        async def busy_parser(body, content_type, url, status, extended=False):
            entered.set()
            await release.wait()
            return "Title", "Extracted article", False

        async def article(request):
            return web.Response(text="<article>Source</article>", content_type="text/html")

        app = web.Application()
        app.router.add_get("/article", article)
        async with TestServer(app) as fixture:
            with patch("webpage_reader.public_url"), patch("webpage_reader.html_parsers.parse", busy_parser):
                read = asyncio.create_task(read_webpage(str(fixture.make_url("/article"))))
                try:
                    await asyncio.wait_for(entered.wait(), 2)
                    self.assertFalse(read.done())
                finally:
                    release.set()
                    result = await read
        self.assertEqual((result["status"], result["text"]), ("ok", "Extracted article"))

    def test_public_sources_accept_native_text_formats_and_reject_binary(self):
        url = "https://example.com/data"
        for content, media_type in (
            (b'{"status":"open"}', "application/json; charset=utf-8"),
            (b"id,status\n1,open", "text/csv"),
            (b"<entry><status>open</status></entry>", "application/atom+xml"),
        ):
            with self.subTest(media_type=media_type):
                self.assertEqual(extract_page(content, media_type, url, 200), ("", content.decode()))
        with self.assertRaises(ValueError):
            extract_page(b"%PDF-1.6", "text/plain", url, 200)
        with self.assertRaises(ValueError):
            extract_page(b"\x89PNG\r\n\x1a\n", "application/json", url, 200)

    def test_image_labels_survive_only_in_otherwise_empty_links_and_cells(self):
        body = b"""<main><a href="data.csv"><span><img alt="Audited  &amp;  final" src="icon.svg"></span></a>
            <a href="notes"><img alt="redundant">Notes</a>
            <table><tr><th><img alt="Flag"></th><td><img alt="0"></td>
            <td><img alt="overridden">7</td><td><img alt=" "></td></tr></table>
            <img alt="decoration"></main>"""
        _, text = extract_page(body, "text/html", "https://example.org/reports/", 200)
        self.assertIn("[Audited & final](https://example.org/reports/data.csv)", text)
        self.assertIn("[Notes](https://example.org/reports/notes)", text)
        self.assertIn("Flag | 0 | 7 | [missing]", text)
        self.assertNotRegex(text, "redundant|overridden|decoration|icon.svg")

    def test_image_labels_skip_hidden_decorative_and_removed_nodes(self):
        body = b"""<nav><a href="/menu"><img alt="menu"></a></nav><main>
            <a href="/data"><img role="presentation" alt="ignore"><img alt="Open">
            <span aria-hidden="true"><img alt="old"></span><img hidden alt="gone"></a>
            <table><tr><td><img alt="A"><img alt="B"></td><td><img role="none" alt="skip"></td></tr></table>
            <a href="/record"><img alt="&lt;b&gt;Text&lt;/b&gt;"></a></main>"""
        _, text = extract_page(body, "text/html", "https://example.org/", 200)
        self.assertIn("[Open](https://example.org/data)", text)
        self.assertIn("A B | [missing]", text)
        self.assertIn("[<b>Text</b>](https://example.org/record)", text)
        self.assertNotRegex(text, "menu|ignore|old|gone|skip")

    def test_table_spans_keep_column_positions_without_copying_totals(self):
        body = b"""<main><table><caption>Sales <a href="/notes">USD</a></caption>
            <thead><tr><th rowspan="2">Group</th><th colspan="2">Period</th></tr>
            <tr><th>May</th><th>June</th></tr></thead>
            <tbody><tr><th rowspan="0">A</th><td colspan="2">100</td></tr>
            <tr><td>0</td><td></td></tr></tbody>
            <tbody><tr><th>B</th><td>4</td><td>9</td></tr></tbody></table></main>"""
        _, text = extract_page(body, "text/html", "https://example.org/", 200)
        self.assertIn("[USD](https://example.org/notes)", text)
        self.assertEqual(text.splitlines()[-5:], [
            "Group | Period | ←", "↑ | May | June",
            "A | 100 | ←", "↑ | 0 | [missing]", "B | 4 | 9",
        ])

    def test_table_spans_skip_occupied_columns_and_reset_between_tables(self):
        body = b"""<table><tr><td>L</td><td rowspan="2" colspan="2">Pair</td><td>R</td></tr>
            <tr><td>2</td><td>3</td></tr></table>
            <table><tr><td>First</td><td>Second</td></tr></table>"""
        _, text = extract_page(body, "text/html", "https://example.org/", 200)
        self.assertIn("2 | [same as above] | [same as above] | 3", text)
        self.assertTrue(text.endswith("First | Second"))

    def test_table_slots_account_for_gaps_and_do_not_copy_hidden_content(self):
        body = b"""<main><table><caption>Count<script>leak()</script></caption>
            <tr><td>X</td><td>Y</td><td rowspan="2">Z</td></tr>
            <tr><td>0</td></tr></table></main>"""
        _, text = extract_page(body, "text/html", "https://example.org/", 200)
        self.assertEqual(text.splitlines(), ["Count", "X | Y | Z", "0 | [missing] | [same as above]"])

    def test_large_table_keeps_the_last_port_in_the_inline_preview(self):
        rows = "".join(
            f'<tr><td rowspan="2">R{i}</td><td>PORT-{i:04}</td><td>{i}</td></tr>'
            f'<tr><td>PORT-{i+1:04}</td><td>{i+1}</td></tr>' for i in range(0, 500, 2)
        )
        body = f"<table><caption>Mass (kg)</caption>{rows}</table>".encode()
        _, text, clipped = webpage_reader.bounded_text(body, "text/html", "https://example.org/", 200)
        self.assertFalse(clipped)
        self.assertIn("↑ same as above", text)
        self.assertTrue(text.endswith("↑ | PORT-0499 | 499"))

    def test_table_slot_budget_is_shared_across_the_page(self):
        table = b'<table><tr><td colspan="3">One value</td></tr></table>'
        with patch("webpage_reader._TABLE_SLOT_LIMIT", 3):
            _, text = extract_page(table * 2, "text/html", "https://example.org/", 200)
        self.assertEqual(text.count("[same as left]"), 2)
        self.assertEqual(text.count("One value"), 2)
        self.assertEqual(text.count("Table spans unresolved"), 1)

    def test_invalid_or_excessive_spans_leave_no_partial_alignment(self):
        for cells in (
            '<tr><td colspan="1_9">X</td></tr>',
            '<tr><td colspan="2">X</td><td rowspan="-1">Y</td></tr>',
            '<tr><td>A</td><td rowspan="2">B</td></tr><tr><td colspan="2">X</td></tr>',
            '<tr><td colspan="999999999">X</td></tr>',
            '<tr><td colspan="1000" rowspan="6">X</td></tr>' + "<tr></tr>" * 5,
        ):
            with self.subTest(cells=cells):
                body = f"<table>{cells}</table><p>Footer</p>".encode()
                _, text = extract_page(body, "text/html", "https://example.org/", 200)
                self.assertIn("Table spans unresolved", text)
                self.assertNotIn("[same as", text)
                self.assertIn("X", text)
                self.assertTrue(text.endswith("Footer"))

    def test_parallel_notices_keep_links_and_context(self):
        url = "https://example.org/updates/"
        body = b"""<title>Bulletin</title><nav>Menu</nav><section>
          <article>Original <a href="first">schedule</a></article>
          <ARTICLE><header>Correction</header><table><tr><th>Dock</th><td>0</td></tr></table>
          <script>ignored()</script></ARTICLE></section><aside>Promotion</aside>"""
        title, text, clipped = webpage_reader.bounded_text(body, "text/html", url, 200)
        self.assertEqual((title, clipped), ("Bulletin", False))
        self.assertEqual(text.split(), ["Original", "[schedule](https://example.org/updates/first)",
                                        "Correction", "Dock", "|", "0"])

    def test_notices_do_not_promote_unrelated_body_text(self):
        body = (b"<body><p>" + b"x" * 12000 + b"</p><article>East</article>"
                b"<article>West</article><aside><article>Hidden</article></aside></body>")
        _, text, clipped = webpage_reader.bounded_text(body, "text/html", "https://example.org/", 200)
        self.assertEqual((text.split(), clipped), (["East", "West"], False))

    def test_article_order_and_existing_content_boundaries(self):
        url = "https://example.org/"
        for markup, expected in (
            ("<div class=content><article>A</article><h2>May</h2><article>B</article></div>", "A May B"),
            ("<main>Primary</main><section><article>A</article><article>B</article></section>", "Primary"),
            ("<div role=main><article>A</article><article>B</article></div>", "A B"),
            ("<article>Primary<article>Detail</article></article>", "Primary Detail"),
            ("<article>A</article><section class=related><article>B</article><article>C</article></section>", "A"),
            ("<nav><div><article>A</article><article>B</article></div></nav><article>C</article>", "C"),
        ):
            with self.subTest(markup=markup):
                _, text = extract_page(markup.encode(), "text/html", url, 200)
                self.assertEqual(text.split(), expected.split())

    def test_article_collection_respects_the_two_reader_limits(self):
        body = b"<article>" + b"x" * 12000 + b"</article><article>Amendment</article>"
        args = (body, "text/html", "https://example.org/", 200)
        self.assertEqual(webpage_reader.bounded_text(*args), ("", "x" * 12000, True))
        _, full, clipped = webpage_reader.bounded_text(*args, extended=True)
        self.assertFalse(clipped)
        self.assertTrue(full.endswith("Amendment"))

    async def test_html_parser_reuses_only_cancelled_startup(self):
        from unittest.mock import Mock

        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        child = Mock(returncode=None, wait=AsyncMock())
        child.stdin.drain = AsyncMock()
        entered, release = asyncio.Event(), asyncio.Event()

        async def cold():
            entered.set()
            await release.wait()

        child.stdout.readline = cold
        with patch("webpage_reader.asyncio.create_subprocess_exec", return_value=child) as spawn:
            interrupted = asyncio.create_task(pool.parse(b"first", "text/html", "https://example.org/a", 200))
            await asyncio.wait_for(entered.wait(), 2)
            interrupted.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await interrupted
            child.stdin.writelines.assert_not_called()
            child.kill.assert_not_called()
            self.assertIn(child, pool.starting)
            child.stdout.readline = AsyncMock(side_effect=[b"ready\n", b'["Title","second",false]\n'])
            result = await pool.parse(b"second", "text/html", "https://example.org/b", 200)
            self.assertEqual(result, ["Title", "second", False])
            self.assertEqual(spawn.await_count, 1)
            child.stdin.writelines.assert_called_once()
            header, payload = child.stdin.writelines.call_args.args[0]
            self.assertEqual(json.loads(header)[2], "https://example.org/b")
            self.assertEqual(payload, b"second")
            self.assertFalse(pool.starting)

            # A cancellation after sending data must kill the process and discard its reply.
            entered.clear()
            child.stdout.readline = cold
            interrupted = asyncio.create_task(pool.parse(b"third", "text/html", "https://example.org/c", 200))
            await asyncio.wait_for(entered.wait(), 2)
            interrupted.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await interrupted
            child.kill.assert_called_once()
            self.assertFalse(pool.homes)
            self.assertFalse(pool.idle)

    async def test_html_parser_abandoned_startup_expires_and_releases_home(self):
        from unittest.mock import Mock

        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        child = Mock(returncode=None, wait=AsyncMock())
        child.stdout.readline = AsyncMock(side_effect=asyncio.CancelledError)
        with patch("webpage_reader.asyncio.create_subprocess_exec", return_value=child):
            with self.assertRaises(asyncio.CancelledError):
                await pool.parse(b"unused", "text/html", "https://example.org/", 200)
        self.assertEqual(pool.idle[child].when(), pool.starting[child])
        await pool.close()
        child.kill.assert_called_once()
        self.assertFalse(pool.starting)
        self.assertFalse(pool.homes)
        self.assertFalse(pool.idle)

    async def test_html_parser_rejects_invalid_ready_frame(self):
        from unittest.mock import Mock

        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        child = Mock(returncode=None, wait=AsyncMock())
        child.stdout.readline = AsyncMock(return_value=b"")
        with patch("webpage_reader.asyncio.create_subprocess_exec", return_value=child):
            with self.assertRaisesRegex(ValueError, "failed to start"):
                await pool.parse(b"unused", "text/html", "https://example.org/", 200)
        child.kill.assert_called_once()
        child.stdin.writelines.assert_not_called()
        self.assertFalse(pool.starting)
        self.assertFalse(pool.homes)

    async def test_html_parsers_start_only_for_overlapping_reads(self):
        pool = HtmlParsers(size=2)
        self.addAsyncCleanup(pool.close)
        body = b"<article>Example article text with enough content for a preview.</article>"
        args = (body, "text/html", "https://example.org/", 200)
        with patch("webpage_reader.asyncio.create_subprocess_exec", wraps=asyncio.create_subprocess_exec) as spawn:
            first = await pool.parse(*args)
            self.assertEqual(await pool.parse(*args), first)
            self.assertEqual(spawn.await_count, 1)
            # A busy parser must not serialize a slow batch. Hold the first
            # reply until another process finishes, without timing assertions.
            child = next(iter(pool.idle))
            entered, release = asyncio.Event(), asyncio.Event()
            readline = child.stdout.readline

            async def hold_reply():
                entered.set()
                await release.wait()
                return await readline()

            with patch.object(child.stdout, "readline", hold_reply):
                async with asyncio.timeout(30), asyncio.TaskGroup() as tasks:
                    held = tasks.create_task(pool.parse(*args))
                    await entered.wait()
                    pool.expire_idle(child)
                    self.assertIsNone(child.returncode)
                    batch = await asyncio.gather(pool.parse(*args), pool.parse(*args))
                    self.assertEqual(batch, [first, first])
                    release.set()
                self.assertEqual(held.result(), first)
            self.assertEqual(spawn.await_count, 2)

    async def test_html_parsers_retire_idle_children_and_restart(self):
        pool = HtmlParsers(size=1, idle_seconds=0)
        self.addAsyncCleanup(pool.close)
        args = (b"<article>Example text.</article>", "text/html", "https://example.org/", 200)
        first = await pool.parse(*args)
        child = next(iter(pool.idle))
        await asyncio.wait_for(child.wait(), 10)
        self.assertFalse(pool.idle)
        self.assertEqual(await pool.parse(*args), first)
        await pool.close()
        self.assertFalse(pool.retiring)
        self.assertFalse(pool.homes)

    async def test_staggered_parser_returns_retire_only_the_idle_child(self):
        pool = HtmlParsers(size=2, idle_seconds=0)
        self.addAsyncCleanup(pool.close)
        body = b"<article>Keep the hot reader and retire the other one.</article>"
        args = (body, "text/html", "https://example.org/", 200)
        # Deliver two replies in the same event-loop turn with different idle deadlines.
        from unittest.mock import Mock

        def parser():
            return Mock(
                stdin=SimpleNamespace(writelines=lambda _: None, drain=AsyncMock()),
                stdout=SimpleNamespace(readline=AsyncMock(return_value=b'["","ok",false]')),
                returncode=None, kill=lambda: None, wait=AsyncMock(),
            )

        cold, hot = parser(), parser()
        stopped = asyncio.Event()
        cold.wait.side_effect = stopped.set
        await pool.parse_frame(cold, *args, False)
        pool.idle_seconds = 300
        await pool.parse_frame(hot, *args, False)
        await asyncio.wait_for(stopped.wait(), 1)
        cold.wait.assert_awaited_once()
        hot.wait.assert_not_awaited()
        self.assertIs(await pool.acquire(), hot)
        await pool.stop(hot)

    async def test_failed_html_parser_start_cleans_up(self):
        import tempfile
        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        with (TemporaryDirectory() as root, patch.object(tempfile, "tempdir", root),
              patch("asyncio.create_subprocess_exec", side_effect=OSError("start failed"))):
            with self.assertRaisesRegex(OSError, "start failed"):
                await pool.parse(b"failed", "text/html", "https://example.org/", 200)
            self.assertFalse(pool.homes)
            self.assertEqual(list(Path(root).iterdir()), [])

    async def test_html_parser_parent_reclaims_working_directories(self):
        import tempfile
        pool = HtmlParsers(size=1)
        spawn = asyncio.create_subprocess_exec
        with TemporaryDirectory() as root:
            async def launch(*args, **kwargs):
                kwargs["env"].setdefault("TMPDIR", root)
                return await spawn(*args, **kwargs)

            with patch.object(tempfile, "tempdir", root), patch("asyncio.create_subprocess_exec", launch):
                try:
                    args = (b"<article>Temporary working directory.</article>", "text/html", "https://example.org/", 200)
                    await pool.parse(*args)
                    self.assertTrue(list(Path(root).iterdir()))
                finally:
                    await pool.close()
                self.assertEqual(list(Path(root).iterdir()), [])

    async def test_html_parsers_release_cancelled_work_and_preserve_native_text(self):
        pool = HtmlParsers(size=1)
        self.addAsyncCleanup(pool.close)
        url = "https://example.org/article"
        body = b"<html><title>Fixture</title><article>Native source text.</article></html>"
        expected = list(extract_page(body, "text/html", url, 200)) + [False]
        async def parse(payload):
            return await pool.parse(payload, "text/html", url, 200)

        self.assertEqual(await asyncio.wait_for(parse(body), 30), expected)
        # A dense DOM keeps the child busy across this deadline; the worker loop
        # must remain responsive and return the single parser slot on cancellation.
        dense = b"<article>" + b"<div><span>sample</span></div>" * 55000 + b"</article>"
        async with asyncio.timeout(2):
            with self.assertRaises(TimeoutError):
                await asyncio.wait_for(parse(dense), .05)
        self.assertEqual(await asyncio.wait_for(parse(body), 30), expected)
        self.assertEqual(await parse(body), expected)

    async def test_mixed_dns_answers_are_rejected(self):
        loop = asyncio.get_running_loop()
        good = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 443))
        private = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("10.0.0.1", 443))
        resolver = PublicResolver()
        with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=[good, private])):
            with self.assertRaisesRegex(OSError, "Non-public DNS"):
                await resolver.resolve("example.com", 443)
            self.assertEqual((await read_webpage("https://example.test/"))["reason"], "non_public_resolution")
        fake = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("198.18.0.53", 443))
        with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=[fake])):
            result = await read_webpage("https://example.test/")
            self.assertEqual((result["status"], result["reason"]), ("unavailable", "non_public_resolution"))
        self.assertEqual((await read_webpage("https://127.0.0.1/"))["reason"], "invalid_source")
        with patch.object(loop, "getaddrinfo", new=AsyncMock(side_effect=socket.gaierror("temporary failure"))):
            self.assertEqual((await read_webpage("https://example.test/"))["reason"], "transport_error")
        with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=[good])):
            result = await resolver.resolve("example.com", 443)
        self.assertEqual([(item["host"], item["port"]) for item in result], [("8.8.8.8", 443)])

    async def test_proxy_is_opt_in_and_checked_again_on_redirect(self):
        loop = asyncio.get_running_loop()
        def answer(address):
            return (socket.AF_INET, socket.SOCK_STREAM, 0, "", (address, 443))
        proxy = "http://127.0.0.1:8080"
        env = {"HYPERBOT_WEB_PROXY": proxy, "HYPERBOT_WEB_PROXY_HOSTS": "example.test"}
        url = "https://example.test/"
        fake = answer("198.18.0.53")
        with patch.dict(os.environ, env), patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=[fake])) as dns:
            with patch("aiohttp.ClientSession.get") as get:
                response = get.return_value.__aenter__.return_value
                response.status = 302
                response.headers = {"Location": "https://other.example.test/"}
                get.return_value.__aenter__.side_effect = [response, webpage_reader.NonPublicResolution()]
                self.assertEqual((await read_webpage(url))["reason"], "non_public_resolution")
                self.assertEqual(get.call_count, 2)
                self.assertEqual(get.call_args_list[0].kwargs["proxy"], proxy)
                self.assertIsNone(get.call_args_list[1].kwargs.get("proxy"))
            self.assertEqual((await read_webpage("http://example.test/"))["reason"], "non_public_resolution")
            for addresses in [[fake, answer("8.8.8.8")], [answer("10.0.0.1")], [fake, answer("127.0.0.1")]]:
                dns.return_value = addresses
                self.assertEqual((await read_webpage(url))["reason"], "non_public_resolution")

    def test_unsafe_targets_are_rejected_before_fetching(self):
        for address in ("127.0.0.1", "169.254.169.254", "224.0.0.9", "fe80::1", "::ffff:192.168.10.2"):
            with self.subTest(address=address):
                self.assertFalse(public_address(address))
        for url in ("file:///etc/hosts", "http://localhost:81", "https://abc@example.com",
                    "https://127.0.0.1", "https://[::ffff:127.0.0.1]", "https://example.com/with space"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                public_url(url)
        public_url("https://example.com/")
        public_url("http://8.8.8.8:80")

    async def test_archive_selection_has_strict_paths_and_allowed_formats(self):
        raw = BytesIO()
        with ZipFile(raw, "w") as archive:
            archive.writestr("records/deck.txt", "expected")
            archive.writestr("records/binary.bin", b"private input")
            archive.writestr("../outside.txt", "unavailable")
            alias = ZipInfo("records/alias.txt")
            alias.create_system = 3
            alias.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(alias, "/etc/hosts")
        self.assertIn("records/deck.txt", await read_zip(raw.getvalue(), None))
        self.assertNotIn("records/alias.txt", await read_zip(raw.getvalue(), None))
        self.assertEqual(await read_zip(raw.getvalue(), "records/deck.txt"), "expected")
        self.assertIn("unavailable", await read_zip(raw.getvalue(), "../outside.txt"))
        self.assertIn("unavailable", await read_zip(raw.getvalue(), "records/alias.txt"))
        self.assertIn("unsupported format", await read_zip(raw.getvalue(), "records/binary.bin"))
        for path in ("a//b.txt", "folder/./a.txt", "C:/file.txt", "folder\\file.txt", "/etc/hosts", "x\nfile.txt"):
            with self.subTest(path=path):
                self.assertFalse(readable_member(ZipInfo(path)))


if __name__ == "__main__":
    unittest.main()
