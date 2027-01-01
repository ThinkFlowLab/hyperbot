# Build a conversation in a standalone Node application

## Practice a file approval

On macOS or Linux, start at the root of a fresh **main** checkout with Node.js 24,
pnpm 11.25.0 and Python 3.12 on your path. No model account is needed.

```sh
pnpm try:sdk
```

1. Wait for the installation time and `Local fixture reply: Kestrel`. Setup
   downloads packages, builds the SDK and server, and starts a temporary
   Agent Core Worker and local API. Only the model replies are scripted.
2. Inspect the requested filename and text. Type `approve` and press Enter
   to download the file. Look for `Verified download handover.md`. Open
   `handover.md` in the checkout root and check for `Ready for review.`
3. Move the file aside before another run. Press Enter without typing to
   decline instead. Expect `The write was denied` and no file.

The [rehearsal](../examples/try-sdk.mjs) gives a temporary user a credential
with the `bots` scope. The [file client](../examples/reviewed-file.mjs) grants
its Bot only `save_text_artifact`, checks the exact request and verifies the
download. The temporary database and credential disappear on normal exit.
Workspace dependencies, builds and an approved download remain.

## Connect to a model

Use Node.js 24. Choose one connection method. Both can incur model charges.
Use the same file client [below](#approve-a-file-and-recover-a-lost-response)
to practice resuming a pending approval across restarts.

* **Personal launcher on main.** Start `pnpm bot:serve` as in the
  [quickstart](quickstart.md#start-the-personal-service), using the current
  main branch. Follow [the client setup below](#approve-a-file-and-recover-a-lost-response)
  to install the SDK in a temporary project. The local helper supplies the
  running server's address and a temporary credential.
* **Separate server.** Install the two [release archives](releases/v0.0.6-nightly.20270102.md)
  for `@hyperbot/sdk` and `@hyperbot/contracts` using the
  [pnpm example](../examples/trusted-host/README.md). Set `HYPERBOT_API_URL`
  to the server address and `HYPERBOT_APP_TOKEN` to a human operator's
  [application credential](getting-started.md#register-a-browser-application) with the `bots` scope.

Save the following as `first-chat.mjs` in the client project. For a separate server run `node first-chat.mjs` there. For the personal launcher run `node examples/personal-sdk.mjs "$project/first-chat.mjs"` from the repository root. The example creates a Bot with an empty tool list, saves a preference, sends a message and confirms that the finished reply belongs to the original conversation.

```js
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HyperbotClient } from "@hyperbot/sdk";

const { HYPERBOT_API_URL, HYPERBOT_APP_TOKEN } = process.env;
assert(HYPERBOT_API_URL && HYPERBOT_APP_TOKEN, "Set the API URL and application credential");
const client = new HyperbotClient(HYPERBOT_API_URL, HYPERBOT_APP_TOKEN);
const bot = await client.createBot("Release assistant", "Answer in one concise sentence.", { enabledTools: [] });
const chat = await client.createConversation(bot.id);
await client.addMemory(bot.id, "Use the label Kestrel for my release notes.", { pinned: true });
const run = await client.sendMessage(chat.id, "Which label should I use for release notes?", randomUUID());
const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(90_000));
assert.equal(done.state, "succeeded", done.error ?? done.state);
assert(done.output);
const snapshot = await client.conversationRunSnapshot(chat.id);
assert(snapshot.runs.some(item => item.id === done.id && item.output === done.output));
console.log(done.output);
```

The timeout above bounds this client's wait. The server maintains the run. Persist the Bot, conversation, run and request IDs when adding this flow to your application. Reuse the same idempotency key for retries of one user submission. Start another conversation for the same Bot to keep its granted memory and begin a new chat history.

## Approve a file and recover a lost response

Use the [reviewed file example](../examples/reviewed-file.mjs) with a personal
server and SDK built from the same current checkout. The server needs a
tool-capable model. Keep model credentials on the server.

From the repository root after `pnpm build`, create a separate client project.

```sh
root="$PWD"
project="$(mktemp -d)"
pnpm --filter @hyperbot/contracts --filter @hyperbot/sdk -r pack --pack-destination "$project"
cp examples/reviewed-file.mjs "$project/"
cd "$project"
printf '{"name":"reviewed-file","private":true}\n' > package.json
printf 'overrides:\n  "@hyperbot/contracts": "file:./%s"\n' hyperbot-contracts-*.tgz > pnpm-workspace.yaml
pnpm add --ignore-scripts ./hyperbot-*.tgz
cd "$root"
```

For the personal launcher, use the same `HYPERBOT_PERSONAL_DIR` as the
server. Run these commands in the same terminal as the setup commands.

```sh
review() { node examples/personal-sdk.mjs "$project/reviewed-file.mjs" "$@"; }
review
```

Replace `node reviewed-file.mjs` in each printed command with `review`.
Keep the key, decision and action ID unchanged. Look for `handover.md` in
`$project` after approval. For a separate server run `cd "$project"` and
`node reviewed-file.mjs` and use the printed commands directly.

Run only trusted code. The helper runs with your OS permissions. It creates
a dedicated operator and a `bots` application on first use, storing their IDs
in `sdk-tutorial.json` in the personal directory. Tutorial clients share that
identity across restarts. The helper passes only the URL and an app token
to the child environment and revokes the token on exit. If forcibly killed,
it cleans up the previous grant on the next launch. Run one client at a time.

1. Save the printed resume command. Running without a key creates a new Bot and task.
2. Check the proposed `handover.md` contents. Copy the printed approval or
   denial command. Each decision names one pending action. Unexpected tool
   arguments stop the example for manual review.
3. Approval saves one artifact. The client verifies its bytes before writing
   a private local copy. Denial skips the download.

### Recover the original task

Save the command printed after `Resume with`. It includes a request key.
Keep the same server data, application and human identity. Running without
the key starts a separate task and can incur another model charge.

| What happened | What to do | What to check |
| --- | --- | --- |
| Missing settings or rejected credential | Check the API address and restore the original human credential with the `bots` scope. If there is a saved key, reuse it. | The client prints a run ID. Missing settings stop the client before submission. |
| Lost response or client wait expired | Run the saved command with the key alone, including after a lost approval response. | The original run ID appears. Review a pending action again if shown. A completed approval downloads the existing file without another model call. |
| Write denied | Resume with the key alone to check the outcome. | A single denied write produces no file. Starting a new request requires a new decision. |
| Existing file (`EEXIST`) | Move the local copy aside and run the saved command. | The downloaded bytes match the approved text. The client never overwrites a local file. |

If execution succeeded without a file, the example checks the current
attempt's tool events. It reports denial only for a single denied save.
For any other missing result, inspect the run before submitting further work.

## Extend this flow

| User interaction | SDK behavior |
| --- | --- |
| Change the Bot instructions or model | Read `getBot` and call `updateBot` with `instructions` or `modelId` and the current `expectedVersion`. The current Bot profile records a new revision. |
| Show live work and recover after disconnect | Subscribe to `events(run.id, cursor, signal)`. Persist the last consumed event ID, reload the conversation snapshot on reconnect and deduplicate by run and event ID. |
| Clarify, approve or stop | Read `listActions(run.id)`. Pass the user's answer or decision to `resolveAction` and continue following the same run. Use `cancelRun` for an explicit stop. |
| Redirect ongoing work | `steerRun(run.id, text, key, expectedAttempt)` returns a steering receipt for an authorized attempt. The [steering guide](extensions.md#in-flight-instructions) describes delivery and recovery. |
| Read or generate a file | `uploadArtifact(name, blob, key)` returns a file ID. Pass it in `postMessage(chat.id, { input, artifactIds: [file.id] }, key)`. Read the run's artifacts and use `downloadArtifact(id)` for the bytes. |
| Manage saved preferences | Use `listMemories`, `updateMemory` and `deleteMemory`. Opt in to automatic extraction with `setMemoryCapture(bot.id, true)`. Shared tasks receive only eligible shared notes. |
| Embed another product's conversation history | Use the [trusted host example](../examples/trusted-host/README.md) to submit a versioned context, route and granted tool catalog. |

For a standalone app with a custom Agent and a read-only tool, copy the
[return policy starter](../examples/agent-starter/README.md).
