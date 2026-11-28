"""The Import Linter fixtures cover exactly the configured contracts (#1513).

The fixtures themselves need the pinned Import Linter and run in the advisory
Import Linter job (``scripts/ci/import_contract_fixtures.py``).
"""
from __future__ import annotations

import unittest
from pathlib import Path

from scripts.ci import import_contract_fixtures as fixtures

_CONFIG = (Path(__file__).resolve().parents[1] / fixtures.CONFIG).read_text(encoding="utf-8")


class ContractTableTests(unittest.TestCase):
    def test_table_matches_the_configuration(self):
        self.assertEqual(fixtures.config_mismatches(_CONFIG), [])

    def test_every_contract_has_a_positive_fixture(self):
        for contract_id, contract in fixtures.CONTRACTS.items():
            with self.subTest(contract=contract_id):
                self.assertTrue(contract.positive)

    def test_removed_contract_fails(self):
        start = _CONFIG.index("[importlinter:contract:sync-above-domain]")
        end = _CONFIG.index("[importlinter:contract:db-below-domain]")
        problems = fixtures.config_mismatches(_CONFIG[:start] + _CONFIG[end:])
        self.assertEqual(
            problems, [f"contract sync-above-domain has fixtures but is not in {fixtures.CONFIG}"]
        )

    def test_weakened_contract_fails(self):
        cases = {
            "source": (
                "    backend.library\nforbidden_modules =",
                "forbidden_modules =",
                "contract http-on-top source_modules differ from CONTRACTS",
            ),
            "forbidden": (
                "    backend.db.migrate\n",
                "",
                "contract controllers-run-no-sql forbidden_modules differ from CONTRACTS",
            ),
            "indirect": (
                "    backend.sync\n\n",
                "    backend.sync\nallow_indirect_imports = True\n\n",
                "contract sync-above-domain allow_indirect_imports differs from CONTRACTS",
            ),
            "ignore": (
                "    backend.sync\n\n",
                "    backend.sync\nignore_imports =\n    backend.domain.** -> backend.sync\n\n",
                "contract sync-above-domain sets ignore_imports, which no fixture covers",
            ),
            "as_packages": (
                "as_packages = False\n",
                "as_packages = True\n",
                "contract controllers-skip-db-package as_packages differs from CONTRACTS",
            ),
        }
        for label, (old, new, problem) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(_CONFIG.count(old), 1)
                self.assertEqual(fixtures.config_mismatches(_CONFIG.replace(old, new)), [problem])

    def test_type_checking_option_is_pinned(self):
        weakened = _CONFIG.replace(
            "exclude_type_checking_imports = True", "exclude_type_checking_imports = False"
        )
        [problem] = fixtures.config_mismatches(weakened)
        self.assertIn("[importlinter]", problem)

    def test_unreviewed_contract_fails(self):
        extra = _CONFIG + (
            "\n[importlinter:contract:new-layer]\nname = New\ntype = forbidden\n"
            "source_modules =\n    backend.jobs\nforbidden_modules =\n    backend.pdf\n"
        )
        self.assertEqual(
            fixtures.config_mismatches(extra), ["contract new-layer has no fixture in CONTRACTS"]
        )


if __name__ == "__main__":
    unittest.main()
