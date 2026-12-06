"""Concepts: the client half, and its parity with the server."""
import pathlib
import re
import subprocess
import unittest

from backend.domain.research import concept_rules
from backend.sync import envelope

ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND = ROOT / 'frontend' / 'js'

_REASON_JS = """
require(process.argv[1].replace(/sync-diagnostics\\.js$/, 'i18n.js'));
require(process.argv[1]);
const [entity_type, operation, code] = process.argv.slice(2);
const change = globalThis.prksRefusedChange({ operation, entity_type, entity_id: 'X-1', payload: {},
    status: 'conflict', server_result: { code } });
process.stdout.write(change.why);
"""


def refusal_reason(entity_type, operation, code):
    """The reason Diagnostics gives for one refused operation."""
    proc = subprocess.run(['node', '-e', _REASON_JS, str(FRONTEND / 'sync-diagnostics.js'),
                           entity_type, operation, code],
                          capture_output=True, text=True, timeout=60, check=True)
    return proc.stdout


def js_string_list(source, name):
    body = source[source.index(name):]
    body = body[: body.index(']')]
    return re.findall(r"'([a-z_]+)'", body)


class ConceptSyncFrontendTests(unittest.TestCase):
    def setUp(self):
        self.store = (FRONTEND / 'local-store.js').read_text()
        self.state = (FRONTEND / 'concept-state.js').read_text()
        self.backend = (ROOT / 'backend' / 'domain' / 'research' / 'concept_rules.py').read_text()
        self.domain = (ROOT / 'backend' / 'domain' / 'research' / 'concepts.py').read_text()

    def domain_function(self, name):
        at = self.domain.index('\ndef %s(' % name)
        return self.domain[at: self.domain.index('\ndef ', at + 5)]

    def test_runtime_selftests(self):
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' / 'run_concept_sync_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=180)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('checks passed', proc.stdout)

    def test_concept_detail_skips_catalogue_only_without_pending_hierarchy(self):
        """Real app.js fast path preserves parent-intent, conflict and stale guards."""
        proc = subprocess.run(
            ['node', str(ROOT / 'tests' / 'browser' /
                         'run_concept_detail_catalogue_selftest.js')],
            cwd=ROOT, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('catalogue fast-path checks passed', proc.stdout)

    def test_an_acknowledged_definition_lands_before_its_revision(self):
        """#568: the shown text moves first, then the editor's base, whose text
        and revision are written together in the one state entry."""
        runtime = (FRONTEND / 'offline-runtime.js').read_text()
        at = runtime.index('async function reconcileConceptField(')
        body = runtime[at: runtime.index('async function reconcileConceptIdentity(', at)]
        text = body.index("patchProvenEntity('concept', id")
        rows = body.index('patchProvenList(CONCEPTS_LIST_KEY')
        revision = body.index("patchEntity('concept-state', id")
        self.assertLess(text, revision)
        self.assertLess(rows, revision)
        self.assertIn('next.fields[field] = { value: value, revision: result.server_revision }',
                      body[revision:])

    def test_the_definition_base_is_read_from_one_entry(self):
        """#568: text from the Concept detail and a revision from the state are
        two reads, one of which can fall back to an older cache."""
        at = self.state.index('async function acknowledgedConceptFields(')
        body = self.state[at: self.state.index('\n    }\n', at)]
        self.assertNotIn("prksOfflineReadEntity('concept'", body)

    def test_the_definition_editor_saves_against_its_opening_base(self):
        """#568: the Vue Definition editor reads its base when it opens."""
        intents = (ROOT / 'frontend-app' / 'src' / 'features' / 'concepts'
                   / 'intents.ts').read_text()
        at = intents.index('async editDefinition(')
        body = intents[at: intents.index('async editAliases(', at)]
        self.assertLess(body.index('prksBeginConceptDefinitionEdit'), body.index('promptText('))
        self.assertIn('definitionEdit: session', body)

    def test_rename_saves_against_the_session_its_prompt_opened_on(self):
        """The Vue Rename prompt opens on a pinned identity, as the alias editor does."""
        intents = (ROOT / 'frontend-app' / 'src' / 'features' / 'concepts'
                   / 'intents.ts').read_text()
        at = intents.index('async rename(')
        body = intents[at: intents.index('async remove(', at)]
        self.assertLess(body.index('prksBeginConceptAliasesEdit'), body.index('promptText('))
        self.assertIn('identityEdit: session', body)

    def test_the_two_sides_synchronize_the_same_fields(self):
        client = js_string_list(self.store, 'const CONCEPT_FIELDS =')
        self.assertEqual(sorted(client), sorted(concept_rules.FIELDS))
        labels = self.state[self.state.index('const LABELS = Object.freeze({'):]
        labels = labels[: labels.index('});')]
        for field in concept_rules.FIELDS:
            with self.subTest(field=field):
                self.assertRegex(labels, r'\b%s:' % field)

    def test_every_family_is_registered_on_both_sides(self):
        families = {'CREATE_CONCEPT', 'SET_CONCEPT_FIELD', 'SET_CONCEPT_IDENTITY',
                    'SET_CONCEPT_PARENTS', 'DELETE_CONCEPT'}
        self.assertTrue(families <= set(envelope.supported_operations()))
        runtime = (FRONTEND / 'sync-runtime.js').read_text()
        diagnostics = (FRONTEND / 'sync-diagnostics.js').read_text()
        for family in families:
            with self.subTest(family=family):
                self.assertIn("'%s'" % family, self.store)
                self.assertIn('%s:' % family, runtime)
                self.assertIn(family, diagnostics)

    def test_construction_mints_a_permanent_distributed_id(self):
        at = self.store.index('function createConcept(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn("generateEntityId('C', uuid)", body)
        self.assertIn('base_revision: null', body)
        self.assertIn('is_distributed(op["entity_id"], "C")', self.backend)

    def test_a_concept_has_no_placeholder_name(self):
        """Unlike a Folder or a Playlist, a Concept's name IS its identity, so
        inventing one would invent a key note resolution then has to honour."""
        at = self.store.index('function createConcept(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn('A concept needs a name.', body)
        self.assertNotIn("'Untitled", body)

    def test_name_and_aliases_are_one_aggregate(self):
        """Renaming keeps the old name reachable as an alias, so a rename writes
        into the set an alias edit changes. Splitting them would let each
        silently overwrite the other's half."""
        self.assertEqual(concept_rules.IDENTITY_SCOPE_TYPE, 'concept-identity')
        self.assertNotIn('name', concept_rules.FIELDS)
        # One operation carries both.
        at = self.store.index('function setConceptIdentity(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn('payload: { name: desiredName, aliases: desiredAliases }', body)
        self.assertIn("r.operation === 'SET_CONCEPT_IDENTITY'", body)
        # And the server keeps the old name when the identity moves.
        server = self.domain_function('set_identity')
        self.assertIn('wanted.append((old_name, old_key))', server)
        # Both API wrappers reach the one family.
        api = (FRONTEND / 'api.js').read_text()
        for fn in ('async function updateConcept(', 'async function putConceptAliases('):
            at = api.index(fn)
            self.assertIn('prksSetConceptIdentityDurably(', api[at: api.index('\n}', at)])

    def test_identity_is_not_converged_by_an_equal_name(self):
        """Two devices that gave one Concept different alias sets made two
        claims about what it IS; the names agreeing says nothing."""
        body = self.domain_function('apply_identity_operation')
        self.assertIn('    if base_revision < revision:\n', body)
        self.assertNotIn('and', body.split('if base_revision < revision')[1].split('\n')[0])

    def test_parents_are_one_aggregate_converged_on_the_set(self):
        """A SET: two devices that chose the same parents made the same
        decision, whatever order they wrote them in."""
        self.assertEqual(concept_rules.PARENTS_SCOPE_TYPE, 'concept-parents')
        at = self.store.index('function setConceptParents(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn('const sameSet = list =>', body)
        self.assertIn('if (sameSet(observed.parent_ids)) { setResult(null); return; }', body)
        server = self.domain_function('apply_parents_operation')
        self.assertIn('set(desired) != set(present)', server)

    def test_a_hierarchy_edge_advances_both_ends(self):
        """A parent renders its children from the same table, so a device
        holding that page has to be able to discover it was overtaken."""
        body = self.domain_function('set_parents')
        self.assertIn('moved = present ^ set(wanted)', body)
        self.assertIn('(PARENTS_SCOPE_TYPE, other) for other in moved | {concept_id}', body)
        self.assertIn('revisions.advance(scope, scope_type, scope_id)', body)

    def test_a_parent_created_here_is_waited_for(self):
        at = self.store.index('function setConceptParents(')
        body = self.store[at: self.store.index('\n        /**', at)]
        self.assertIn('conceptCreationDependency(rows, pid,', body)
        self.assertIn('depends_on: waitFor', body)

    def test_deletion_cancels_only_what_was_never_sent(self):
        at = self.store.index('function deleteConcept(')
        body = self.store[at: self.store.index('\n        /* ----', at)]
        self.assertIn('base_revision: null', body)
        self.assertIn('const neverSent =', body)
        self.assertIn('depends_on: waitFor', body)
        # A Concept given to another as a PARENT counts as naming it.
        at = self.store.index('function operationsNamingConcept(')
        naming = self.store[at: self.store.index('\n    }', at)]
        self.assertIn("row.operation === 'SET_CONCEPT_PARENTS'", naming)

    def test_the_in_use_protection_stays_canonical(self):
        body = self.domain_function('delete')
        self.assertIn('_referenced_by_notes(scope, concept_id)', body)
        self.assertIn('"CONCEPT_IN_USE"', body)

    def test_the_base_is_acknowledged_and_unknown_is_not_empty(self):
        at = self.state.index('async function acknowledgedConceptBase(')
        body = self.state[at: self.state.index('\n    }', at)]
        self.assertIn('return newConceptState(conceptId, catalogRowFromOp(creating))', body)
        self.assertIn('catch (_e) { return null; }', body)

    def test_every_named_refusal_reaches_diagnostics(self):
        """"Needs a decision" with no reason is a stranded user."""
        diagnostics = (FRONTEND / 'sync-diagnostics.js').read_text()
        for code in ('CONCEPT_EXISTS', 'AMBIGUOUS_CONCEPT', 'ALIAS_CONFLICT',
                     'CONCEPT_CYCLE', 'CONCEPT_IN_USE'):
            with self.subTest(code=code):
                self.assertIn(code, diagnostics)
        # PARENT_NOT_FOUND is shared with Person Groups, whose wording is wrong
        # for a Concept, so it is answered per family.
        self.assertEqual(refusal_reason('concept', 'CREATE_CONCEPT', 'PARENT_NOT_FOUND'),
                         'A concept it would go under no longer exists.')
        at = diagnostics.index('function conflictDetail(')
        body = diagnostics[at: diagnostics.index('\n    }', at)]
        self.assertIn("op.operation === 'SET_CONCEPT_PARENTS'", body)

    def test_no_concept_surface_guards_connectivity_any_more(self):
        component = (FRONTEND / 'components' / 'concepts.js').read_text()
        self.assertNotIn('conceptMutationBlocked', component)
        self.assertNotIn('requires a connection to PRKS', component)
        api = (FRONTEND / 'api.js').read_text()
        for fn in ('async function createConcept(', 'async function updateConcept(',
                   'async function deleteConcept(', 'async function putConceptParents(',
                   'async function putConceptAliases('):
            at = api.index(fn)
            body = api[at: api.index('\n}', at)]
            with self.subTest(fn=fn):
                self.assertNotIn("prksRequest('/api/concepts", body)
                self.assertNotIn('prksOfflineGuardMutation', body)

    def test_a_pending_concept_name_is_hydrated_with_the_other_overlays(self):
        app = (FRONTEND / 'app.js').read_text()
        at = app.index('async function prksHydratePendingWorkMetadata(')
        body = app[at: app.index('\n}', at)]
        self.assertIn('prksRefreshPendingConceptNames', body)

    def test_concepts_route_reuses_host_on_in_place_refresh(self):
        """Same-owner Concepts refresh must not wipe the Vue host (P2 on #260)."""
        app = (FRONTEND / 'app.js').read_text()
        self.assertIn('sameConceptsWorkspace', app)
        self.assertIn('__prksRetainConceptsSurface', app)
        # Folder Library Vue (#261) shares the same dismiss/loading wipe gate.
        self.assertIn(
            '!sameFolderWorkspace && !sameConceptsWorkspace && !sameFolderLibraryWorkspace && !samePositionsWorkspace && !sameArgumentsWorkspace && !samePlaylistsWorkspace',
            app,
        )
        retained = app[app.index('const PRKS_RETAINED_VUE_ROUTE_FEATURES') : app.index('function prksPresentVueRoute(')]
        self.assertIn("'concepts',", retained)
        self.assertIn("'concept-detail',", retained)
        present = app[app.index('function prksPresentVueRoute(') : app.index('async function prksReloadTagsVocabulary')]
        self.assertIn(':scope > [data-prks-vue-route-host]', present)
        # Fresh mount still clears; reuse must not always wipe.
        self.assertIn("contentDiv.innerHTML = '';", present)
        self.assertLess(present.index('querySelector'), present.index("contentDiv.innerHTML = '';"))
        concepts_case = app[app.index("case 'concepts': {"):
                            app.index("case 'concept-detail': {")]
        self.assertIn('skipPageEnter: sameConceptsWorkspace', concepts_case)

    def test_concepts_unavailable_outcomes_clear_stale_offline_banner(self):
        """Retained Concepts host: unavailable/not-found must clear provenance (P2 on #260)."""
        app = (FRONTEND / 'app.js').read_text()
        concepts_case = app[app.index("case 'concepts': {"):
                            app.index("case 'concept-detail': {")]
        detail_case = app[app.index("case 'concept-detail': {"):
                          app.index("case 'positions': {")]
        # Ready paths still prepend from the offline read.
        self.assertIn('prksOfflinePrependBanner(contentDiv, offlineConcepts)', concepts_case)
        self.assertIn('prksOfflinePrependBanner(contentDiv, offlineConcept)', detail_case)
        # Outcomes that do not prepend a cached banner must still clear.
        self.assertEqual(
            concepts_case.count('prksOfflinePrependBanner(contentDiv, null)'),
            1,
        )
        self.assertEqual(
            detail_case.count('prksOfflinePrependBanner(contentDiv, null)'),
            2,
        )
        # Each clear sits on the unavailable / not-found present path.
        unavail_idx = concepts_case.index("availability: 'unavailable'")
        self.assertIn(
            'prksOfflinePrependBanner(contentDiv, null)',
            concepts_case[unavail_idx:unavail_idx + 400],
        )
        detail_unavail = detail_case.index("availability: 'unavailable'")
        self.assertIn(
            'prksOfflinePrependBanner(contentDiv, null)',
            detail_case[detail_unavail:detail_unavail + 400],
        )
        detail_missing = detail_case.index("availability: 'not-found'")
        self.assertIn(
            'prksOfflinePrependBanner(contentDiv, null)',
            detail_case[detail_missing:detail_missing + 400],
        )

    def test_a_graph_node_is_patched_never_invented(self):
        """Graph is a projection. A Concept the snapshot does not contain is one
        the server did not put there."""
        runtime = (FRONTEND / 'offline-runtime.js').read_text()
        at = runtime.index('async function patchGraphLabel(')
        body = runtime[at: runtime.index('\n            }\n', at)]
        self.assertIn('if (!snapshot || !Array.isArray(snapshot.nodes)) return null;', body)
        # Matched on `record_id`, never the namespaced `id` -- the projection
        # holds several record types in one node list.
        self.assertIn('node.type === type && node.record_id === recordId', body)
        self.assertNotIn('push(', body)
        self.assertNotIn('concat(', body)
        self.assertIn("patchGraphLabel('concept', id, name,", runtime)
        # A creation cannot patch a snapshot computed before it existed.
        at = runtime.index('async function reconcileCreatedConcept(')
        create = runtime[at: runtime.index('\n            /**', at)]
        self.assertIn('markResearchGraphCoreChanged()', create)
        self.assertNotIn('patchGraphLabel', create)


if __name__ == '__main__':
    unittest.main()
