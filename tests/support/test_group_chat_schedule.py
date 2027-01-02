import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from group_chat_schedule import DOMAINS, memory_window, merge, plan


class GroupSchedule(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)

    def prepare(self, mode):
        jobs = plan(mode)
        for job in jobs:
            track, i, shards = job["track"], job["shard"], job["shards"]
            part = dict(version=1, benchmark=track, mode=mode, model="deepseek-flash", shard=i,
                        passed=0, usageGaps=0, calls=0)
            if track == "ambient":
                count = 1212 if mode == "weekly" else 30
                ids = list(range(i, count, shards))
                turns = len(range(i, 16222, shards)) if mode == "weekly" else 200
                positives = len(range(i, 429, shards)) if mode == "weekly" else 10
                part.update(turns=turns, counts=dict(tp=0, fn=positives, tn=0, fp=turns-positives))
            else:
                domains = {k: dict(total=n if mode == "weekly" else 7 + j % 2, passed=0)
                           for j, (k, n) in enumerate(DOMAINS.items()) if j % shards == i}
                ids = [f"{k}/{n}" for k, v in domains.items() for n in range(v["total"])]
                part.update(domains=domains, turns=2 * len(ids))
            part.update(ids=ids, total=len(ids))
            (self.root / f"{track}-{i}.json").write_text(json.dumps(part))

    def test_daily_rotation(self):
        for day in range(8):
            totals = [0] * 4
            for kind in range(6):
                for domain in range(4):
                    start, count = memory_window(day, domain, kind)
                    self.assertEqual(start + count, memory_window(day + 1, domain, kind)[0])
                    totals[domain] += count
                self.assertEqual(sum(memory_window(day, d, kind)[1] for d in range(4)), 5)
            self.assertEqual(sorted(totals), [7, 7, 8, 8])

    def test_daily_and_full(self):
        for mode, ambient, groupmem in [("sample", 30, 30), ("weekly", 1212, 715)]:
            self.prepare(mode)
            for track, count in [("ambient", ambient), ("groupmem", groupmem)]:
                report = merge(track, mode, self.root)
                self.assertEqual(report["total"], count)
                self.assertNotIn("ids", report)

    def test_incomplete_or_duplicate_shards_cannot_publish(self):
        self.prepare("weekly")
        path = self.root / "ambient-0.json"
        part = json.loads(path.read_text())
        for changes in [dict(shard=1), dict(ids=[1] + part["ids"][1:]), dict(turns=1), dict(mode="sample")]:
            path.write_text(json.dumps({**part, **changes}))
            with self.assertRaises(ValueError):
                merge("ambient", "weekly", self.root)
        (self.root / "groupmem-1.json").unlink()
        with self.assertRaises(FileNotFoundError):
            merge("groupmem", "weekly", self.root)


if __name__ == "__main__":
    unittest.main()
