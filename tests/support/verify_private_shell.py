"""Require actual passes for private shell cases that can skip on developer machines."""

from pathlib import Path

from junit_evidence import read_junit

REQUIRED = {
    "SDK private follow-ups can patch scratch and a different conversation starts clean": "tests/st/export-local-file.test.mjs",
    "private local commands report the confined toolchain once and observe same-size Python edits": "tests/st/local-bash.test.mjs",
    "private scratch defaults to conversation isolation across identities, groups, hosted and automated runs": "tests/st/local-bash.test.mjs",
    "private local_apply_patch applies literal diffs, rejects bad context and checks scope again": "tests/st/local-bash.test.mjs",
    "private project pipelines surface failures through a successful output filter": "tests/st/local-bash.test.mjs",
    "private patches verify only after success and separate test failures from edit failures": "tests/st/local-bash.test.mjs",
    "DSH patch blocks edit sandbox files together and reject missing context or unsafe paths": "tests/st/local-bash.test.mjs",
    "a Python launcher must run the probe before the shell advertises it": "tests/st/local-python.test.mjs",
    "Python startup and NumPy availability are independent; only runtime files are visible": "tests/st/local-python.test.mjs",
    "the installed local Python runs NumPy without importing checkout hooks during discovery": "tests/st/local-python.test.mjs"
}


def verify(report):
    results, error = read_junit(report)
    if error:
        raise ValueError(error)
    missing = []
    for name, source in REQUIRED.items():
        matches = results.get(name, [])
        if len(matches) != 1 or matches[0][1] != "passed" or not Path(matches[0][0]).match(source):
            missing.append(f"{source}: {name} ({matches})")
    if missing:
        raise ValueError("Expected one pass for each private shell case:\n" + "\n".join(missing))
    print(f"Private shell: {len(REQUIRED)} required tests passed")


if __name__ == "__main__":
    verify(Path("base-results.xml"))
