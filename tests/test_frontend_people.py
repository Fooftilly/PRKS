"""Regression contracts for People index and Person profile presentation."""
import os
import json
import subprocess
import unittest
from tests.english_messages import with_english


_PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PEOPLE = os.path.join(_PROJECT_DIR, "frontend", "js", "components", "people.js")
_CSS = os.path.join(_PROJECT_DIR, "frontend", "css", "style.css")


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
    def test_people_creation_uses_canonical_modal_from_header_and_true_empty(self):
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PeopleIndexRoute.vue"
        ))
        intents = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "intents.ts"
        ))
        self.assertIn("New Person", vue)
        self.assertIn("open('person-modal')", intents)
        self.assertIn('id="prks-people-empty-new"', vue)
        self.assertIn("No people yet.", vue)
        self.assertIn("No people match your search.", vue)
        self.assertIn("No people with the", vue)
        self.assertLess(vue.index("roleEmpty"), vue.index("searchMiss"))
        search_empty = next(line for line in vue.splitlines() if "No people match your search." in line)
        self.assertNotIn("person-modal", search_empty)

    def test_rows_show_research_context_not_reference_completion(self):
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PeopleIndexRoute.vue"
        ))
        self.assertIn("person-card-about", vue)
        self.assertIn("prks-people-list__roles", vue)
        self.assertIn("groupHref(group.id)", vue)
        self.assertIn("`#/people/groups/${encodeURIComponent(id)}`", vue)
        self.assertNotIn("personExternalRefsSummary", vue)
        self.assertNotIn("prks-people-list__refs", vue)
        self.assertNotIn("No biography or links yet.", vue)
        self.assertIn("-webkit-line-clamp: 2", _read(_CSS))

    def test_people_search_runtime_state_is_local_to_its_rendered_root(self):
        src = _read(_PEOPLE)
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PeopleIndexRoute.vue"
        ))
        self.assertNotIn("window.__prksPeopleLibraryState", src)
        self.assertNotIn("window.__prksPeopleLibraryState", vue)
        self.assertNotIn("root.__prksPeopleLibraryState", src)
        self.assertNotIn("function prksRerenderPeopleListOnly", src)
        self.assertNotIn("function prksPeopleListInnerHtml", src)
        self.assertIn("PEOPLE_LIBRARY_FILTER_KEY as FILTER_KEY", vue)
        self.assertIn("const query = ref(readFilter())", vue)
        self.assertLess(vue.index("roleEmpty"), vue.index("searchMiss"))

    def test_role_route_hides_redundant_role_and_keeps_other_roles(self):
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PeopleIndexRoute.vue"
        ))
        self.assertIn("person.roles.filter((item) => item !== role)", vue)
        self.assertIn("function visibleRoles", vue)

    def test_profile_uses_anchor_groups_and_local_relationship_action(self):
        src = _read(_PEOPLE)
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PersonDetailRoute.vue"
        ))
        view = src.split("function prksPersonViewRecord", 1)[1].split(
            "function prksRefreshPersonDetailMain", 1
        )[0]
        self.assertIn(':href="`#/people/groups/${encodeURIComponent(group.id)}`"', vue)
        self.assertIn("Edit relationships", vue)
        self.assertIn("person-profile__works-action", vue)
        self.assertIn("projection.worksEditing ? 'check' : 'pencil'", vue)
        self.assertIn("projection.worksEditing ? undefined : t('Edit relationships')", vue)
        self.assertRegex(vue, r'@click="onToggleWorks"\s*>\s*Done\s*</PrksButton>')
        self.assertNotIn("toUpperCase()", vue)
        self.assertIn("join(' · ')", view)
        self.assertNotIn("${credit} (${roleList.join(', ')})", view)

    def test_sidebar_demotes_advanced_actions_and_edit_form_is_grouped(self):
        src = with_english(_read(_PEOPLE))
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PersonDetailRoute.vue"
        ))
        sidebar = src.split("function renderPersonProfileDetailsSidebarHtml", 1)[1].split(
            "const PRKS_PERSON_PROFILE_FIELDS", 1
        )[0]
        direct, advanced = sidebar.split('<details class="person-sidebar__advanced"', 1)
        self.assertIn('data-prks-action="person-template"', direct)
        self.assertIn('data-prks-action="person-view-graph"', direct)
        self.assertIn("Merge or delete", advanced)
        self.assertIn('data-prks-action="person-merge"', advanced)
        self.assertIn("Edit using template", sidebar)
        self.assertIn("Delete person", advanced)
        self.assertIn('disabled aria-describedby="person-sidebar-unlink-hint"', sidebar)
        self.assertIn("Unlink all files to delete this person.", advanced)
        self.assertNotIn("Edit works", sidebar)
        for heading in ("Identity", "Biography", "Dates", "Portrait", "References", "Groups"):
            self.assertIn(f">{heading}</h4>", vue)
        self.assertIn("person-edit-footer", vue)
        self.assertIn('id="pd-save-btn"', vue)
        self.assertNotIn("person-groups-fieldset__action\" onclick=\"savePersonProfile", vue)

    def test_profile_editor_is_tab_context_draft_owned(self):
        src = _read(_PEOPLE)
        vue = _read(os.path.join(
            _PROJECT_DIR, "frontend-app", "src", "features", "people", "PersonDetailRoute.vue"
        ))
        groups = _read(os.path.join(_PROJECT_DIR, "frontend", "js", "components", "people-groups.js"))
        self.assertIn("function prksEnsurePersonProfileDraft(ctx, person)", src)
        self.assertNotIn("function prksMountPersonProfileEditor(ctx, person)", src)
        self.assertNotIn("function renderPersonProfileEditFormHtml", src)
        self.assertIn(':data-person-edit-id="person.id"', vue)
        self.assertIn("function prksSyncPersonProfileDraftFromEditor(ctx, editor, personId, generation)", src)
        for field in (
            "first_name",
            "last_name",
            "aliases",
            "about",
            "birth_date",
            "death_date",
            "image_url",
            "link_wikipedia",
            "link_stanford_encyclopedia",
            "link_iep",
            "links_other",
        ):
            self.assertIn(field, src)
        self.assertNotIn("prksGetPersonEditGroupIdsFromDom", src + groups)
        self.assertIn("prksMountPersonProfileGroupPicker(ctx, person, editor)", groups)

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
