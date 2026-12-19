"""Every place that names the kinds of security notice names the same set."""

from __future__ import annotations

import re
import typing
import unittest
from pathlib import Path

from backend.api_contract.identity import AccountNotice, DismissNoticesRequest
from backend.domain.identity import account_notices
from backend.domain.identity.account_notices import MAX_VERSION, Notice

ROOT = Path(__file__).resolve().parents[1]


def _keys_of(path: str) -> set[str]:
    text = (ROOT / path).read_text(encoding="utf-8")
    block = re.search(r"NOTICE_KEYS = \{(.*?)\}", text, re.S)
    assert block is not None, path
    return set(re.findall(r"^\s*([a-z_]+): 'account\.notices\.", block.group(1), re.M))


class NoticeKindTests(unittest.TestCase):
    def test_the_schema_contract_and_both_pages_know_every_kind(self) -> None:
        kinds = {notice.value for notice in Notice}
        schema = (ROOT / "backend/db/schema/020_identity.sql").read_text(encoding="utf-8")
        check = re.search(r"kind\s+text NOT NULL CHECK \(kind IN \((.*?)\)\)", schema, re.S)
        assert check is not None
        self.assertEqual(set(re.findall(r"'([a-z_]+)'", check.group(1))), kinds)
        self.assertEqual(set(typing.get_args(AccountNotice.model_fields["kind"].annotation)), kinds)
        self.assertEqual(_keys_of("frontend/js/sign-in.js"), kinds)
        self.assertEqual(_keys_of("frontend-app/src/api/account.ts"), kinds)

    def test_a_dismissal_names_at_most_one_version_per_kind(self) -> None:
        limits = [rule.max_length for rule in DismissNoticesRequest.model_fields["versions"].metadata
                  if hasattr(rule, "max_length")]
        self.assertEqual(limits, [len(Notice)])

    def test_the_upsert_restarts_after_the_notice_lifetime(self) -> None:
        self.assertEqual(account_notices.NOTICE_LIFETIME.days, 90)
        self.assertIn("interval '90 days'", account_notices.UPSERT_SQL)

    def test_the_sequence_stops_at_the_highest_exact_browser_number(self) -> None:
        schema = (ROOT / "backend/db/schema/020_identity.sql").read_text(encoding="utf-8")
        self.assertIn(f"CREATE SEQUENCE prks.account_notice_seq MAXVALUE {MAX_VERSION};", schema)
        self.assertEqual(MAX_VERSION, 9007199254740991)


if __name__ == "__main__":
    unittest.main()
