# Bot computers

A bot gets a stable computer identity. The Docker backend gives each bot a separate volume and network. Chromium sessions, sign-ins, and downloads persist on its volume across sleep and wake. The API exposes the same resource to authorized applications.

## Run the desktop backend

On a Linux host, provision Docker with resource control and build the pinned desktop image.

```sh
docker build -t hyperbot-desktop:local apps/computer-image
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local pnpm start
```

Start the worker and export the API's credentials as described in [Getting started](getting-started.md#separate-api-and-worker). The default capacity is two active computers and ten minutes of idle time. Set `HYPERBOT_DESKTOP_LIMIT` and `HYPERBOT_DESKTOP_IDLE_MS` to tune these. `HYPERBOT_DOCKER_COMMAND` can select a different Docker client path.

### Dedicated desktop host

Run the desktop service separately to restrict Docker access to that process. Set the same absolute `HYPERBOT_DESKTOP_SOCKET` path and `HYPERBOT_DESKTOP_TOKEN` on both the API and desktop service. Put the socket in a private, operator-owned directory. Use a desktop credential distinct from the API and worker secrets. Match capacity settings on both processes.

```sh
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local pnpm desktop
```

Start the API in another terminal with the shared socket settings. If the host reconnects, the server rediscovers running containers and invalidates old takeover leases. It rechecks the backend revision before resuming pending desktop work. Back up and sleep computers before upgrading the image. Their identities and profiles reside in SQLite and the named volumes.

Docker hosts support two private maintenance operations. Recreate removes the container and preserves the home volume. The next wake starts the image resolved by the running desktop service. Erase removes the container, network and home volume, including files and browser sessions. Back up files first. Older hosts advertise neither operation.

Owners can call `updateComputer(botId, { defer: true })` during active work. The next wake after sleep recreates the container. Immediate updates and erasure require an idle desktop. Review the [maintenance API](api.md#desktop-maintenance) before erasing data.

Open the Bot computer and expand **Manage desktop**. Choose **Update now** or **Update after sleep** to retain the home volume. When the Bot has shell access, **Ask Bot what could be removed** prepares an inspection message in a private Chat. Review it before sending. **Erase desktop** permanently removes the home volume after confirmation.

## Tools

An owner enables desktop tools per bot with `setBotTool`. Use a model endpoint that supports tools. Set `HYPERBOT_MODEL_ACCEPTS_IMAGES=0` to use text-based observations on a text-only model.

| Tools | Purpose |
| --- | --- |
| `computer_view`, `computer_input` | Observe a screenshot and send mouse or keyboard input |
| `computer_read_window` | Read the current window or an identified application through accessibility |
| `computer_browser_read`, `computer_browser_input` | List tabs, inspect pages, open a URL, click by accessible name, or fill a labeled field |
| `computer_export_file`, `computer_stage_artifact` | Export from Downloads or Exports, or stage an authorized task file, after approval |
| `computer_request_takeover` | Pause for a human to take over the same computer |

Browser mutations require the tab ID and observed URL. Reinspect after navigation. Files transferred through the desktop have an 8 MiB limit. Staged files are read-only copies. Exported artifacts stay private until shared or published.

### Optional Jiuwen Computer Use MCP

The [source profile](../examples/jiuwen-cua.profile.json) loads the [Jiuwen extension](../examples/jiuwen-cua-plugin.mjs). Rebuild the desktop image and the workspace before enabling the tools. For a dedicated host, upgrade its image and service too.

```sh
pnpm build
docker build -t hyperbot-desktop:jiuwen apps/computer-image
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:jiuwen HYPERBOT_PROFILE=examples/jiuwen-cua.profile.json pnpm start
```

Grant access only to trusted Bots. **`computer_use` runs Python inside the Bot's desktop** and can access its files and signed-in applications. The desktop starts the [official MCP server](https://github.com/openJiuwen-ai/computer-use) over stdio on first use. It needs no model API key. To use Jiuwen alone for agent input, leave `computer_input` and `computer_browser_input` disabled.

```js
for (const name of ["computer_use", "computer_use_reset", "computer_request_takeover"]) {
  await client.setBotTool(bot.id, name, true);
}
```

Follow the [upstream MCP guide](https://github.com/openJiuwen-ai/computer-use/blob/550e7d6801d1665bea81f0236ca18282d5f3169d/docs/mcp.md). Pass synchronous Python in `code` and optionally a short `title`. Start with `print(computer.list_apps())`. Select the target with `app = computer.app(id)`, then call `app.read(view="both")` to see the accessibility tree and screenshot together. Prefer clearly identified controls such as `app.element("Save draft").click()`. If the tree lacks a usable control, use the app image and its own coordinate mapping.

Jiuwen defaults to both views for `computer.read()` and the accessibility tree for `app.read()`. The first observation includes full text. Subsequent reads normally show changes. Inspect automatic observations and action receipts before requesting another read. Ask for `full=True` only when needed. Verify field values before submitting a form.

Variables and UI handles persist across calls within one run attempt on the same live desktop. Call `computer_use_reset` with `{}` to discard them. [Human takeover](#human-takeover) resets the MCP session before granting control. After handback, read the current UI again. A reset does not undo actions or clear the desktop volume.

The extension reads a [snapshot of the official tool catalog](../examples/jiuwen-cua.tools.json) so the host can advertise tools before waking a desktop. It passes the upstream descriptions and input schemas to the model unchanged. To refresh after changing `JIUWEN_COMPUTER_USE_REV`, build the new image, run the command below and review the diff before upgrading. The live desktop test compares this file with the server's `tools/list` response.

```sh
docker run --rm --entrypoint /usr/local/bin/hyperbot-desktop-mcp hyperbot-desktop:jiuwen catalog > examples/jiuwen-cua.tools.json
```

### Optional Computer Shell

Add the bundled [computer shell extension](../examples/computer-shell-plugin.mjs) to your profile’s `extensions` and enable the `computer_shell` tool for the Bot with `setBotTool(bot.id, "computer_shell", true)`. Extension paths are relative to the profile file. Use a Docker or dedicated desktop host with shell support. For an embedded application, register `computerShellPlugin()` from `@hyperbot/computer-shell`.

Agent Core exposes the shell through `tool_search`. Once discovered, the shell stays visible across host-tool pauses in that run. Each command starts in the same per-task directory on the Bot’s desktop volume. Use `computer_export_file` to deliver a file to the conversation. The default offline Sandbox handles independent calculations and remains available alongside the shell.

## Human takeover

In Chat or Task Workbench, click the desktop after taking control to send
keystrokes, including Escape and Tab, to the computer. Double-tap Option
or Alt to focus **Return computer** without releasing the lease. Escape
then closes the viewer. Escape also closes the viewer while watching or
editing the paste and URL fields.

1. Watch for an `action.required` event with a takeover action. Request control with `takeOverComputer(botId, { actionId, expectedAttempt })`. For a task without a takeover action, use `{ runId, expectedAttempt }`. Use the displayed run's attempt.
2. Show the frame with `computerFrame`. A delegated operator supplies the run ID and current lease token. The corresponding HTTP frame request uses `X-Hyperbot-Computer-Lease`.
3. Send input with `sendComputerInput(botId, lease.token, input)`. The five-minute input lease is exclusive and scoped to the operator, credential, computer, and task attempt. The reference apps stop accepting input when they lose the connection or current frame.
4. Call `returnComputer(botId, lease.token)`. The API clears the clipboard, resumes the same task, and acknowledges a repeat of a completed handback for a short period. A returned or superseded token cannot send input.

Owners can preview, wake, or sleep their own desktops with `botComputer`, `computerFrame`, `wakeComputer`, and `sleepComputer`. Takeover blocks agent input on this desktop. If capacity is full or the desktop is occupied, pending tool calls enter `waiting_computer` and free their execution slot until they can continue. An operation already sent to the desktop with an unknown outcome may require operator verification.

After a long absence, call `wakeComputer` and request a fresh takeover before sending input. Check the active site and account again. A saved browser profile cannot extend a provider session. The [two-desktop Linux test](../tests/live/desktops.test.mjs) advances the manager clock by three days with one lease outstanding. Both containers stop. After wake, the test checks the original computer IDs, rejects the expired token and verifies each profile's private file and login cookie on a local site. The browser and cookie clocks use real time.

## Additional desktop CA

A direct Docker backend can use an absolute, operator-private trust directory visible to the same Docker daemon. Each desktop accepts one current, self-signed PEM CA. Keep its private key outside Hyperbot. The backend mounts only the public certificate read-only. The managed browser uses a session NSS store and curl uses a temporary combined bundle. Removing the root replaces the container at the next start and preserves the home volume. Erasing a desktop also removes its stored root.

## Optional desktop HTTPS proxy

On direct Docker hosts set `HYPERBOT_DESKTOP_PROXY` to an operator-controlled HTTP proxy origin without credentials and `HYPERBOT_DESKTOP_PROXY_HOSTS` to comma-separated exact DNS names. Restart the host and sleep and wake existing desktops. Unset the endpoint and repeat to disable. The managed browser and curl route HTTPS through a loopback adapter. It refuses non-listed names, non-443 targets and any non-public DNS answers. It does not silently retry blocked HTTPS directly.

`client.botComputer(botId)` reports `routedConnections` for a live session when telemetry is available. The count resets on sleep and counts accepted CONNECT tunnels, which can include several page requests. The upstream must restrict destinations and check its own DNS answers. Keep network egress controls in place. Software running inside the desktop can ignore client proxy settings or tamper with session telemetry. This feature does not provide a firewall or an audit log.

## Approve a login

For a trusted direct Docker desktop, install the optional `vaultPlugin`, configure its encryption key on the host and enable `computer_browser_fill_secret` on the private Bot. Save a login bound to that Bot, this capability and the exact HTTPS origin. Give the Bot the entry ID only. A username is optional. Ask the Bot to inspect the tab and request the field by its exact label. The normal browser input tool continues to reject password fields.

The direct human owner must approve each field. Review the vault label, HTTPS origin and field kind. A denial, changed grant, navigation or unexpected field type prevents filling. Rotation requires a new approval. Group, application, specialist and automation runs cannot fill credentials. The bridge does not submit the form.

Only use a trusted desktop image, trusted software and trusted sites. The browser and the approved website receive the field value. Scripts at that origin can read it. Usernames can be visible on screen. Browser receipts redact session values, but a malicious page or desktop program could reveal them visually or send them elsewhere. Keep a separate desktop for untrusted work. Use human takeover for other backends.

### Manage website logins in Chat

Website logins require the direct human owner. Standard application credentials, including the generated `pnpm full` account, cannot manage, approve or use them. For the deployment owner on a trusted single-user machine, run a separate loopback Chat process against the vault-enabled local API. The Chat server will have deployment administrator privileges. Never share this instance, forward its port or use this configuration for multi-user Chat.

In a private shell with the owner's `HYPERBOT_API_TOKEN` available, build Chat first. Supply a separate random 32-byte browser access key as `HYPERBOT_OWNER_CHAT_ACCESS_KEY` through the local secret manager. Keep both the API token and the vault key out of the browser. The vault key stays with the API.

```sh
unset HYPERBOT_CHAT_ACCOUNTS_FILE HYPERBOT_CHAT_ORIGIN HYPERBOT_CHAT_LOCAL_KEY_PATH HYPERBOT_VAULT_KEY
export HYPERBOT_API_URL=http://127.0.0.1:8701 HYPERBOT_CHAT_PORT=8712
export HYPERBOT_CHAT_CREDENTIAL="${HYPERBOT_API_TOKEN:?Owner credential required}"
unset HYPERBOT_API_TOKEN
HYPERBOT_CHAT_ACCESS_KEY="${HYPERBOT_OWNER_CHAT_ACCESS_KEY:?Dedicated key required}" node apps/chat/dist/main.js
```

Open `http://127.0.0.1:8712` and sign in with the dedicated browser access key. In **Chat settings**, open **Website logins**. Use an exact HTTPS origin such as `https://example.org`. Pick the Bot that may request this login and enter the value once. The list shows the label, website, reference ID and assigned Bot. Share only the reference ID with the Bot.

Use **Replace password** to rotate a value, **Assign Bot** to transfer access or **Delete login** to revoke it. Review each fill request against the expected website and field before choosing **Allow once**. Choosing **Deny** leaves the field untouched.
