"""Jiuwen's Markdown store and SQLite shadow index, scoped to one Hyperbot database."""
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bge import configure
from group import (Context, Dimension, Member, Scope, Surface, assemble_runtime, jieba,
                   new_request_context, security, settings)
from jiuwen_memory.api import DeleteSelector


def digest(value):
    return sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def principal(alias):
    return Scope(org="local", user="host", agent=alias)


def auth(room):
    if room:
        return security(room)
    return new_request_context(security("local").auth, surface=Surface.INTERNAL)


def configuration(root, bge):
    cfg = settings(str(root))
    if bge:
        configure(cfg, bge)
    return cfg


class Library:
    def __init__(self, path, bge):
        self.temp = None
        if not path:
            self.temp = tempfile.TemporaryDirectory(prefix="jiuwen-")
            path = self.temp.name
        self.root = Path(path)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.is_symlink():
            raise ValueError("Unsafe SDK directory")
        marker = self.root / ".hyperbot-jiuwen"
        if not marker.exists():
            if any(self.root.iterdir()):
                raise ValueError("Refusing to overwrite an unrelated directory")
            marker.touch(exist_ok=False)
        self.manifest = self.root / "manifest.json"
        self.model = digest(["v1", bge])
        self.entries = {}
        self.rooms = set()
        self.runtime = None
        self.bge = bge
        if self.manifest.exists():
            old = json.loads(self.manifest.read_text())
            if old["model"] == self.model:
                self.entries = old["notes"]
                self.rooms = set(old["rooms"])
            else:
                self.manifest.unlink()
        self.open()

    def open(self):
        # If interrupted between writes, never serve the partially applied generation.
        data = self.root / "sdk"
        if data.is_symlink():
            raise ValueError("Unsafe SDK data path")
        if not self.manifest.exists() and data.exists():
            shutil.rmtree(data)
        self.runtime = assemble_runtime(config=configuration(data, self.bge))
        self.api = self.runtime.api

    def sync(self, notes):
        desired = {n["id"]: n for n in notes}
        self.manifest.unlink(missing_ok=True)
        for key, old in list(self.entries.items()):
            if old["digest"] == digest(desired.get(key)):
                continue
            self.api.delete(DeleteSelector(unit_ids=old["units"], scope=principal(old["alias"])),
                            security=auth(old["room"]))
            del self.entries[key]
        for key, note in desired.items():
            if key in self.entries:
                continue
            room = digest(note["group"])[:32] if note["group"] else None
            alias = digest(["publisher", room] if room else [note["botId"], note["visibility"]])[:32]
            scope = principal(alias)
            text = "\n".join([note["text"], *note["tags"]])
            if room:
                if room not in self.rooms:
                    self.api.init_collective_dimension(Dimension("local", "", "group", room),
                        [Member(scope), Member(principal("reader" + room))], security=security())
                    self.rooms.add(room)
                source = dict(role="user", id=key, text=text)
                units = self.api.add("", scope, security=auth(room),
                                     system_metadata={"sources": [source], "shareable": False})
            else:
                units = self.api.add(text, scope, security=auth(None))
            if not units:
                raise RuntimeError("SDK did not persist the memory")
            self.entries[key] = dict(digest=digest(note), room=room, alias=alias, units=[u.id for u in units],
                                     version=note["version"], botId=note["botId"])
        tmp = self.root / "manifest.tmp"
        tmp.write_text(json.dumps(dict(model=self.model, notes=self.entries, rooms=sorted(self.rooms))))
        tmp.replace(self.manifest)
        self.reverse = {unit: dict(id=key, version=e["version"], botId=e["botId"])
                        for key, e in self.entries.items() for unit in e["units"]}
        return []

    def search(self, data):
        group = data.get("group")
        room = digest(group)[:32] if group else None
        if room and room not in self.rooms:
            return []
        roles = ["shared"] if data.get("shared") else ["private", "shared"]
        aliases = ["reader" + room] if room else [digest([data["botId"], v])[:32] for v in roles]
        hits = []
        for alias in aliases:
            result = self.api.search(data["query"], Context(principal(alias)), security=auth(room),
                filters={"system_metadata.collective_destination": {"eq": "group"}} if room else None,
                top_k=20)
            if result.errors:
                raise RuntimeError("SDK search failed")
            for item in result.items:
                ref = self.reverse.get(item.unit_id)
                if ref and item.score > 0 and self.entries[ref["id"]]["room"] == room:
                    hits.append((item.score, ref))
        return [r for _, r in sorted(hits, key=lambda x: -x[0])][:20]

    def close(self):
        if self.runtime:
            self.runtime.close(wait=True)
        if self.temp:
            self.temp.cleanup()


def serve():
    os.umask(0o077)
    jieba.initialize()
    library = None
    print('{"ready":true}', flush=True)
    try:
        for line in sys.stdin:
            try:
                data = json.loads(line)
                if "notes" in data:
                    if library is None:
                        library = Library(data["path"], data["bge"])
                    result = library.sync(data["notes"])
                else:
                    result = library.search(data)
                print(json.dumps({"result": result}), flush=True)
            except Exception as error:
                print(json.dumps({"error": type(error).__name__}), flush=True)
                return
    finally:
        if library:
            library.close()


if __name__ == "__main__":
    serve()
