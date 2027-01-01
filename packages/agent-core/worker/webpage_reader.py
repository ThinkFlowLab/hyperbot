"""Extract public webpage text with the native Agent Core reader."""

import asyncio
from contextlib import asynccontextmanager, redirect_stdout
import ipaddress
from itertools import chain, groupby, islice
import json
import os
from pathlib import Path
import sys
import socket
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urljoin, urlsplit

# The bundled Worker installs its dependencies beside this module. The HTML
# parser deliberately uses -I, so it cannot inherit the Worker's PYTHONPATH.
if __name__ == "__main__" and sys.flags.isolated:
    bundled_packages = Path(__file__).resolve().with_name("site-packages")
    if bundled_packages.is_dir():
        sys.path.insert(0, str(bundled_packages))

import aiohttp
from aiohttp.abc import AbstractResolver


_REDIRECT = {301, 302, 303, 307, 308}
_LIMIT = 2 * 1024 * 1024
_FILE_LIMIT = 32 * 1024 * 1024
_TABLE_SLOT_LIMIT = 4096
WEBPAGE_TIMEOUT = 22


def public_address(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


def public_url(url):
    if "\\" in url or any(ord(char) < 33 or ord(char) == 127 for char in url):
        raise ValueError("Invalid public webpage URL")
    parsed = urlsplit(url)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username is not None or parsed.password is not None
            or parsed.port not in {None, 80 if parsed.scheme == "http" else 443}
            or "%" in parsed.hostname or len(url) > 2048):
        raise ValueError("Invalid public webpage URL")
    try:
        ipaddress.ip_address(parsed.hostname)
    except ValueError:
        return
    if not public_address(parsed.hostname):
        raise ValueError("Non-public address")


class NonPublicResolution(OSError):
    """DNS policy refusal, including mixed public and private answers."""


class PublicResolver(AbstractResolver):
    async def resolve(self, host, port=0, family=socket.AF_INET):
        addresses = await asyncio.get_running_loop().getaddrinfo(host, port, family=family, type=socket.SOCK_STREAM)
        if not addresses or any(not public_address(address[0]) for _, _, _, _, address in addresses):
            raise NonPublicResolution("Non-public DNS result")
        return [
            {"hostname": host, "host": address[0], "port": address[1], "family": af, "proto": proto, "flags": 0}
            for af, _, proto, _, address in addresses
        ]

    async def close(self):
        return None


def group_articles(soup):
    if soup.select_one("main, [role='main']"):
        return False
    # Agent Core selects the first match per selector. Group the articles
    # in place without promoting the rest of the body into the reading budget.
    changed = False
    for parent in soup.find_all(["body", "div", "section"]):
        articles = parent.find_all("article", recursive=False)
        if len(articles) < 2 or parent.find_parent("article") is not None:
            continue
        group = articles[0].wrap(soup.new_tag("article"))
        # Keep interleaved dates and section labels with the notices they qualify.
        group.extend(parent.contents[parent.index(group) + 1:parent.index(articles[-1]) + 1])
        changed = True
    return changed


def span_value(cell, name):
    value = cell.get(name, "1").strip()
    if not value.isascii() or not value.isdecimal():
        raise ValueError("Invalid HTML table span")
    return int(value)


def table_slots(table):
    """Plan placeholders before editing any rows. Row spans stop at row group boundaries."""
    rows = table.select(":scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr")
    for _, group in groupby(rows, key=lambda row: id(row.parent)):
        ends = {}
        for index, row in enumerate(group):
            ends = {col: end for col, end in ends.items() if end > index}
            col = 0
            for cell in row.find_all(["th", "td"], recursive=False):
                while col in ends:
                    yield cell.insert_before, "[same as above]"
                    col += 1
                width = span_value(cell, "colspan")
                height = span_value(cell, "rowspan")
                if not 1 <= width <= 1000 or not 0 <= height <= 65534:
                    raise ValueError("Invalid HTML table span")
                for position in range(col, col + width):
                    if position in ends:
                        raise ValueError("Overlapping HTML table spans")
                    if height != 1:
                        ends[position] = index + height if height else len(rows)
                    if position > col:
                        yield cell.insert_after, "[same as left]"
                col += width
            for position in range(col, max(ends, default=-1) + 1):
                yield row.append, "[same as above]" if position in ends else "[missing]"


def image_labels(soup):
    """Supply text for image-only links and table cells before native extraction."""
    changed = False
    empty = {}
    for image in soup.find_all("img", alt=True):
        label = " ".join(image["alt"].split())
        if not label or image.get("role", "").lower() in {"presentation", "none"}:
            continue
        target = image.find_parent(["a", "td", "th"])
        if target is None or (target.name == "a" and not target.get("href")):
            continue
        # Decide once per element so a second icon survives beside the first.
        if id(target) not in empty:
            empty[id(target)] = not target.get_text(strip=True)
        if not empty[id(target)]:
            continue
        if any(node.has_attr("hidden") or node.get("aria-hidden", "").lower() == "true"
               for node in chain((image,), image.parents)):
            continue
        # Keep adjacent labels separate when the native reader parses the HTML.
        image.name = "span"
        image.attrs.clear()
        image.string = label
        changed = True
    return changed


def prepare_html(source):
    """Keep link, article and table context through Agent Core's native text selection."""
    lower = source.lower()
    articles = lower.count("<article") >= 2
    tables = "<table" in lower and any(token in lower for token in ("<caption", "rowspan", "colspan"))
    images = "<img" in lower and "alt" in lower and ("<a" in lower or "<table" in lower)
    if not articles and not tables and not images:
        return source
    from openjiuwen.harness.tools.web._common import _parse_html

    soup = _parse_html(source)
    changed = articles and group_articles(soup)
    if images and image_labels(soup):
        changed = True
    if tables:
        budget = _TABLE_SLOT_LIMIT
        for table in soup.find_all("table"):
            if table.find("table"):
                continue
            caption = table.find("caption", recursive=False)
            if caption:
                caption.name = "p"
                table.insert_before(caption.extract())
                changed = True
            try:
                slots = list(islice(table_slots(table), budget + 1))
                if len(slots) > budget:
                    raise ValueError("Page limit on generated table slots")
            except ValueError:
                table.insert_before("[Table spans unresolved. Check column positions.]")
                changed = True
                continue
            # Four repeated labels cost more than a single legend.
            symbols = {"[same as above]": "↑", "[same as left]": "←"} if len(slots) >= 4 else {}
            if symbols:
                legend = soup.new_tag("p")
                legend.string = "Merged cells: ↑ same as above, ← same as left."
                table.insert_before(legend)
            for insert, label in slots:
                marker = soup.new_tag("td")
                marker.string = symbols.get(label, label)
                insert(marker)
            budget -= len(slots)
            changed = changed or bool(slots)
    return str(soup) if changed else source


def extract_html(source, url):
    from openjiuwen.harness.tools.web._common import _parse_html
    from openjiuwen.harness.tools.web.fetch_webpage import WebFetchWebpageTool

    extract = WebFetchWebpageTool._extract_main_text_from_html
    prepared = prepare_html(source)
    try:
        return extract(prepared, url)
    except ValueError:
        # Agent Core resolves links before selecting the article. A malformed
        # target anywhere on the page can discard otherwise readable text.
        soup = _parse_html(prepared)
        changed = False
        for anchor in soup.select("a[href]"):
            try:
                urlsplit(urljoin(url, str(anchor["href"]).strip()))
            except ValueError:
                del anchor["href"]
                changed = True
        if not changed:
            raise
        return extract(str(soup), url)


def extract_page(body, content_type, url, status):
    from openjiuwen.harness.tools.web._decode import _decode_response_text
    from openjiuwen.harness.tools.web._quality import challenge_reason
    from openjiuwen.harness.tools.web.fetch_webpage import _require_text_response

    _require_text_response(body, content_type)
    source = _decode_response_text(body, content_type=content_type)
    if "html" in content_type:
        title, content = extract_html(source, url)
    else:
        title, content = "", source
    if not content.strip() or challenge_reason(source, title=title, status=status):
        raise ValueError("The source did not return usable text")
    return title, content


def bounded_text(body, content_type, url, status, extended=False):
    title, content = extract_page(body, content_type, url, status)
    limit = 131072 if extended else 12000
    return title[:160], content[:limit], len(content) > limit


class HtmlParsers:
    """Lease one native parser per process so a busy DOM cannot stall Agent Core."""
    def __init__(self, size=2, idle_seconds=300):
        self.closed = False
        self.slots = asyncio.Semaphore(size)
        self.idle = {}
        self.available = asyncio.Event()
        self.idle_seconds = idle_seconds
        self.homes = {}
        self.starting = {}
        self.retiring = set()

    async def acquire(self):
        if not self.idle and self.homes:
            # Give a busy child a brief chance to return before spawning another.
            self.available.clear()
            try:
                async with asyncio.timeout(0.05):
                    await self.available.wait()
            except TimeoutError:
                pass
        if not self.idle:
            return None
        child, expiry = self.idle.popitem()
        expiry.cancel()
        return child

    async def start(self):
        # The child may be killed during a parse, skipping its own cleanup.
        # Keep its temporary files under a directory owned by the parent.
        home = TemporaryDirectory(prefix="hyperbot-reader-")
        try:
            child = await asyncio.create_subprocess_exec(
                sys.executable, "-I", str(Path(__file__).resolve()), "--ready",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, limit=2 * 1024 * 1024,
                env={"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "TMPDIR": home.name},
            )
        except BaseException:
            home.cleanup()
            raise
        self.homes[child] = home
        # A cold import can outlive a single read. Bound its lifetime independently
        # of page deadlines so repeated cancellations cannot keep a stuck child.
        self.starting[child] = asyncio.get_running_loop().time() + 60
        return child

    async def parse(self, body, content_type, url, status, extended=False):
        async with self.slots:
            if self.closed:
                raise RuntimeError("HTML parsers are closed")
            child = await self.acquire()
            return await self.parse_frame(child, body, content_type, url, status, extended)

    async def parse_frame(self, child, body, content_type, url, status, extended):
        try:
            if self.closed:
                raise RuntimeError("HTML parsers are closed")
            if child is not None and child.returncode is not None:
                await self.stop(child)
                child = None
            if child is None:
                child = await self.start()
            if child in self.starting:
                async with asyncio.timeout_at(self.starting[child]):
                    if await child.stdout.readline() != b"ready\n":
                        raise ValueError("HTML parser failed to start")
                del self.starting[child]
            header = json.dumps([len(body), content_type, url, status, extended]).encode() + b"\n"
            child.stdin.writelines([header, body])
            await child.stdin.drain()
            reply = json.loads(await child.stdout.readline())
        except BaseException as exc:
            if child is not None:
                # Only an untouched process can survive cancellation. Once a frame
                # starts, always terminate it to discard work and any pending reply.
                if (isinstance(exc, asyncio.CancelledError) and child in self.starting
                        and not self.closed and child.returncode is None):
                    self.release(child)
                else:
                    await self.stop(child)
            raise
        if self.closed:
            await self.stop(child)
        else:
            self.release(child)
        if reply is None:
            raise ValueError("Unusable HTML source")
        return reply

    def release(self, child):
        loop = asyncio.get_running_loop()
        expiry = loop.time() + self.idle_seconds
        self.idle[child] = loop.call_at(min(expiry, self.starting.get(child, expiry)), self.expire_idle, child)
        self.available.set()

    def expire_idle(self, child):
        expiry = self.idle.pop(child, None)
        if expiry is None:
            return
        expiry.cancel()
        task = asyncio.create_task(self.stop(child))
        self.retiring.add(task)
        task.add_done_callback(self.retiring.discard)

    async def stop(self, child):
        self.starting.pop(child, None)
        home = self.homes.pop(child, None)
        try:
            if child.returncode is None:
                try:
                    child.kill()
                except ProcessLookupError:
                    pass
            await child.wait()
        finally:
            if home is not None:
                home.cleanup()

    async def close(self):
        self.closed = True
        self.available.set()
        for child in list(self.idle):
            self.expire_idle(child)
        if self.retiring:
            await asyncio.gather(*self.retiring)


html_parsers = HtmlParsers()


def initialize_parser():
    # Match the Worker before the first Agent Core import. The install tree can be read-only.
    from openjiuwen.core.common.logging.log_config import configure_log_config
    configure_log_config({"level": 51, "output": [], "interface_output": [], "performance_output": []})
    from openjiuwen.harness.tools.web import fetch_webpage  # Load the native reader before accepting a page.


def serve_parser():
    ready = sys.argv[1:] == ["--ready"]
    if ready:
        with redirect_stdout(sys.stderr):
            initialize_parser()
        print("ready", flush=True)
    for index, line in enumerate(sys.stdin.buffer):
        size, content_type, url, status, extended = json.loads(line)
        if not 0 <= size <= _LIMIT:
            return
        body = sys.stdin.buffer.read(size)
        if len(body) != size:
            return
        try:
            with redirect_stdout(sys.stderr):
                if index == 0 and not ready:
                    initialize_parser()
                reply = bounded_text(body, content_type, url, status, extended)
        except (ValueError, RecursionError):
            reply = None
        print(json.dumps(reply), flush=True)


class PublicResponseError(ValueError):
    def __init__(self, reason, status=None):
        super().__init__(reason)
        self.reason = reason
        self.status = status


async def page_proxy(url):
    """Only an operator-selected HTTPS origin can use the trusted CONNECT proxy."""
    proxy = os.getenv("HYPERBOT_WEB_PROXY")
    hosts = {item.strip().lower() for item in os.getenv("HYPERBOT_WEB_PROXY_HOSTS", "").split(",")}
    target = urlsplit(url)
    host = target.hostname
    if not proxy or target.scheme != "https" or host not in hosts:
        return None
    # Match the wire hostname exactly. Never delegate IP literals or a
    # private/mixed local result to the proxy, even if a host was misconfigured.
    if (not host.isascii() or "." not in host or not host[-1].isalpha()
            or any(not (c.isalnum() or c in ".-") for c in host)):
        raise NonPublicResolution()
    endpoint = urlsplit(proxy)
    if (endpoint.scheme != "http" or not endpoint.hostname or endpoint.username is not None
            or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment):
        raise ValueError("Invalid web proxy")
    answers = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    ips = [ipaddress.ip_address(row[4][0]) for row in answers]
    if not ips or not (all(public_address(str(ip)) for ip in ips)
                       or all(ip in ipaddress.ip_network("198.18.0.0/15") for ip in ips)):
        raise NonPublicResolution()
    return proxy


@asynccontextmanager
async def page_request(session, url, use_proxy):
    proxy = await page_proxy(url) if use_proxy else None
    if proxy:
        # Only the operator's proxy may resolve locally. Never reuse this
        # connector for direct requests or forward cookies across redirects.
        async with aiohttp.ClientSession(headers=session.headers, trust_env=False, auto_decompress=False) as client:
            async with client.get(url, proxy=proxy, allow_redirects=False) as response:
                yield response
    else:
        async with session.get(url, allow_redirects=False) as response:
            yield response


@asynccontextmanager
async def public_response(url, timeout, *, use_proxy=False):
    connector = aiohttp.TCPConnector(resolver=PublicResolver(), use_dns_cache=False)
    async with asyncio.timeout(timeout), aiohttp.ClientSession(
        connector=connector, trust_env=False, auto_decompress=False,
        headers={"Accept-Encoding": "identity", "User-Agent": "Hyperbot/1.0 (https://github.com/ThinkFlowLab/hyperbot)"},
    ) as session:
        for redirects in range(4):
            public_url(url)
            async with page_request(session, url, use_proxy) as response:
                if response.status in _REDIRECT and response.headers.get("Location") and redirects < 3:
                    url = urljoin(url, response.headers["Location"])
                    continue
                if response.status != 200:
                    raise PublicResponseError("http_status", response.status)
                if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                    raise PublicResponseError("unsupported_encoding")
                yield response
                return


async def read_webpage(url, extended=False):
    from openjiuwen.harness.tools.web.fetch_webpage import _require_text_response

    deadline = asyncio.get_running_loop().time() + WEBPAGE_TIMEOUT
    reason = "invalid_source"
    status_code = None
    try:
        async with public_response(url, 12, use_proxy=True) as response:
            content_type = response.headers.get("Content-Type", "").lower()
            reason = "unsupported_content"
            if not content_type:
                raise ValueError("Missing web content type")
            _require_text_response(b"", content_type)
            body = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                body.extend(chunk)
                if len(body) >= _LIMIT:
                    break
            source, status = str(response.url), response.status
        reason = "parse_failed"
        payload = bytes(body[:_LIMIT])
        if "html" in content_type:
            async with asyncio.timeout_at(deadline):
                title, content, truncated = await html_parsers.parse(payload, content_type, source, status, extended)
        else:
            title, content, truncated = bounded_text(payload, content_type, source, status, extended)
        return {"status": "ok", "url": source, "title": title, "text": content,
                "truncated": len(body) >= _LIMIT or truncated}
    except PublicResponseError as error:
        reason, status_code = error.reason, error.status
    except TimeoutError:
        reason = "timeout"
    except NonPublicResolution:
        reason = "non_public_resolution"
    except aiohttp.ClientConnectorError as error:
        reason = "non_public_resolution" if isinstance(error.os_error, NonPublicResolution) else "transport_error"
    except (OSError, aiohttp.ClientError):
        reason = "transport_error"
    except ValueError:
        pass
    return {"status": "unavailable", "url": url, "title": "", "text": "", "truncated": False,
            "reason": reason, **({"httpStatus": status_code} if status_code is not None else {})}


_DATA_SUFFIXES = {
    "application/json": ".json",
    "application/geo+json": ".geojson",
    "application/ld+json": ".jsonld",
    "application/x-ndjson": ".ndjson",
    "text/csv": ".csv",
    "text/tab-separated-values": ".tsv",
}


def download_name(response):
    disposition = response.content_disposition
    supplied = disposition.filename if disposition else None
    raw = supplied or unquote(response.url.raw_path.rsplit("/", 1)[-1])
    name = "".join("_" if c in "/\\:" or ord(c) < 32 or ord(c) == 127 else c for c in raw).strip(" .") or "download"
    # A type hint can name an API export. The host still checks the actual bytes.
    if not supplied and "." not in name:
        name += _DATA_SUFFIXES.get(response.content_type, "")
    # Limit the stem so the host sees the same suffix even for long names.
    if len(name) <= 60:
        return name
    suffix = Path(name).suffix
    if len(suffix) >= 60:
        # Cutting through a suffix could invent a different file type.
        return name[:60].replace(".", "_")
    return name[:60 - len(suffix)] + suffix


async def download_public_file(url):
    try:
        async with public_response(url, 20) as response:
            if response.content_type in {"text/html", "application/xhtml+xml"}:
                return "webpage", None
            if response.content_length is not None and response.content_length > _FILE_LIMIT:
                return "too_large", None
            body = bytearray()
            async for chunk in response.content.iter_chunked(64 * 1024):
                if len(body) + len(chunk) > _FILE_LIMIT:
                    return "too_large", None
                body.extend(chunk)
            if body:
                return download_name(response), body
    except (ValueError, OSError, aiohttp.ClientError, TimeoutError):
        pass
    return "unavailable", None


if __name__ == "__main__":
    # The isolated child receives no HOME and a numeric container UID may have no passwd entry.
    with TemporaryDirectory(prefix="hyperbot-parser-") as home:
        os.environ["HOME"] = home
        serve_parser()
