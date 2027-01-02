"""Prepare public group chat samples before the model job receives credentials."""
import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import sys

from group_chat_schedule import DAILY, DOMAINS, memory_window

weekly = os.environ["BENCH_MODE"] == "weekly"
shard = int(os.environ.get("SHARD", 0))
shards = int(os.environ.get("SHARDS", 1))
assert 0 <= shard < shards
today = int(datetime.now(timezone.utc).timestamp()) // 86400
week = (today + 4) // 7
index = today - week


def rotate(rows, start, count):
    if weekly:
        return rows
    assert len(rows) >= count
    return [rows[(start + i) % len(rows)] for i in range(count)]


def ambient(path):
    data = path.read_bytes()
    assert hashlib.sha256(data).hexdigest() == "44d477ab5874cdc3e082d95787cb78f26e0a894e8a0056b56caca74058f66cd1"
    rows = list(map(json.loads, data.splitlines()))
    assert len(rows) == 1212 and sum(len(r["turns"]) for r in rows) == 16222
    for positive in (True, False):
        bucket = [r for r in rows if any(t["expected_output"] == "RESPOND" for t in r["turns"]) == positive]
        for row in rotate(bucket, index * (DAILY // 2), DAILY // 2):
            yield {"id": row["id"], "turns": row["turns"]}


def groupmem(root):
    # Reuse the pinned project's tokenizer, ordering and passage metadata.
    sys.path.insert(0, str(root.resolve()))
    from baselines.bm25.eval_benchmark import tokenize, BM25Okapi
    from baselines.rag_common.eval_lib import load_conversation_messages, message_index_text, format_retrieved_message

    for i, domain in enumerate(DOMAINS):
        if i % shards != shard:
            continue
        source, = (root / "data/final" / domain).glob("*.json")
        messages = load_conversation_messages(source)
        bm25 = BM25Okapi([tokenize(message_index_text(m)) for m in messages])
        for kind, path in enumerate(sorted((root / "questions" / domain).glob("*.jsonl"))):
            for row in rotate(list(map(json.loads, path.read_text().splitlines())), *memory_window(index, i, kind)):
                asker, question = row["asking_user_id"], row["question"]
                scores = bm25.get_scores(tokenize(f"{asker} {question}"))
                top = sorted(range(len(scores)), key=scores.__getitem__, reverse=True)[:10]
                passages = "\n\n".join(f"[{i}] {format_retrieved_message(messages[j])}" for i, j in enumerate(top, 1))
                yield {"id": f"{domain}/{path.stem}/{row['id']}", "domain": domain,
                       "input": f"Asking user: {asker}\n\nQuestion:\n{question}\n\nRetrieved passages:\n{passages}",
                       "question": question, "answer": row["answer"]}
        del bm25, messages


track, source, output = sys.argv[1:]
cases = list({"ambient": ambient, "groupmem": groupmem}[track](Path(source)))
if track == "ambient":
    assert len(cases) == (1212 if weekly else DAILY)
    cases = cases[shard::shards]
if not weekly:
    assert len(cases) == DAILY
assert cases and len(cases) == len({row["id"] for row in cases})
Path(output).write_text(json.dumps(cases))
