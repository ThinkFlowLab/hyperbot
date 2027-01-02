"""MCP-Atlas public CSV and graph tasks with offline computation and read-only MCP tools."""
import ast
import json
import os
import subprocess as sp
import sys
import uuid
from pathlib import Path

root = Path(os.environ["OFFICIAL_ROOT"])
ids = [40, 166, 232, 248, 285, 339, 457, 36, 89, 57, 127, 79, 460, 125, 343, 461, 305, 477, 162, 310]
if sys.argv[-1] == "list":
    print(json.dumps(ids))
    sys.exit()

import duckdb
rows = duckdb.read_parquet(str(root / "atlas.parquet")).project("PROMPT, ENABLED_TOOLS, GTFA_CLAIMS").fetchall()
server = sp.Popen(["node", str(root / "mcp/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js"),
                   str(root / "csv")], text=True, stdin=sp.PIPE, stdout=sp.PIPE)


memory = sp.Popen(["node", str(root / "extra/node_modules/@modelcontextprotocol/server-memory/dist/index.js")],
                  env={**os.environ, "MEMORY_FILE_PATH": str(root / "memory.jsonl")},
                  text=True, stdin=sp.PIPE, stdout=sp.PIPE)


def rpc(server, method, params, notify=False):
    request = dict(jsonrpc="2.0", method=method, params=params)
    if not notify:
        request["id"] = 1
    print(json.dumps(request), file=server.stdin, flush=True)
    if not notify:
        return json.loads(server.stdout.readline())["result"]


for service in (server, memory):
    rpc(service, "initialize", dict(protocolVersion="2025-06-18", capabilities={}, clientInfo=dict(name="hb", version="1")))
    rpc(service, "notifications/initialized", {}, True)
files = {"/data/" + p.name: str(p) for p in (root / "csv").glob("*.csv")}


def action(raw, enabled):
    try:
        call = json.loads(raw)
        name = call["name"]
        args = call.get("arguments", {})
        if name not in enabled or not isinstance(args, dict):
            raise ValueError()
        if name in ("mcp-code-executor_execute_code", "e2b-server_run_code", "cli-mcp-server_run_command"):
            shell = name == "cli-mcp-server_run_command"
            source = args["command" if shell else "code"]
            if not isinstance(source, str):
                raise ValueError()
            command = ["sh" if shell else "python", "-c", source]
            proc = sp.run(["docker", "exec", sandbox, "sh", "-c",
                           'timeout -k 2 20 "$@" 2>&1 | head -c 9800', "task", *command],
                          stdout=sp.PIPE, check=True, timeout=100, stdin=sp.DEVNULL)
            return proc.stdout.decode(errors="replace")
        if name in ("memory_read_graph", "memory_search_nodes"):
            params = {"query": args["query"]} if name == "memory_search_nodes" else {}
            result = rpc(memory, "tools/call", dict(name=name.removeprefix("memory_"), arguments=params))
            return "\n".join(c["text"] for c in result["content"])
        tool = name.removeprefix("filesystem_").removeprefix("desktop-commander_")
        if tool == "read_file":
            tool = "read_text_file"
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
    result = rpc(server, "tools/call", dict(name=tool, arguments=args))
    return "\n".join(c["text"] for c in result["content"]).replace(str(root / "csv"), "/data")


# Keep processes started by one task out of the next task's sandbox.
sandbox = None
try:
    for line in sys.stdin:
        message = json.loads(line)
        if "start" in message:
            if message["start"] not in ids or sandbox:
                raise ValueError("Invalid task")
            sandbox = "atlas-" + uuid.uuid4().hex
            sp.run(["docker", "run", "-d", "--rm", "--name", sandbox, "--network=none", "--cap-drop=ALL",
                    "--read-only", "--pids-limit=64", "--security-opt=no-new-privileges", "--memory=512m",
                    "--cpus=1", "--user", f"{os.getuid()}:{os.getgid()}", "-v", f"{root}/csv:/data:ro",
                    "-w", "/data", "python:3.12-slim", "sleep", "900"],
                   stdin=sp.DEVNULL, stdout=sp.DEVNULL, check=True, timeout=120)
            prompt, enabled, claims = rows[message["start"]]
            enabled = json.loads(enabled)
            choices = {"filesystem_list_allowed_directories": {}, "filesystem_list_directory": {"path": "/data"},
                       "memory_read_graph": {}, "memory_search_nodes": {"query": "text"},
                       "filesystem_read_text_file": {"path": "/data/<exact filename>"},
                       "desktop-commander_list_directory": {"path": "/data"},
                       "desktop-commander_read_file": {"path": "/data/<exact filename>"},
                       "cli-mcp-server_run_command": {"command": "Offline shell in /data with Python 3 standard library."},
                       "e2b-server_run_code": {"code": "Offline Python 3 standard library. Read CSVs in /data. Print results."},
                       "mcp-code-executor_execute_code": {"code": "Python 3 standard library only. Read CSVs in /data. Print results."}}
            result = dict(prompt=prompt, help='Use one JSON object per call with keys name and arguments. Tools: '
                          + json.dumps({k: v for k, v in choices.items() if k in enabled}))
        elif "grade" in message:
            result = dict(claims=ast.literal_eval(claims))
            sp.run(["docker", "stop", "-t", "1", sandbox], stdout=sp.DEVNULL, check=True, timeout=30)
            sandbox = None
        else:
            result = action(message["command"], enabled)
        print(json.dumps(result), flush=True)
finally:
    memory.terminate()
    server.terminate()
    if sandbox:
        sp.run(["docker", "stop", "-t", "1", sandbox], stdout=sp.DEVNULL, timeout=30)
