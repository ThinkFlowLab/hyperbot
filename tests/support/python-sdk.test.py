"""Exercise the installed Python SDK against a bounded HTTP fixture."""

import json
import unittest

import httpx
from hyperbot import Client, HyperbotError


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_delivery_receipts_stay_bound_to_run_and_delivery(self):
        pending = dict(runId="r", id="d", status="pending", messageId=None)
        replies = iter([[], [pending], pending, None, [None], [dict(pending, runId="other")],
                        dict(pending, id="other"), dict(pending, status="published"),
                        dict(pending, messageId="m"), dict(pending, status="invalid")])
        seen = []

        def handle(request):
            self.assertEqual(request.headers["authorization"], "Bearer fixture")
            seen.append((request.method, request.url.path))
            return httpx.Response(200, json=next(replies))

        async with Client("https://example.test/proxy", "fixture", transport=httpx.MockTransport(handle)) as api:
            self.assertEqual(await api.list_result_deliveries("r"), [])
            self.assertEqual(await api.list_result_deliveries("r"), [pending])
            self.assertEqual(await api.retry_result_delivery("r", "d"), pending)
            for _ in range(3):
                with self.assertRaisesRegex(HyperbotError, "502 invalid_response"):
                    await api.list_result_deliveries("r")
            for _ in range(4):
                with self.assertRaisesRegex(HyperbotError, "502 invalid_response"):
                    await api.retry_result_delivery("r", "d")
            for run, delivery in [("..", "d"), ("r", "a/b"), ("r", "")]:
                with self.assertRaises(ValueError):
                    await api.retry_result_delivery(run, delivery)
        self.assertEqual(seen.count(("GET", "/proxy/v1/runs/r/deliveries")), 5)
        self.assertEqual(seen.count(("POST", "/proxy/v1/runs/r/deliveries/d/retry")), 5)

    async def test_cache_report_requires_a_conversation(self):
        def handle(request):
            self.assertEqual(request.url.path, "/proxy/v1/usage")
            self.assertEqual(dict(request.url.params), {"conversationId": "chat-1"})
            return httpx.Response(200, json={"cache": {"hitRatio": None}})

        async with Client("https://example.test/proxy", "fixture", transport=httpx.MockTransport(handle)) as api:
            self.assertIsNone((await api.conversation_usage("chat-1"))["cache"]["hitRatio"])
            for invalid in ("", "test&other=1"):
                with self.assertRaises(ValueError):
                    await api.conversation_usage(invalid)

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

    async def test_reconnect_and_terminal_replay(self):
        cursors = []

        def handle(request):
            if request.url.path.endswith("/events"):
                cursors.append(request.headers["last-event-id"])
                if len(cursors) == 2:
                    return httpx.Response(503)
                ids = [1, 2] if len(cursors) == 1 else [2, 3]
                frames = [json.dumps({"id": i, "runId": "run"}) for i in ids]
                return httpx.Response(200, headers={"content-type": "text/event-stream"},
                                      text=": connected\n\n" + "".join(f"data: {row}\r\n\r\n" for row in frames))
            return httpx.Response(200, json={"id": "run", "state": "succeeded"})

        async with Client("https://example.test", "fixture", transport=httpx.MockTransport(handle)) as api:
            with self.assertRaises(ValueError):
                await anext(api.events("run", -1))
            self.assertEqual([event["id"] async for event in api.events("run", 1)], [2, 3])
        self.assertEqual(cursors, ["1", "2", "2"])

    async def test_final_replay_interrupted_before_data(self):
        cursors = []

        def handle(request):
            if not request.url.path.endswith("/events"):
                return httpx.Response(200, json={"id": "run", "state": "succeeded"})
            cursors.append(request.headers["last-event-id"])
            bodies = [": connected\n\n", "id: 6\n", 'id: 6\ndata: {"id":6,"runId":"run"}\n\n']
            return httpx.Response(200, headers={"content-type": "text/event-stream"},
                                  text=bodies[len(cursors) - 1])

        async with Client("https://example.test", "fixture", transport=httpx.MockTransport(handle)) as api:
            self.assertEqual([e["id"] async for e in api.events("run", 5)], [6])
        self.assertEqual(cursors, ["5", "5", "5"])

    async def test_incomplete_frames_exhaust_retries_at_the_saved_cursor(self):
        cursors = []

        def handle(request):
            cursors.append(request.headers["last-event-id"])
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text="id: 7\n")

        async with Client("https://example.test", "fixture", transport=httpx.MockTransport(handle)) as api:
            with self.assertRaises(httpx.RemoteProtocolError):
                await anext(api.events("run", 6))
        self.assertEqual(cursors, ["6"] * 4)

    async def test_reject_foreign_snapshot(self):
        def handle(request):
            if request.url.path.endswith("/events"):
                return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=": connected\n\n")
            return httpx.Response(200, json={"id": "other", "state": "succeeded"})

        async with Client("https://example.test", "fixture", transport=httpx.MockTransport(handle)) as api:
            with self.assertRaisesRegex(HyperbotError, "invalid_response"):
                await anext(api.events("run"))

    async def test_reject_other_runs_and_malformed_frames(self):
        for data in ("bad", '{"id":1,"runId":"other"}', '{"id":true,"runId":"run"}'):
            transport = httpx.MockTransport(lambda request: httpx.Response(
                200, headers={"content-type": "text/event-stream"}, text=f"data: {data}\n\n"))
            async with Client("https://example.test", "fixture", transport=transport) as api:
                with self.assertRaisesRegex(HyperbotError, "invalid_response"):
                    await anext(api.events("run"))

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
