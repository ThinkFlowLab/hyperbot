"""Line protocol for the upstream telecom solo Gym environment."""
import contextlib
import json
import os
import sys
from pathlib import Path

os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
root = Path(os.environ["OFFICIAL_ROOT"]) / "tau2-bench/data/tau2/domains/telecom"
ids = json.loads((root / "split_tasks.json").read_text())["test"]
if sys.argv[-1] == "list":
    print(json.dumps(ids))
    sys.exit()

with contextlib.redirect_stdout(sys.stderr):
    from tau2.gym.gym_agent import AgentGymEnv
    from loguru import logger
    logger.remove()

def handle(request):
    global env, score, ended, tools, info
    if "start" in request:
        env = AgentGymEnv(domain="telecom", task_id=request["start"], solo_mode=True, max_steps=60)
        _, info = env.reset(seed=42)
        tools = {t.name: t.openai_schema["function"] for t in info["tools"]}
        ended, score = False, None
        api = [dict(name=t["name"], description=t["description"], parameters=t["parameters"].get("properties", {}))
               for t in tools.values() if t["name"] != "done"]
        return {"prompt": info["task"].ticket, "context": info["policy"] + "\nTools:\n" + json.dumps(api, separators=(",", ":")),
                "help": 'Execute one telecom tool as JSON with keys name and arguments (an object). Finish with a normal reply.'}
    if "grade" in request:
        if not ended:
            _, score, ended, _, info = env.step("done()")
        env.close()
        if not ended or info.get("reward_info", "{}") == "{}":
            raise RuntimeError("no reward")
        return {"passed": score == 1}
    if ended:
        return "Simulation ended. Give the final reply."
    try:
        call = json.loads(request["command"])
        if call["name"] not in tools or not isinstance(call.get("arguments", {}), dict):
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        return json.dumps(dict(isError=True, message="Use one JSON object with a listed name and an arguments object."))
    obs, score, ended, _, info = env.step(json.dumps({"name": call["name"], "arguments": call.get("arguments", {})}))
    return obs or "Simulation ended."

for line in sys.stdin:
    with contextlib.redirect_stdout(sys.stderr):
        result = handle(json.loads(line))
    print(json.dumps(result), flush=True)
