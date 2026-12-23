"""Loopback-only desktop adapter for a trusted, operator-managed CONNECT proxy."""

import asyncio
import ipaddress
import os
from pathlib import Path
import re
import socket
from urllib.parse import urlsplit


def public(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


async def relay(reader, writer, deadline, idle):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()
        if not deadline.expired():
            deadline.reschedule(asyncio.get_running_loop().time() + idle)
    writer.write_eof()


class Router:
    def __init__(self, endpoint, hosts):
        self.proxy = urlsplit(endpoint)
        if (self.proxy.scheme != "http" or not self.proxy.hostname or self.proxy.username is not None
                or self.proxy.path not in ("", "/") or self.proxy.query or self.proxy.fragment):
            raise ValueError("Invalid trusted desktop proxy")
        self.allowed = set(hosts.lower().split(","))
        self.count = 0
        self.idle = 60
        self.limit = asyncio.Semaphore(32)

    async def connect(self, reader):
        header = await reader.readuntil(b"\r\n\r\n")
        match = re.fullmatch(rb"CONNECT ([a-zA-Z0-9.-]{1,253}):443 HTTP/1\.[01]", header.split(b"\r\n", 1)[0])
        if not match:
            return
        host = match[1].decode("ascii").lower()
        if (host not in self.allowed or "." not in host or not host[-1].isalpha()
                or any(not part or len(part) > 63 or part.startswith("-") or part.endswith("-") for part in host.split("."))):
            return
        answers = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
        if not answers or not all(public(row[4][0]) for row in answers):
            return
        return host

    async def handle(self, reader, writer):
        upstream = None
        tasks = []
        try:
            if self.limit.locked():
                return
            async with self.limit:
                async with asyncio.timeout(8):
                    host = await self.connect(reader)
                    if not host:
                        writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                        return
                    remote, upstream = await asyncio.open_connection(self.proxy.hostname, self.proxy.port or 80, limit=8192)
                    upstream.write(f"CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n".encode("ascii"))
                    await upstream.drain()
                    reply = await remote.readuntil(b"\r\n\r\n")
                    if not re.match(rb"HTTP/1\.[01] 200(?: |\r\n)", reply):
                        writer.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                        return
                    self.count += 1
                    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    await writer.drain()
                async with asyncio.timeout(self.idle) as deadline:
                    tasks = [asyncio.create_task(relay(r, w, deadline, self.idle))
                             for r, w in ((reader, upstream), (remote, writer))]
                    await asyncio.gather(*tasks)
        except (OSError, EOFError, ValueError, asyncio.LimitOverrunError):
            pass
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if upstream:
                upstream.close()
            writer.close()

    async def status(self, reader, writer):
        writer.write(str(self.count).encode("ascii"))
        writer.close()


async def main():
    router = Router(os.environ["HYPERBOT_DESKTOP_PROXY"], os.environ["HYPERBOT_DESKTOP_PROXY_HOSTS"])
    server = await asyncio.start_server(router.handle, "127.0.0.1", 18773, limit=8192)
    status = await asyncio.start_unix_server(router.status, Path(os.environ["XDG_RUNTIME_DIR"]) / "routed.sock")
    async with server, status:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
