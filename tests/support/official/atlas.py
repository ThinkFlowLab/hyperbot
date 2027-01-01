"""MCP-Atlas local CSV subset. Use the pinned filesystem server with only public CSVs."""
import ast
import json
import os
import subprocess as sp
import sys
import uuid
from pathlib import Path

root = Path(os.environ["OFFICIAL_ROOT"])
ids = [40, 166, 232, 248, 285, 339, 457]
if sys.argv[-1] == "list":
    print(json.dumps(ids))
    sys.exit()

import duckdb
rows = duckdb.read_parquet(str(root / "atlas.parquet")).project("PROMPT, ENABLED_TOOLS, GTFA_CLAIMS").fetchall()
server = sp.Popen(["node", str(root / "mcp/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js"),
                   str(root / "csv")], text=True, stdin=sp.PIPE, stdout=sp.PIPE)


def rpc(method, params, notify=False):
    request = dict(jsonrpc="2.0", method=method, params=params)
    if not notify:
        request["id"] = 1
    print(json.dumps(request), file=server.stdin, flush=True)
    if not notify:
        return json.loads(server.stdout.readline())["result"]


rpc("initialize", dict(protocolVersion="2025-06-18", capabilities={}, clientInfo=dict(name="hb", version="1")))
rpc("notifications/initialized", {}, True)
files = {"/data/" + p.name: str(p) for p in (root / "csv").glob("*.csv")}


def action(raw, enabled):
    try:
        call = json.loads(raw)
        name = call["name"]
        args = call.get("arguments", {})
        if name not in enabled:
            raise ValueError()
        if name == "mcp-code-executor_execute_code":
            proc = sp.run(["docker", "exec", sandbox, "timeout", "20", "sh", "-c",
                           'python -c "$1" 2>&1 | head -c 9800', "task", args["code"]],
                          stdout=sp.PIPE, check=True, timeout=100, stdin=sp.DEVNULL)
            return proc.stdout.decode(errors="replace")
        tool = name.removeprefix("filesystem_")
        if tool == "list_allowed_directories":
            args = {}
        elif tool == "list_directory":
            args = {"path": str(root / "csv")}
        elif tool == "read_text_file":
            args = {"path": files[args["path"]]}
        else:
            raise ValueError()
    except (ValueError, KeyError, TypeError, AttributeError):
        return json.dumps(dict(isError=True, message="Use a listed tool with its required arguments and exact file path."))
    result = rpc("tools/call", dict(name=tool, arguments=args))
    return "\n".join(c["text"] for c in result["content"]).replace(str(root / "csv"), "/data")


# Pay Docker startup outside the host action deadline. The workspace is read-only.
sandbox = "atlas-" + uuid.uuid4().hex
try:
    sp.run(["docker", "run", "-d", "--rm", "--name", sandbox, "--network=none", "--cap-drop=ALL",
            "--read-only", "--pids-limit=64", "--security-opt=no-new-privileges", "--memory=512m",
            "--cpus=1", "--user", f"{os.getuid()}:{os.getgid()}", "-v", f"{root}/csv:/data:ro",
            "python:3.12-slim", "sleep", "5400"], stdin=sp.DEVNULL, stdout=sp.DEVNULL, check=True, timeout=120)
    for line in sys.stdin:
        message = json.loads(line)
        if "start" in message:
            prompt, enabled, claims = rows[message["start"]]
            enabled = json.loads(enabled)
            choices = {"filesystem_list_allowed_directories": {}, "filesystem_list_directory": {"path": "/data"},
                       "filesystem_read_text_file": {"path": "/data/<exact filename>"},
                       "mcp-code-executor_execute_code": {"code": "Python 3 standard library only. Read CSVs in /data. Print results."}}
            result = dict(prompt=prompt, help='Use one JSON object per call with keys name and arguments. Tools: '
                          + json.dumps({k: v for k, v in choices.items() if k in enabled}))
        elif "grade" in message:
            result = dict(claims=ast.literal_eval(claims))
        else:
            result = action(message["command"], enabled)
        print(json.dumps(result), flush=True)
finally:
    server.terminate()
    sp.run(["docker", "stop", "-t", "1", sandbox], stdout=sp.DEVNULL, timeout=30)
