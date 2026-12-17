# Isolated task calculations and file delivery

When local tools are enabled and the installed Docker image `hyperbot-sandbox:python3.12` is available, the platform enables the offline calculation tools by default. The [Python sandbox extension](../examples/python-sandbox-plugin.mjs) also supports explicit per-Bot grants.

- Use `sandbox_python` for calculations over explicitly attached files. Results include bounded stdout, stderr, an exit code, and the staged filenames.
- Use `sandbox_bash` for offline command-line processing over the same scoped inputs. The default image includes curl. For example, `curl --silent --show-error "file://$PWD/inputs/1-values.csv"` reads a staged file. Use `set -o pipefail` when a pipeline must report a curl error. For public URLs, use a web tool or an authorized Bot computer shell.
- Use `sandbox_python_file` to deliver one generated file after approval. The resulting file appears in the original run.

## Reading attached files

Pass `artifact_ids` on each call. The sandbox stages one file per ID in
the order supplied. Names start with a number and a hyphen. The remaining
filename can be shortened or have characters replaced. Use the numbered
prefix to select a file without guessing its full path.

```python
from pathlib import Path

first, = Path("inputs").glob("1-*")
print(first.name, first.stat().st_size)
```

The receipt lists the staged filenames under `inputs`. A later call gets a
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

The Docker provider installs named Debian packages and PyPI wheels in a separate build before starting the offline task. Only the package names enter that build. Later calls in the same task automatically reuse its last successful package set, including after worker resume. An explicit set replaces the previous selection. A fresh task starts with the base image. Docker caches identical environments across tasks. A failed install returns `package_install_failed` with a diagnostic and skips task execution. Providers using a custom base image expose their own capabilities.

The Docker provider uses an already installed Python image with networking disabled, a read-only root filesystem, a bounded temporary working directory, and resource limits. It copies only files authorized for the current run. Inputs are available under `inputs/`, and generated files must be written under `output/`. The container is removed at completion or cancellation.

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

An application can register a different provider through `sandboxRunnerService`.

For official GAIA evaluation, select `examples/gaia-python-sandbox-plugin.mjs` with `HYPERBOT_GAIA_OFFICIAL_EXTENSION`. This preset adds calculation to the existing search baseline. The evaluation runner keeps the file-export tool disabled.
