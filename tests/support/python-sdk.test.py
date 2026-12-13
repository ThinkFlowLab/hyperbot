"""Exercise the installed Python SDK against a bounded HTTP fixture."""

import json
import unittest

import httpx
from hyperbot import Client, HyperbotError


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_run_requests_keep_identity_prefix_and_attempt(self):
        seen = []

        def handle(request):
            self.assertEqual(request.headers["authorization"], "Bearer fixture")
            self.assertTrue(request.url.path.startswith("/proxy/v1/"))
            seen.append((request.method, request.url.path.removeprefix("/proxy/v1/"),
                         request.headers.get("idempotency-key"), json.loads(request.content or b"{}")))
            return httpx.Response(200, json={"id": "item"})

        async with Client("https://example.test/proxy", "fixture", transport=httpx.MockTransport(handle)) as api:
            await api.current_user()
            await api.get_bot("bot")
            await api.create_run("bot", "summarize", "same-key")
            await api.get_run("task")
            await api.run_usage("task")
            await api.cancel_run("task", 3)
            for attempt in (-1, True, None):
                with self.assertRaises(ValueError):
                    await api.cancel_run("task", attempt)
            with self.assertRaises(ValueError):
                await api.get_run("..")
        self.assertEqual(seen, [
            ("GET", "me", None, {}), ("GET", "bots/bot", None, {}),
            ("POST", "runs", "same-key", {"botId": "bot", "input": "summarize"}),
            ("GET", "runs/task", None, {}), ("GET", "runs/task/usage", None, {}),
            ("POST", "runs/task/cancel", None, {"expectedAttempt": 3}),
        ])

    async def test_errors_and_redirects(self):
        responses = iter([httpx.Response(307, headers={"location": "https://other.test/"}),
                          httpx.Response(409, json={"error": "run_attempt_changed"}),
                          httpx.Response(502, text="private diagnostic"), httpx.Response(200, json=[])])
        transport = httpx.MockTransport(lambda request: next(responses))
        async with Client("https://example.test", "fixture", transport=transport) as api:
            for status, code in [(307, "request_failed"), (409, "run_attempt_changed"),
                                 (502, "request_failed"), (502, "invalid_response")]:
                with self.assertRaises(HyperbotError) as error:
                    await api.get_run("task")
                self.assertEqual((error.exception.status, error.exception.code), (status, code))


if __name__ == "__main__":
    unittest.main()
