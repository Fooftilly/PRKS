"""``scripts/dev-postgres reset`` against a stub ``docker``: no real container or volume is touched."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "dev-postgres"
CONTAINER = "prks-dev-postgres"
VOLUME = "prks-dev-pgdata"

LIST_CONTAINER = f"ps -aq --filter name=^{CONTAINER}$"
REMOVE_CONTAINER = f"rm -f {CONTAINER}"
LIST_VOLUMES = "volume ls -q"
REMOVE_VOLUME = f"volume rm {VOLUME}"

DELETED = "dev-postgres: deleted. Delete data_testing/ too before the next --testing start.\n"

# $STUB/containers and $STUB/volumes hold what exists. $STUB/fail holds the
# command that fails, and $STUB/reason what Docker says about it.
STUB = r"""#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$STUB/commands"
if [[ "$*" == "$(cat "$STUB/fail")" ]]; then
  cat "$STUB/reason" >&2
  exit 1
fi
remove() {
  if ! grep -Fxq -- "$2" "$STUB/$1"; then
    echo "Error response from daemon: no such ${1%s}: $2" >&2
    return 1
  fi
  sed -i.bak "/^$2\$/d" "$STUB/$1"
  echo "$2"
}
case "$*" in
  "ps -aq --filter name="*) grep -e "${4#name=}" "$STUB/containers" || true ;;
  "volume ls -q") cat "$STUB/volumes" ;;
  "rm -f "*) remove containers "$3" ;;
  "volume rm "*) remove volumes "$3" ;;
  *) echo "stub docker: unexpected command: $*" >&2; exit 64 ;;
esac
"""


class DevPostgresResetTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.stub = Path(scratch.name)
        # The whole PATH of the script, so an unusable stub can never leave a real docker to run.
        self.bin = self.stub / "bin"
        self.bin.mkdir()
        for tool in ("bash", "cat", "dirname", "grep", "sed"):
            found = shutil.which(tool)
            assert found is not None, tool
            (self.bin / tool).symlink_to(found)
        docker = self.bin / "docker"
        docker.write_text(STUB, encoding="utf-8")
        docker.chmod(0o755)

    def reset(self, *, container: bool = True, volume: bool = True, fail: str = "",
              reason: str = "") -> subprocess.CompletedProcess[str]:
        # The neighbours only share a prefix with the names reset owns.
        for name, present, neighbour in (("containers", container, f"{CONTAINER}-copy"),
                                         ("volumes", volume, f"{VOLUME}-copy")):
            own = CONTAINER if name == "containers" else VOLUME
            (self.stub / name).write_text(f"{own}\n{neighbour}\n" if present else f"{neighbour}\n", encoding="utf-8")
        (self.stub / "fail").write_text(fail, encoding="utf-8")
        (self.stub / "reason").write_text(f"{reason}\n", encoding="utf-8")
        env = {**os.environ, "PATH": str(self.bin), "STUB": str(self.stub)}
        return subprocess.run([str(SCRIPT), "reset"], env=env, capture_output=True, text=True, timeout=60)

    def lines(self, name: str) -> list[str]:
        return (self.stub / name).read_text(encoding="utf-8").splitlines()

    def assert_deleted(self, done: subprocess.CompletedProcess[str], commands: list[str]) -> None:
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, DELETED, ""))
        self.assertEqual(self.lines("commands"), commands)
        self.assertEqual(self.lines("containers"), [f"{CONTAINER}-copy"])
        self.assertEqual(self.lines("volumes"), [f"{VOLUME}-copy"])

    def assert_failed(self, done: subprocess.CompletedProcess[str], step: str, reason: str,
                      commands: list[str]) -> None:
        self.assertEqual((done.returncode, done.stdout), (1, ""))
        self.assertEqual(done.stderr, f"{reason}\ndev-postgres: reset failed: could not {step}.\n")
        self.assertEqual(self.lines("commands"), commands)
        self.assertIn(VOLUME, self.lines("volumes"))

    def test_an_unusable_stub_never_reaches_a_real_docker(self) -> None:
        real = self.stub / "real"
        real.mkdir()
        (self.bin / "docker").rename(real / "docker")
        with mock.patch.dict(os.environ, {"PATH": f"{real}{os.pathsep}{os.environ['PATH']}"}):
            done = self.reset()
        self.assertEqual((done.returncode, done.stdout), (2, ""))
        self.assertFalse((self.stub / "commands").exists())

    def test_both_removals_succeed(self) -> None:
        self.assert_deleted(self.reset(), [LIST_CONTAINER, REMOVE_CONTAINER, LIST_VOLUMES, REMOVE_VOLUME])

    def test_an_absent_container_does_not_stop_the_volume_removal(self) -> None:
        self.assert_deleted(self.reset(container=False), [LIST_CONTAINER, LIST_VOLUMES, REMOVE_VOLUME])

    def test_an_absent_volume_is_not_a_failure(self) -> None:
        self.assert_deleted(self.reset(volume=False), [LIST_CONTAINER, REMOVE_CONTAINER, LIST_VOLUMES])

    def test_nothing_to_remove_is_not_a_failure(self) -> None:
        self.assert_deleted(self.reset(container=False, volume=False), [LIST_CONTAINER, LIST_VOLUMES])

    def test_a_container_in_use_stops_the_reset_before_the_volume(self) -> None:
        reason = (f'Error response from daemon: cannot remove container "{CONTAINER}": '
                  "container is in use: device or resource busy")
        done = self.reset(fail=REMOVE_CONTAINER, reason=reason)
        self.assert_failed(done, f"remove container {CONTAINER}", reason, [LIST_CONTAINER, REMOVE_CONTAINER])
        self.assertIn(CONTAINER, self.lines("containers"))

    def test_a_busy_volume_fails_the_reset(self) -> None:
        reason = f"Error response from daemon: remove {VOLUME}: volume is in use - [0123456789ab]"
        done = self.reset(fail=REMOVE_VOLUME, reason=reason)
        self.assert_failed(done, f"remove volume {VOLUME}", reason,
                           [LIST_CONTAINER, REMOVE_CONTAINER, LIST_VOLUMES, REMOVE_VOLUME])

    def test_an_unavailable_daemon_is_not_an_absent_resource(self) -> None:
        reason = "failed to connect to the docker API at unix:///var/run/docker.sock"
        for fail, step, commands in (
                (LIST_CONTAINER, f"look up container {CONTAINER}", [LIST_CONTAINER]),
                (LIST_VOLUMES, f"look up volume {VOLUME}", [LIST_CONTAINER, REMOVE_CONTAINER, LIST_VOLUMES])):
            with self.subTest(fail=fail):
                (self.stub / "commands").unlink(missing_ok=True)
                self.assert_failed(self.reset(fail=fail, reason=reason), step, reason, commands)


if __name__ == "__main__":
    unittest.main()
