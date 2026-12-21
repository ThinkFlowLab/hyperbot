"""Asynchronous access to Hyperbot runs."""

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import aclosing
import re
from urllib.parse import quote

import httpx


class HyperbotError(Exception):
    def __init__(self, status: int, code: str):
        self.status = status
        self.code = code
        super().__init__(f"Hyperbot API {status} {code}")


def _segment(value: str) -> str:
    if not value or value in (".", "..") or "/" in value or "\\" in value:
        raise ValueError("Invalid Hyperbot resource ID")
    return quote(value, safe="")


def _payload(response: httpx.Response) -> object:
    try:
        data = response.json()
    except ValueError:
        data = None
    if not response.is_success:
        code = data.get("error") if isinstance(data, dict) else None
        if not isinstance(code, str) or not re.fullmatch("[a-z][a-z0-9_]{0,95}", code):
            code = "request_failed"
        raise HyperbotError(response.status_code, code)
    return data


def _decode(response: httpx.Response) -> dict:
    data = _payload(response)
    if not isinstance(data, dict):
        raise HyperbotError(502, "invalid_response")
    return data


def _delivery(data: object, run_id: str, delivery_id: str | None = None) -> dict:
    if (not isinstance(data, dict) or data.get("runId") != run_id
            or not isinstance(data.get("id"), str) or not data["id"]
            or (delivery_id is not None and data["id"] != delivery_id)):
        raise HyperbotError(502, "invalid_response")
    if data.get("status") == "pending" and "messageId" in data and data["messageId"] is None:
        return data
    if data.get("status") == "published" and isinstance(data.get("messageId"), str) and data["messageId"]:
        return data
    raise HyperbotError(502, "invalid_response")


class Client:
    """Use as an async context manager. The caller owns submission keys."""

    def __init__(self, url: str, token: str, *, transport: httpx.AsyncBaseTransport | None = None):
        base = httpx.URL(url)
        if (base.scheme not in ("http", "https") or not base.host or base.userinfo
                or base.query or base.fragment or not token.strip()):
            raise ValueError("Expected a Hyperbot HTTP base URL and token")
        self._http = httpx.AsyncClient(base_url=base, transport=transport, trust_env=False,
                                      headers={"Authorization": f"Bearer {token}"}, follow_redirects=False)

    async def __aenter__(self):
        await self._http.__aenter__()
        return self

    async def __aexit__(self, *args):
        await self._http.__aexit__(*args)

    async def current_user(self) -> dict:
        return _decode(await self._http.get("v1/me"))

    async def get_bot(self, bot_id: str) -> dict:
        return _decode(await self._http.get(f"v1/bots/{_segment(bot_id)}"))

    async def create_run(self, bot_id: str, text: str, key: str) -> dict:
        if not key.strip():
            raise ValueError("A submission key is required")
        return _decode(await self._http.post("v1/runs", headers={"Idempotency-Key": key},
                                            json={"botId": bot_id, "input": text}))

    async def get_run(self, run_id: str) -> dict:
        return _decode(await self._http.get(f"v1/runs/{_segment(run_id)}"))

    async def run_usage(self, run_id: str) -> dict:
        return _decode(await self._http.get(f"v1/runs/{_segment(run_id)}/usage"))

    async def conversation_usage(self, conversation_id: str) -> dict:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", conversation_id):
            raise ValueError("Invalid Hyperbot conversation ID")
        return _decode(await self._http.get("v1/usage", params={"conversationId": conversation_id}))

    async def list_result_deliveries(self, run_id: str) -> list[dict]:
        """List the run owner's saved group publication receipts."""
        data = _payload(await self._http.get(f"v1/runs/{_segment(run_id)}/deliveries"))
        if not isinstance(data, list):
            raise HyperbotError(502, "invalid_response")
        return [_delivery(row, run_id) for row in data]

    async def retry_result_delivery(self, run_id: str, delivery_id: str) -> dict:
        """Retry a saved publication once. Inspect status before reporting success."""
        path = f"v1/runs/{_segment(run_id)}/deliveries/{_segment(delivery_id)}/retry"
        return _delivery(_decode(await self._http.post(path)), run_id, delivery_id)

    async def cancel_run(self, run_id: str, expected_attempt: int) -> dict:
        if type(expected_attempt) is not int or not 0 <= expected_attempt < 2**53:
            raise ValueError("Expected a nonnegative attempt number")
        return _decode(await self._http.post(f"v1/runs/{_segment(run_id)}/cancel",
                                             json={"expectedAttempt": expected_attempt}))

    async def _stream(self, run_id: str, cursor: int) -> AsyncIterator[dict]:
        headers = {"Accept": "text/event-stream", "Last-Event-ID": str(cursor)}
        async with self._http.stream("GET", f"v1/runs/{_segment(run_id)}/events", headers=headers,
                                     timeout=httpx.Timeout(5, read=35)) as response:
            if not response.is_success:
                await response.aread()
                _decode(response)
            if response.headers.get("content-type", "").split(";")[0].strip().lower() != "text/event-stream":
                raise HyperbotError(502, "invalid_response")
            data = []
            pending = False
            async for line in response.aiter_lines():
                if not line.startswith(":"):
                    pending = bool(line)
                if line.startswith("data:"):
                    data.append(line[5:].lstrip(" "))
                elif not line and data:
                    try:
                        event = json.loads("\n".join(data))
                    except ValueError:
                        raise HyperbotError(502, "invalid_response") from None
                    data.clear()
                    if (not isinstance(event, dict) or event.get("runId") != run_id
                            or type(event.get("id")) is not int or not 0 < event["id"] < 2**53):
                        raise HyperbotError(502, "invalid_response")
                    yield event
            if pending:
                raise httpx.RemoteProtocolError("Incomplete event frame")

    async def events(self, run_id: str, cursor: int = 0) -> AsyncIterator[dict]:
        """Follow run events after cursor through the final replay."""
        if type(cursor) is not int or not 0 <= cursor < 2**53:
            raise ValueError("Expected a nonnegative event cursor")
        delays = (0.15, 0.45, 1.35)
        retries = 0
        terminal = False
        while True:
            try:
                async with aclosing(self._stream(run_id, cursor)) as stream:
                    async for event in stream:
                        if event["id"] > cursor:
                            cursor = event["id"]
                            retries = 0
                            yield event
                if terminal:
                    return
                run = await self.get_run(run_id)
                if run.get("id") != run_id:
                    raise HyperbotError(502, "invalid_response")
                terminal = run["state"] in ("succeeded", "failed", "cancelled", "interrupted")
                retries = 0
            except (httpx.TransportError, HyperbotError) as error:
                if isinstance(error, HyperbotError) and (error.status not in (502, 503, 504)
                        or error.code in ("capability_unavailable", "invalid_response")):
                    raise
                if retries == len(delays):
                    raise
                await asyncio.sleep(delays[retries])
                retries += 1
