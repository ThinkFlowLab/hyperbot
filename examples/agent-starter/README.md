# Customize a return policy Agent

Copy this directory outside the repository. Use Node.js 24 and the pnpm
version in the root package manifest. Build from the same revision as your
[headless server](../../docs/operations.md#installed-headless-server).
From the repository root, set `STARTER` to the absolute path of the copy.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @hyperbot/contracts --filter @hyperbot/sdk --filter @hyperbot/runtime --filter @hyperbot/core -r pack --pack-destination "$STARTER"
cd "$STARTER"
printf '%s\n' '{"name":"returns-app","private":true}' > package.json
cat > pnpm-workspace.yaml <<'YAML'
overrides:
  "@hyperbot/contracts": "file:./hyperbot-contracts-0.0.6-nightly.20270102.tgz"
  "@hyperbot/runtime": "file:./hyperbot-runtime-0.0.6-nightly.20270102.tgz"
YAML
pnpm add --offline --ignore-scripts ./hyperbot-*.tgz
```

Use an empty project for this setup. Match the two filenames to your
archives. Start the server with `HYPERBOT_PROFILE="$STARTER/profile.json"`.
Keep the profile and its trusted JavaScript modules on the server.

Set `HYPERBOT_API_URL` and `HYPERBOT_APP_TOKEN` in the application process.
Use an [application credential](../../docs/getting-started.md#browser-applications)
with the `bots` scope. Run `node app.mjs`. Expect an answer that includes
`30 calendar days`. Each invocation creates a Bot and a task. Save the Bot ID
in a persistent application and reuse the submission key when retrying.

| Edit | Effect |
| --- | --- |
| [app.mjs](app.mjs) | Grant the tool, submit the question and check its execution receipt. Only the SDK runs in this process. |
| [tool.mjs](tool.mjs) | Replace the sample constant with an authorized read. Respect the cancellation signal. |
| [agent.mjs](agent.mjs) | Guide Agent Core before a model call and deny file creation for matching runs. The policy applies to application runs offered the lookup outside groups, automation and host executions. |

The receipt shows that the tool finished. Verify the answer separately.
The packaged headless test uses a local model fixture to compare the tool
result with the answer and checks that an unrelated Bot receives neither
the lookup nor its guidance.
