"""Install the project's optional Markdown guides without running upstream code."""

import base64
import json
from pathlib import Path
import subprocess
import tempfile

REVISION = "a1940ee2ebf6759bf801878b114f895d40dd0e50"
GUIDES = (
    "benchmark-checklist", "blast-radius", "correct", "show-me-your-work",
    "technical-writing", "create-verification-skill", "maintain-verification-skill",
    "principle-encode-lessons-in-structure", "principle-explain-the-number",
    "principle-prove-it-works", "principle-sequence-verifiable-units",
)
FILES = (
    "LICENSE",
    *(f"skills/{name}/SKILL.md" for name in GUIDES),
    *(f"skills/create-verification-skill/references/feature-map-example/{name}.md"
      for name in ("README", "create-note", "search")),
)


def install(root):
    target = root / "upstream"
    if target.exists() or target.is_symlink():
        raise SystemExit(f"Installation already exists at {target}. Review it before replacing it.")
    with tempfile.TemporaryDirectory(dir=root) as temp:
        staged = Path(temp) / "upstream"
        for path in FILES:
            url = f"repos/backnotprop/pstack/contents/{path}?ref={REVISION}"
            result = json.loads(subprocess.check_output(["gh", "api", url]))
            if result["type"] != "file" or result["path"] != path or result["encoding"] != "base64":
                raise ValueError(f"Unexpected GitHub response for {path}")
            data = base64.b64decode(result["content"]).decode()
            if not data.strip():
                raise ValueError(f"Empty upstream file at {path}")
            output = staged / path
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(data, encoding="utf-8")
        staged.rename(target)
    print(f"Installed {len(GUIDES)} pstack guides at {target} from {REVISION}")


if __name__ == "__main__":
    install(Path(__file__).resolve().parent)
