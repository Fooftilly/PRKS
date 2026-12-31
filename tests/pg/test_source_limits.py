"""The limit of an outside source holds for all processes of the server together (``docs/sources.md``)."""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path
from unittest import mock

from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.sources.ledger import DatabaseLedger
from backend.runtime import outbound
from tests.pg.harness import fixture_rows
from tests.pg.identity_fixtures import IdentityTestCase

_ROOT = Path(__file__).resolve().parents[2]
_CHILD = """
import sys, time
from backend.db.config import DatabaseConfig
from backend.db.database import Database
from backend.domain.sources.ledger import DatabaseLedger
from backend.runtime import outbound
db = Database(DatabaseConfig(conninfo=sys.argv[1], role="test", pool_min=0))
db.open()
outbound.use_ledger(DatabaseLedger(db))
service = outbound.Service("Slow site", hosts=("slow.example",), timeout_seconds=5, max_answer_bytes=1, concurrency=9,
                           accept="text/plain", user_agent="PRKS", limit=outbound.Limit("slow", at_once=1, seconds_between=0.3))
print("ready", flush=True)
sys.stdin.readline()
for _ in range(3):
    with service._place():
        start = time.time()
        time.sleep(0.05)
        print(start, time.time(), flush=True)
db.close()
"""


class SourceLimitTests(IdentityTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.ledger = DatabaseLedger(self.db)

    def test_two_processes_keep_one_limit(self) -> None:
        conninfo = self.harness.conninfo(self.name)
        children = [subprocess.Popen([sys.executable, "-c", _CHILD, conninfo], cwd=_ROOT, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, text=True) for _ in range(2)]
        for child in children:
            assert child.stdout is not None
            self.assertEqual(child.stdout.readline(), "ready\n")
        # Both start together only after both are ready.
        for child in children:
            assert child.stdin is not None
            child.stdin.write("\n")
            child.stdin.flush()
        times: list[tuple[float, float]] = []
        for child in children:
            out, _ = child.communicate(timeout=60)
            self.assertEqual(child.returncode, 0)
            times += [(float(line.split()[0]), float(line.split()[1])) for line in out.splitlines()]
        times.sort()
        self.assertEqual(len(times), 6)
        for (start, end), (following, _end) in zip(times, times[1:]):
            self.assertGreaterEqual(following, end)
            self.assertGreaterEqual(following - start, 0.28)

    def test_a_place_of_a_process_that_died_comes_back(self) -> None:
        limit = outbound.Limit("dead", at_once=1)
        self.assertIsInstance(self.ledger.take(limit, 0.2), str)
        self.assertIsInstance(self.ledger.take(limit, 5), float)
        time.sleep(0.25)
        place = self.ledger.take(limit, 5)
        assert isinstance(place, str)
        self.ledger.give(limit, place)
        self.assertIsInstance(self.ledger.take(limit, 5), str)

    def test_a_wait_that_a_site_asked_for_holds_and_never_gets_shorter(self) -> None:
        limit = outbound.Limit("asked", at_once=3)
        self.ledger.pause(limit, 90)
        self.ledger.pause(limit, 5)
        waiting = self.ledger.take(limit, 5)
        assert isinstance(waiting, float)
        self.assertTrue(80 < waiting <= 90)
        self.assertIsInstance(self.ledger.take(outbound.Limit("other", at_once=1), 5), str)

    def test_no_request_is_sent_when_it_cannot_be_counted(self) -> None:
        with mock.patch.object(self.db, "command", side_effect=self.closed()), self.assertRaises(outbound.Busy):
            self.ledger.take(outbound.Limit("lost", at_once=1), 5)
        self.assertEqual(fixture_rows(self.db, "SELECT name FROM prks.outbound_limits WHERE name = 'lost'"), [])

    def closed(self) -> Exception:
        database = Database(DatabaseConfig(conninfo="host=127.0.0.1 port=1 connect_timeout=1", role="test", pool_min=0))
        try:
            database.command(lambda tx: None)
        except Exception as exc:
            return exc
        raise AssertionError("connected")
