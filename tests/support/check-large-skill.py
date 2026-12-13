"""Exercise the real native reader without starting a Worker or model service."""
import asyncio
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "packages/agent-core/worker"))
from skills import load_skill
from worker_protocol import SkillLoadRequest, SkillLoadReply


async def main():
    lines = [f"INSTR-{index:04d}: Preserve the source version and grouping keys." for index in range(450)]
    markdown = "---\nname: large-skill\ndescription: Large reader fixture\n---\n" + "\n".join(lines) + "\nEND-SKILL"
    reference = ("参考条件🧪\n" * 900) + "END-RESOURCE"
    request = SkillLoadRequest(protocol=1, runId="native-size", name="large-skill", markdown=markdown,
                               resources=[{"path": "references/conditions.md", "content": reference}])
    result = await load_skill(request.name, request.markdown, request.resources)
    SkillLoadReply(protocol=1, runId=request.runId, **result)
    assert all(line in result["content"] for line in lines)
    assert "END-SKILL" in result["content"]
    assert result["resources"][0]["content"] == reference
    print("SKILL_LIMIT_CHECK " + json.dumps({"passed": True, "body_chars": len(markdown), "resource_chars": len(reference)}))


asyncio.run(main())
