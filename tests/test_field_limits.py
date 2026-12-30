"""The durable store refuses what the server would refuse (#370).

A create is sent after its dialog closed. A value over a server limit would
then be refused with nobody watching, so the store holds the same limits.
"""

import json
import pathlib
import subprocess
import unittest

from backend.domain.notes import rules as free_note_rules
from backend.domain.organization import folder_rules, playlist_rules, tag_rules
from backend.domain.people import group_rules, role_rules
from backend.domain.projects import rules as project_rules
from backend.domain.projects import sync_rules as project_sync_rules
from backend.domain.research import argument_rules, concept_rules, position_rules
from backend.domain.research import rules as research_rules
from backend.domain.works import lifecycle_rules, metadata_rules, note_rules

ROOT = pathlib.Path(__file__).resolve().parents[1]

_LIMITS_JS = """
const store = require(process.argv[1] + '/frontend/js/local-store.js');
process.stdout.write(JSON.stringify(store.PRKS_LOCAL_FIELD_LIMITS));
"""


# The other fields of a paper copy are held by an allowlist and a date codec.
LIMITED_REFERENCE_FIELDS = tuple(field for field in lifecycle_rules.REFERENCE_FIELDS
                                 if metadata_rules.SYNCED_FIELDS[field] is not None)

_REFUSALS_JS = """
const store = require(process.argv[1] + '/frontend/js/local-store.js');
const cases = JSON.parse(require('fs').readFileSync(0).toString('utf8'));
process.stdout.write(JSON.stringify(cases.map(c => store.prksServerRuleRefusal(c[0], c[1]))));
"""


def store_refusals(cases):
    proc = subprocess.run(['node', '-e', _REFUSALS_JS, str(ROOT)], input=json.dumps(cases),
                          cwd=ROOT, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(proc.stdout + proc.stderr)
    return json.loads(proc.stdout)


def store_limits():
    proc = subprocess.run(['node', '-e', _LIMITS_JS, str(ROOT)],
                          cwd=ROOT, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(proc.stdout + proc.stderr)
    return json.loads(proc.stdout)


def values(limit, unit):
    """Whitespace, control characters and both sides of the limit."""
    unit_char = "\u00fc" if unit == "bytes" else "a"
    fit = limit // 2 if unit == "bytes" else limit
    half = fit // 2
    out = [
        "", " ", "\x85", "\ufeff", "\u3000", "a", " a ", "\x85a\x85", "\ufeffa\ufeff", "\x1ca\x1f",
        "a\tb", "a\nb", "a\rb", "a\x0bb", "a\x0cb", "a\x00b", "a\x08b", "a\x0eb", "a\x7fb",
        "a\u2028b", "a\u200bb", "a  \u00a0 b", "e\u0301",
        unit_char * fit, unit_char * (fit + 1), "\U0001f600" * (fit // 2), "\U0001f600" * (fit // 2 + 1),
        "  " + unit_char * fit + "\x85", "\ufeff" + unit_char * fit,
        "a" * half + "\x85\x85" + "b" * (fit - half - 1), "a" * half + "\ufeff\ufeff" + "b" * (fit - half - 1),
        "a" * half + "\x1c\x1d" + "b" * (fit - half - 1), "a" * half + "\t \n" + "b" * (fit - half - 1),
        "e\u0301" * (fit // 2), "e\u0301" * fit, "\u212b" * fit, "\u212b" * (fit + 1),
    ]
    return out


def entity(prefix):
    return prefix + "-" + "0" * 31 + "1"


def create(validate, operation, prefix, payload):
    return operation, validate, lambda field, value: {
        "operation": operation, "entity_id": entity(prefix), "base_revision": None,
        "payload": dict(payload, **{field: value})}


def set_field(validate, operation, prefix):
    return operation, validate, lambda field, value: {
        "operation": operation, "entity_id": entity(prefix), "base_revision": 1,
        "payload": {"field": field, "value": value}}


def set_fields(validate, operation, prefix):
    payload = {} if prefix == "RP" else {"project_id": entity("RP")}
    return operation, validate, lambda field, value: {
        "operation": operation, "entity_id": entity(prefix), "base_revision": 1,
        "payload": dict(payload, fields={field: value})}


def credit():
    return "CREATE_WORK", lambda op: lifecycle_rules.canonical_create_payload(op["payload"]), lambda _field, value: {
        "operation": "CREATE_WORK", "entity_id": entity("W"), "base_revision": None,
        "payload": dict(WORK_CREATE, roles=[{"person_id": entity("P"), "role_type": "Author", "credit_name": value}])}


def identity():
    return "SET_CONCEPT_IDENTITY", concept_rules.validate_identity, lambda field, value: {
        "operation": "SET_CONCEPT_IDENTITY", "entity_id": entity("C"), "base_revision": 1,
        "payload": {"name": "Kept", "aliases": [value]} if field == "alias" else {"name": value, "aliases": []}}


WORK_CREATE = {
    "title": "T", "status": "", "doc_type": "", "abstract": "", "author_text": "", "year": "",
    "published_date": "", "urldate": "", "private_notes": "", "thumb_url": "", "folder_id": "",
    "playlist_id": "", "roles": [], "source": {"kind": "video", "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"},
}

PROJECT_TEXT = {"title": project_rules.TITLE_MAX, "purpose": project_rules.PURPOSE_MAX,
                "description": project_rules.DESCRIPTION_MAX, "scope": project_rules.SCOPE_MAX}
QUESTION_TEXT = {"statement": project_rules.STATEMENT_MAX, "notes": project_rules.NOTES_MAX,
                 "resolution": project_rules.RESOLUTION_MAX}
LINK_TEXT = {"locator": project_rules.LOCATOR_MAX, "note": project_rules.LINK_NOTE_MAX}

# Each operation, the server validator it reaches, and its text fields.
OPERATIONS = [
    (create(folder_rules.validate_create, "CREATE_FOLDER", "F",
            {"title": "T", "description": "", "private_notes": "", "parent_id": ""}),
     {"title": 200, "description": 4000, "private_notes": 4000}, "bytes"),
    (set_field(folder_rules.validate_field, "SET_FOLDER_FIELD", "F"),
     {"title": 200, "description": 4000, "private_notes": 4000}, "bytes"),
    (create(playlist_rules.validate_create, "CREATE_PLAYLIST", "PL",
            {"title": "T", "description": "", "original_url": ""}),
     {"title": 300, "description": 4000, "original_url": 4000}, "bytes"),
    (set_field(playlist_rules.validate_field, "SET_PLAYLIST_FIELD", "PL"),
     {"title": 300, "description": 4000, "original_url": 4000}, "bytes"),
    (create(group_rules.validate_create, "CREATE_PERSON_GROUP", "PG",
            {"name": "N", "description": "", "parent_id": ""}),
     {"name": 200, "description": 2000}, "bytes"),
    (set_field(group_rules.validate_field, "SET_PERSON_GROUP_FIELD", "PG"),
     {"name": 200, "description": 2000}, "bytes"),
    (create(tag_rules.validate_create, "CREATE_TAG", "T", {"name": "N", "color": "#123456"}),
     {"name": 200}, "bytes"),
    (set_field(tag_rules.validate_field, "SET_TAG_FIELD", "T"), {"name": 200}, "bytes"),
    (create(concept_rules.validate_create, "CREATE_CONCEPT", "C", {"name": "N", "description": ""}),
     {"name": 160, "description": 100_000}, "chars"),
    (identity(), {"name": 160, "alias": 160}, "chars"),
    (set_field(concept_rules.validate_field, "SET_CONCEPT_FIELD", "C"), {"description": 100_000}, "chars"),
    (create(position_rules.validate_create, "CREATE_POSITION", "P", {"name": "N", "description": ""}),
     {"name": 240, "description": 100_000}, "chars"),
    (set_field(position_rules.validate_field, "SET_POSITION_FIELD", "P"),
     {"name": 240, "description": 100_000}, "chars"),
    (create(argument_rules.validate_create, "CREATE_ARGUMENT", "A",
            {"name": "N", "kind": "argument", "main_text": "", "sources": [], "targets": []}),
     {"name": 200, "main_text": 100_000}, "chars"),
    (set_field(argument_rules.validate_field, "SET_ARGUMENT_FIELD", "A"),
     {"name": 200, "main_text": 100_000}, "chars"),
    (create(project_sync_rules.validate_create_project, "CREATE_PROJECT", "RP",
            {"title": "T", "purpose": "", "description": "", "scope": "", "state": "active"}), PROJECT_TEXT, "chars"),
    (set_fields(project_sync_rules.validate_set_project, "SET_PROJECT_FIELDS", "RP"), PROJECT_TEXT, "chars"),
    (create(project_sync_rules.validate_create_question, "CREATE_PROJECT_QUESTION", "RQ",
            {"project_id": entity("RP"), "statement": "S", "notes": "", "state": "open", "resolution": "",
             "kind": "question", "parent_question_id": None}), QUESTION_TEXT, "chars"),
    (set_fields(project_sync_rules.validate_set_question, "SET_PROJECT_QUESTION_FIELDS", "RQ"),
     QUESTION_TEXT, "chars"),
    (create(project_sync_rules.validate_create_link, "CREATE_PROJECT_LINK", "RL",
            {"project_id": entity("RP"), "question_id": None, "role": "related",
             "target": {"type": "work", "id": entity("W")}, "locator": "", "note": ""}), LINK_TEXT, "chars"),
    (set_fields(project_sync_rules.validate_set_link, "SET_PROJECT_LINK_FIELDS", "RL"), LINK_TEXT, "chars"),
    (create(lambda op: lifecycle_rules.canonical_create_payload(op["payload"]), "CREATE_WORK", "W", WORK_CREATE),
     {"title": 64 * 1024, "abstract": 1024 * 1024, "author_text": 64 * 1024,
      "private_notes": note_rules.MAX_PRIVATE_NOTE_UTF8_BYTES}, "bytes"),
    (create(lambda op: lifecycle_rules.canonical_create_payload(op["payload"]), "CREATE_WORK", "W", WORK_CREATE),
     # Unlimited fields: 0 only selects the whitespace and control-character values.
     {"year": 50, "published_date": 40, "urldate": 0}, "chars"),
    (create(lambda op: lifecycle_rules.canonical_create_payload(op["payload"]), "CREATE_WORK", "W", WORK_CREATE),
     {"thumb_url": lifecycle_rules.MAX_THUMB_URL_BYTES}, "bytes"),
    (create(lambda op: lifecycle_rules.canonical_create_payload(op["payload"]), "CREATE_WORK", "W",
            dict(WORK_CREATE, source=None)),
     {field: metadata_rules.SYNCED_FIELDS[field] for field in LIMITED_REFERENCE_FIELDS}, "chars"),
    (credit(), {"credit_name": role_rules.MAX_CREDIT_NAME_BYTES}, "bytes"),
]


def server_accepts(validate, op):
    try:
        validate(op)
    except ValueError:
        return False
    return True


class FieldLimitsTests(unittest.TestCase):
    def test_the_store_refuses_exactly_what_the_server_refuses(self):
        cases = []
        for (operation, validate, envelope), fields, unit in OPERATIONS:
            for field, limit in fields.items():
                for value in values(limit, unit):
                    cases.append((operation, field, value, server_accepts(validate, envelope(field, value)),
                                  envelope(field, value)["payload"]))
        refusals = store_refusals([[c[0], c[4]] for c in cases])
        differ = [(c[0], c[1], c[2][:40], len(c[2]), c[3]) for c, refusal in zip(cases, refusals)
                  if (refusal is None) != c[3]]
        self.assertEqual(differ, [])

    def test_a_concept_definition_edit_follows_the_domain_rule(self):
        def domain_accepts(value):
            try:
                research_rules._optional_markdown(value, max_len=research_rules.CONCEPT_DEFINITION_MAX)
            except research_rules.ResearchError:
                return False
            return True

        _, validate, envelope = set_field(concept_rules.validate_field, "SET_CONCEPT_FIELD", "C")
        texts = values(research_rules.CONCEPT_DEFINITION_MAX, "chars")
        texts += [f"a{chr(code)}b" for code in (*range(0x20), 0x7f)]
        ops = [envelope("description", text) for text in texts]
        expected = [domain_accepts(text) for text in texts]
        self.assertIn(False, expected)
        self.assertEqual([server_accepts(validate, op) for op in ops], expected)
        self.assertEqual([refusal is None for refusal in store_refusals(
            [["SET_CONCEPT_FIELD", op["payload"]] for op in ops])], expected)

    def test_the_store_holds_the_server_limits(self):
        def rule(limit, unit, read, required=False, plain=False):
            return {"max": limit, "unit": unit, "read": read, "required": required, "plain": plain}

        def text(field_set, limit):
            return {field: rule(limit, "bytes", "strip") for field in field_set}

        folder = {"title": rule(folder_rules.MAX_TITLE_BYTES, "bytes", "strip")}
        folder.update(text(("description", "private_notes"), folder_rules.MAX_TEXT_BYTES))
        playlist = {"title": rule(playlist_rules.MAX_TITLE_BYTES, "bytes", "strip")}
        playlist.update(text(("description", "original_url"), playlist_rules.MAX_TEXT_BYTES))
        self.assertEqual(store_limits(), {
            "folder": folder,
            "playlist": playlist,
            "group": {"name": rule(group_rules.MAX_NAME_BYTES, "bytes", "strip", required=True),
                      "description": rule(group_rules.MAX_DESCRIPTION_BYTES, "bytes", "strip")},
            "tag": {"name": rule(tag_rules.MAX_NAME_BYTES, "bytes", "strip", required=True)},
            "concept": {"name": rule(research_rules.CONCEPT_NAME_MAX, "chars", "nfc-words", True, True),
                        "description": rule(research_rules.CONCEPT_DEFINITION_MAX, "chars", "raw", plain=True)},
            "concept-field": {"description": rule(research_rules.CONCEPT_DEFINITION_MAX, "chars", "raw", plain=True)},
            "position": {"name": rule(research_rules.POSITION_NAME_MAX, "chars", "words", True, True),
                         "description": rule(research_rules.POSITION_DESCRIPTION_MAX, "chars", "raw", plain=True)},
            "argument": {"name": rule(research_rules.ARGUMENT_NAME_MAX, "chars", "words", True, True),
                         "main_text": rule(research_rules.ARGUMENT_TEXT_MAX, "chars", "raw", plain=True)},
            "project": {"title": rule(project_rules.TITLE_MAX, "chars", "words", True, True)}
            | {field: rule(PROJECT_TEXT[field], "chars", "raw", plain=True)
               for field in ("purpose", "description", "scope")},
            "project-question": {"statement": rule(project_rules.STATEMENT_MAX, "chars", "words", True, True)}
            | {field: rule(QUESTION_TEXT[field], "chars", "raw", plain=True) for field in ("notes", "resolution")},
            "project-link": {"locator": rule(project_rules.LOCATOR_MAX, "chars", "words", plain=True),
                             "note": rule(project_rules.LINK_NOTE_MAX, "chars", "raw", plain=True)},
            "note": {"title": rule(free_note_rules.TITLE_MAX, "chars", "words", plain=True),
                     "text": rule(note_rules.MAX_RESEARCH_NOTE_UTF8_BYTES, "bytes", "raw", plain=True)},
            "work": {field: rule(metadata_rules.SYNCED_FIELDS[field],
                                 "bytes" if field in metadata_rules.BYTE_LIMITED_FIELDS else "chars", "strip")
                     for field in ("title", "abstract", "author_text", "year", "published_date",
                                   *LIMITED_REFERENCE_FIELDS)}
            | {"thumb_url": rule(lifecycle_rules.MAX_THUMB_URL_BYTES, "bytes", "raw"),
               "credit_name": rule(role_rules.MAX_CREDIT_NAME_BYTES, "bytes", "raw"),
               "private_notes": rule(note_rules.MAX_PRIVATE_NOTE_UTF8_BYTES, "bytes", "strip")},
        })

    def test_every_limited_text_field_is_a_server_field(self):
        limits = store_limits()
        self.assertEqual(set(limits["folder"]), set(folder_rules.CREATE_FIELDS) - {"parent_id"})
        self.assertEqual(set(limits["playlist"]), set(playlist_rules.FIELDS))
        self.assertEqual(set(limits["group"]), set(group_rules.FIELDS) - {"parent_id"})


if __name__ == "__main__":
    unittest.main()
