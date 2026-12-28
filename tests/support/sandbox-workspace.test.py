"""Check the Docker launcher's ZIP validation on synthetic archives, without running a user script."""

import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import time
import unittest
from unittest.mock import patch
from zipfile import ZipFile, ZipInfo

runner = Path(__file__).resolve().parents[2] / "packages/sandbox/runner/python.py"
spec = importlib.util.spec_from_file_location("sandbox_launcher", runner)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class WorkspaceTest(unittest.TestCase):
    def reject(self, names, expected="ZIP"):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "input.zip"
            with ZipFile(path, "w") as archive:
                for name in names:
                    archive.writestr(name, b"example")
            with patch.object(launcher, "ROOT", Path(temp)), patch.object(launcher.subprocess, "run") as git:
                with self.assertRaisesRegex(ValueError, expected):
                    launcher.prepare_workspace(path, {"PATH": os.defpath}, time.monotonic() + 10)
                git.assert_not_called()
            self.assertFalse((Path(temp) / "escape").exists())

    def test_paths_and_metadata(self):
        for name in ("../escape", "/absolute", "a/../escape", "a/./b", "a//b", "a\\b",
                     ".git/config", "nested/.GIT/hooks/pre-commit", "a/" * 65 + "b"):
            with self.subTest(name=name):
                self.reject([name])

    def test_file_cannot_be_a_parent(self):
        self.reject(["folder", "folder/file"])
        self.reject(["folder/file", "folder"])

    def test_non_regular_files(self):
        for kind in (stat.S_IFLNK, stat.S_IFIFO, stat.S_IFBLK, stat.S_IFSOCK):
            with self.subTest(kind=kind):
                entry = ZipInfo("special")
                entry.create_system = 3
                entry.external_attr = (kind | 0o644) << 16
                self.reject([entry])

    def test_size_limits_precede_member_reads(self):
        with patch.object(ZipFile, "infolist") as listing, patch.object(ZipFile, "open") as opened:
            entry = ZipInfo("file")
            entry.file_size = 1
            listing.return_value = [entry] * 20001
            self.reject([], "exceeds")
            entry.file_size = 128 * 1024 * 1024 + 1
            listing.return_value = [entry]
            self.reject([], "exceeds")
            opened.assert_not_called()

    def test_old_image_reports_missing_git(self):
        with patch.object(launcher.shutil, "which", return_value=None):
            self.reject(["file"], "Git unavailable")


if __name__ == "__main__":
    unittest.main()
