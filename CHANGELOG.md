# Hyperbot changelog

## [v0.0.5](docs/releases/v0.0.5.md)

- Local harness Bots and built-in Bots can take turns in the same room and invite one another by name.
- Chat can search message history, reopen earlier files and display Codex images alongside their captions.
- Group owners can rename rooms and manage memory capture. Private chats can queue follow-ups or steer active work.
- The benchmark dashboard includes execution and repository editing results alongside GAIA.
- SQLite upgrades from schema 92 to 99. Back up the database and storage before upgrading.

## [v0.0.4](docs/releases/v0.0.4.md)

- Chat can delete Bots and disband group chats, and can re-approve an expired write-tool approval.
- GitHub connects through the GitHub CLI device sign-in or scoped native GitHub reads.
- Native agent CLIs can run as Bots with Hyperbot-owned sessions and scoped memory.
- Personal and group memory providers are selectable, and Bot memory can be paused without deleting notes.

## [v0.0.3](docs/releases/v0.0.3.md)

- The SDK reports usage by model and measured cache reads. Private specialists can select a model by role.
- Conversations can carry explicit constraints across compaction and delegation.
- Hosts can opt in to bounded programs that call granted read tools.
- Clients can resume interrupted streams and retry saved deliveries without rerunning the Bot.
- The keyless SDK walkthrough verifies an approved download. SQLite upgrades add memory expiry and webhook conditions.

## [v0.0.2](docs/releases/v0.0.2.md)

Added private specialists, indexed Bot memory and on-demand Skill discovery.
SQLite versions 70 and 71 upgrade existing v0.0.1 installations.

## [v0.0.1](docs/releases/v0.0.1.md)

Packaged the TypeScript server, SDK and Python Worker for headless applications.

## Release checklist

Add a section for every tag with the release guide and exact commit. Link
the completed [browser and desktop checks](docs/browser-acceptance.md).
Record the number passed, failed, skipped and blocked by provider or backend.
Check each required case in the [acceptance matrix](tests/support/release-acceptance.json).

Link the [GAIA report](docs/benchmarks/gaia-2023/README.md) for the tested
commit. Include model, profile, tools, concurrency, timeouts, scorer revision,
first-pass correct out of 165, retries, infrastructure failures and weighted
tokens per accepted task. Compare like-for-like conditions to the prior release
and explain changes. Explicitly mark missing measurements as unavailable.

For a release with its own live integration run, check the warmed private
history comparison in the candidate evidence. Record both layouts and the
exact attempt. Keep this 12-call probe separate from GAIA cache usage.
