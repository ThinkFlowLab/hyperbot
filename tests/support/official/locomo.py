"""LoCoMo QA with original sessions, including adversarial questions."""
import contextlib
import hashlib
import json
import os
import runpy
import sys
import types
from datetime import datetime
from pathlib import Path

root = Path(os.environ["OFFICIAL_ROOT"]) / "locomo"
samples = json.loads((root / "data/locomo10.json").read_text())
questions = {f"{i}/{j}": (sample["conversation"], qa)
             for i, sample in enumerate(samples) for j, qa in enumerate(sample["qa"])}
if sys.argv[-1] == "list":
    print(json.dumps(sorted(questions, key=lambda k: hashlib.sha256(k.encode()).digest())))
    sys.exit()

# The optional BERTScore dependency is unused by upstream's QA F1 path.
sys.modules["bert_score"] = types.SimpleNamespace(score=None)
evaluate = runpy.run_path(str(root / "task_eval/evaluation.py"))["eval_question_answering"]
for line in sys.stdin:
    message = json.loads(line)
    if "start" in message:
        conversation, qa = questions[message["start"]]
        sessions, dates = [], []
        for i in range(1, len(conversation)):
            key = f"session_{i}"
            if key not in conversation:
                continue
            at = datetime.strptime(conversation[key + "_date_time"], "%I:%M %p on %d %B, %Y")
            dates.append(at.strftime("%Y/%m/%d %H:%M"))
            sessions.append([dict(role="user" if m["speaker"] == conversation["speaker_a"] else "assistant",
                                  content=m["speaker"] + ": " + m["text"] + " " + m.get("blip_caption", ""))
                             for m in conversation[key]])
        result = dict(history=dict(haystack_sessions=sessions, haystack_dates=dates),
                      prompt="Search earlier conversations. Answer with a short phrase only. If unknown, answer 'not mentioned'. " + qa["question"])
    else:
        if "id" in message:
            _, qa = questions[message["id"]]
        with contextlib.redirect_stdout(sys.stderr):
            score = float(evaluate([dict({"answer": ""}, **qa, prediction=message["grade"])])[0][0])
        result = dict(passed=score == 1, score=score, category=qa["category"])
    print(json.dumps(result), flush=True)
