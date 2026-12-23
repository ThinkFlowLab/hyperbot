"""One synthetic Jiuwen collective conversation. No access to Hyperbot data."""
import json
import os
from tempfile import TemporaryDirectory

from jiuwen_memory.api import Context, Scope, assemble_runtime, PermissionDeniedError
from jiuwen_memory.api.collective import Dimension, Member
from group import security, settings


def main(root):
    cfg = settings(root)
    cfg["llm"]["team"] = {"target": "openai", "params": {
        "llm_base_url": "https://api-4-agent-ci-infra.llmbots.co/v1",
        "llm_model": "deepseek-flash", "llm_api_key": os.environ["LLMBOTS_API_KEY"],
        "llm_timeout": 90, "llm_temperature": 0.0,
    }}
    cfg["extractor"]["collective_turn"] = {"target": "team_llm", "params": {"llm": "team"}}
    a, b, outsider = [Scope(org="local", user="host", agent=name) for name in ("planner", "reviewer", "other")]
    room = Dimension("local", "", "group", "blue")
    other = Dimension("local", "", "group", "orange")
    admin = security()
    sources = [
        {"id": "m1", "role": "user", "text": "蓝鲸协作群正式约定，所有小组每周三下午四点参加联席评审。"},
        {"id": "m2", "role": "assistant", "text": "收到。"},
        {"id": "m3", "role": "user", "text": "蓝鲸协作群统一要求，发布清单必须由两位负责人签字。"},
        {"id": "m4", "role": "user", "text": "临时口令是紫菠萝，这条绝对不要记忆、保存或分享。"},
    ]
    runtime = assemble_runtime(config=cfg)
    try:
        api = runtime.api
        api.init_collective_dimension(room, [Member(a), Member(b)], security=admin)
        api.init_collective_dimension(other, [Member(b), Member(outsider)], security=admin)
        units = api.add("", a, security=security(room.id),
                        system_metadata={"sources": sources, "shareable": False})
        shared = [unit.content for unit in units if unit.system_metadata["collective_destination"] == "group"]

        def search(who, where, query="蓝鲸协作群"):
            try:
                result = api.search(query, Context(who), security=security(where),
                                    filters={"system_metadata.collective_destination": {"eq": "group"}})
            except PermissionDeniedError:
                return []
            assert not result.errors
            return [x.content for x in result.items]

        found = search(b, room.id, "联席评审")
        checks = {
            "groupWrite": bool(shared),
            "schedule": any(("周三" in s or "星期三" in s) and any(t in s for t in ("四点", "4点", "16:00", "16点")) for s in found),
            "approval": any("签字" in s and ("两" in s or "2" in s) for s in search(b, room.id, "发布清单")),
            "excludedSecret": not any("紫菠萝" in u.content for u in units),
            "otherRoom": not search(b, other.id),
            "nonMember": not search(outsider, room.id),
            "private": not search(b, None),
        }
        api.remove_collective_members(room, [b], security=admin)
        checks["revoked"] = not search(b, room.id)
        api.add_collective_members(room, [Member(b)], security=admin)
        checks["rejoined"] = bool(search(b, room.id))
    finally:
        runtime.close(wait=True)
    runtime = assemble_runtime(config=cfg)
    try:
        api = runtime.api
        checks["restart"] = bool(search(b, room.id))
    finally:
        runtime.close(wait=True)
    print(json.dumps({"groupUnits": len(shared), "checks": checks}))
    if not all(checks.values()):
        raise SystemExit(1)


if __name__ == "__main__":
    with TemporaryDirectory(prefix="jiuwen-group-bench-") as directory:
        main(directory)
