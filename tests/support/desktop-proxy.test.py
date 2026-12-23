"""Loopback fixture with no live DNS or outbound traffic."""

import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "apps" / "computer-image"))
from desktop_proxy import Router


class ProxyTest(unittest.IsolatedAsyncioTestCase):
    async def test_policy_and_receipts(self):
        requests = []

        async def upstream(reader, writer):
            requests.append(await reader.readuntil(b"\r\n\r\n"))
            if len(requests) == 1:
                writer.write(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
            elif len(requests) >= 3:
                writer.write(b"HTTP/1.1 200 OK\r\n\r\n")
                data = await reader.read() if len(requests) == 3 else await reader.readexactly(4)
                for byte in data:
                    await asyncio.sleep(.04)
                    writer.write(bytes([byte]))
                    await writer.drain()
            else:
                writer.write(b"HTTP/1.1 200 OK\r\nHidden: upstream\r\n\r\n")
                writer.write(await reader.readexactly(4))
            writer.close()

        async def listen(handler):
            server = await asyncio.start_server(handler, "127.0.0.1", 0)
            self.addAsyncCleanup(server.wait_closed)
            self.addCleanup(server.close)
            return server.sockets[0].getsockname()[1]

        port = await listen(upstream)
        router = Router(f"http://127.0.0.1:{port}", "ok.test,127.0.0.1,169.254.169.254")
        local = await listen(router.handle)

        async def request(target, answers, status):
            reader, writer = await asyncio.open_connection("127.0.0.1", local)
            with patch.object(asyncio.get_running_loop(), "getaddrinfo", return_value=[(0, 0, 0, "", (ip, 443)) for ip in answers]):
                writer.write(f"CONNECT {target} HTTP/1.1\r\nHost: other.test\r\nPrivate: local\r\n\r\nping".encode())
                if len(requests) == 2:
                    writer.write_eof()
                reply = await asyncio.wait_for(reader.read(), 2)
                self.assertTrue(reply.startswith(b"HTTP/1.1 " + status))
                if status == b"200":
                    self.assertTrue(reply.endswith(b"\r\n\r\nping"))
            writer.close()

        public = ["1.1.1.1"]
        for target in ["other.test:443", "sub.ok.test:443", "ok.test:80", "ok.test@bad.test:443",
                       "127.0.0.1:443", "169.254.169.254:443", "ok.test.:443", "ok.test:443/"]:
            await request(target, public, b"403")
        for answers in [[], ["::1"], ["::ffff:10.1.1.1"], ["169.254.0.2"], ["10.0.0.1", *public]]:
            await request("ok.test:443", answers, b"403")
        self.assertEqual(requests, [])
        await request("ok.test:443", public, b"502")
        self.assertEqual(router.count, 0)
        await request("OK.test:443", public, b"200")
        self.assertEqual(requests, [b"CONNECT ok.test:443 HTTP/1.1\r\nHost: ok.test:443\r\n\r\n"] * 2)
        self.assertEqual(router.count, 1)
        router.idle = .12
        await request("ok.test:443", public, b"200")
        self.assertEqual(router.count, 2)
        await request("ok.test:443", public, b"200")
        self.assertEqual(router.count, 3)


if __name__ == "__main__":
    unittest.main()
