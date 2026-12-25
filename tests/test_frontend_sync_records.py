"""The page and the server hold the same rules for synced records, and unsent changes to them reach the pages."""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

from backend.domain.organization import folder_rules, playlist_rules
from backend.domain.people import group_rules, person_metadata_rules, role_rules
from backend.domain.research import argument_rules, concept_rules, position_rules

ROOT = Path(__file__).resolve().parents[1]
FIELDS = {
    "ARGUMENT": argument_rules.FIELDS,
    "CONCEPT": concept_rules.FIELDS,
    "FOLDER": folder_rules.FIELDS,
    "PERSON": person_metadata_rules.SYNCED_FIELDS,
    "PERSON_GROUP": group_rules.FIELDS,
    "PLAYLIST": playlist_rules.FIELDS,
    "POSITION": position_rules.FIELDS,
}
EXPORTS = r"""
const js = process.argv[1] + '/frontend/js/';
globalThis.window = globalThis;
require(js + 'i18n.js');
require(js + 'local-store.js');
for (const name of ['argument', 'concept', 'folder', 'person-metadata', 'person-group', 'playlist', 'position', 'work-role']) {
    require(js + name + '-state.js');
}
const families = JSON.parse(process.argv[2]);
const read = name => Object.fromEntries(families.map(family => [family, globalThis[name(family)]]));
process.stdout.write(JSON.stringify({
    fields: read(family => `PRKS_LOCAL_${family}_FIELDS`),
    labels: read(family => `PRKS_${family}_FIELD_LABELS`),
    playlistItems: globalThis.PRKS_LOCAL_PLAYLIST_MAX_ITEMS,
    folderTextBytes: globalThis.PRKS_MAX_FOLDER_TEXT_BYTES,
    roleTypes: globalThis.PRKS_WORK_ROLE_TYPES,
    creditBytes: globalThis.PRKS_MAX_CREDIT_NAME_BYTES,
}));
"""


class SyncedRecordRulesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        result = subprocess.run(["node", "-e", EXPORTS, str(ROOT), json.dumps(sorted(FIELDS))],
                                cwd=ROOT, capture_output=True, text=True, timeout=60, check=True)
        cls.page = json.loads(result.stdout)

    def test_the_page_changes_the_fields_that_the_server_accepts(self) -> None:
        for family, fields in FIELDS.items():
            with self.subTest(family=family):
                self.assertEqual(sorted(self.page["fields"][family]), sorted(fields))

    def test_every_field_has_a_name_for_the_user(self) -> None:
        """A refused change of a record that is no longer cached shows only this name."""
        for family, fields in FIELDS.items():
            for field in fields:
                with self.subTest(family=family, field=field):
                    label = self.page["labels"][family].get(field)
                    self.assertTrue(label)
                    self.assertNotRegex(label, r"[_.]")

    def test_the_limits_are_the_same(self) -> None:
        self.assertEqual(self.page["playlistItems"], playlist_rules.MAX_ITEMS)
        self.assertEqual(self.page["folderTextBytes"], folder_rules.MAX_TEXT_BYTES)
        self.assertEqual(self.page["creditBytes"], role_rules.MAX_CREDIT_NAME_BYTES)

    def test_the_role_types_are_the_same(self) -> None:
        self.assertEqual(self.page["roleTypes"], list(role_rules.ROLE_TYPES))


class SyncedRecordSelftests(unittest.TestCase):
    def run_selftest(self, name: str, passed: str) -> None:
        result = subprocess.run(["node", str(ROOT / "tests" / "browser" / f"run_{name}_selftest.js")],
                                cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(passed, result.stdout)

    def test_arguments(self) -> None:
        self.run_selftest("argument_sync", "argument checks passed")

    def test_person_groups(self) -> None:
        self.run_selftest("person_group_sync", "person group checks passed")

    def test_person_profiles(self) -> None:
        self.run_selftest("person_metadata_sync", "person profile checks passed")

    def test_the_person_editor_saves_only_what_changed(self) -> None:
        self.run_selftest("person_profile_save", "person profile save checks passed")

    def test_playlists(self) -> None:
        self.run_selftest("playlist_sync", "playlist checks passed")

    def test_playlist_acknowledgements_keep_the_cached_pages_correct(self) -> None:
        self.run_selftest("playlist_ack_dispatch", "Playlist ACK-through-sync checks passed")

    def test_positions(self) -> None:
        self.run_selftest("position_sync", "position checks passed")

    def test_the_tag_vocabulary(self) -> None:
        self.run_selftest("tag_vocabulary", "tag vocabulary checks passed")

    def test_a_deletion_never_overtakes_a_change_that_may_have_arrived(self) -> None:
        self.run_selftest("delete_ordering", "delete ordering checks passed")

    def test_unsent_changes_reach_the_rows_on_the_page(self) -> None:
        self.run_selftest("pending_page_rows", "pending page rows checks passed")


if __name__ == "__main__":
    unittest.main()
