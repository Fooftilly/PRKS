"""Install or verify the coverage.py start-up hook for SonarCloud coverage.

Master CI's Test Gate run measures the unchanged ``python run_tests.py`` and
``scripts/test-postgres`` commands for SonarCloud (#1373). Instead of
wrapping them, ``install`` writes a one-line ``.pth`` file into the active
interpreter's site-packages, so every Python process started with
``COVERAGE_PROCESS_START`` set records coverage (the documented coverage.py
subprocess mechanism). In a GitHub Actions job it also sets that variable and
``PRKS_COVERAGE_DIR`` for the later steps. The hook does nothing when the
variable is unset. Never run this outside a disposable CI runner.
"""
from __future__ import annotations

import argparse
import os
import sysconfig
from pathlib import Path

HOOK_NAME = "prks-coverage.pth"
HOOK_LINE = "import coverage; coverage.process_startup()\n"
CONFIG = Path(__file__).resolve().with_name("sonar-coverage.ini")
DATA_DIR = "prks-coverage"


def hook_path() -> Path:
    return Path(sysconfig.get_paths()["purelib"]) / HOOK_NAME


def export_settings(env_file: Path, data_dir: Path) -> None:
    """Point the job's later steps at the coverage settings and the data folder."""
    data_dir.mkdir(parents=True, exist_ok=True)
    with env_file.open("a", encoding="utf-8") as fh:
        fh.write(f"COVERAGE_PROCESS_START={CONFIG}\nPRKS_COVERAGE_DIR={data_dir}\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "check"))
    args = parser.parse_args(argv)
    path = hook_path()
    if args.action == "install":
        path.write_text(HOOK_LINE, encoding="utf-8")
        print(f"Installed {path}")
        env_file = os.environ.get("GITHUB_ENV")
        if env_file:
            export_settings(Path(env_file), Path(os.environ["RUNNER_TEMP"]) / DATA_DIR)
        return 0
    ok = path.is_file() and path.read_text(encoding="utf-8") == HOOK_LINE
    print(f"{path}: {'ok' if ok else 'missing'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
