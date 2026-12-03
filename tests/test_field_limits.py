"""The durable store refuses what the server would refuse (#370).

A create is sent after its dialog closed. A value over a server limit would
then be refused with nobody watching, so the store holds the same limits.
"""

import json
import pathlib
import subprocess
import unittest

from backend.domain.organization import folder_rules, playlist_rules, tag_rules
from backend.domain.people import group_rules
from backend.domain.research import rules as research_rules

ROOT = pathlib.Path(__file__).resolve().parents[1]

_LIMITS_JS = """
const store = require(process.argv[1] + '/frontend/js/local-store.js');
process.stdout.write(JSON.stringify(store.PRKS_LOCAL_FIELD_LIMITS));
"""


def store_limits():
    proc = subprocess.run(['node', '-e', _LIMITS_JS, str(ROOT)],
                          cwd=ROOT, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(proc.stdout + proc.stderr)
    return json.loads(proc.stdout)


class FieldLimitsTests(unittest.TestCase):
    def test_the_store_holds_the_server_limits(self):
        def text(field_set, limit):
            return {field: [limit, 'bytes'] for field in field_set}

        folder = {"title": [folder_rules.MAX_TITLE_BYTES, 'bytes']}
        folder.update(text(("description", "private_notes"), folder_rules.MAX_TEXT_BYTES))
        playlist = {"title": [playlist_rules.MAX_TITLE_BYTES, 'bytes']}
        playlist.update(text(("description", "original_url"), playlist_rules.MAX_TEXT_BYTES))
        self.assertEqual(store_limits(), {
            "folder": folder,
            "playlist": playlist,
            "group": {"name": [group_rules.MAX_NAME_BYTES, 'bytes'],
                      "description": [group_rules.MAX_DESCRIPTION_BYTES, 'bytes']},
            "tag": {"name": [tag_rules.MAX_NAME_BYTES, 'bytes']},
            "concept": {"name": [research_rules.CONCEPT_NAME_MAX, 'nfc-chars']},
            "position": {"name": [research_rules.POSITION_NAME_MAX, 'chars']},
            "argument": {"name": [research_rules.ARGUMENT_NAME_MAX, 'chars']},
        })

    def test_every_limited_text_field_is_a_server_field(self):
        limits = store_limits()
        self.assertEqual(set(limits["folder"]), set(folder_rules.FIELDS) - {"parent_id"})
        self.assertEqual(set(limits["playlist"]), set(playlist_rules.FIELDS))
        self.assertEqual(set(limits["group"]), set(group_rules.FIELDS) - {"parent_id"})


if __name__ == "__main__":
    unittest.main()
