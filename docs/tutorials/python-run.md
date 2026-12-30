# Submit a Python task and reconnect

Use two Python processes to submit one standalone task and read its result. You will also replay the submission to verify that the server returns the original run ID. This exercise uses the async client from `main`. A hosted model may charge for the task.

## Prepare the client

Use a running [API and Worker](../getting-started.md#separate-api-and-worker) and a human [application credential](../getting-started.md#register-a-browser-application) with the `bots` scope. The registration example can use just `["bots"]` for this client. Set `HYPERBOT_API_URL` and `HYPERBOT_APP_TOKEN` in the trusted client's environment. Keep the model key on the server. A Chat browser access key will not work here.

In the source checkout, install the client in a separate environment. The client needs Python 3.12 or later and HTTP access to the server.

```sh
client_dir="$(mktemp -d)"
python3.12 -m venv "$client_dir"
"$client_dir/bin/python" -m pip install ./packages/python-sdk
```

Set `HYPERBOT_BOT_ID` to a Bot accessible to this application user. If you need a new one, run this once at the checkout root after `pnpm build`. It creates an exercise Bot with no tools and exports its ID in this shell.

```sh
export HYPERBOT_BOT_ID="$(node --input-type=module <<'JS'
import { HyperbotClient } from "./packages/sdk/dist/index.js";
const client = new HyperbotClient(process.env.HYPERBOT_API_URL, process.env.HYPERBOT_APP_TOKEN);
const bot = await client.createBot("Release editor", "Use only the supplied facts.", { enabledTools: [] });
console.log(bot.id);
JS
)"
```

## Save the client

Save this as `report.py` at the checkout root. Keep using the shell where you set `client_dir`. The `submit` command prints just the run ID. The `read` command can run in a later process with only the URL, credential and run ID.

```python
import asyncio
import os
import sys

from hyperbot import Client

PROMPT = "REL-17 passed. REL-21 is untested. Summarize the release risk in one line."


async def main():
    command, value = sys.argv[1:]
    async with Client(os.environ["HYPERBOT_API_URL"], os.environ["HYPERBOT_APP_TOKEN"]) as api:
        if command == "submit":
            bot = await api.get_bot(os.environ["HYPERBOT_BOT_ID"])
            run = await api.create_run(bot["id"], PROMPT, value)
            print(run["id"])
        elif command == "read":
            run = await api.get_run(value)
            print(run["id"], run["state"])
            if run["state"] == "succeeded":
                print(run["output"])
            elif run.get("error"):
                print(run["error"])
        else:
            raise SystemExit("Use submit REQUEST_KEY or read RUN_ID")


asyncio.run(main())
```

## Submit once and read twice

Generate one key for the request. In an application, store it with the original Bot ID and input **before** the network call. The shell variables below last only for this terminal session.

```sh
py="$client_dir/bin/python"
key="$("$py" -c 'import uuid; print(uuid.uuid4())')"
run="$("$py" report.py submit "$key")"
"$py" report.py read "$run"
```

If the task is `queued` or `running`, wait a few seconds. Run the read command again.

```sh
"$py" report.py read "$run"
```

Look for the same ID, `succeeded` and a line identifying the untested change. The exact wording depends on the model. `read` retrieves saved state even if the submitting process has already exited.

## Simulate a lost response

Keep the same key, Bot, prompt, user, application and deployment. Repeat the submission and compare the returned ID.

```sh
again="$("$py" report.py submit "$key")"
test -n "$run" && test "$again" = "$run" && echo "Recovered the original run"
```

If you see `409 idempotency_conflict`, check what changed in the request. Use a new key only for a new submission. If a read fails, inspect `HyperbotError.status` and `.code` for an HTTP rejection, or handle `httpx.RequestError` for a transport failure. See [run recovery](../how-to/recover-a-run.md) for pending actions and failed attempts.

## Continue with events

Use [`api.events`](../api.md#python-client) when a UI needs progress between reads. Store the last processed event ID with its run. Closing the iterator stops observation. Explicit cancellation uses `cancel_run` with the observed attempt. For a group result that still needs publication, see [retry delivery from Python](../api.md#retry-group-delivery-from-python).
