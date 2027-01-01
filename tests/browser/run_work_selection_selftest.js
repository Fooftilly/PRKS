#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');

class MemoryStorage {
    constructor() {
        this.store = Object.create(null);
    }
    getItem(k) {
        return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null;
    }
    setItem(k, v) {
        this.store[k] = String(v);
    }
    removeItem(k) {
        delete this.store[k];
    }
}

function tokenizeSelector(sel) {
    return String(sel || '').trim();
}

function matchSimple(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    let rest = String(sel || '').trim();
    if (!rest) return false;
    if (rest === ':scope') return false;
    const parts = rest.split(/(?=[.#\[:])/);
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (!p) continue;
        if (p === ':checked') {
            if (!el.checked) return false;
            continue;
        }
        if (p[0] === '#') {
            if (el.id !== p.slice(1)) return false;
        } else if (p[0] === '.') {
            if (!el.classList.contains(p.slice(1))) return false;
        } else if (p[0] === '[') {
            const m = p.match(/^\[([^=\]:]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]$/);
            if (!m) return false;
            const key = m[1];
            const want = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4];
            const got = el.getAttribute(key);
            if (want == null) {
                if (got == null) return false;
            } else if (String(got) !== String(want)) return false;
        } else if (p[0] === ':') {
            continue;
        } else if (p.toUpperCase() !== el.tagName) {
            return false;
        }
    }
    return true;
}

function walk(node, fn) {
    if (!node) return;
    fn(node);
    const kids = node.children || [];
    for (let i = 0; i < kids.length; i++) walk(kids[i], fn);
}

function qs(root, sel, all) {
    const raw = tokenizeSelector(sel);
    if (!raw) return all ? [] : null;
    if (raw[0] === '#') {
        const id = raw.slice(1).split(/[.\[]/)[0];
        let found = null;
        walk(root.documentElement || root, function (n) {
            if (!found && n.id === id) found = n;
        });
        if (raw === '#' + id) return all ? (found ? [found] : []) : found;
    }
    const out = [];
    walk(root, function (n) {
        if (n === root) return;
        if (matchSimple(n, raw)) out.push(n);
    });
    return all ? out : out[0] || null;
}

function makeClassList(el) {
    return {
        contains: function (c) {
            return String(el.className || '')
                .split(/\s+/)
                .filter(Boolean)
                .indexOf(c) >= 0;
        },
        add: function (c) {
            if (!this.contains(c)) el.className = (el.className ? el.className + ' ' : '') + c;
        },
        remove: function (c) {
            el.className = String(el.className || '')
                .split(/\s+/)
                .filter(function (x) {
                    return x && x !== c;
                })
                .join(' ');
        },
        toggle: function (c, on) {
            if (on === undefined) on = !this.contains(c);
            if (on) this.add(c);
            else this.remove(c);
        },
    };
}

function makeEl(tag) {
    const el = {
        tagName: String(tag || 'div').toUpperCase(),
        nodeType: 1,
        className: '',
        id: '',
        hidden: false,
        checked: false,
        disabled: false,
        type: '',
        name: '',
        value: '',
        textContent: '',
        children: [],
        parentElement: null,
        style: {},
        attributes: Object.create(null),
        listeners: [],
        ownerDocument: null,
        classList: null,
        firstChild: null,
    };
    el.classList = makeClassList(el);
    el.getAttribute = function (k) {
        if (k === 'class') return el.className;
        if (k === 'id') return el.id;
        if (Object.prototype.hasOwnProperty.call(el.attributes, k)) return el.attributes[k];
        return null;
    };
    el.hasAttribute = function (k) {
        if (k === 'class') return !!el.className;
        if (k === 'id') return !!el.id;
        if (k === 'hidden') return !!el.hidden;
        return Object.prototype.hasOwnProperty.call(el.attributes, k);
    };
    el.setAttribute = function (k, v) {
        const val = String(v);
        if (k === 'class') el.className = val;
        else if (k === 'id') el.id = val;
        else if (k === 'hidden') el.hidden = true;
        else el.attributes[k] = val;
    };
    el.removeAttribute = function (k) {
        if (k === 'hidden') el.hidden = false;
        delete el.attributes[k];
    };
    el.appendChild = function (child) {
        child.parentElement = el;
        el.children.push(child);
        el.firstChild = el.children[0] || null;
        return child;
    };
    el.insertBefore = function (child, ref) {
        child.parentElement = el;
        const i = el.children.indexOf(ref);
        if (i < 0) el.children.push(child);
        else el.children.splice(i, 0, child);
        el.firstChild = el.children[0] || null;
        return child;
    };
    el.removeChild = function (child) {
        el.children = el.children.filter(function (c) {
            return c !== child;
        });
        child.parentElement = null;
        el.firstChild = el.children[0] || null;
        return child;
    };
    el.remove = function () {
        if (el.parentElement) el.parentElement.removeChild(el);
    };
    el.contains = function (other) {
        if (other === el) return true;
        let found = false;
        walk(el, function (n) {
            if (n === other) found = true;
        });
        return found;
    };
    el.closest = function (sel) {
        let cur = el;
        while (cur) {
            if (matchSimple(cur, sel)) return cur;
            cur = cur.parentElement;
        }
        return null;
    };
    el.querySelector = function (sel) {
        return qs(el, sel, false);
    };
    el.querySelectorAll = function (sel) {
        return qs(el, sel, true);
    };
    el.addEventListener = function (type, fn) {
        el.listeners.push({ type: type, fn: fn });
    };
    el.click = function () {};
    Object.defineProperty(el, 'innerHTML', {
        get: function () {
            return el._innerHTML || '';
        },
        set: function (html) {
            el._innerHTML = String(html || '');
            el.children = [];
            el.firstChild = null;
            const re =
                /<([a-z0-9]+)([^>]*)>([\s\S]*?)<\/\1>|<([a-z0-9]+)([^>]*)\/>|<([a-z0-9]+)([^>]*)>/gi;
            let m;
            const src = el._innerHTML;
            while ((m = re.exec(src))) {
                const tag = m[1] || m[4] || m[6];
                const attrs = m[2] || m[5] || m[7] || '';
                const child = makeEl(tag);
                child.ownerDocument = el.ownerDocument;
                const am = attrs.match(/(?:data-[\w-]+|aria-[\w-]+|id|class|type|name|role|hidden)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g) || [];
                am.forEach(function (pair) {
                    const kv = pair.split('=');
                    const key = kv[0].trim();
                    let val = kv.slice(1).join('=').trim();
                    if ((val[0] === '"' || val[0] === "'") && val[val.length - 1] === val[0]) {
                        val = val.slice(1, -1);
                    }
                    if (key === 'class') child.className = val;
                    else if (key === 'id') child.id = val;
                    else if (key === 'type') child.type = val;
                    else if (key === 'name') child.name = val;
                    else child.setAttribute(key, val);
                });
                const text = m[3];
                if (text && text.indexOf('<') < 0) child.textContent = text.replace(/&times;/g, '×').replace(/&amp;/g, '&');
                el.appendChild(child);
            }
        },
    });
    return el;
}

function installDom() {
    const body = makeEl('body');
    const html = makeEl('html');
    const page = makeEl('div');
    page.id = 'page-content';
    const main = makeEl('main');
    main.id = 'main-content';
    main.scrollTop = 0;
    body.appendChild(main);
    main.appendChild(page);
    html.appendChild(body);
    body.parentElement = html;

    const listeners = [];
    const document = {
        documentElement: html,
        body: body,
        readyState: 'complete',
        title: 'PRKS',
        createElement: function (tag) {
            const el = makeEl(tag);
            el.ownerDocument = document;
            return el;
        },
        getElementById: function (id) {
            let found = null;
            walk(html, function (n) {
                if (!found && n.id === id) found = n;
            });
            return found;
        },
        querySelector: function (sel) {
            if (sel === 'body') return body;
            return qs(html, sel, false);
        },
        querySelectorAll: function (sel) {
            return qs(html, sel, true);
        },
        addEventListener: function (type, fn, opts) {
            listeners.push({ type: type, fn: fn, capture: !!(opts && opts.capture === true) || opts === true });
        },
        _listeners: listeners,
        _dispatch: function (type, event) {
            listeners
                .filter(function (l) {
                    return l.type === type;
                })
                .forEach(function (l) {
                    l.fn(event);
                });
        },
    };
    body.ownerDocument = document;
    page.ownerDocument = document;
    main.ownerDocument = document;
    return { document: document, page: page, main: main, body: body };
}

const { document, page, main } = installDom();

const history = {
    length: 1,
    replaceState: function () {},
    pushState: function () {
        this.length += 1;
    },
};

const location = {
    hash: '#/progress?status=Paused',
    href: 'http://127.0.0.1:8070/#/progress?status=Paused',
};

const sandbox = {
    console: console,
    window: null,
    globalThis: null,
    document: document,
    location: location,
    history: history,
    sessionStorage: new MemoryStorage(),
    localStorage: new MemoryStorage(),
    getComputedStyle: function () {
        return { display: 'block', visibility: 'visible', position: 'static' };
    },
    CSS: { escape: function (s) { return String(s); } },
    module: { exports: {} },
    exports: {},
    require: require,
};

sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.root = sandbox;

function runScript(rel) {
    const file = path.join(__dirname, '..', '..', rel);
    const code = fs.readFileSync(file, 'utf8');
    vm.runInNewContext(code, sandbox, { filename: file });
}

runScript('frontend/js/i18n.js');
runScript('frontend/js/research-links.js');
runScript('frontend/js/route-model.js');
runScript('frontend/js/navigation.js');
runScript('frontend/js/components/work-cards.js');
/** What the Vue bar and window show. */
let shownView = null;
sandbox.prksShowWorkSelection = view => { shownView = view; };
runScript('frontend/js/work-selection.js');

const root = sandbox;
root.__prksRouteGen = 1;
root.prksWorkSelectionInit();

function addCard(id, title, hidden) {
    const card = document.createElement('div');
    card.className = 'project-card project-card--work-card';
    card.setAttribute('data-work-id', id);
    card.setAttribute('data-prks-route', '#/works/' + id);
    card.hidden = !!hidden;
    const link = document.createElement('a');
    link.className = 'work-card__link';
    link.setAttribute('href', '#/works/' + id);
    link.setAttribute('aria-label', title || id);
    const t = document.createElement('div');
    t.className = 'card-title';
    t.textContent = title || id;
    link.appendChild(t);
    card.appendChild(link);
    page.appendChild(card);
    return card;
}

/* The Vue lists of a page. This one holds every card of the page. */
root.prksWorkListsIn = () => [{
    el: { parentElement: page },
    works: () => page.children.filter((el) => el.getAttribute && el.getAttribute('data-work-id')).map((card) => ({
        id: card.getAttribute('data-work-id'), title: card.textContent.trim(), meta: '', shown: !card.hidden,
    })),
}];

const rows = [];
let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    rows.push({ name: name, ok: !!ok, detail: detail || '' });
    if (ok) passed += 1;
    else failed += 1;
}

function assert(name, cond, detail) {
    record(name, !!cond, detail);
}

function assertEq(name, got, want) {
    const ok = got === want;
    record(name, ok, ok ? '' : 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
}

/* Card markup / selection anchors are owned by PrksWorkCard (Vitest). This
 * harness exercises selection behavior against Vue-shaped DOM via addCard(). */

assert('folder-detail supported', root.prksWorkSelectionIsSupportedRoute({ name: 'folder-detail' }));
assert('recent supported', root.prksWorkSelectionIsSupportedRoute({ name: 'recent' }));
assert('type-detail supported', root.prksWorkSelectionIsSupportedRoute({ name: 'type-detail' }));
assert('progress supported', root.prksWorkSelectionIsSupportedRoute({ name: 'progress' }));
assert('search supported', root.prksWorkSelectionIsSupportedRoute({ name: 'search' }));
assert('work not supported', !root.prksWorkSelectionIsSupportedRoute({ name: 'work' }));
assert('person not supported', !root.prksWorkSelectionIsSupportedRoute({ name: 'person' }));
assert('playlist-detail not supported', !root.prksWorkSelectionIsSupportedRoute({ name: 'playlist-detail' }));
assert('saved-view-detail supported', root.prksWorkSelectionIsSupportedRoute({ name: 'saved-view-detail' }));
assert('processing-files not supported', !root.prksWorkSelectionIsSupportedRoute({ name: 'processing-files' }));

page.innerHTML = '';
page.id = 'page-content';
main.appendChild(page);
const c1 = addCard('W-1', 'One');
const c2 = addCard('W-2', 'Two');
const c3 = addCard('W-3', 'Hidden', true);

root.prksWorkSelectionResetForTests();
root.prksWorkSelectionEnter();
assert('enter activates', root.prksWorkSelectionIsActive());
root.prksWorkSelectionToggle('W-1');
assertEq('count 1', shownView.ids.length, 1);
root.prksWorkSelectionToggle('W-2');
root.prksWorkSelectionToggle('W-3');
assertEq('count 3', shownView.ids.length, 3);
root.prksWorkSelectionToggle('W-2');
assertEq('deselect to 2', shownView.ids.length, 2);
root.prksWorkSelectionClear();
assertEq('clear 0', shownView.ids.length, 0);
assert('still active after clear', root.prksWorkSelectionIsActive());

root.prksWorkSelectionToggle('W-1');
root.prksWorkSelectionSelectAllVisible();
const visibleIds = root.prksWorkSelectionGetIds().slice().sort();
assert('select-all skips hidden', visibleIds.join(',') === 'W-1,W-2', visibleIds.join(','));

root.prksWorkSelectionToggle('W-removed');
root.prksWorkSelectionOnRouteFinished({ name: 'search', canonicalHash: '#/search?tag=Reading' }, page);
assertEq('refreshed Search drops absent selections and keeps current cards',
    root.prksWorkSelectionGetIds().sort().join(','), 'W-1,W-2');

const ev = {
    key: 'Escape',
    preventDefault: function () { this.prevented = true; },
    stopPropagation: function () { this.stopped = true; },
};
document._dispatch('keydown', ev);
assert('escape exits', !root.prksWorkSelectionIsActive());
assert('escape does not navigate', location.hash.indexOf('#/progress') === 0);

root.prksWorkSelectionEnter();
root.prksWorkSelectionToggle('W-1');
root.prksWorkSelectionOnRouteWillChange('#/search?q=A', '#/recent');
assert('route change exits', !root.prksWorkSelectionIsActive());
assertEq('route change clears ids', root.prksWorkSelectionGetIds().join(','), '');

const clickEv = {
    target: c1,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    button: 0,
    preventDefault: function () { this.prevented = true; },
    stopPropagation: function () { this.stopped = true; },
};
root.prksWorkSelectionEnter();
document._dispatch('click', clickEv);
assert('click toggles select', root.prksWorkSelectionGetIds().indexOf('W-1') >= 0);
assert('click stopped nav', !!clickEv.stopped);
const hashBefore = location.hash;
document._dispatch('click', clickEv);
assert('click again deselects', root.prksWorkSelectionGetIds().indexOf('W-1') < 0);
assertEq('hash unchanged', location.hash, hashBefore);

/* The first pane hides a file that the second one shows: a range takes the place of the shown copy. */
const onePane = root.prksWorkListsIn;
const listedFile = (id, shown) => ({ id: id, title: id, meta: '', shown: shown });
root.prksWorkListsIn = () => [
    { el: { parentElement: page }, works: () => [listedFile('W-3', false), listedFile('W-1', true)] },
    { el: { parentElement: page }, works: () => [listedFile('W-3', true), listedFile('W-2', true)] },
];
root.prksWorkSelectionExit();
root.prksWorkSelectionEnter();
document._dispatch('click', clickEv);
document._dispatch('click', Object.assign({}, clickEv, { target: c2, shiftKey: true }));
assertEq('a range follows the shown copies', root.prksWorkSelectionGetIds().sort().join(','), 'W-1,W-2,W-3');
root.prksWorkListsIn = onePane;
root.prksWorkSelectionExit();

/* Bulk selection: Enter/Space toggles; Work href is not a tab stop. */
root.prksWorkSelectionEnter();
const c1Link = c1.querySelector('a.work-card__link');
assertEq('selection removes leftover card role', c1.getAttribute('role'), null);
assertEq('selection parks card tab stop', c1.getAttribute('tabindex'), '-1');
assertEq('selection parks work-link tab stop', c1Link.getAttribute('tabindex'), '-1');
assert('selection has checkbox', !!c1.querySelector('.work-card__checkbox'));
assert('checkbox stays outside the work link', !c1.querySelector('a.work-card__link .work-card__select'));
assert('checkbox is a card child', !!c1.querySelector('.work-card__select') && c1.children[0].classList.contains('work-card__select'));
const keyNavCalls = { n: 0 };
root.prksNavigate = function () { keyNavCalls.n += 1; };
const keyEv = {
    key: 'Enter',
    target: c1Link,
    preventDefault: function () { this.prevented = true; },
    stopPropagation: function () { this.stopped = true; },
};
document._dispatch('keydown', keyEv);
assert('enter on work link toggles select', root.prksWorkSelectionGetIds().indexOf('W-1') >= 0);
assert('enter prevented nav default', !!keyEv.prevented);
assertEq('enter did not navigate', keyNavCalls.n, 0);
document._dispatch('keydown', Object.assign({}, keyEv, { key: 'a' }));
assert('a letter on a work link leaves the selection', root.prksWorkSelectionGetIds().indexOf('W-1') >= 0);
const spaceEv = {
    key: ' ',
    target: c1Link,
    preventDefault: function () { this.prevented = true; },
    stopPropagation: function () { this.stopped = true; },
};
document._dispatch('keydown', spaceEv);
assert('space on work link deselects', root.prksWorkSelectionGetIds().indexOf('W-1') < 0);
root.prksWorkSelectionExit();
assertEq('exit does not invent a link role', c1.getAttribute('role'), null);
assertEq('exit restores work-link tab stop', c1Link.getAttribute('tabindex'), null);

let navCalls = 0;
let navReplace = false;
let navTab = null;
const repainted = [];
const bulkMainContext = root.prksGetMainTabContext;
root.prksGetMainTabContext = () => ({ tabId: 'T-main', root: null });
root.prksRepaintAfterUndo = except => { repainted.push(except); };
root.prksNavigate = function (_hash, opts) {
    navCalls += 1;
    navTab = opts && opts.tabId;
    navReplace = !!(opts && opts.replace);
};
root.prksCaptureCurrentRouteState = function () {
    root._captured = true;
};
root.__prksRouteGen = 4;
location.hash = '#/progress?status=Paused';

root.prksWorkSelectionEnter();
root.prksWorkSelectionToggle('W-1');
root.prksWorkSelectionToggle('W-2');
root.bulkUpdateWorks = async function () {
    return { status: 'updated', action: 'set_status', requested: 2, updated: 2 };
};
root.prksWorkSelectionSubmitPayload({
    work_ids: ['W-1', 'W-2'],
    action: 'set_status',
    status: 'Completed',
}).then(function (res) {
    assert('success ok', res && res.ok);
    assert('success clears selection', !root.prksWorkSelectionIsActive());
    assertEq('success ids empty', root.prksWorkSelectionGetIds().join(','), '');
    assert('success captured scroll', root._captured === true);
    assert('success navigates replace', navCalls === 1 && navReplace);
    assertEq('Main is painted again in Main, whichever pane has the focus', navTab, 'T-main');
    assertEq('the other panes keep their routes', repainted.join(), 'T-main');
    root.prksGetMainTabContext = bulkMainContext;

    root.prksWorkSelectionEnter();
    root.prksWorkSelectionToggle('W-1');
    root.bulkUpdateWorks = async function () {
        throw new Error('One or more selected files no longer exist.');
    };
    root.prksWorkSelectionOpenSheet('status');
    return root.prksWorkSelectionSubmitPayload({
        work_ids: ['W-1'],
        action: 'set_status',
        status: 'Completed',
    });
}).then(function (res) {
    assert('fail keeps mode', root.prksWorkSelectionIsActive());
    assertEq('fail keeps id', root.prksWorkSelectionGetIds().join(','), 'W-1');
    assert('fail not ok', res && res.ok === false);
    assertEq('the window stays with the reason', shownView.sheet + ' ' + shownView.error,
        'status One or more selected files no longer exist.');
    assert('the window can be used again', shownView.submitting === false);

    navCalls = 0;
    repainted.length = 0;
    root.__prksRouteGen = 9;
    location.hash = '#/progress?status=Paused';
    root.prksWorkSelectionEnter();
    root.prksWorkSelectionToggle('W-1');
    root.bulkUpdateWorks = async function () {
        root.__prksRouteGen = 10;
        location.hash = '#/recent';
        return { status: 'updated', action: 'set_status', requested: 1, updated: 1 };
    };
    return root.prksWorkSelectionSubmitPayload({
        work_ids: ['W-1'],
        action: 'set_status',
        status: 'Completed',
    });
}).then(async function (res) {
    assert('stale marked', res && res.stale === true);
    assertEq('stale did not extra-navigate', navCalls, 0);
    assertEq('the open pages show the change all the same', repainted.length, 1);

    root.prksWorkSelectionResetForTests();
    root.prksWorkSelectionOpenSheet('status');
    assertEq('no window opens without Select mode', shownView.sheet, null);
    root.prksWorkSelectionEnter();
    root.prksWorkSelectionOpenSheet('status');
    assertEq('no window opens without a file', shownView.sheet, null);
    root.prksWorkSelectionToggle('W-1');
    root.prksWorkSelectionToggle('W-2');
    root.prksWorkSelectionOpenSheet('review');
    document._dispatch('keydown', Object.assign({}, ev));
    assert('Escape in the window belongs to the window', shownView.active && shownView.sheet === 'review');
    root.prksWorkSelectionDrop(['W-2', 'W-9']);
    assertEq('a review only takes files out', shownView.ids.join(','), 'W-1');
    root.prksWorkSelectionCloseSheet();
    assert('the window closes and the selection stays', shownView.sheet === null && shownView.active);
    document._dispatch('keydown', Object.assign({}, ev, { target: { closest: sel => (sel === '[role="menu"]' ? {} : null) } }));
    assert('Escape in a menu of the bar leaves the selection', shownView.active);
    root.prksWorkSelectionExit();

    const calls = [];
    const file = { id: 'W-1', changed: () => calls.push('changed'), returnFocus: () => calls.push('focus') };
    root.prksWorkSelectionOpenFileSheet(file, 'folder');
    assert('a card menu opens the window for one file', shownView.file === file && !shownView.active);
    await root.prksWorkSelectionSubmitFile(async () => { throw new Error('No answer.'); });
    assertEq('a failed save of one file keeps the window', shownView.sheet + ' ' + shownView.error, 'folder No answer.');
    await root.prksWorkSelectionSubmitFile(async used => { calls.push(used.id); });
    assertEq('a save of one file closes the window, then the lists show it', calls.join(','), 'W-1,focus,changed');
    assertEq('the window of one file is closed', shownView.sheet, null);

    // Run the production catalogue readers against controlled HTTP/cache
    // results: a failed domain read must remain distinct from valid empty.
    const appSource = fs.readFileSync(path.join(__dirname, '../../frontend/js/app.js'), 'utf8');
    const apiSource = fs.readFileSync(path.join(__dirname, '../../frontend/js/api.js'), 'utf8');
    function evaluateReader(source, marker, context) {
        const begin = source.indexOf(marker);
        const end = source.indexOf('\n}', begin) + 2;
        if (begin < 0 || end < 2) throw new Error('Unable to find ' + marker);
        vm.runInNewContext(source.slice(begin, end), context);
    }
    const catalog = {
        PRKS_FOLDERS_LIST_KEY: 'folders:index',
        PRKS_FOLDERS_DOMAIN: 'folders',
        prksEffectiveFolderRows: async rows => rows,
        prksOfflineReadList: async () => { throw new Error('HTTP 500'); },
        prksSync: { store: { listOperations: async () => [] } },
    };
    // The catalogue reads the durable queue on both sides of the list through these.
    for (const marker of ['class PrksQueueSettledDuringRead ', 'async function prksDurableOperationsOrNone(',
        'async function prksReadDurableOperations(', 'function prksChangesFolderProjection(',
        'function prksOperationOpen(', 'function prksQueueSettledDuring(',
        'async function prksQueueAfterRead(', 'async function prksReadAcrossQueue(']) {
        evaluateReader(appSource, marker, catalog);
    }
    vm.runInNewContext(appSource.match(/^const PRKS_QUEUE_READ_ATTEMPTS = .*;$/m)[0], catalog);
    // Evaluate actual production validators, not a permissive test stub:
    // malformed HTTP and older malformed cache must both fail closed.
    for (const helper of ['prksHasUsableRowId', 'prksIsOptionalString',
        'prksIsFolderCount', 'prksIsFolderParentId',
        'prksIsFolderSummaryShape', 'prksIsFoldersIndexShape']) {
        evaluateReader(appSource, 'function ' + helper + '(', catalog);
    }
    evaluateReader(appSource, 'async function prksEffectiveFolderCatalogue(', catalog);
    const strict = { requireAvailable: true, withSource: true };
    let rejected = false;
    try { await catalog.prksEffectiveFolderCatalogue(undefined, strict); }
    catch (_e) { rejected = true; }
    assert('Folder HTTP 500 propagates through strict catalogue reader', rejected);
    let received = await catalog.prksEffectiveFolderCatalogue();
    assert('other callers retain their historical unavailable fallback',
        Array.isArray(received) && received.length === 0);
    catalog.prksOfflineReadList = async () => ({value:null,source:'unavailable'});
    rejected = false;
    try { await catalog.prksEffectiveFolderCatalogue(undefined, strict); }
    catch (_e) { rejected = true; }
    assert('null unavailable Folder result fails strict read', rejected);
    let folderReadOptions;
    catalog.prksOfflineReadList = async (_key, _path, opts) => {
        folderReadOptions = opts;
        return {value:[],source:'network'};
    };
    received = await catalog.prksEffectiveFolderCatalogue(undefined, strict);
    assert('Folder reader enforces the same domain and schema as the Library',
        folderReadOptions.domain === 'folders' &&
        folderReadOptions.validate === catalog.prksIsFoldersIndexShape);
    assert('Folder validator rejects an array with missing IDs',
        !folderReadOptions.validate([{ title: 'Broken' }]));
    assert('valid empty Folder result succeeds strict read',
        Array.isArray(received.rows) && received.rows.length === 0 &&
        received.source === 'network');
    const validFolder = {id:'F-CACHED',title:'Cached',parent_id:null,
        work_count:0,child_count:0};
    catalog.prksOfflineReadList = async () => ({
        value:[validFolder],source:'cache',
    });
    received = await catalog.prksEffectiveFolderCatalogue(undefined, strict);
    assert('Folder cache result retains provenance',
        received.source === 'cache' && received.rows.length === 1);
    const malformed = [{title:'Missing ID and parent/count fields'}];
    for (const origin of ['server', 'cache']) {
        catalog.prksOfflineReadList = async () => ({value:malformed,source:origin});
        rejected = false;
        try { await catalog.prksEffectiveFolderCatalogue(undefined, strict); }
        catch (_e) { rejected = true; }
        assert('malformed ' + origin + ' Folder catalogue rejects strict bulk reads',
            rejected);
        received = await catalog.prksEffectiveFolderCatalogue();
        assert('malformed ' + origin + ' Folder catalogue is not presented as data',
            Array.isArray(received) && received.length === 0);
    }
    // Only Folder changes settling during the list read make it read again.
    let listReads = 0;
    catalog.prksOfflineReadList = async () => {
        listReads += 1;
        return {value:[validFolder],source:'network'};
    };
    let queueReads = 0;
    catalog.prksSync = { store: { listOperations: async () => {
        queueReads += 1;
        // Recent history settles during every read.
        return [{op_id:'R' + Math.ceil(queueReads / 2), operation:'MARK_WORK_OPENED',
            entity_type:'work', entity_id:'W' + queueReads, status: queueReads % 2 ? 'pending' : 'acknowledged'}];
    } } };
    received = await catalog.prksEffectiveFolderCatalogue(undefined, strict);
    assertEq('unrelated settling changes do not repeat the Folder read', listReads, 1);
    assert('unrelated settling changes keep the Folder catalogue', received.rows.length === 1);
    listReads = 0;
    queueReads = 0;
    catalog.prksSync = { store: { listOperations: async () => {
        queueReads += 1;
        return [{op_id:'C1', operation:'CREATE_FOLDER', entity_type:'folder', entity_id:'F-NEW',
            payload:{title:'New'}, status: queueReads === 1 ? 'pending' : 'conflict'}];
    } } };
    const rereadFolder = {id:'F-REREAD',title:'Reread',parent_id:null,work_count:0,child_count:0};
    catalog.prksOfflineReadList = async () => {
        listReads += 1;
        return {value:[listReads === 1 ? validFolder : rereadFolder],source:'network'};
    };
    received = await catalog.prksEffectiveFolderCatalogue(undefined, strict);
    assertEq('a Folder create refused during the list read repeats it', listReads, 2);
    assertEq('the repeated read is the one returned', received.rows.map(row => row.id).join(','), 'F-REREAD');
    catalog.prksSync = { store: { listOperations: async () => [] } };
    catalog.prksOfflineReadList = async () => ({value:[validFolder],source:'cache'});

    const apiContext = {
        URLSearchParams, prksApiErrorOwner: () => null, prksAbortFallback: () => false,
        prksSetApiError: () => {}, prksReportApiClientError: () => {},
        prksEffectiveFolderCatalogue: (...args) =>
            catalog.prksEffectiveFolderCatalogue(...args),
        prksReadTagsIndex: async () => ({value:null,source:'unavailable'}),
        prksApiSignal: () => undefined, prksCatalogReadPolicy: () => ({}),
        prksRequest: async () => ({ok:false,json:async()=>({})}),
        prksParseJsonResponse: async () => [],
    };
    evaluateReader(apiSource, 'async function fetchFolders(', apiContext);
    evaluateReader(apiSource, 'async function fetchTags(', apiContext);
    received = await apiContext.fetchFolders(strict);
    assert('strict Folder API propagates cache metadata',
        received.source === 'cache' && received.rows.length === 1);
    rejected = false;
    try { await apiContext.fetchTags(strict); } catch (_e) { rejected = true; }
    assert('Tag unavailable index fails strict read', rejected);
    received = await apiContext.fetchTags();
    assert('ordinary Tags callers retain empty fallback',
        Array.isArray(received) && received.length === 0);
    apiContext.prksReadTagsIndex = async () => ({value:[],source:'network'});
    received = await apiContext.fetchTags(strict);
    assert('valid empty Tag list succeeds strict read',
        received.source === 'network' && received.rows.length === 0);
    apiContext.prksReadTagsIndex = async () => ({
        value:[{id:'T-CACHED',name:'Known tag'}],source:'cache',
    });
    received = await apiContext.fetchTags(strict);
    assert('Tag cached result retains source',
        received.source === 'cache' && received.rows.length === 1);
    apiContext.prksReadTagsIndex = undefined;
    rejected = false;
    try { await apiContext.fetchTags(strict); } catch (_e) { rejected = true; }
    assert('direct HTTP failure for Tags fails strict read', rejected);
    apiContext.prksRequest = async () => ({
        ok:true,json:async()=>({not:'an array'}),
    });
    rejected = false;
    try { await apiContext.fetchTags(strict); } catch (_e) { rejected = true; }
    assert('invalid HTTP Tag JSON is not a valid empty catalogue', rejected);

    // Direct HTTP is used for usage:true and when the index reader is absent.
    // withSource must never silently revert to an array-only result.
    const tagRows = [{id:'T-1',name:'Topic'}];
    apiContext.prksReportClientError = () => {};
    apiContext.prksApiErrorSource = () => 'tags';
    evaluateReader(apiSource, 'async function prksParseJsonResponse(', apiContext);
    apiContext.prksRequest = async () => ({ok:true,json:async()=>tagRows});
    received = await apiContext.fetchTags({usage:true,withSource:true});
    assert('used Tags with source returns provenance alongside rows',
        received.source === 'network' && received.rows.length === 1);
    received = await apiContext.fetchTags({usage:true});
    assert('used Tags without source retain the legacy array shape',
        Array.isArray(received) && received.length === 1);
    apiContext.prksRequest = async () => ({ok:false,status:503,json:async()=>({})});
    received = await apiContext.fetchTags({usage:true,withSource:true});
    assert('non-strict HTTP failure has explicitly unavailable provenance',
        received.source === 'unavailable' && received.rows.length === 0);
    apiContext.prksRequest = async () => ({ok:true,status:200,
        json:async()=>{ throw new SyntaxError('Truncated Tag JSON'); }});
    received = await apiContext.fetchTags({usage:true,withSource:true});
    assert('malformed HTTP 200 Tag JSON is unavailable rather than empty network data',
        received.source === 'unavailable' && received.rows.length === 0);
    received = await apiContext.fetchTags({usage:true});
    assert('malformed HTTP 200 keeps legacy array fallback',
        Array.isArray(received) && received.length === 0);
    apiContext.prksRequest = async () => { throw new Error('Network offline'); };
    received = await apiContext.fetchTags({usage:true,withSource:true});
    assert('non-strict Tags transport failure keeps the source envelope',
        received.source === 'unavailable' && received.rows.length === 0);

    const storeKeys = Object.keys(sandbox.localStorage.store);
    assert('no localStorage selection', storeKeys.every(function (k) { return k.indexOf('select') < 0; }));

    rows.forEach(function (r) {
        const mark = r.ok ? 'PASS' : 'FAIL';
        const extra = r.detail ? ' — ' + r.detail : '';
        console.log(mark + '  ' + r.name + extra);
    });
    console.log(passed + ' passed, ' + failed + ' failed');
    if (failed) process.exit(1);
}).catch(function (err) {
    console.error(err);
    process.exit(1);
});
