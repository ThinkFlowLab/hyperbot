"""Private, resumable compaction. Only a complete digest enters chat history."""

from hashlib import sha256
import json


KEY = "history-progress-v3"


def fingerprint(messages, index, offset, route):
    # Include the partially consumed message in full. An edit anywhere in
    # that message invalidates the cursor, including at a Unicode boundary.
    data = [(m.role, m.content) for m in messages[:index + bool(offset)]]
    return sha256(json.dumps([KEY, route, index, offset, data], ensure_ascii=False).encode()).hexdigest()


async def resume(port, messages, route):
    row = await port.call("get", key=KEY)
    if row:
        try:
            state = json.loads(row["data"])
            index, offset = state["index"], state["offset"]
            summary = state["summary"]
            if (type(index) is int and 0 <= index < len(messages)
                    and type(offset) is int and 0 <= offset < len(messages[index].content)
                    and isinstance(summary, str) and summary.strip()
                    and state["digest"] == fingerprint(messages, index, offset, route)):
                remaining = messages[index:]
                if offset:
                    first = remaining[0]
                    remaining[0] = type(first)(content=first.content[offset:])
                return remaining, summary
        except (ValueError, KeyError, TypeError):
            pass
    return messages, ""


async def save(port, messages, remaining, summary, route):
    index = len(messages) - len(remaining)
    offset = len(messages[index].content) - len(remaining[0].content)
    data = json.dumps(dict(index=index, offset=offset, summary=summary,
                           digest=fingerprint(messages, index, offset, route)), ensure_ascii=False)
    await port.call("put", key=KEY, data={"encoding": "text", "data": data})
