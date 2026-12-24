"""One final server refusal never stops the browser's sync queue; a temporary one is retried."""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path
from typing import Any, Optional
from unittest import mock

from backend.web import dispatch
from backend.web.app import App
from backend.web.http import EmptyBody, Headers, Request

ROOT = Path(__file__).resolve().parents[1]


class _Body(EmptyBody):
    def __init__(self, payload: Optional[bytes]) -> None:
        super().__init__()
        self._payload = payload

    def read1(self, size: int = -1) -> bytes:
        if self._payload is None:
            raise ConnectionResetError
        taken, self._payload = self._payload, b""
        return taken


def _answer(payload: Optional[bytes], length: str) -> dict[str, Any]:
    """The status and JSON body PRKS answers to this sync request body (None: the read fails)."""
    headers = Headers([("Content-Type", "application/json"), ("Content-Length", length)])
    request = Request("POST", "/api/sync/operations", "", headers, App(), body=_Body(payload))
    with mock.patch.object(dispatch, "body_refused"):
        try:
            dispatch.read_json_object(request)
        except dispatch.BodyRefused as refused:
            return {"status": refused.response.status, "body": json.loads(bytes(refused.response.body))}
    raise AssertionError("the body was accepted")


class SyncFinalRefusalTests(unittest.TestCase):
    def test_runtime_selftest(self) -> None:
        # What JSON.stringify sends for a note that holds a lone surrogate.
        note = b'{"payload": {"text": "call back \\ud83d"}}'
        server = {
            "content": _answer(note, str(len(note))),
            "transport": {"failed read": _answer(None, "10"), "bad length": _answer(b"{}", "-1")},
        }
        result = subprocess.run(
            ["node", str(ROOT / "tests/browser/run_sync_final_refusal_selftest.js"), json.dumps(server)],
            cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(", 0 failed", result.stdout)


if __name__ == "__main__":
    unittest.main()
