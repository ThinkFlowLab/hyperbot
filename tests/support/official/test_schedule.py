import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from schedule import BANKS, merge, plan


class ScheduleTest(unittest.TestCase):
    def test_weekly_and_rotation(self):
        for full in [True, False]:
            spec = plan(full, 17)
            with TemporaryDirectory() as temp:
                root = Path(temp)
                self.assertEqual(merge(spec, root), 1)
                for job in spec["include"]:
                    size, fixed = job["pool"], job["fixed"]
                    ids = [i if i < fixed else fixed + (job["offset"] + i - fixed) % (size - fixed)
                           for i in range(job["count"])]
                    path = root / f"{job['track']}-{job['offset']}.json"
                    path.write_text(json.dumps(dict(version=1, track=job["track"], pool=size,
                        selected=len(ids), model="deepseek-flash", cases=[dict(index=i) for i in ids])))
                self.assertEqual(merge(spec, root), 0)
                for track, (size, count, _, fixed) in BANKS.items():
                    result = json.loads((root / f"{track}-results.json").read_text())
                    got = {row["index"] for row in result["cases"]}
                    self.assertTrue(set(range(fixed)) <= got)
                    self.assertEqual(len(got), size if full else count)
                path.write_text(path.read_text().replace('"index": 0', '"index": 1') if not full else
                                path.read_text().replace(str(ids[-1]), str(ids[-2])))
                with self.assertRaises((KeyError, ValueError)):
                    merge(spec, root)

    def test_all_rotating_questions_appear(self):
        for track, (size, count, _, fixed) in BANKS.items():
            covered = set()
            for day in range(size):
                job = next(j for j in plan(False, day)["include"] if j["track"] == track)
                covered.update((job["offset"] + i) % (size - fixed) for i in range(count - fixed))
            self.assertEqual(len(covered), size - fixed)


if __name__ == "__main__":
    unittest.main()
