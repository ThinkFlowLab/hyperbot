#!/opt/computer-use/bin/python
"""Keep one official Computer Use stdio connection inside the Bot desktop."""
from contextlib import asynccontextmanager
import fcntl
import json
import os
from pathlib import Path
import select
import socket
import sys

SOCKET = Path(os.environ["XDG_RUNTIME_DIR"]) / "hyperbot-mcp.sock"
MAX_REQUEST = 410_000
MAX_REPLY = 2_500_000
TOOLS = {"computer_use", "computer_use_reset"}


def receipt(result):
    text = "\n".join(item.text for item in result.content if item.type == "text")
    if result.isError:
        text = "Computer Use MCP reported an error. Verify the desktop before retrying.\n" + text
    reply = {"content": text}
    for item in result.content:
        if item.type == "image" and item.mimeType == "image/png" and len(item.data) <= 2_000_000:
            reply["image"] = item.data
    return json.dumps(reply, ensure_ascii=False).encode()


@asynccontextmanager
async def connection():
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    params = StdioServerParameters(command=str(Path(sys.executable).with_name("computer-use-mcp")),
                                   env={**os.environ, "PYTHONSAFEPATH": "1"})
    async with stdio_client(params) as (read, write), ClientSession(read, write) as mcp:
        await mcp.initialize()
        tools = (await mcp.list_tools()).tools
        if {tool.name for tool in tools} != TOOLS:
            raise RuntimeError("Unexpected Computer Use MCP tools")
        yield mcp, tools


async def catalog():
    async with connection() as (_, tools):
        print(json.dumps([tool.model_dump(mode="json", exclude_none=True, by_alias=True)
                          for tool in tools], ensure_ascii=False, indent=2))


async def serve():
    import asyncio

    os.umask(0o077)
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(SOCKET))
        server.listen(4)
        # Desktops that never use the plugin need no MCP server or SDK imports.
        select.select([server], [], [])
        server.setblocking(False)
        loop = asyncio.get_running_loop()
        async with connection() as (mcp, _):
            active = None
            while True:
                client, _ = await loop.sock_accept(server)
                with client:
                    client.settimeout(3)
                    try:
                        with client.makefile("rb") as stream:
                            req = json.loads(stream.readline(MAX_REQUEST + 1))
                        name = req["name"]
                        if name not in TOOLS:
                            raise ValueError("unsupported desktop MCP tool")
                        fd = os.open("/tmp/.hyperbot-control.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
                        with os.fdopen(fd, "rb") as gate:
                            fcntl.flock(gate, fcntl.LOCK_EX)
                            if select.select([client], [], [], 0)[0]:
                                continue
                            if active and active != req["session"] and name != "computer_use_reset":
                                async with asyncio.timeout(10):
                                    cleared = await mcp.call_tool("computer_use_reset", arguments={})
                                if cleared.isError:
                                    raise RuntimeError("failed to reset computer session")
                                active = None
                            if select.select([client], [], [], 0)[0]:
                                continue
                            active = req["session"]
                            async with asyncio.timeout(90):
                                result = await mcp.call_tool(name, arguments=req["arguments"])
                            if name == "computer_use_reset":
                                if result.isError:
                                    raise RuntimeError("failed to reset computer session")
                                active = None
                            data = receipt(result)
                            if len(data) > MAX_REPLY:
                                raise ValueError("oversized MCP reply")
                            client.sendall(data)
                    except (BrokenPipeError, ConnectionResetError, ValueError, KeyError):
                        # A lost receipt may follow a completed action. Never replay.
                        continue


def call():
    request = sys.stdin.buffer.read(MAX_REQUEST + 1)
    if len(request) > MAX_REQUEST:
        raise ValueError("oversized MCP request")
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(98)
        client.connect(str(SOCKET))
        client.sendall(request + b"\n")
        with client.makefile("rb") as stream:
            data = stream.read(MAX_REPLY + 1)
    if not data or len(data) > MAX_REPLY:
        raise RuntimeError("MCP result unavailable")
    json.loads(data)
    sys.stdout.buffer.write(data)


if __name__ == "__main__":
    if sys.argv[1:] in (["serve"], ["catalog"]):
        import asyncio
        asyncio.run(serve() if sys.argv[1] == "serve" else catalog())
    elif sys.argv[1:] == ["call"]:
        call()
    else:
        sys.exit(2)
