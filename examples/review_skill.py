"""Preview and stage an inactive Skill for operator review."""

import json
import os
import re
from hashlib import sha256
from pathlib import Path

from hyperbot.plan_session import PlanSession


async def preview_skill(session: PlanSession, name: str, directory: Path) -> tuple[str, str]:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", name):
        raise ValueError("Invalid Skill name")
    draft, source = await session.propose_workflow(session.plan_id + ":skill:" + name, "Repeat reviewed steps")
    lines = ["---", f'name: "{name}"', f"description: Follow the reviewed {name} workflow.", "---",
             "Use only authorized tools. Check each prerequisite before starting a dependent step.",
             "Verify the final deliverable against the current request.", ""]
    for task in draft.tasks:
        step = dict(id=task.id, instruction=task.content, description=task.description, depends_on=task.depends_on)
        lines.append("- " + json.dumps(step, ensure_ascii=True))
    markdown = "\n".join(lines) + "\n"
    if len(markdown.encode()) > 7168:
        raise ValueError("Skill exceeds the default document limit")
    review = json.dumps(["skill-v1", source, str(directory.resolve(strict=True)), markdown])
    return markdown, sha256(review.encode()).hexdigest()


async def stage_skill(session: PlanSession, name: str, directory: Path, *, approved_digest: str) -> Path:
    directory = directory.resolve(strict=True)
    markdown, digest = await preview_skill(session, name, directory)
    if digest != approved_digest:
        raise ValueError("Expected approval of this Skill")
    destination = directory / "SKILL.md"
    with open(destination, "x", encoding="utf-8", newline="\n",
              opener=lambda path, flags: os.open(path, flags, 0o600)) as file:
        file.write(markdown)
    return destination
