"""Durable Arguments/Stances: identity, overlays, aggregates and dependencies."""
import os
import unittest

from tests.e2e import test_offline as o
from tests.e2e.fixtures import (
    ARGUMENT_A_NAME,
    ARGUMENT_B_NAME,
    seed_arguments_library,
)
from tests.e2e.harness import (AppServer, open_app_page, profile_e2e_phase,
                               record_e2e_phase_seconds, require_chromium, wait_for_async)
from tests.e2e.library_store import library_for
from tests.narrowing import require


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()



# Profiling-only wrapper around the EXISTING updateArgument API. The global
# wrappers are installed only while that one awaited write runs, and restored
# in finally even if the original write raises. They time real async calls;
# no revision checks, offline fallbacks or durable queue semantics are bypassed.
_ARGUMENT_WRITE_INNER_PROFILE_JS = """async ({id, name}) => {
    const elapsed = Object.create(null);
    const counts = Object.create(null);
    const restores = [];
    let activeBaseReads = 0;
    function intercept(symbol, classify) {
        const original = window[symbol];
        if (typeof original !== 'function') {
            throw new Error('Missing Argument write profile hook: ' + symbol);
        }
        const timed = async function (...args) {
            const label = classify(...args);
            if (!label) return original.apply(this, args);
            const started = performance.now();
            if (label === 'base') activeBaseReads += 1;
            try {
                return await original.apply(this, args);
            } finally {
                if (label === 'base') activeBaseReads -= 1;
                elapsed[label] = (elapsed[label] || 0) +
                    (performance.now() - started) / 1000;
                counts[label] = (counts[label] || 0) + 1;
            }
        };
        window[symbol] = timed;
        restores.push(() => { window[symbol] = original; });
        if (window[symbol] !== timed) throw new Error('Hook not writable: ' + symbol);
    }
    try {
        // The queue snapshot is a global function; reject additional calls
        // rather than silently attributing concurrent work to this write.
        intercept('prksDurableOperationsOrNone', () => 'ops');
        intercept('prksAcknowledgedArgumentBase',
            entityId => entityId === id ? 'base' : null);
        intercept('prksSaveArgumentFieldsDurably',
            entityId => entityId === id ? 'enqueue' : null);
        // The detail page displays a different Argument. Exclude its reads,
        // and require that these reads happen within our awaited base lookup.
        intercept('prksOfflineReadEntity', (kind, entityId) => {
            if (activeBaseReads !== 1 || entityId !== id) return null;
            return kind === 'argument-state' ? 'revision_read' :
                kind === 'argument' ? 'record_read' : null;
        });
        const result = await updateArgument(id, {name});
        if (!result || result.id !== id) {
            throw new Error('Instrumented Argument write returned wrong identity');
        }
    } finally {
        for (const restore of restores.reverse()) restore();
    }
    return {elapsed, counts};
}"""

_ARGUMENT_WRITE_PROFILE_STAGES = (
    "ops", "base", "revision_read", "record_read", "enqueue",
)


def profiled_argument_rename(page, argument_id, name, owner):
    # The ordinary E2E path is unchanged; instrument only explicit --profile.
    if os.environ.get("PRKS_E2E_PROFILE") != "1":
        page.evaluate("args => updateArgument(args.id, {name: args.name})",
                      {"id": argument_id, "name": name})
        return

    result = page.evaluate(_ARGUMENT_WRITE_INNER_PROFILE_JS,
                           {"id": argument_id, "name": name})
    elapsed = result.get("elapsed", {})
    counts = result.get("counts", {})
    for stage in _ARGUMENT_WRITE_PROFILE_STAGES:
        if counts.get(stage, 0) != 1 or stage not in elapsed:
            raise AssertionError(
                "Argument write stage must execute exactly once: "
                + stage + " (count=" + str(counts.get(stage, 0)) + ")"
            )
    if elapsed["revision_read"] + elapsed["record_read"] > elapsed["base"] + 0.01:
        raise AssertionError("Argument cache reads exceed acknowledged base duration")
    for stage in _ARGUMENT_WRITE_PROFILE_STAGES:
        record_e2e_phase_seconds(
            "arg_overlay_" + owner + "_write_" + stage, elapsed[stage]
        )


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


class DurableArgumentTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed_arguments_library)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin,
                                                 service_workers="allow")
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        self.index(page)
        o._wait_list_cached(page, "arguments:index")
        return server, page, context

    def db_for(self, server):
        db = getattr(self, "_db", None)
        if db is None:
            db = library_for(server)
            self._db = db
        return db

    def index(self, page, kind=""):
        route = "#/arguments" + (("?kind=" + kind) if kind else "")
        page.evaluate("route => prksNavigate(route)", route)

    def detail(self, page, argument_id):
        page.evaluate("id => prksNavigate('#/arguments/' + id)", argument_id)

    def prepare(self, page, argument_id):
        """Read the Argument's base once while connected: an offline Save
        measures each field against the value and revision read together."""
        self.detail(page, argument_id)
        o._wait_entity_cached(page, "argument", argument_id)
        page.evaluate("id => prksAcknowledgedArgumentBase(id, [])", argument_id)
        o._wait_entity_cached(page, "argument-edit-base", argument_id)

    def offline(self, page, context):
        context.set_offline(True)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

    def reconnect(self, page, context):
        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'")

    def wait_family(self, page, family):
        wait_for_async(page,
            "family => prksSync.store.listOperations().then(rows => rows.some("
            "op => op.operation === family))", arg=family, timeout=30000,
            message=family + " was never enqueued")

    def drained(self, page):
        wait_for_async(page,
            "() => prksSync.store.listOperations().then(rows => rows.length === 0)",
            timeout=50000, message="durable queue did not drain")

    def settled(self, page):
        wait_for_async(page,
            "() => prksSync.store.listOperations().then(rows => !rows.some("
            "op => op.status === 'pending' || op.status === 'syncing'))",
            timeout=50000, message="durable queue did not settle")

    def test_offline_argument_and_stance_survive_reload_and_sync_once(self):
        server, page, context = self.start()
        self.offline(page, context)
        ids = page.evaluate("""async () => [
            (await createArgument({name:'Offline Argument',kind:'argument'})).id,
            (await createArgument({name:'Offline Stance',kind:'stance'})).id
        ]""")
        for entity_id in ids:
            self.assertRegex(entity_id, r"^A-[0-9A-F]{32}$")
        self.index(page, "argument"); o._wait_content_contains(page, "Offline Argument")
        self.index(page, "stance"); o._wait_content_contains(page, "Offline Stance")

        page.reload(wait_until="domcontentloaded"); page.wait_for_selector("#sidebar")
        self.offline(page, context)
        self.index(page, "argument"); o._wait_content_contains(page, "Offline Argument")
        self.index(page, "stance"); o._wait_content_contains(page, "Offline Stance")
        self.detail(page, ids[0]); o._wait_content_contains(page, "Offline Argument")

        self.reconnect(page, context); self.drained(page)
        rows = self.db_for(server).query(
            postgres="SELECT id, name FROM prks.arguments WHERE name IN (%s, %s)",
            params=("Offline Argument", "Offline Stance"))
        self.assertEqual({row["id"] for row in rows}, set(ids))
        self.assertEqual(len(rows), 2, "one canonical row per construction")

    def test_scalar_edits_compose_move_tabs_and_cancel(self):
        from backend.domain.research import argument_commands
        server, page, context = self.start()
        argument = server.ids["argument_a"]
        other = server.ids["argument_target"]
        self.prepare(page, argument)
        self.prepare(page, other)
        self.offline(page, context)
        page.evaluate("""id => Promise.all([
            updateArgument(id,{name:'Offline Rename'}),
            updateArgument(id,{kind:'stance'}),
            updateArgument(id,{main_text:'Offline body'})
        ])""", argument)
        self.index(page, "argument")
        page.wait_for_function("name => !document.body.innerText.includes(name)", arg=ARGUMENT_A_NAME)
        self.index(page, "stance"); o._wait_content_contains(page, "Offline Rename")
        self.detail(page, argument); o._wait_content_contains(page, "Offline body")
        fields = page.evaluate("() => prksSync.store.listOperations().then(rows => rows.filter("
            "op => op.operation === 'SET_ARGUMENT_FIELD').map(op => op.payload.field).sort())")
        self.assertEqual(fields, ["kind", "main_text", "name"])

        # Separate acknowledged Argument: A -> B -> A leaves no scalar intent.
        page.evaluate("id => updateArgument(id,{name:'Temporary'})", other)
        self.wait_family(page, "SET_ARGUMENT_FIELD")
        page.evaluate("id => updateArgument(id,{name:'E2E Target Argument'})", other)
        remaining = page.evaluate("id => prksSync.store.listOperations().then(rows => rows.filter("
            "op => op.operation === 'SET_ARGUMENT_FIELD' && op.entity_id === id).length)", other)
        self.assertEqual(remaining, 0)

        self.reconnect(page, context); self.drained(page)
        stored = require(self.db_for(server).run(argument_commands.detail, argument))
        self.assertEqual((stored["name"], stored["kind"], stored["main_text"]),
                         ("Offline Rename", "stance", "Offline body"))

    def test_ordered_source_and_target_replacements_survive_reload(self):
        from backend.domain.research import argument_commands
        server, page, context = self.start()
        argument = server.ids["argument_a"]
        self.prepare(page, argument)
        page.evaluate("() => prksNavigate('#/progress')")
        o._wait_list_cached(page, "works-browse:index")
        self.offline(page, context)
        works = [server.ids["work_b"], server.ids["work_a"]]
        targets = [
            {"type": "argument", "id": server.ids["argument_target"], "verdict_id": "qualifies"},
            {"type": "position", "id": server.ids["position_a"], "verdict_id": "opposes"},
        ]
        page.evaluate("([id,works,targets]) => Promise.all(["
            "putArgumentSources(id, works.map((work_id,i)=>({work_id,pages:String(i+1)}))),"
            "putArgumentTargets(id,targets)])", [argument, works, targets])
        self.wait_family(page, "SET_ARGUMENT_SOURCES")
        self.wait_family(page, "SET_ARGUMENT_TARGETS")
        page.reload(wait_until="domcontentloaded"); page.wait_for_selector("#sidebar")
        self.offline(page, context); self.detail(page, argument)
        o._wait_content_contains(page, "pp. 1")
        self.index(page)
        page.locator("#prks-argument-search").fill(server.ids["work_b_title"])
        page.locator("a[href='#/arguments/%s']" % argument).wait_for()

        self.reconnect(page, context); self.drained(page)
        stored = require(self.db_for(server).run(argument_commands.detail, argument))
        self.assertEqual([row["work_id"] for row in stored["sources"]], works)
        self.assertEqual([(row["type"], row["id"], row["verdict_id"])
                          for row in stored["targets"]],
                         [(row["type"], row["id"], row["verdict_id"]) for row in targets])

    def test_stale_aggregate_conflicts_instead_of_merging(self):
        from backend.domain.research import argument_commands
        server, page, context = self.start()
        argument = server.ids["argument_a"]
        self.prepare(page, argument)
        self.db_for(server).run(argument_commands.replace_sources, argument, [{"work_id": server.ids["work_b"], "pages": "server"}])
        self.offline(page, context)
        page.evaluate("([id,work]) => putArgumentSources(id,[{work_id:work,pages:'device'}])",
                      [argument, server.ids["work_a"]])
        self.reconnect(page, context); self.settled(page)
        conflict = page.evaluate("() => prksSync.store.listOperations().then(rows => rows.find("
            "op => op.operation === 'SET_ARGUMENT_SOURCES').server_result)")
        self.assertEqual(conflict["code"], "REVISION_CONFLICT")
        self.assertEqual(require(self.db_for(server).run(argument_commands.detail, argument))["sources"][0]["pages"], "server")

    def test_response_and_create_from_work_are_atomic_constructions(self):
        from backend.domain.research import argument_commands
        server, page, context = self.start()
        parent = server.ids["argument_a"]
        self.prepare(page, parent); self.offline(page, context)
        response = page.evaluate("id => createArgument({name:'Offline Response',kind:'argument',"
            "targets:[{type:'argument',id,verdict_id:'opposes'}]})", parent)
        from_work = page.evaluate("workId => prksCreateArgumentFromWork({"
            "name:'Offline Work Argument',kind:'stance',workId,pages:'44'})", server.ids["work_a"])
        ops = page.evaluate("() => prksSync.store.listOperations().then(rows => rows.filter("
            "op => op.operation === 'CREATE_ARGUMENT').map(op => op.payload))")
        by_name = {op["name"]: op for op in ops}
        self.assertEqual(by_name["Offline Response"]["targets"],
                         [{"type": "argument", "id": parent, "verdict_id": "opposes"}])
        self.assertEqual(by_name["Offline Work Argument"]["sources"],
                         [{"work_id": server.ids["work_a"], "pages": "44"}])
        self.assertIsNotNone(response); self.assertIsNotNone(from_work)
        self.reconnect(page, context); self.drained(page)
        self.assertEqual(require(self.db_for(server).run(argument_commands.detail, response["id"]))["targets"][0]["id"], parent)
        self.assertEqual(require(self.db_for(server).run(argument_commands.detail, from_work["id"]))["sources"][0]["work_id"],
                         server.ids["work_a"])

    def test_deleting_work_offline_keeps_unsent_stance_and_edited_body(self):
        """A Work deletion must remove its citation, not another entity's draft."""
        from backend.domain.research import argument_commands
        server, page, context = self.start()
        deleted_work = server.ids["work_b"]
        remaining_work = server.ids["work_a"]
        self.offline(page, context)

        draft = page.evaluate("""async ([deleted, remaining]) => {
            const stance = await createArgument({
                name: 'Independent offline stance',
                kind: 'stance',
                main_text: 'Initial authored analysis',
                sources: [{work_id: deleted, pages: '44'},
                          {work_id: remaining, pages: '5-6'}],
            });
            await updateArgument(stance.id, {
                main_text: 'Revised authored analysis',
            });
            const workDelete = await prksDeleteWorkDurably(deleted);
            const queue = await prksSync.store.listOperations();
            return {id: stance.id, deleteId: workDelete.op_id,
                    creation: queue.find(op => op.operation === 'CREATE_ARGUMENT'
                        && op.entity_id === stance.id),
                    edit: queue.find(op => op.operation === 'SET_ARGUMENT_FIELD'
                        && op.entity_id === stance.id)};
        }""", [deleted_work, remaining_work])
        self.assertIsNotNone(draft["creation"])
        self.assertEqual(draft["creation"]["payload"]["sources"],
                         [{"work_id": remaining_work, "pages": "5-6"}])
        self.assertIsNotNone(draft["edit"])
        self.assertIn(draft["creation"]["op_id"], draft["edit"]["depends_on"])
        self.index(page, "stance")
        o._wait_content_contains(page, "Independent offline stance")

        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector("#sidebar")
        self.offline(page, context)
        self.index(page, "stance")
        o._wait_content_contains(page, "Independent offline stance")

        self.reconnect(page, context)
        self.drained(page)
        saved = require(self.db_for(server).run(argument_commands.detail, draft["id"]))
        self.assertIsNotNone(saved, "independently authored Stance reached PostgreSQL")
        self.assertEqual(saved["kind"], "stance")
        self.assertEqual(saved["name"], "Independent offline stance")
        self.assertEqual(saved["main_text"], "Revised authored analysis")
        self.assertEqual([(source["work_id"], source["pages"])
                          for source in saved["sources"]],
                         [(remaining_work, "5-6")])
        works = self.db_for(server).query(
            postgres="SELECT id FROM prks.works WHERE id = %s", params=(deleted_work,))
        self.assertEqual(works, [], "the selected Work was still deleted")

    def test_position_argument_argument_dependency_chain_and_failure(self):
        _server, page, context = self.start()
        self.offline(page, context)
        chain = page.evaluate("""async () => {
            const p=await createPosition({name:'Pending Root'});
            const a=await createArgument({name:'Pending A',targets:[
                {type:'position',id:p.id,verdict_id:'supports'}]});
            const b=await createArgument({name:'Pending B',targets:[
                {type:'argument',id:a.id,verdict_id:'opposes'}]});
            const rows=await prksSync.store.listOperations();
            return {p,a,b,rows};
        }""")
        by_entity = {row["entity_id"]: row for row in chain["rows"]}
        self.assertEqual(by_entity[chain["a"]["id"]]["depends_on"],
                         [by_entity[chain["p"]["id"]]["op_id"]])
        self.assertEqual(by_entity[chain["b"]["id"]]["depends_on"],
                         [by_entity[chain["a"]["id"]]["op_id"]])
        failed = page.evaluate("""async rootId => {
            const rows=await prksSync.store.listOperations();
            const root=rows.find(op=>op.entity_id===rootId);
            await prksSync.store.updateOperationSyncState(root.op_id,{status:'conflict',
                server_result:{code:'INVALID_ENVELOPE'}});
            await prksSync.store.resolveConflict(root.op_id,false);
            return await prksSync.store.listOperations();
        }""", chain["p"]["id"])
        descendants = [row for row in failed if row["entity_id"] in
                       (chain["a"]["id"], chain["b"]["id"])]
        self.assertEqual([row["server_result"]["code"] for row in descendants],
                         ["DEPENDENCY_FAILED", "DEPENDENCY_FAILED"])

    def test_invalid_initial_connection_refuses_without_standalone_row(self):
        server, page, context = self.start(); self.offline(page, context)
        created = page.evaluate("() => createArgument({name:'Must Stay Atomic',targets:["
            "{type:'position',id:'P-MISSING',verdict_id:'supports'}]})")
        self.reconnect(page, context); self.settled(page)
        result = page.evaluate("id => prksSync.store.listOperations().then(rows => rows.find("
            "op => op.entity_id === id).server_result)", created["id"])
        self.assertEqual(result["code"], "POSITION_NOT_FOUND")
        rows = self.db_for(server).query(
            postgres="SELECT id FROM prks.arguments WHERE id = %s", params=(created["id"],))
        self.assertEqual(rows, [], "refused construction rolls INSERT back")

    def test_delete_tombstone_ack_and_both_refusals(self):
        from backend.domain.research import argument_commands
        server, page, context = self.start()
        safe = server.ids["argument_unvisited"]
        self.prepare(page, safe); self.offline(page, context)
        page.evaluate("id => deleteArgument(id)", safe); self.wait_family(page, "DELETE_ARGUMENT")
        self.index(page)
        page.wait_for_function("name => !document.body.innerText.includes(name)",
                               arg="E2E Unvisited Argument")
        page.reload(wait_until="domcontentloaded"); page.wait_for_selector("#sidebar")
        self.offline(page, context); self.index(page)
        page.wait_for_function("name => !document.body.innerText.includes(name)",
                               arg="E2E Unvisited Argument")
        self.reconnect(page, context); self.drained(page)
        self.assertIsNone(self.db_for(server).run(argument_commands.detail, safe))

        for entity_id, code, name in (
            (server.ids["argument_a"], "ARGUMENT_IN_USE", ARGUMENT_A_NAME),
            (server.ids["argument_target"], "ARGUMENT_TARGETED", ARGUMENT_B_NAME),
        ):
            with self.subTest(code=code):
                self.prepare(page, entity_id); self.offline(page, context)
                page.evaluate("id => deleteArgument(id)", entity_id)
                self.index(page)
                page.wait_for_function("name => !document.body.innerText.includes(name)", arg=name)
                self.reconnect(page, context); self.settled(page)
                # The open list shows the record again, and says why.
                page.locator("[data-prks-role='refused-change']").first.wait_for()
                o._wait_content_contains(page, name)
                result = page.evaluate("id => prksSync.store.listOperations().then(rows => rows.find("
                    "op => op.operation === 'DELETE_ARGUMENT' && op.entity_id === id).server_result)",
                    entity_id)
                self.assertEqual(result["code"], code)
                self.index(page); o._wait_content_contains(page, name)

    def test_a_delete_that_cannot_succeed_says_so_before_it_starts(self):
        from playwright.sync_api import expect
        server, page, _context = self.start()
        for entity_id, reasons in (
            (server.ids["argument_a"], ("1 Argument or Stance responds to", "1 research note mentions")),
            (server.ids["argument_target"], ("Argument or Stance responds to",)),
        ):
            with self.subTest(entity_id=entity_id):
                self.detail(page, entity_id)
                page.locator("#prks-arg-delete").click()
                for reason in reasons:
                    expect(page.get_by_role("alertdialog").or_(page.get_by_role("dialog"))).to_contain_text(reason)
                page.keyboard.press("Escape")
                self.assertTrue(page.url.endswith("#/arguments/" + entity_id))
        self.assertEqual(page.evaluate("() => prksSync.store.listOperations()"), [])

    def test_a_work_lists_the_arguments_that_cite_it(self):
        from playwright.sync_api import expect
        server, page, context = self.start()
        work, unvisited = server.ids["work_a"], server.ids["argument_unvisited"]
        self.prepare(page, unvisited)
        position = server.ids["position_a"]
        page.evaluate("id => prksNavigate('#/positions/' + id)", position)
        o._wait_entity_cached(page, "position", position)
        page.evaluate("id => prksNavigate('#/works/' + id)", work)
        section = page.locator("[data-prks-work-arguments]")
        cited = section.locator("a[href='#/arguments/%s']" % server.ids["argument_a"])
        expect(cited).to_contain_text(ARGUMENT_A_NAME)
        expect(cited).to_contain_text(ARGUMENT_B_NAME)

        # A source added elsewhere shows without a reload, also offline, and leaves with the source.
        added = section.locator("a[href='#/arguments/%s']" % unvisited)
        expect(added).to_have_count(0)
        self.offline(page, context)
        page.evaluate("args => putArgumentSources(args.id, [{work_id: args.work, pages: '7'}])",
                      {"id": unvisited, "work": work})
        expect(added).to_contain_text("pp. 7")
        page.evaluate("""async ({id, position}) => {
            await putArgumentTargets(id, [{type: 'position', id: position, verdict_id: 'supports'}]);
            await updatePosition(position, {name: 'Renamed offline'});
        }""", {"id": unvisited, "position": position})
        expect(added).to_contain_text("Renamed offline")
        self.reconnect(page, context); self.drained(page)
        expect(added).to_contain_text("pp. 7")
        page.evaluate("id => putArgumentSources(id, [])", unvisited)
        expect(added).to_have_count(0)

        page.evaluate("id => prksNavigate('#/works/' + id)", server.ids["work_b"])
        expect(section).to_contain_text("No Argument or Stance has this Work as a source.")
        page.evaluate("id => prksNavigate('#/works/' + id)", work)
        cited.press("Enter")
        page.wait_for_function("id => location.hash === '#/arguments/' + id", arg=server.ids["argument_a"])

    def test_pending_rename_reaches_position_argument_picker_and_graph(self):
        # Opt-in phase timings only: preserve real browser assertions and
        # storage/context isolation; no extra waits or weaker success criteria.
        with profile_e2e_phase("arg_overlay_setup"):
            server, page, context = self.start()
        argument = server.ids["position_argument"]
        with profile_e2e_phase("arg_overlay_warm_argument_details"):
            self.prepare(page, argument)
            self.prepare(page, server.ids["argument_target"])
            self.prepare(page, server.ids["argument_response"])
            # Warm every acknowledged surface before disconnect.
            self.detail(page, server.ids["argument_a"])
            o._wait_entity_cached(page, "argument", server.ids["argument_a"])
        with profile_e2e_phase("arg_overlay_warm_position"):
            page.evaluate("id => prksNavigate('#/positions/' + id)", server.ids["position_a"])
            o._wait_content_contains(page, server.ids["position_a_name"])
            o._wait_entity_cached(page, "position", server.ids["position_a"])
        with profile_e2e_phase("arg_overlay_warm_graph"):
            page.evaluate("() => prksNavigate('#/graph')")
            page.wait_for_function("() => { const d=prksGetResearchGraphDebug(); return !!(d&&d.cy); }")
            o._wait_entity_cached(page, "research-graph-core", "snapshot")
        with profile_e2e_phase("arg_overlay_offline_rename"):
            self.offline(page, context)
            page.evaluate("id => updateArgument(id,{name:'Pending Argument Name'})", argument)

        with profile_e2e_phase("arg_overlay_verify_position"):
            page.evaluate("id => prksNavigate('#/positions/' + id)", server.ids["position_a"])
            o._wait_content_contains(page, "Pending Argument Name")
        with profile_e2e_phase("arg_overlay_verify_picker"):
            picker_name = page.evaluate("id => fetchArguments().then(rows => rows.find(x=>x.id===id).name)",
                                        argument)
            self.assertEqual(picker_name, "Pending Argument Name")
        with profile_e2e_phase("arg_overlay_verify_graph"):
            graph_name = page.evaluate("""async id => {
                await prksRefreshPendingArgumentNames();
                const result=await prksOfflineResearchGraphFetch(false);
                const node=result.snapshot.nodes.find(n=>n.type==='argument'&&n.record_id===id);
                return node&&node.label;
            }""", argument)
            self.assertEqual(graph_name, "Pending Argument Name")

        # Another Argument's target and response rows use same hydrated map.
        # Keep the inclusive phase totals comparable with the first profile,
        # and add nested timers to separate the offline writer, awaited
        # navigation/detail render, and residual DOM visibility check.
        # prksNavigate awaits the detail render: this is NOT route-only time.
        # These are diagnostics, not additional work or assertions.
        with profile_e2e_phase("arg_overlay_verify_target"):
            target = server.ids["argument_target"]
            with profile_e2e_phase("arg_overlay_target_write"):
                profiled_argument_rename(page, target, "Pending Target Name", "target")
            preview = page.evaluate("id => prksRecordPreview('argument', id)", server.ids["argument_a"])
            self.assertIn("Pending Target Name", [row["name"] for row in preview["record"]["targets"]])
            with profile_e2e_phase("arg_overlay_target_render"):
                self.detail(page, server.ids["argument_a"])
            with profile_e2e_phase("arg_overlay_target_visible"):
                o._wait_content_contains(page, "Pending Target Name")
        with profile_e2e_phase("arg_overlay_verify_response"):
            response = server.ids["argument_response"]
            with profile_e2e_phase("arg_overlay_response_write"):
                profiled_argument_rename(page, response, "Pending Response Name", "response")
            with profile_e2e_phase("arg_overlay_response_render"):
                self.detail(page, server.ids["argument_a"])
            with profile_e2e_phase("arg_overlay_response_visible"):
                o._wait_content_contains(page, "Pending Response Name")


if __name__ == "__main__":
    unittest.main()
