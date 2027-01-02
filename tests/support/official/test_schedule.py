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
                    ids = job["indices"]
                    self.assertLessEqual(len(ids), BANKS[job["track"]][2])
                    path = root / f"{job['track']}-{job['offset']}.json"
                    path.write_text(json.dumps(dict(version=1, track=job["track"], pool=job["pool"],
                        selected=len(ids), model="deepseek-flash", cases=[dict(index=i) for i in ids])))
                self.assertEqual(merge(spec, root), 0)
                for track, (size, count, _, fixed) in BANKS.items():
                    result = json.loads((root / f"{track}-results.json").read_text())
                    got = {row["index"] for row in result["cases"]}
                    self.assertTrue(set(range(fixed)) <= got)
                    self.assertEqual(len(got), size if full else count)
                doc = json.loads(path.read_text())
                doc["cases"][-1] = doc["cases"][0]
                path.write_text(json.dumps(doc))
                with self.assertRaises((KeyError, ValueError)):
                    merge(spec, root)

    def test_all_rotating_questions_appear(self):
        for track, (size, count, _, fixed) in BANKS.items():
            width = count - fixed
            covered = set()
            for day in range((size - fixed + width - 1) // width):
                jobs = [j for j in plan(False, day)["include"] if j["track"] == track]
                ids = [i for j in jobs for i in j["indices"]]
                self.assertEqual(len(set(ids)), count)
                self.assertEqual(ids[:fixed], list(range(fixed)))
                self.assertEqual(ids[fixed:], [fixed + i % (size - fixed)
                                               for i in range(day * width, (day + 1) * width)])
                covered.update(ids)
            self.assertEqual(covered, set(range(size)))

    def test_portable_bank_sizes_match_the_actual_adapters(self):
        import subprocess
        import sys

        for track in ("terminal", "atlas"):
            script = Path(__file__).with_name(track + ".py")
            ids = json.loads(subprocess.check_output([sys.executable, "-P", script, "list"],
                                                     env={"OFFICIAL_ROOT": "."}))
            self.assertEqual(len(ids), len(set(ids)))
            self.assertEqual(len(ids), BANKS[track][0])
        for size, nightly, _, _ in BANKS.values():
            self.assertGreaterEqual(nightly, 20)
            self.assertLessEqual(nightly, size)

    def test_expanded_panel(self):
        for full, total in [(False, 303), (True, 2267)]:
            jobs = plan(full, 0)["include"]
            self.assertEqual(sum(j["count"] for j in jobs), total)
            self.assertEqual(len({(j["track"], j["offset"]) for j in jobs}), len(jobs))


if __name__ == "__main__":
    unittest.main()
