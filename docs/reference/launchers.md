# Launchers, addresses and credentials

Use this page with the current source tree. Start from the [source setup](../quickstart.md#prepare-the-source-tree) for interactive use. The two fixture commands include their own setup. Run commands from the repository root.

## Choose a launcher

| Command | What starts | Where to connect | What remains after exit |
| --- | --- | --- | --- |
| `pnpm try:minimal` | Minimal deployment, Worker and scripted model | The check runs its own client. | Workspace packages and build output |
| `pnpm try:sdk` | Temporary API, Worker, scripted model and approval client | Answer the terminal prompt. | Packages, builds and `handover.md` if approved |
| `pnpm bot:serve` | Personal API and Worker | Run `pnpm bot "Hello"` in another terminal. | `data/personal/hyperbot.sqlite` and associated data |
| `pnpm full` | API, Worker and Chat with the [full local profile](../../examples/full-local.profile.json) | Open the printed **Chat UI** URL, normally `http://127.0.0.1:8710`. | `data/full-local/` including the database and generated Chat credentials |
| `pnpm start` | API only | Default API `http://127.0.0.1:8701`. [Start the Worker separately](../getting-started.md#separate-api-and-worker). | Default database `data/hyperbot.sqlite` plus artifacts |
| `pnpm chat` or `pnpm task` | One browser application connected to an existing API | Default Chat port `8710` or Workbench port `8720` | Browser sessions expire on restart. The API owns the records. |

For an installed server, see [headless startup](../operations.md#installed-headless-server). For an in-process host, see [embedding](../architecture.md#embed-the-standard-runtime).

### Why did my Bot disappear?

Check these three values before creating another Bot.

1. **Data directory.** The personal launcher honors `HYPERBOT_PERSONAL_DIR`. The full launcher checks `HYPERBOT_FULL_DIR`, then `HYPERBOT_PERSONAL_DIR`, then its own default. They choose the database inside that directory. Keep separate instances in separate directories.
2. **Server address.** Both local launchers normally choose a free API port. Read the current startup line after each restart. An explicit `HYPERBOT_API_URL` makes `pnpm bot` bypass the personal session file.
3. **Identity.** The default local Chat operator, launcher Bot owner and [personal SDK tutorial user](../sdk-first-app.md#approve-a-file-and-recover-a-lost-response) have different identities. A common API URL alone does not give them the same private history. Check `currentUser()` and `listBots()` with the original application credential.

## Which credential goes where

| Value | Consumer | How to recognize a mix-up |
| --- | --- | --- |
| `HYPERBOT_CHAT_ACCESS_KEY` or `HYPERBOT_TASK_ACCESS_KEY` | Corresponding browser sign-in form | The form rejects the key. Check which app you opened and which account it selects. |
| `HYPERBOT_CHAT_CREDENTIAL` or `HYPERBOT_TASK_CREDENTIAL` | Reference app server | Sign-in cannot establish the expected user or a feature lacks scope. Check the app registration and user. |
| `HYPERBOT_APP_TOKEN` | Trusted SDK examples | This is the example variable for an issued application credential. Call `currentUser()` to confirm the user. |
| `HYPERBOT_API_TOKEN` | Deployment administration | An app calling `/v1/health` gets `403 owner_required`. Use the public probes below for readiness. |
| `HYPERBOT_WORKER_TOKEN` | API and Worker | Both processes need the same Worker secret, distinct from the administrator credential. |
| `DEEPSEEK_API_KEY` or `HYPERBOT_MODEL_KEY` | Model configuration | Check the [selected model and endpoint](../getting-started.md#model-providers) if a run records `model_http_401`. |

The local launchers read `.env`. For separate processes, [export their settings](../getting-started.md#separate-api-and-worker) before startup. Keep `.env`, `session.json` and `chat-access.json` private. The default full launcher prints the browser key when it creates it. On subsequent starts, use the saved **accessKey** in the local `chat-access.json`. The **credential** field stays on the app server.

## Check the running API

Use the API address from **Hyperbot personal Bot ready at** or **Hyperbot full local ready at**. The example below uses the standalone API default. Preserve any reverse proxy base path.

```sh
api=http://127.0.0.1:8701
curl -i "$api/health/live"
curl -i "$api/health/ready"
```

| Observation | Interpretation and next step |
| --- | --- |
| Connection refused or an HTML page | Check that the process is running and the URL points to the API. Chat and the Worker listen separately. |
| Live `200 {"status":"ok"}`, ready `503 {"status":"not_ready"}` | The API responds. Check startup or shutdown, database access, the Worker connection and the model catalog. |
| Ready `200 {"status":"ready"}` | The host can read the queue and has a usable Worker and default model catalog. Send a short message to check actual model generation. |
| Ready, but a tool is missing | Read `capabilities()` for the deployment and `listBotTools(botId)` for this Bot. Check its account, grants, profile and the conversation scope. |

These probes work without a token. Deployment owners can inspect `GET /v1/health` for queue counts and `GET /v1/diagnostics` where available. Application clients can call [`currentUser()` and `capabilities()`](../sdk-guide.md#authenticate-and-inspect-the-deployment). If you already have a run ID, [inspect that run](../how-to/recover-a-run.md) before sending more work.
