"""Person Group presentation and ownership."""
import json
import os
import subprocess
import unittest


_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_GROUPS = os.path.join(_ROOT, "frontend", "js", "components", "people-groups.js")
_I18N = os.path.join(_ROOT, "frontend", "js", "i18n.js")
_RECONCILE = os.path.join(_ROOT, "frontend", "js", "sync-reconcile.js")


def _read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _extract_function(src, name):
    start = src.index(f"function {name}(")
    if start >= 6 and src[start - 6 : start] == "async ":
        start -= 6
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
    raise AssertionError(f"unclosed function {name}")


def _run_node(script):
    script = "require(%s);\n" % json.dumps(_I18N) + script
    proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=False, timeout=15)
    if proc.returncode != 0:
        raise AssertionError(proc.stderr or proc.stdout)


class FrontendPeopleGroupsTests(unittest.TestCase):
    def test_save_closes_the_originating_pane_when_another_pane_is_focused(self):
        src = _read(_GROUPS)
        script = "\n".join((
            "const window = globalThis;",
            _extract_function(src, "prksFocusedPersonGroupContext"),
            _extract_function(src, "prksPersonGroupActionContext"),
            _extract_function(src, "prksBumpPersonGroupEditSession"),
            _extract_function(src, "prksRefreshPersonGroupMain"),
            _extract_function(src, "closePersonGroupEdit"),
            r"""
const painted = [];
function prksGetFocusedTabContext() { return other; }
function prksPresentVueRoute(ctx, _root, feature, payload) {
  painted.push({ tabId: ctx.tabId, feature: feature, editing: payload.editing });
}
function prksRerenderPersonGroupDetail() { return new Promise(() => {}); }
const origin = {
  tabId: 'origin',
  root: {},
  lastResolvedRoute: { name: 'person-group-detail', params: { groupId: 'g1' } },
  ui: { personGroupEditing: true, personGroupEditSession: 1, personGroupFieldBaseline: { groupId: 'g1' } },
  getEntity: () => ({ id: 'g1', name: 'Saved' }),
};
const other = {
  tabId: 'other',
  root: {},
  lastResolvedRoute: { name: 'person-group-detail', params: { groupId: 'g2' } },
  ui: { personGroupEditing: true, personGroupEditSession: 4, personGroupFieldBaseline: { groupId: 'g2' } },
  getEntity: () => ({ id: 'g2', name: 'Other' }),
};
closePersonGroupEdit(origin);
if (origin.ui.personGroupEditing) throw new Error('origin editor stayed open');
if (!other.ui.personGroupEditing) throw new Error('focused pane editor was closed');
if (painted.length !== 1 || painted[0].tabId !== 'origin' || painted[0].feature !== 'person-group-detail' || painted[0].editing) {
  throw new Error('cancel painted the wrong pane: ' + JSON.stringify(painted));
}
process.stdout.write('ok');
""",
        ))
        _run_node(script)

    def test_an_older_group_repaint_never_paints_over_a_newer_one(self):
        """A slow read holding a refused rename must not repaint after the refusal repaint."""
        src = _read(_GROUPS)
        script = "\n".join((
            "const window = globalThis;",
            "const prksPersonGroupRepaintStarted = new WeakMap();",
            "const prksPersonGroupRepaintPainted = new WeakMap();",
            _extract_function(src, "prksRerenderPersonGroupDetail"),
            r"""
let releaseSlow;
const reads = [
  new Promise((resolve) => { releaseSlow = () => resolve({ id: 'g1', name: 'Taken' }); }),
  Promise.resolve({ id: 'g1', name: 'Kept' }),
];
async function prksPersonGroupRecordFor() { return reads.shift(); }
function prksRefreshPersonGroupMain() {}
const painted = [];
const ctx = {
  generation: 3,
  entity: { id: 'g1', name: 'Taken' },
  getEntity() { return this.entity; },
  setEntity(_type, value) { this.entity = value; painted.push(value.name); },
};
(async () => {
  const older = prksRerenderPersonGroupDetail(ctx, 'g1');
  await prksRerenderPersonGroupDetail(ctx, 'g1');
  releaseSlow();
  await older;
  if (JSON.stringify(painted) !== JSON.stringify(['Kept'])) throw new Error('paints: ' + JSON.stringify(painted));
  process.stdout.write('ok');
})().catch((error) => { console.error(error); process.exit(1); });
""",
        ))
        _run_node(script)

    def test_a_group_repaint_that_gives_up_does_not_stop_an_older_one(self):
        src = _read(_GROUPS)
        script = "\n".join((
            "const window = globalThis;",
            "const prksPersonGroupRepaintStarted = new WeakMap();",
            "const prksPersonGroupRepaintPainted = new WeakMap();",
            _extract_function(src, "prksRerenderPersonGroupDetail"),
            r"""
let releaseSlow;
const reads = [
  new Promise((resolve) => { releaseSlow = () => resolve({ id: 'g1', name: 'Kept' }); }),
  Promise.resolve(null),
];
async function prksPersonGroupRecordFor() { return reads.shift(); }
function prksRefreshPersonGroupMain() {}
const painted = [];
const ctx = {
  generation: 3,
  entity: { id: 'g1', name: 'Taken' },
  getEntity() { return this.entity; },
  setEntity(_type, value) { this.entity = value; painted.push(value.name); },
};
(async () => {
  const older = prksRerenderPersonGroupDetail(ctx, 'g1');
  await prksRerenderPersonGroupDetail(ctx, 'g1');
  releaseSlow();
  if (await older !== true) throw new Error('the older repaint did not paint');
  if (JSON.stringify(painted) !== JSON.stringify(['Kept'])) throw new Error('paints: ' + JSON.stringify(painted));
  process.stdout.write('ok');
})().catch((error) => { console.error(error); process.exit(1); });
""",
        ))
        _run_node(script)

    def test_a_superseded_local_repaint_clears_the_edit_notice(self):
        """A refusal repaint that paints first still shows the current record."""
        src = _read(_GROUPS)
        script = "\n".join((
            "const window = globalThis;",
            "const prksPersonGroupRepaintStarted = new WeakMap();",
            "const prksPersonGroupRepaintPainted = new WeakMap();",
            _extract_function(src, "prksRerenderPersonGroupDetail"),
            _extract_function(src, "prksRepaintPersonGroupLocally"),
            r"""
let releaseSlow;
const reads = [
  new Promise((resolve) => { releaseSlow = () => resolve({ id: 'g1', name: 'Local' }); }),
  Promise.resolve({ id: 'g1', name: 'Current' }),
];
async function prksPersonGroupRecordFor() { return reads.shift(); }
function prksRefreshPersonGroupMain() {}
const panels = [];
function updatePanelContent(tab) { panels.push(ctx.ui.personGroupEditNotice ? 'notice' : 'clear'); }
const ctx = {
  generation: 3,
  ui: { personGroupLocalRefresh: 'g1', personGroupEditNotice: { kind: 'conflict' } },
  entity: { id: 'g1', name: 'Taken' },
  getEntity() { return this.entity; },
  setEntity(_type, value) { this.entity = value; },
};
(async () => {
  const local = prksRepaintPersonGroupLocally(ctx, 'g1');
  await prksRerenderPersonGroupDetail(ctx, 'g1');
  releaseSlow();
  if (await local !== true) throw new Error('the superseded local repaint did not report the shown record');
  if (ctx.entity.name !== 'Current') throw new Error('older read painted: ' + ctx.entity.name);
  if (ctx.ui.personGroupLocalRefresh !== null || ctx.ui.personGroupEditNotice !== null) {
    throw new Error('notice stayed: ' + JSON.stringify(ctx.ui));
  }
  if (panels[panels.length - 1] !== 'clear') throw new Error('the panel still shows the notice: ' + JSON.stringify(panels));
  process.stdout.write('ok');
})().catch((error) => { console.error(error); process.exit(1); });
""",
        ))
        _run_node(script)

    def test_same_route_refresh_during_create_still_navigates_the_origin_pane(self):
        src = _read(_GROUPS)
        script = "\n".join((
            "const window = globalThis;",
            _extract_function(src, "prksTakePersonGroupCreateNavigation"),
            r"""
const tabs = {
  side: { tabId: 'side', destroyed: false, generation: 9, lastResolvedRoute: { name: 'people-groups' } },
};
function prksGetTabContext(id) { return tabs[id] || null; }
window.__prksPersonGroupIndexCreateOrigin = { tabId: 'side', generation: 3 };
const live = prksTakePersonGroupCreateNavigation();
if (live.mode !== 'owner' || live.tabId !== 'side') {
  throw new Error('same-route refresh skipped the originating pane: ' + JSON.stringify(live));
}
window.__prksPersonGroupIndexCreateOrigin = { tabId: 'side', generation: 3 };
tabs.side.lastResolvedRoute = { name: 'people' };
const left = prksTakePersonGroupCreateNavigation();
if (left.mode !== 'stale' || left.tabId) throw new Error('left pane was not stale: ' + JSON.stringify(left));
window.__prksPersonGroupIndexCreateOrigin = { tabId: 'side', generation: 3 };
tabs.side.destroyed = true;
tabs.side.lastResolvedRoute = { name: 'people-groups' };
const gone = prksTakePersonGroupCreateNavigation();
if (gone.mode !== 'stale') throw new Error('destroyed pane was not stale');
window.__prksPersonGroupIndexCreateOrigin = null;
const unscoped = prksTakePersonGroupCreateNavigation();
if (unscoped.mode !== 'unscoped') throw new Error('missing origin was not unscoped');
process.stdout.write('ok');
""",
        ))
        _run_node(script)

    def test_failed_save_does_not_create_a_parent(self):
        src = _read(_GROUPS)
        script = "\n".join((
            _extract_function(src, "prksMatchPersonGroupParent"),
            _extract_function(src, "prksPersonGroupRefusalKind"),
            _extract_function(src, "savePersonGroupEditor"),
            r"""
let created = 0;
function prksPersonGroupEditSessionStill() { return true; }
function prksDurableOperationsOrNone() { return Promise.resolve([]); }
function prksPersonGroupEditPin() { return Promise.resolve(null); }
let repins = 0;
function prksReadPersonGroupEditPin() { repins += 1; return Promise.resolve(null); }
function prksCreatePersonGroupDurably() { created += 1; return Promise.resolve({ entity_id: 'new-parent' }); }
function prksEffectivePersonGroupCatalogue() { return Promise.resolve([]); }
function prksAlertMessage() { return Promise.resolve(); }
function prksSavePersonGroupFieldsDurably() { throw new Error('fields were written'); }
const ctx = {
  tabId: 'origin',
  ui: { personGroupEditing: true, personGroupEditSession: 2 },
  lastResolvedRoute: { name: 'person-group-detail', params: { groupId: 'g1' } },
  getEntity: () => ({ id: 'g1' }),
};
savePersonGroupEditor(ctx, 'g1', {
  name: 'Child',
  description: '',
  parent_id: '',
  parent_name: 'Brand new parent',
}, { name: 'Child', description: '', parent_id: '', parent_name: '' }, 2).then((result) => {
  if (created !== 0) throw new Error('unavailable save created a parent');
  if (!result || result.ok) throw new Error('unavailable save reported success');
  if (repins !== 1 || !ctx.ui.personGroupEditPin) throw new Error('an unavailable save did not pin again for the next Save');
  process.stdout.write('ok');
}).catch((error) => { console.error(error.stack || error); process.exit(1); });
""",
        ))
        _run_node(script)

    def test_edit_notice_shows_under_the_edit_button_for_its_group_only(self):
        src = _read(_GROUPS)
        script = "\n".join((
            _extract_function(src, "renderPersonGroupSummarySidebarHtml"),
            _extract_function(src, "prksPersonGroupEditNoticeHtml"),
            r"""
function prksEscapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }
const escapeHtmlGroup = prksEscapeHtml;
const g = { id: 'g1', members: [], children: [] };
const conflict = renderPersonGroupSummarySidebarHtml(g, { groupId: 'g1', kind: 'conflict', message: 'Held <b>' });
if (!conflict.includes('data-prks-edit-status="conflict"') || !conflict.includes('>Conflict</span>'))
  throw new Error('a conflict notice is not marked as a conflict: ' + conflict);
if (!conflict.includes('Held &lt;b>')) throw new Error('the notice text is not escaped');
if (conflict.indexOf('Edit group</button>') > conflict.indexOf('data-prks-role="group-edit-notice"'))
  throw new Error('the notice is not under the Edit button');
const error = renderPersonGroupSummarySidebarHtml(g, { groupId: 'g1', kind: 'error', message: 'Try again.' });
if (!error.includes('data-prks-edit-status="error"') || error.includes('Conflict'))
  throw new Error('an error notice is shown as a conflict');
if (renderPersonGroupSummarySidebarHtml(g, { groupId: 'g2', kind: 'error', message: 'Other' }).includes('data-prks-role="group-edit-notice"'))
  throw new Error('another group notice is shown');
const empty = renderPersonGroupSummarySidebarHtml(g, null);
if (empty.includes('data-prks-role="group-edit-notice"')) throw new Error('an empty notice is shown');
if (!empty.includes('<div class="prks-edit-status" aria-live="polite" data-prks-group-edit-notice="g1"></div>'))
  throw new Error('the live region is not mounted before a notice: ' + empty);
process.stdout.write('ok');
""",
        ))
        _run_node(script)

    def test_failed_parent_create_does_not_write_group_fields(self):
        src = _read(_GROUPS)
        script = "\n".join((
            _extract_function(src, "prksMatchPersonGroupParent"),
            _extract_function(src, "prksPersonGroupRefusalKind"),
            _extract_function(src, "savePersonGroupEditor"),
            "const window = { prksSyncReconcile: require(%s) };" % json.dumps(_RECONCILE),
            r"""
let created = 0;
let handed = null;
function prksPersonGroupEditSessionStill() { return true; }
function prksDurableOperationsOrNone() { return Promise.resolve([]); }
function prksPersonGroupEditPin() {
  return Promise.resolve({ name: { value: 'Child', revision: 1 }, description: { value: '', revision: 0 },
    parent_id: { value: '', revision: 0 } });
}
function prksCreatePersonGroupDurably() { created += 1; return Promise.resolve({ entity_id: 'orphan' }); }
function prksEffectivePersonGroupCatalogue() { return Promise.resolve([]); }
function prksPersonGroupSaveMessage() { return 'failed'; }
function prksAlertMessage() { return Promise.resolve(); }
function prksSavePersonGroupFieldsDurably(groupId, changes, base, stillOwns, newParent) {
  handed = newParent;
  return Promise.reject({ prksLocalStoreCode: 'scope_busy' });
}
const ctx = {
  tabId: 'origin',
  ui: { personGroupEditing: true, personGroupEditSession: 2 },
  lastResolvedRoute: { name: 'person-group-detail', params: { groupId: 'g1' } },
  getEntity: () => ({ id: 'g1' }),
};
savePersonGroupEditor(ctx, 'g1', {
  name: 'Child',
  description: '',
  parent_id: '',
  parent_name: 'Brand new parent',
}, { name: 'Child', description: '', parent_id: '', parent_name: '' }, 2).then((result) => {
  if (created !== 0) throw new Error('the editor created the parent before the field save');
  if (!handed || handed.name !== 'Brand new parent') throw new Error('the field save was not given the new parent');
  if (!result || result.ok || result.quiet) throw new Error('failed parent create was treated as saved');
  process.stdout.write('ok');
}).catch((error) => { console.error(error.stack || error); process.exit(1); });
""",
        ))
        _run_node(script)


if __name__ == "__main__":
    unittest.main()
