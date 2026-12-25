"""Regression contracts for People index and Person profile presentation."""
import os
import json
import subprocess
import unittest
from tests.english_messages import with_english


_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PEOPLE = os.path.join(_PROJECT_DIR, "frontend", "js", "components", "people.js")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    return with_english(text) if "frontend-app" in str(path) else text


def _extract_function(src: str, name: str) -> str:
    start = src.index(f"function {name}(")
    brace = src.index("{", start)
    depth = 0
    quote = None
    escaped = False
    for index in range(brace, len(src)):
        char = src[index]
        if quote:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in ("'", '"', "`"):
            quote = char
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return src[start : index + 1]
    raise AssertionError(f"unterminated function {name}")


class FrontendPeopleTests(unittest.TestCase):
    def test_profile_dirty_predicate_detects_scalars_and_semantic_groups(self):
        src = _read(_PEOPLE)
        self.assertIn("function prksPersonProfileDraftIsDirty(ctx, person)", src)
        js = "\n".join(
            (
                "const personDateToDisplayFormat = value => String(value == null ? '' : value);",
                _extract_function(src, "prksCompareText"),
                _extract_function(src, "prksSortedUniqueIds"),
                _extract_function(src, "prksPersonGroupIdSet"),
                _extract_function(src, "prksPersonDraftFromEntity"),
                _extract_function(src, "prksPersonProfileDraftIsDirty"),
                r"""
const person = {
  id: 'P1', first_name: 'Ada', last_name: 'Alpha', aliases: 'A', about: 'Bio',
  birth_date: '1970', death_date: '', image_url: 'img', link_wikipedia: 'wiki',
  link_stanford_encyclopedia: 'sep', link_iep: 'iep', links_other: 'other',
  groups: [{ id: 2, name: 'Two' }, { id: 1, name: 'One' }]
};
const draft = prksPersonDraftFromEntity(person);
const ctx = { ui: { personProfileDraft: draft } };
const fields = ['first_name', 'last_name', 'aliases', 'about', 'birth_date', 'death_date',
  'image_url', 'link_wikipedia', 'link_stanford_encyclopedia', 'link_iep', 'links_other'];
const pristine = prksPersonProfileDraftIsDirty(ctx, person);
const scalarDirty = fields.map(key => {
  const old = draft[key]; draft[key] = old + ' changed';
  const dirty = prksPersonProfileDraftIsDirty(ctx, person);
  draft[key] = old;
  return dirty;
});
const restored = prksPersonProfileDraftIsDirty(ctx, person);
draft.groups = [{ id: '1', name: 'renamed locally' }, { id: '2', name: 'Two' }];
const reordered = prksPersonProfileDraftIsDirty(ctx, person);
draft.groups = [{ id: 1, name: 'One' }];
const removed = prksPersonProfileDraftIsDirty(ctx, person);
draft.groups = [{ id: 1 }, { id: 2 }, { id: 3 }];
const added = prksPersonProfileDraftIsDirty(ctx, person);
process.stdout.write(JSON.stringify({ pristine, scalarDirty, restored, reordered, removed, added }));
""",
            )
        )
        proc = subprocess.run(
            ["node", "-e", js], capture_output=True, text=True, check=False, timeout=15
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertFalse(result["pristine"])
        self.assertTrue(all(result["scalarDirty"]))
        self.assertFalse(result["restored"])
        self.assertFalse(result["reordered"])
        self.assertTrue(result["removed"])
        self.assertTrue(result["added"])

    def test_a_profile_link_keeps_only_an_http_or_https_address(self):
        js = "\n".join(
            (
                _extract_function(_read(_PEOPLE), "safeHttpUrl"),
                r"""
const inputs = ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x',
  '//example.test/a', 'example.test', '', ' HTTPS://example.test/a ', 'http://example.test/b'];
process.stdout.write(JSON.stringify(inputs.map(safeHttpUrl)));
""",
            )
        )
        proc = subprocess.run(
            ["node", "-e", js], capture_output=True, text=True, check=False, timeout=15
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(
            json.loads(proc.stdout),
            [None, None, None, None, None, None, None, "HTTPS://example.test/a", "http://example.test/b"],
        )

class PersonDuplicateCheckTests(unittest.TestCase):
    def test_new_person_and_quick_create_ask_before_a_same_name_person(self):
        proc = subprocess.run(
            ["node", os.path.join(_PROJECT_DIR, "tests", "browser", "run_person_duplicate_selftest.js")],
            cwd=_PROJECT_DIR,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("PASS  person duplicate check", proc.stdout)


if __name__ == "__main__":
    unittest.main()
