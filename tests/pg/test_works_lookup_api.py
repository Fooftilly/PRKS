"""``POST /api/works/lookup`` over HTTP (#1597), with a recorded answer for the service.

The route sends one request per call, saves nothing, and is admitted like an
edit. No test reaches the service: :func:`backend.domain.works.lookup.fetch`
is replaced.
"""

from __future__ import annotations

from pathlib import Path
from typing import Optional
from unittest import mock

from backend.domain.works import lookup
from tests.pg.server_api_fixtures import ServerApiTestCase

_FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "metadata_lookup"


class LookupRouteTests(ServerApiTestCase):
    def test_a_doi_is_looked_up_once_and_nothing_is_saved(self) -> None:
        body = (_FIXTURES / "crossref_journal_article.json").read_bytes()
        with mock.patch.object(lookup, "fetch", return_value=body) as fetch:
            answer = self.ok(self.send("POST", "/api/works/lookup", {"kind": "doi", "value": "10.1038/nphys1170"}))
        fetch.assert_called_once_with("https://api.crossref.org/works/10.1038%2Fnphys1170")
        self.assertEqual(answer["service"], {"name": "Crossref", "host": "api.crossref.org"})
        self.assertEqual(answer["fields"]["title"], "Measured measurement")
        self.assertEqual(int(self.sql("SELECT count(*) AS n FROM prks.works")[0]["n"]), 0)

    def test_refusals(self) -> None:
        def down(url: str) -> Optional[bytes]:
            raise OSError("no route")

        for body, fetch, status, code in (
                ({"kind": "doi", "value": "not a doi"}, None, 400, "LOOKUP_INVALID"),
                ({"kind": "isbn"}, None, 400, "invalid_request"),
                ({"kind": "isbn", "value": "9780140328721"}, lambda url: b"{}", 404, "LOOKUP_NOT_FOUND"),
                ({"kind": "doi", "value": "10.1/x"}, down, 502, "LOOKUP_UNAVAILABLE")):
            with self.subTest(code=code), mock.patch.object(lookup, "fetch", side_effect=fetch) as sent:
                self.assertEqual(self.refused(self.send("POST", "/api/works/lookup", body), status)["code"], code)
                self.assertEqual(sent.call_count, 0 if fetch is None else 1)

    def test_the_log_names_only_a_known_kind(self) -> None:
        with self.assertLogs("prks.server", "INFO") as logs:
            self.refused(self.send("POST", "/api/works/lookup", {"kind": "jane.doe@example.org", "value": "x"}), 400)
            self.refused(self.send("POST", "/api/works/lookup", {"kind": "isbn", "value": "x"}), 400)
        lines = [line.split("works_lookup ", 1)[1] for line in logs.output if "works_lookup" in line]
        self.assertEqual(lines, ["kind=other outcome=LOOKUP_INVALID", "kind=isbn outcome=LOOKUP_INVALID"])
        self.assertNotIn("jane.doe", "\n".join(logs.output))

    def test_a_reader_sends_no_lookup(self) -> None:
        self.user("Reader", library=self.lib, role="reader")
        with mock.patch.object(lookup, "fetch") as fetch:
            res = self.call("POST", "/api/works/lookup", body={"kind": "doi", "value": "10.1/x"},
                            cookies=self.session_cookie("Reader"), epoch=self.library_epoch())
        self.assertEqual(res.status, 403, res.raw)
        fetch.assert_not_called()
