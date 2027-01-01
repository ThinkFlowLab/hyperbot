# Isolated task calculations and file delivery

When local tools are enabled and the installed Docker image `hyperbot-sandbox:python3.12` is available, the platform enables the calculation tools by default. The [Python sandbox extension](../examples/python-sandbox-plugin.mjs) also supports explicit per-Bot grants.

- Use `sandbox_python` for calculations over explicitly attached files. Results include bounded stdout, stderr, an exit code, and the staged filenames.
- Use `sandbox_bash` for command-line processing over the same scoped inputs. The default image includes curl. For example, `curl --silent --show-error "file://$PWD/inputs/1-values.csv"` reads a staged file. Use `set -o pipefail` when a pipeline must report a curl error. When offline, use a web tool or an authorized Bot computer shell for public URLs.
- For a requested download, enable `sandbox_python_file` and set `delivery` to `conversation`. The user can approve delivery in the original run. For text, Markdown or HTML, `save_text_artifact` can also request delivery.
- A successful calculation with `intermediate_filename` or a file call with omitted or `task` delivery creates a private task artifact. Its receipt includes `"delivery":"task"`. The Bot can reuse its ID within the task. Users cannot download it from the conversation.

## Work in a subdirectory

In Docker Python, use `os.environ["HB_INPUT_1"]` for the first staged
file. Paths are absolute and follow the effective `artifact_ids` order.
For example, `Path(os.environ["HB_INPUT_1"]).read_bytes()` still reads
that file after a directory change. The launcher rebuilds the variables
from authorized inputs for each call, including a resumed task. A call
with no staged files has no numbered input variables. Custom runners can
advertise this behavior with `pythonPathVariables: true`.

After recovering from a script error, check the inputs and selected rows,
sheets or archive members before relying on the calculation. A successful
setup command alone cannot establish the result.

In the default Docker Bash sandbox, use `"$TMPDIR"` for large working
files. It points at the 512 MiB workspace. The separate `/tmp` mount is
limited to 16 MiB. The absolute paths `"$HB_INPUT_1"`, `"$HB_INPUT_2"`
and so on follow the order of the current call's `artifact_ids`. Quote
the paths to handle spaces. For example, with `intermediate_filename`
set to `summary.txt`, this script still finds its input after changing
directories.

```bash
set -eu
mkdir "$TMPDIR/analysis"
cd "$TMPDIR/analysis"
wc -l < "$HB_INPUT_1" > "$HB_OUTPUT_DIR/summary.txt"
```

## Keep a project between Bash calls

The built-in platform keeps one Docker Bash workspace per task attempt.
The runner starts a fresh shell in the same private working tree on
each call. Local packages, source edits and files under `$HOME` remain available.
Shell variables, the current directory and background processes do not carry
over. Pass `artifact_ids` when selecting files. Omit the list and `workspace_zip`
on later calls to reuse that selection. An explicit empty list starts a
workspace without the previous inputs. The host checks authorization and
restores inputs from the original bytes on every call, including calls
with no file list. The output directory starts empty each time.

For example, run the following in a trusted Node project to prepare its
dependencies once. The runner sets `HB_WORKSPACE` to `created` or `resumed`
before the command starts. Check the actual installation when recovering
from a failed command.

```bash
set -eu
if [ "$HB_WORKSPACE" = created ] || [ ! -f .installed ]; then
  npm ci --ignore-scripts
  touch .installed
fi
node --test
```

Use `workspace: "fresh"` for an independent one-shot check. It leaves
any retained tree untouched.
When composing plugins directly, enable `sandboxToolsPlugin({ taskBash: true })`
for the platform default. Without it, explicitly set `workspace: "task"`
on each call or select `workspace_zip` to keep a project.

## Reuse a Python workspace

The built-in Docker profile lets `sandbox_python` and `sandbox_python_file`
keep scratch files in the same private working directory during one task
attempt. Each call runs a new isolated Python interpreter. Save intermediate
work outside `inputs/` and `output/`, which the runner recreates on each
call. For example, write a cleaned table to `clean.csv` and read it in the
next Python call. Write the final report to `output/report.csv` on the call
that requests that file. Conversation delivery still requires approval.

Omit `artifact_ids` to reuse the current Python selection after another
authorization check. Set `workspace` to `fresh` for a single independent
calculation. The Python and Bash workspaces have separate files, input
selections and resource limits. Use a private intermediate artifact to
transfer data between them or preserve it across a long pause. For direct
plugin composition, enable `sandboxToolsPlugin({ taskPython: true })` for
the same default, or select `workspace: "task"` explicitly on each call.
Custom images and runners without Python workspace support retain their
existing behavior.

## Workspace lifetime

Each runner keeps up to four task workspaces. Calls for one workspace run
in sequence. Changing the ordered inputs, ZIP index, effective image or
run attempt starts a new workspace. The runner reclaims inactive tasks,
discards workspaces after five idle minutes, and removes them on shutdown,
timeout, cancellation or detection of a leftover process. A container also
expires after one hour. Workspaces are temporary and do not survive worker
restarts. The receipt reports `created`, `resumed` or `discarded`. To deliver a
file, use the normal artifact and approval flow.

## Inspect a ZIP in Bash

With the default Docker image, set `workspace_zip` to the 1-based position
of an archive in `artifact_ids`. For example, pass `1` for the first input.
For a new task workspace with exactly one authorized attachment ending in
`.zip`, `workspace_zip=1` can select that file when `artifact_ids` is omitted.
An explicit empty list, a fresh workspace or multiple attachments require
an explicit selection to open an archive.
The sandbox expands that ZIP into a private directory and records a local
Git commit before running the script there. The archive's directory
structure is preserved. These commands can share one call.

```bash
git ls-files | head -40
git grep -n -F 'display_name' -- '*.py' '*.md'
git status --short
```

Use `"$HB_INPUT_2"` for a second input and `"$HB_OUTPUT_DIR"` for results
when working inside the checkout. To keep an edit to tracked files, set
`intermediate_filename` to `edit.patch` and run
`git diff HEAD > "$HB_OUTPUT_DIR/edit.patch"` after testing it. Stage any
new files first. To recover in a fresh workspace, supply the original
archive and the saved patch, set `workspace_zip` to `1` again and run
`git apply "$HB_INPUT_2"` to resume work.

Setup shares the Bash deadline. Stored and deflated ZIPs can contain up to
20,000 entries, 64 path components and 128 MiB of expanded data. The usual
16 MiB combined input limit still applies. The sandbox rejects encrypted
entries, special files, links, unsafe paths and existing Git metadata.
On setup failure the script does not run. Omit `workspace_zip` to work
directly with the staged files.

## Reuse a verified change

For a Bash or Python calculation, set `intermediate_filename` to `fix.patch`
and write the file to `output/fix.patch`. Exit successfully after checking
the change. The receipt includes an artifact ID. To test it again, pass the
original archive and the patch ID in `artifact_ids`, extract the archive
and run `git apply --check "$HB_INPUT_2"` from the source root.

To deliver the checked file, call `save_text_artifact` with `name`, `format`
and `source_artifact_id`. Omit `text`. The host accepts a private intermediate
from a completed tool call in the current run attempt. It checks the stored
bytes and decodes UTF-8 before presenting the full text for approval. The
approved copy preserves the original line endings and byte order mark.
Empty files, NUL bytes, invalid UTF-8 and text longer than 24,000 characters
are rejected. Inline `text` remains available for writing a file directly.

Docker returns up to 16,000 bytes of standard output and 6,000 bytes of
standard error. For longer logs the receipt shows the beginning, the number
of omitted bytes and the end. Narrow the command to the relevant lines to
inspect the missing section.

## Docker sandbox networking

Docker tasks use `bridge` networking by default for downloads and API requests.
This applies to all Bots using the built-in Docker runner or the example
Python extension. Only the server can select `bridge` or `none`. Tool calls
cannot change the mode.

To keep tasks offline, set `HYPERBOT_SANDBOX_NETWORK=none` on the API server
or in the local launcher's `.env`. Embedded hosts can use
`dockerPythonSandboxPlugin({ network: "none" })`.

Existing settings still apply after an upgrade. If your configuration sets
`none`, remove that setting or change it to `HYPERBOT_SANDBOX_NETWORK=bridge`
to enable networking. Restart the server and start a fresh task after changing
the configuration. To verify HTTPS, run
`curl -fsS --max-time 8 https://example.com/` in `sandbox_bash`.

Bridge networking can reach internal services and send staged files off the
host. Enforce destination restrictions outside the container. Docker client
HTTP(S) proxy and no-proxy settings are visible to networked scripts, so use
a proxy without embedded secrets. The runner does not forward server API
keys.

### Development tools

Rebuild the default image after upgrading. Its Bash runner includes Git,
Node.js 24, npm, npx and pnpm. Use a task workspace to clone, install and check a project across calls.
Use `npm install --ignore-scripts` for untrusted projects. The work directory
remains mounted with `noexec`. Invoke JavaScript through `node` and expect
native add-ons and executable downloads to be restricted.

Default-image Bash tasks have a 512 MiB workspace, 1 GiB memory limit,
64-process limit and 90 seconds of script time. Python calculations retain
the 32 MiB workspace and 14-second script timeout.

Set `HYPERBOT_SANDBOX_PACKAGE_MIRROR=cn` on the server for npm and pnpm
defaults from npmmirror and PyPI wheels from Tsinghua TUNA. The default
uses the upstream registries. The setting does not change apt sources,
grant network access, or restrict where networked scripts can connect.

### Python without Docker

With the bundled local tools enabled, `local_bash` can run
`python3 -I -c 'print(6 * 7)'` if the system interpreter is available.
On Linux, the private shell uses bubblewrap. Each command starts a new
process. Private chats reuse files across calls and follow-up messages on
the same host by default. The available modules depend on the host. This tool has no
`artifact_ids` or `packages` parameter. Use `export_local_file` to request
delivery of a generated binary. If the OS cannot provide the required
isolation, the command fails without running outside the sandbox.

The separate host tool `local_bash` stays offline. It uses `/usr/bin:/bin` plus the optional dedicated Python commands and points `HOME` at the private workspace. On Linux, each private `workspace-write` command gets an isolated 256 MiB `/tmp` mount as `TMPDIR`. Temporary files disappear when the command exits. Keep reusable files in the workspace. In read-only mode and on macOS, `TMPDIR` points to the workspace. It does not inherit the host user’s configuration, credentials or environment tokens. Use a granted connector for remote actions. It accepts only `read-only` and `workspace-write`. The plugin rejects `danger-full-access` before execution, even if a caller bypasses the tool schema. The low-level `runLocalBash` helper accepts that mode only outside private workspaces. Never pass model input directly to this helper.

### Continue a private project

By default, a private conversation keeps its managed local scratch directory
across messages. Leave both workspace variables unset to use this behavior.
Set `HYPERBOT_LOCAL_WORKSPACE_SCOPE=run` on the API host to start each run in
a fresh directory. Start the server with the bundled local tools enabled. In a private chat, ask the Bot to create and test a
small project. In a follow-up, ask it to change one function and rerun the tests.

The host keys each directory by application, user, Bot and conversation. Group
messages, automations and externally hosted runs still get per-run scratch.
Starting another conversation gives you a clean directory. The private
directory includes local Git configuration and dependencies. Treat previous
files as untrusted. Scratch lives on one host and is removed on normal plugin
shutdown. Export work you want to keep before restarting the host.
Setting `HYPERBOT_LOCAL_WORKSPACE` overrides managed scratch with one shared
directory. Existing fixed directories keep their behavior. The host rejects a
fixed directory combined with an explicit `HYPERBOT_LOCAL_WORKSPACE_SCOPE=conversation` setting.

- The first completed local command in a run reports a sample of available and
  missing system commands in `environment`. The plugin checks the isolated
  system path once and caches the result until shutdown. This inventory does
  not include project-specific environments. The `workspace` result indicates
  whether scratch was created, resumed or explicitly configured.
- Private chats with managed scratch include `local_apply_patch` in both
  modes. This tool is omitted for manually configured shared roots. Supply
  a unified Git diff with `a/` and `b/` paths or a
  `*** Begin Patch` block ending with `*** End Patch`. For blocks, use one
  Add, Update or Delete File operation per relative path. The DSH matcher
  handles up to 24 text files with at most 160 KB of source per file and
  1 MB of generated diff. Use Git diffs for renames. Both formats accept
  up to 32,000 characters in `patch` and require Git. The tool sends the
  diff on stdin to Git in the same scratch directory as `local_bash`.
  Optionally include a `verify` Bash command (up to 12,000 characters) to run
  tests after Git applies the patch. The command runs in a separate offline
  shell with the same workspace write access. When `patchApplied` is true,
  the exit code and output describe the check. A failed check leaves the
  edits in place. If the patch fails, verification is skipped. Export still
  requires approval.
- Managed conversation shells and patch verification commands enable Bash
  `pipefail`. A failing test piped to `tail` still reports a nonzero exit
  code. Use `set +o pipefail` when you intentionally want only the last
  command's status, for example when a reader stops early. For a sequence
  of checks, use `&&` so later commands cannot mask earlier failures.
- Local shell commands and retained Docker tasks disable ordinary Python
  bytecode writes to prevent stale imports after rapid edits. Python may
  still read bytecode already included with a project.
- Docker workspaces stay separate and task-scoped. The Docker work directory
  belongs to the container user so Git can run directly at its root without
  changing Git's ownership checks.

### Python in a private shell

On macOS, `/usr/bin/python3` can be a launcher that reports an `xcode-select` error inside Seatbelt. The Worker runs separately. Installing packages into its virtual environment does not make them available to `local_bash`.

To enable offline Python with NumPy on macOS or Linux, install [uv](https://docs.astral.sh/uv/getting-started/installation/), then run `pnpm setup:local-python` from the repository root as the account that starts Hyperbot. Restart the server. Setup downloads standalone CPython 3.12 and a pinned NumPy wheel. Repeating the command checks the existing installation. No packages are installed during a Bot run.

The private shell prepends the dedicated `python` and `python3` commands to the system path. It gets read access to `~/.local/share/hyperbot/shell-python` only for this runtime. Keep that directory outside any configured workspace and free of private files. The Bot cannot write to the runtime. No host virtual environment or package cache is mounted. Docker and the Worker use their own environments.

The shell checks that Python can execute code in confinement. `environment.python.command` is null if neither interpreter starts. `environment.python.numpy` reports a successful import in isolated mode, excluding project-specific modules. A launcher that fails the check appears in `environment.unusable`.

## Reading attached files

For Docker tools, pass `artifact_ids` when selecting files or on each
one-shot call. The sandbox stages one file per ID in
the order supplied. Names start with a number and a hyphen. The remaining
filename can be shortened or have characters replaced. Use the numbered
prefix to select a file without guessing its full path.

```python
from pathlib import Path

first, = Path("inputs").glob("1-*")
print(first.name, first.stat().st_size)
```

The receipt lists the staged filenames under `inputs`. A later Python call gets a
fresh working directory. To reuse a generated file, request its artifact
ID and pass it on the next call.

## Default Docker image

Build or rebuild the default image from the repository root with `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image`. Then start the platform so it can discover the image.

The default image includes Pillow for image operations and openpyxl for XLSX
workbooks. Import them with `from PIL import Image` and `from openpyxl import load_workbook`.
They require no installation during a task. The host and custom sandbox
images do not gain these dependencies.

The image includes Bash, curl, jq, ripgrep, file, SQLite, ZIP utilities and Poppler tools such as pdftotext. For additional tools, the Bot can pass an optional `packages` argument to any of the three sandbox tools. For example, a `sandbox_python` call can request:

```json
{"packages":{"apt":["tree"],"pip":["six==1.17.0"]},"code":"import six; print(six.__version__)"}
```

The Docker provider installs named Debian packages and PyPI wheels in a separate build before starting the task. Only the package names enter that build. Later calls in the same task automatically reuse its last successful package set, including after worker resume. An explicit set replaces the previous selection. A fresh task starts with the base image. Docker caches identical environments across tasks. Concurrent requests on one runner share an in-progress image build for the same base image and package set. Cancelling one request leaves the build running for other callers. A failed install returns `package_install_failed` with a diagnostic and skips task execution. Providers using a custom base image expose their own capabilities.

The Docker provider uses an already installed Python image with a read-only root filesystem, a bounded temporary working directory, and resource limits. It copies only files authorized for the current run. Inputs are available under `inputs/`, and generated files must be written under `output/`. Each container also gets a private 16 MiB memory-backed `/tmp` for scratch files. The mount blocks direct execution, set-user-ID and device nodes. One-shot containers are removed at completion or cancellation. Pass `artifact_ids` again on each one-shot call. A retained task workspace keeps its selection and extracted files until it is discarded.

### Diagnose an unavailable Docker sandbox

Inspect the saved tool receipt. With `status` set to `sandbox_unavailable`,
the Docker runner can include a `docker` object. Older receipts and other
runners can omit it. Continue to use `status` and `next` in either case.

| Stage | Where to check |
| --- | --- |
| `inspect` | Verify that the Docker CLI can resolve the installed base image. |
| `create` | Check the daemon, container limits and available resources. |
| `start` | Check whether the attached Docker process started and finished within its deadline. |
| `receipt` | Check the runner output format and response size. |

The fixed `reason` values are `missing_cli`, `command_failed`, `timeout`,
`invalid_image`, `invalid_receipt` and `size_limit`. The `elapsedMs` field
measures the failed operation. For receipt errors, it includes the attached
process and output collection. The diagnostic excludes command arguments,
host stderr and task data. A missing receipt can occur after the task
started. Check for existing results before repeating work.

### Configure a custom runner

An application can register a different provider through `sandboxRunnerService`.
Set the following optional properties on the runner when registering it.

| Property | Behavior |
| --- | --- |
| `supportsTaskWorkspace` | With ZIP support, offer task-scoped Bash workspaces. Recheck the supplied task scope and never expose its identifiers to scripts. |
| `supportsPythonWorkspace` | Offer a Python workspace with separate storage and the Python resource limits. |
| `workspaceSelection` | Return the selected artifact IDs and optional ZIP position for this active run attempt and language. The default language is Bash. The host revalidates the files before execution. |
| `closeWorkspaces` | Release retained workspaces on plugin shutdown. |
| `supportsDeveloperTools` | Advertise Git, Node.js, npm and pnpm in the Bash tool description when installed. |
| `supportsPackages` | Omit or set to `false` to disable installation. Use `true` for apt and pip on all tools, or `"pip"` for Python wheels on Python tools only. |
| `toolTimeoutMs.python` | Host deadline for Python calculations and file generation without packages. The default is 25,000 ms. |
| `toolTimeoutMs.bash` | Host deadline for Bash without packages. The default is 25,000 ms. |
| `toolTimeoutMs.packages` | Host deadline for an explicit or reused package set. This takes precedence over the language deadline and defaults to 150,000 ms. |

Each deadline must be an integer from 1 to 2,147,483,647 milliseconds.
The runner remains responsible for isolation, installation, network policy
and its own resource limits. A longer host deadline cannot extend an
earlier runner deadline or override cancellation.

With `supportsPackages` set to `"pip"`, the two Python tools share the last
successfully installed set for the same task. Bash receives no packages.
Configure the approved wheel index in the runner. The tool accepts package
names and pinned versions only.

For official GAIA evaluation, select `examples/gaia-python-sandbox-plugin.mjs` with `HYPERBOT_GAIA_OFFICIAL_EXTENSION`. This preset adds calculation to the existing search baseline. The evaluation runner keeps the file-export tool disabled.
