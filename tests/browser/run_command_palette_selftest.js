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
        isContentEditable: false,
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
        dataset: null,
    };
    el.classList = makeClassList(el);
    el.dataset = new Proxy(
        {},
        {
            get: function (_t, prop) {
                const key = 'data-' + String(prop).replace(/[A-Z]/g, function (c) {
                    return '-' + c.toLowerCase();
                });
                return el.getAttribute(key);
            },
            set: function (_t, prop, v) {
                const key = 'data-' + String(prop).replace(/[A-Z]/g, function (c) {
                    return '-' + c.toLowerCase();
                });
                el.setAttribute(key, v);
                return true;
            },
        }
    );
    el.getAttribute = function (k) {
        if (k === 'class') return el.className;
        if (k === 'id') return el.id;
        if (Object.prototype.hasOwnProperty.call(el.attributes, k)) return el.attributes[k];
        return null;
    };
    el.setAttribute = function (k, v) {
        const val = String(v);
        if (k === 'class') el.className = val;
        else if (k === 'id') el.id = val;
        else if (k === 'hidden') el.hidden = true;
        else if (k === 'type') el.type = val;
        else el.attributes[k] = val;
    };
    el.removeAttribute = function (k) {
        if (k === 'hidden') el.hidden = false;
        delete el.attributes[k];
        if (k === 'id') el.id = '';
    };
    el.appendChild = function (child) {
        child.parentElement = el;
        el.children.push(child);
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
    el.focus = function () {
        if (el.ownerDocument) el.ownerDocument.activeElement = el;
    };
    el.click = function () {
        el.listeners
            .filter(function (l) {
                return l.type === 'click';
            })
            .forEach(function (l) {
                l.fn({ target: el, preventDefault: function () {}, stopPropagation: function () {} });
            });
    };
    el.scrollIntoView = function () {};
    Object.defineProperty(el, 'innerHTML', {
        get: function () {
            return el._innerHTML || '';
        },
        set: function (html) {
            el._innerHTML = String(html || '');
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
    const launch = makeEl('button');
    launch.id = 'prks-command-palette-launch';
    const newMore = makeEl('button');
    newMore.id = 'prks-ribbon-new-more';
    const newFile = makeEl('button');
    newFile.id = 'prks-ribbon-new-file';
    const hint = makeEl('kbd');
    hint.setAttribute('data-palette-shortcut-hint', '1');
    hint.textContent = 'Ctrl K';
    launch.appendChild(hint);

    const peopleWrap = makeEl('li');
    peopleWrap.setAttribute('data-nav-disclosure', 'people');
    peopleWrap.className = 'nav-disclosure';
    const peopleLink = makeEl('a');
    peopleLink.className = 'nav-link nav-disclosure__link';
    peopleLink.setAttribute('href', '#/people');
    peopleLink.textContent = 'People';
    const peopleBtn = makeEl('button');
    peopleBtn.setAttribute('data-nav-disclosure-toggle', 'people');
    peopleBtn.setAttribute('aria-expanded', 'false');
    peopleBtn.setAttribute('aria-controls', 'prks-nav-people-children');
    const peopleKids = makeEl('ul');
    peopleKids.id = 'prks-nav-people-children';
    peopleKids.hidden = true;
    peopleKids.setAttribute('hidden', '');
    const authorLink = makeEl('a');
    authorLink.className = 'nav-link nav-link--sub';
    authorLink.setAttribute('href', '#/people/role/Author');
    authorLink.textContent = 'Authors';
    const groupsLink = makeEl('a');
    groupsLink.className = 'nav-link nav-link--sub';
    groupsLink.setAttribute('href', '#/people/groups');
    peopleKids.appendChild(authorLink);
    peopleKids.appendChild(groupsLink);
    peopleWrap.appendChild(peopleLink);
    peopleWrap.appendChild(peopleBtn);
    peopleWrap.appendChild(peopleKids);

    const progressWrap = makeEl('li');
    progressWrap.setAttribute('data-nav-disclosure', 'progress');
    progressWrap.className = 'nav-disclosure';
    const progressBtn = makeEl('button');
    progressBtn.setAttribute('data-nav-disclosure-toggle', 'progress');
    progressBtn.setAttribute('aria-expanded', 'false');
    progressBtn.setAttribute('aria-controls', 'prks-nav-progress-children');
    const progressKids = makeEl('ul');
    progressKids.id = 'prks-nav-progress-children';
    progressKids.hidden = true;
    progressKids.setAttribute('hidden', '');
    const pausedLink = makeEl('a');
    pausedLink.className = 'nav-link progress-filter';
    pausedLink.setAttribute('href', '#/progress?status=Paused');
    pausedLink.setAttribute('data-status', 'Paused');
    progressKids.appendChild(pausedLink);
    progressWrap.appendChild(progressBtn);
    progressWrap.appendChild(progressKids);

    const foldersLink = makeEl('a');
    foldersLink.className = 'nav-link';
    foldersLink.setAttribute('href', '#/folders');
    const recentLink = makeEl('a');
    recentLink.className = 'nav-link';
    recentLink.setAttribute('href', '#/recent');

    const sidebar = makeEl('nav');
    sidebar.id = 'sidebar';
    sidebar.appendChild(foldersLink);
    sidebar.appendChild(recentLink);
    sidebar.appendChild(peopleWrap);
    sidebar.appendChild(progressWrap);

    const modal = makeEl('div');
    modal.id = 'work-modal';
    modal.className = 'modal hidden';
    const personModal = makeEl('div');
    personModal.id = 'person-modal';
    personModal.className = 'modal hidden';
    const settingsModal = makeEl('div');
    settingsModal.id = 'settings-modal';
    settingsModal.className = 'modal hidden';
    const roleModal = makeEl('div');
    roleModal.id = 'role-modal';
    roleModal.className = 'modal hidden';
    const unsaved = makeEl('div');
    unsaved.id = 'prks-modal-unsaved-confirm';
    unsaved.className = 'prks-modal-unsaved-confirm hidden';
    unsaved.setAttribute('aria-modal', 'true');
    const bulk = makeEl('div');
    bulk.id = 'prks-bulk-sheet';
    bulk.className = 'prks-bulk-sheet hidden';
    bulk.setAttribute('aria-modal', 'true');

    body.appendChild(main);
    body.appendChild(sidebar);
    body.appendChild(launch);
    body.appendChild(newFile);
    body.appendChild(newMore);
    body.appendChild(modal);
    body.appendChild(personModal);
    body.appendChild(settingsModal);
    body.appendChild(roleModal);
    body.appendChild(unsaved);
    body.appendChild(bulk);
    main.appendChild(page);
    html.appendChild(body);
    body.parentElement = html;

    const listeners = [];
    const document = {
        documentElement: html,
        body: body,
        readyState: 'complete',
        title: 'PRKS',
        activeElement: body,
        createElement: function (tag) {
            const n = makeEl(tag);
            n.ownerDocument = document;
            return n;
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
        contains: function (n) {
            return html.contains(n);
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
    walk(html, function (n) {
        n.ownerDocument = document;
    });
    return {
        document: document,
        launch: launch,
        newMore: newMore,
        peopleBtn: peopleBtn,
        peopleKids: peopleKids,
        peopleWrap: peopleWrap,
        progressBtn: progressBtn,
        progressKids: progressKids,
        authorLink: authorLink,
        pausedLink: pausedLink,
        modal: modal,
        unsaved: unsaved,
        bulk: bulk,
        textarea: null,
    };
}

const installed = installDom();
const { document, launch, newMore, peopleBtn, peopleKids, peopleWrap, progressBtn, progressKids, authorLink, pausedLink, modal, unsaved, bulk } = installed;

const textarea = document.createElement('textarea');
document.body.appendChild(textarea);

const location = {
    hash: '#/folders',
    href: 'http://127.0.0.1:8070/#/folders',
};

const navCalls = [];
const modalCalls = [];
const localStorage = new MemoryStorage();

const sandbox = {
    console: console,
    window: null,
    globalThis: null,
    document: document,
    location: location,
    localStorage: localStorage,
    sessionStorage: new MemoryStorage(),
    navigator: { platform: 'Linux x86_64', userAgent: 'node' },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    URLSearchParams: URLSearchParams,
    Promise: Promise,
    module: { exports: {} },
    exports: {},
    require: require,
    prksNavigate: function (hash) {
        navCalls.push({ hash: hash, replace: false });
        location.hash = hash;
    },
    openModal: function (id) {
        modalCalls.push(id);
        const el = document.getElementById(id);
        if (el) el.classList.remove('hidden');
    },
    prksAnyModalOpen: function () {
        const nodes = document.querySelectorAll('.modal');
        for (let i = 0; i < nodes.length; i++) {
            if (!nodes[i].classList.contains('hidden')) return true;
        }
        return false;
    },
    prksIsModalUnsavedConfirmOpen: function () {
        return !!(unsaved && !unsaved.classList.contains('hidden'));
    },
    personDisplayName: function (p) {
        return String((p.first_name || '') + ' ' + (p.last_name || '')).trim();
    },
    fetchSearch: function () {
        return Promise.resolve([]);
    },
    fetchFolders: function () {
        return Promise.resolve([]);
    },
    fetchPersons: function () {
        return Promise.resolve([]);
    },
    fetchPersonGroups: function () {
        return Promise.resolve([]);
    },
    fetchPlaylists: function () {
        return Promise.resolve([]);
    },
    prksSavedViewRecords: {
        listeners: new Set(),
        list: function () {
            return Promise.resolve([]);
        },
        onWrite: function (listener) {
            const set = this.listeners;
            set.add(listener);
            return function () { set.delete(listener); };
        },
        wrote: function () {
            this.listeners.forEach(function (listener) { listener(); });
        },
    },
    prksProjectRecords: {
        listeners: new Set(),
        list: function () {
            return Promise.resolve([]);
        },
        onChange: function (listener) {
            const set = this.listeners;
            set.add(listener);
            return function () { set.delete(listener); };
        },
        changed: function () {
            this.listeners.forEach(function (listener) { listener(); });
        },
    },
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
runScript('frontend/js/shortcut-letter.js');
runScript('frontend/js/research-links.js');
runScript('frontend/js/route-model.js');
runScript('frontend/js/navigation.js');
runScript('frontend/js/search-query-codec.js');
runScript('frontend/js/work-selection.js');
runScript('frontend/js/command-palette.js');

const root = sandbox;
root.prksWorkspaceCanReopenTab = () => false;
root.prksNavigate = function (hash, opts) {
    navCalls.push({
        hash: String(hash || ''),
        replace: !!(opts && opts.replace),
        tabId: opts && opts.tabId ? String(opts.tabId) : '',
        target: opts && opts.target ? String(opts.target) : '',
    });
    location.hash = String(hash || '');
};
root.__prksPaletteDebounceMs = 0;
root.prksInitCommandPalette();

let passed = 0;
let failed = 0;
function assert(name, ok) {
    if (ok) {
        passed += 1;
        console.log('PASS  ' + name);
    } else {
        failed += 1;
        console.log('FAIL  ' + name);
    }
}
function assertEq(name, a, b) {
    const ok = a === b;
    if (!ok) console.log('      got', JSON.stringify(a), 'want', JSON.stringify(b));
    assert(name, ok);
}

function keyEvent(key, mods) {
    const m = mods || {};
    let prevented = false;
    return {
        key: key,
        ctrlKey: !!m.ctrl,
        metaKey: !!m.meta,
        altKey: !!m.alt,
        shiftKey: !!m.shift,
        target: m.target || document.activeElement,
        preventDefault: function () {
            prevented = true;
        },
        stopPropagation: function () {},
        get defaultPrevented() {
            return prevented;
        },
    };
}

function ids() {
    return root.prksCommandPaletteGetResults().map(function (r) {
        return r.id;
    });
}

root.PRKS_PALETTE_COMMANDS.forEach(function (cmd) {
    if (cmd.kind !== 'navigate') return;
    const parsed = root.prksParseRoute(cmd.hash);
    assert('hash recognized ' + cmd.id, parsed && parsed.name && parsed.name !== 'unknown');
});

(function () {
    const savedCodec = root.prksSearchQueryCodec;
    root.prksSearchQueryCodec = null;
    let missingThrew = false;
    let missingRows = null;
    try {
        missingRows = root.prksPaletteSearchCommands('critical theory');
    } catch (err) {
        missingThrew = true;
    }
    assert('missing codec does not throw', !missingThrew);
    assertEq('missing codec skips search rows', missingRows ? missingRows.length : -1, 0);
    assert('missing codec hash is null', root.prksPaletteSearchHash('all', 'x') === null);
    root.prksSearchQueryCodec = { hashFromDefinition: 'nope' };
    assert('non-function hash is null', root.prksPaletteSearchHash('publisher', 'x') === null);
    let badFnRows = null;
    try {
        badFnRows = root.prksPaletteSearchCommands('critical theory');
    } catch (err) {
        badFnRows = 'threw';
    }
    assertEq('non-function codec skips search rows', badFnRows ? badFnRows.length : -1, 0);
    root.prksSearchQueryCodec = savedCodec;
})();

const sentinel = 'Adorno & Horkheimer';
const hashes = {
    all: root.prksPaletteSearchHash('all', sentinel),
    keywords: root.prksPaletteSearchHash('keywords', sentinel),
    people: root.prksPaletteSearchHash('people', sentinel),
    publisher: root.prksPaletteSearchHash('publisher', sentinel),
};
assert('search all prefix', hashes.all.indexOf('#/search?') === 0);
['all', 'keywords', 'people', 'publisher'].forEach(function (kind) {
    const rec = root.prksParseRoute(hashes[kind]);
    assert('search route ' + kind, rec.name === 'search');
    const q = hashes[kind].slice('#/search?'.length);
    const p = new URLSearchParams(q);
    if (kind === 'all') {
        assertEq('all any', p.get('any'), '1');
        assertEq('all q', p.get('q'), sentinel);
    } else if (kind === 'keywords') {
        assertEq('kw q', p.get('q'), sentinel);
        assert('kw no any', p.get('any') == null);
    } else if (kind === 'people') {
        assertEq('people author', p.get('author'), sentinel);
    } else {
        assertEq('pub publisher', p.get('publisher'), sentinel);
    }
});

const peopleCmd = root.PRKS_PALETTE_COMMANDS.filter(function (c) {
    return c.id === 'navigate-people';
})[0];
const newPerson = root.PRKS_PALETTE_COMMANDS.filter(function (c) {
    return c.id === 'new-person';
})[0];
assert('people label beats keyword', root.prksPaletteScoreCommand(peopleCmd, 'people') > root.prksPaletteScoreCommand(newPerson, 'people'));
const rankedNew = root.prksPaletteFilterCommands('new per', { scope: 'all' });
assert('new per → New Person first', rankedNew[0] && rankedNew[0].id === 'new-person');
assertEq('the full page title finds its command', ['research projects', 'research graph'].map(function (q) {
    return (root.prksPaletteFilterCommands(q, { scope: 'all' })[0] || {}).id;
}).join(' '), 'navigate-projects navigate-research-graph');

root.prksOpenCommandPalette({ scope: 'all' });
assert('open first active', root.prksCommandPaletteIsOpen() && root.prksCommandPaletteGetActiveIndex() === 0);
const n0 = root.prksCommandPaletteGetResults().length;
assertEq('before typing, every sidebar destination in sidebar order',
    root.prksCommandPaletteGetResults().filter(function (r) { return r.group; }).map(function (r) { return r.hash; }).join(' '),
    '#/recent #/progress?status=Not%20Started #/progress?status=Planned #/progress?status=In%20Progress ' +
    '#/progress?status=Completed #/progress?status=Paused ' +
    '#/processing-files #/projects #/concepts #/positions #/arguments #/graph ' +
    '#/folders #/notes #/people #/playlists #/tags #/publishers #/types #/views');
root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
assertEq('arrow down', root.prksCommandPaletteGetActiveIndex(), 1);
root.prksCommandPaletteHandleKey(keyEvent('ArrowUp'));
assertEq('arrow up', root.prksCommandPaletteGetActiveIndex(), 0);
navCalls.length = 0;
root.prksCommandPaletteExecuteActive();
assertEq('without a history the create commands come first', modalCalls.join(), 'work-modal');
modalCalls.length = 0;
document.getElementById('work-modal').classList.add('hidden');
navCalls.length = 0;
root.prksOpenCommandPalette({ navigationTarget: 'new-tab' });
root.prksCommandPaletteExecuteActive();
assert('enter navigates', navCalls.length === 1 && navCalls[0].hash === '#/recent');
assert('enter closes', !root.prksCommandPaletteIsOpen());
assert('navigate not replace', navCalls[0].replace !== true);

root.prksGetFocusedTabContext = function () {
    return { tabId: 'pane-secondary' };
};
root.prksOpenCommandPalette();
root.prksCommandPaletteSetQuery('recent');
navCalls.length = 0;
root.prksCommandPaletteExecuteActive();
assertEq('palette navigates the focused pane', navCalls[0] && navCalls[0].tabId, 'pane-secondary');
assertEq('focused pane stays current', navCalls[0] && navCalls[0].target, 'current');
assert('focused pane keeps its history', navCalls[0] && navCalls[0].replace !== true);
root.prksGetFocusedTabContext = function () {
    return { tabId: 'pane-main' };
};
root.prksOpenCommandPalette();
root.prksCommandPaletteSetQuery('recent');
navCalls.length = 0;
root.prksCommandPaletteExecuteActive();
assertEq('palette does not reuse the other pane', navCalls[0] && navCalls[0].tabId, 'pane-main');
delete root.prksGetFocusedTabContext;

root.prksOpenCommandPalette();
root.prksCommandPaletteHandleKey(keyEvent('Escape'));
assert('escape closes', !root.prksCommandPaletteIsOpen());

root.prksOpenCommandPalette();
root.prksIsModalConfirmOpen = function () { return true; };
root.prksCommandPaletteHandleDocumentKey(keyEvent('Escape'));
assert('confirm layer keeps the palette open', root.prksCommandPaletteIsOpen());
delete root.prksIsModalConfirmOpen;
root.prksCommandPaletteHandleDocumentKey(keyEvent('Escape'));
assert('escape closes once confirm is gone', !root.prksCommandPaletteIsOpen());

const inputEl = document.createElement('input');
document.body.appendChild(inputEl);
const ce = document.createElement('div');
ce.isContentEditable = true;
ce.setAttribute('contenteditable', 'true');
document.body.appendChild(ce);
const cm = document.createElement('div');
cm.className = 'note-editor';
document.body.appendChild(cm);
const linux = root.navigator.platform;
for (const [name, target] of [['textarea', textarea], ['input', inputEl], ['contenteditable', ce], ['notes editor', cm]]) {
    document.activeElement = target;
    for (const [platform, mods, opens] of [
        ['Linux x86_64', { ctrl: true }, true],
        ['MacIntel', { meta: true }, true],
        ['MacIntel', { ctrl: true }, false],
    ]) {
        root.navigator.platform = platform;
        const press = keyEvent('k', Object.assign({ target }, mods));
        root.prksCommandPaletteHandleDocumentKey(press);
        const did = opens ? 'opens' : 'leaves the key to';
        assert(platform + ' ' + Object.keys(mods)[0] + '+K ' + did + ' the ' + name,
            root.prksCommandPaletteIsOpen() === opens && press.defaultPrevented === opens);
        root.prksCloseCommandPalette();
    }
}
root.navigator.platform = linux;

modal.classList.remove('hidden');
const blocked = keyEvent('k', { ctrl: true, target: document.body });
root.prksCommandPaletteHandleDocumentKey(blocked);
assert('modal guard', !root.prksCommandPaletteIsOpen() && !blocked.defaultPrevented);
modal.classList.add('hidden');

unsaved.classList.remove('hidden');
root.prksCommandPaletteHandleDocumentKey(keyEvent('k', { ctrl: true, target: document.body }));
assert('unsaved guard', !root.prksCommandPaletteIsOpen());
unsaved.classList.add('hidden');

bulk.classList.remove('hidden');
root.prksCommandPaletteHandleDocumentKey(keyEvent('k', { ctrl: true, target: document.body }));
assert('bulk sheet guard', !root.prksCommandPaletteIsOpen());
bulk.classList.add('hidden');

const taken = keyEvent('k', { ctrl: true, target: document.body });
root.prksCommandPaletteHandleDocumentKey(taken);
assert('ctrl-k opens', root.prksCommandPaletteIsOpen() && taken.defaultPrevented);
root.prksCloseCommandPalette();

const takenMeta = keyEvent('k', { meta: true, target: document.body });
root.prksCommandPaletteHandleDocumentKey(takenMeta);
assert('cmd-k opens', root.prksCommandPaletteIsOpen() && takenMeta.defaultPrevented);
root.prksCloseCommandPalette();

launch.focus();
root.prksOpenCommandPalette();
root.prksCommandPaletteHandleKey(keyEvent('Escape'));
assert('focus returns to launcher', document.activeElement === launch);

const searchErrors = new WeakMap();
root.prksConsumeApiError = function (owner) {
    const error = searchErrors.get(owner) || null;
    searchErrors.delete(owner);
    return error;
};
let resolveA;
let resolveB;
root.fetchSearch = function (q) {
    if (q === 'aa') return new Promise(function (r) { resolveA = r; });
    if (q === 'ab') return new Promise(function (r) { resolveB = r; });
    return Promise.resolve([]);
};
root.prksOpenCommandPalette();
root.prksCommandPaletteSetQuery('aa');
root.prksCommandPaletteSetQuery('ab');
Promise.resolve()
    .then(function () {
        resolveB([{ id: 'W-B', title: 'Later' }]);
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        resolveA([{ id: 'W-A', title: 'Stale' }]);
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        const got = ids();
        assert('stale ignored', got.indexOf('open-work-W-A') < 0);
        assert('fresh work kept', got.indexOf('open-work-W-B') >= 0);

        root.fetchSearch = function (_q, _tag, options) {
            searchErrors.set(options.errorOwner, { message: 'Request failed (503)' });
            return Promise.resolve([]);
        };
        root.prksCommandPaletteSetQuery('ac');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        assert('a failed work search is reported',
            root.prksCommandPaletteView().status === root.prksI18n.t('palette.status.fetchFailed'));

        let resolveFoldA;
        let resolveFoldB;
        let nFold = 0;
        root.fetchSearch = function () {
            return Promise.resolve([]);
        };
        root.fetchFolders = function () {
            nFold += 1;
            if (nFold === 1) return new Promise(function (r) { resolveFoldA = r; });
            return new Promise(function (r) { resolveFoldB = r; });
        };
        root.prksCloseCommandPalette();
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('alpha');
        return Promise.resolve()
            .then(function () {
                root.prksCloseCommandPalette();
                root.prksOpenCommandPalette();
                root.prksCommandPaletteSetQuery('alpha');
                return Promise.resolve();
            })
            .then(function () {
                resolveFoldB([{ id: 'F-FRESH', title: 'Alpha fresh' }]);
                return new Promise(function (r) { setTimeout(r, 0); });
            })
            .then(function () {
                resolveFoldA([{ id: 'F-STALE', title: 'Alpha stale' }]);
                return new Promise(function (r) { setTimeout(r, 0); });
            });
    })
    .then(function () {
        const catalogIds = ids();
        assert('stale catalog ignored', catalogIds.indexOf('open-folder-F-STALE') < 0);
        assert('fresh catalog kept', catalogIds.indexOf('open-folder-F-FRESH') >= 0);

        root.fetchSearch = function () {
            const many = [];
            for (let i = 0; i < 40; i++) many.push({ id: 'W-' + i, title: 'Work ' + i });
            return Promise.resolve(many);
        };
        const folders = [];
        for (let i = 0; i < 40; i++) folders.push({ id: 'F-' + i, title: 'Alpha folder ' + i });
        root.fetchFolders = function () {
            return Promise.resolve(folders);
        };
        root.prksCloseCommandPalette();
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('alpha');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        const rows = root.prksCommandPaletteGetResults();
        const workN = rows.filter(function (r) { return r.entity === 'work'; }).length;
        const folderN = rows.filter(function (r) { return r.entity === 'folder'; }).length;
        assert('work cap', workN <= root.PRKS_PALETTE_MAX_WORKS);
        assert('folder cap', folderN <= root.PRKS_PALETTE_MAX_FOLDERS);
        assert('total cap', rows.length <= root.PRKS_PALETTE_MAX_OPTIONS);

        root.fetchSearch = function () {
            return Promise.resolve([{ id: 'W-1', title: 'Retorika', author_text: 'Aristotle', year: '1991' }]);
        };
        root.fetchFolders = function () {
            return Promise.resolve([{ id: 'F-1', title: 'Rhetoric' }]);
        };
        root.fetchPersons = function () {
            return Promise.resolve([{ id: 'P-1', first_name: 'Theodor', last_name: 'Adorno' }]);
        };
        root.fetchPersonGroups = function () {
            return Promise.resolve([{ id: 'G-1', title: 'Frankfurt' }]);
        };
        root.fetchPlaylists = function () {
            return Promise.resolve([{ id: 'PL-1', title: 'Lectures' }]);
        };
        root.prksSavedViewRecords.list = function () {
            return Promise.resolve([
                {
                    id: 'SV-1',
                    name: 'Culture Industry',
                    search: { mode: 'all', q: 'PRIVATE_SAVED_QUERY_X9Q7', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' },
                },
            ]);
        };
        root.prksCloseCommandPalette();
        root.prksOpenCommandPalette();
        navCalls.length = 0;
        root.prksCommandPaletteSetQuery('retorika');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        const rows = root.prksCommandPaletteGetResults();
        const work = rows.filter(function (r) { return r.id === 'open-work-W-1'; })[0];
        assert('work row present', !!work);
        assert('work subtitle carries the acknowledged year',
            String(work.subtitle).indexOf('1991') !== -1);
        const idx = rows.indexOf(work);
        navCalls.length = 0;
        while (root.prksCommandPaletteGetActiveIndex() !== idx) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            if (root.prksCommandPaletteGetActiveIndex() === 0 && idx !== 0) break;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('work navigates hash', navCalls[0] && navCalls[0].hash, '#/works/W-1');

        /* Search results come from the SERVER, so a pending Year edit is not in
         * them. The palette must read the same effective-Work overlay every
         * other surface uses rather than showing a year the user already
         * changed -- and must not grow its own reading of the durable queue. */
        root.prksEffectiveWorkSync = function (w) {
            return w && w.id === 'W-1' ? Object.assign({}, w, { year: '2026', author_text: 'Cicero' }) : w;
        };
        root.prksCloseCommandPalette();
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('retorika');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        const work = root.prksCommandPaletteGetResults()
            .filter(function (r) { return r.id === 'open-work-W-1'; })[0];
        assert('pending year reaches the palette subtitle',
            String(work.subtitle).indexOf('2026') !== -1);
        assert('the value it replaced is gone',
            String(work.subtitle).indexOf('1991') === -1);
        assert('the pending author replaces the acknowledged one',
            /Cicero/.test(work.subtitle) && !/Aristotle/.test(work.subtitle));

        // A linked Author outranks the text, so a pending link must be in place before the credit is composed.
        root.prksEffectiveWorkRoles = function (w) {
            return w && w.id === 'W-1' ? Object.assign({}, w, { linked_authors: 'Hannah Arendt' }) : w;
        };
        root.prksCloseCommandPalette();
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('retorika');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        const work = root.prksCommandPaletteGetResults()
            .filter(function (r) { return r.id === 'open-work-W-1'; })[0];
        assert('the pending linked author is the credit', /Hannah Arendt/.test(work.subtitle));
        delete root.prksEffectiveWorkRoles;

        // Cleared Year, pending Published Date: the displayed year follows it.
        root.prksEffectiveWorkSync = function (w) {
            return w && w.id === 'W-1'
                ? Object.assign({}, w, { year: '', published_date: '1954-06-07' }) : w;
        };
        root.prksCloseCommandPalette();
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('retorika');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        const work = root.prksCommandPaletteGetResults()
            .filter(function (r) { return r.id === 'open-work-W-1'; })[0];
        assert('a cleared Year falls back to the Published Date',
            String(work.subtitle).indexOf('1954') !== -1);
        delete root.prksEffectiveWorkSync;

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('rhetoric');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        navCalls.length = 0;
        const folder = root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'folder'; })[0];
        assert('folder row', !!folder);
        const rows = root.prksCommandPaletteGetResults();
        let i = 0;
        while (rows[root.prksCommandPaletteGetActiveIndex()] !== folder && i < 20) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('folder hash', navCalls[0] && navCalls[0].hash, '#/folders/F-1');

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('  THEODOR   Adorno ');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(async function () {
        assertEq('exact person above a credit or note hit', ids()[0], 'open-person-P-1');
        assert('the related work remains reachable', ids().includes('open-work-W-1'));
        root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
        root.prksCommandPaletteSetQuery('adorno');
        await new Promise(function (r) { setTimeout(r, 0); });
        assertEq('partial name preserves normal order', ids()[0], 'open-work-W-1');
        assertEq('a new query resets the keyboard choice', root.prksCommandPaletteGetActiveIndex(), 0);

        root.prksCloseCommandPalette();
        let finishConcepts;
        root.fetchConcepts = function () { return new Promise(function (resolve) { finishConcepts = resolve; }); };
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('Aesthetics');
        await new Promise(function (r) { setTimeout(r, 0); });
        root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
        const chosen = ids()[root.prksCommandPaletteGetActiveIndex()];
        finishConcepts([{ id: 'C-1', name: 'Aesthetics' }]);
        await new Promise(function (r) { setTimeout(r, 0); });
        assertEq('exact concept above a mention', ids()[0], 'open-concept-C-1');
        assertEq('late exact hit preserves chosen option', ids()[root.prksCommandPaletteGetActiveIndex()], chosen);
        root.prksCommandPaletteSetQuery('Retorika');
        await new Promise(function (r) { setTimeout(r, 0); });
        assertEq('exact work remains first', ids()[0], 'open-work-W-1');
        for (const [modifiers, target] of [[{ ctrl: true }, 'new-tab'], [{ alt: true }, 'tile']]) {
            root.prksCommandPaletteSetQuery('Theodor Adorno');
            await new Promise(function (r) { setTimeout(r, 0); });
            navCalls.length = 0;
            root.prksCommandPaletteHandleKey(keyEvent('Enter', modifiers));
            assertEq(target + ' opens the exact person', navCalls[0] && navCalls[0].hash, '#/people/P-1');
            assertEq(target + ' preserves the requested destination', navCalls[0] && navCalls[0].target, target);
            root.prksOpenCommandPalette();
        }
        root.prksCloseCommandPalette();
        const persons = root.fetchPersons;
        root.fetchPersons = function () {
            return Promise.resolve(['Adams', 'Baker', 'Clark', 'Davis'].map(function (last, i) {
                return { id: 'P-J' + i, first_name: 'Jordan', last_name: last };
            }).concat([{ id: 'P-JO', first_name: 'Jordan', last_name: '' }]));
        };
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('Jordan');
        await new Promise(function (r) { setTimeout(r, 0); });
        assertEq('an exact person after the person limit leads', ids()[0], 'open-person-P-JO');
        root.prksCloseCommandPalette();
        root.fetchPersons = function () {
            return Promise.resolve(['Adams', 'Baker', 'Clark', 'Davis'].map(function (last, i) {
                return { id: 'P-D' + i, first_name: 'Đorđe', last_name: last };
            }).concat([{ id: 'P-DJ', first_name: 'Đorđe', last_name: '' }]));
        };
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('Djordje');
        await new Promise(function (r) { setTimeout(r, 0); });
        assertEq('an exact person in another spelling leads past the limit', ids()[0], 'open-person-P-DJ');
        root.prksCloseCommandPalette();
        root.fetchPersons = function () {
            return Promise.resolve([{ id: 'P-SS', first_name: 'Straße', last_name: '' }]);
        };
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('STRASSE');
        await new Promise(function (r) { setTimeout(r, 0); });
        assertEq('a name matches a query that folds to it', ids()[0], 'open-person-P-SS');
        root.prksCloseCommandPalette();
        root.fetchPersons = function () {
            return Promise.resolve([1, 2, 3, 4].map(function (n) {
                return { id: 'P-S' + n, first_name: 'Skola', last_name: '' };
            }).concat([{ id: 'P-SH', first_name: 'Škola', last_name: '' }]));
        };
        for (const [query, first] of [['škola', 'open-person-P-SH'], ['skola', 'open-person-P-S1']]) {
            root.prksOpenCommandPalette();
            root.prksCommandPaletteSetQuery(query);
            await new Promise(function (r) { setTimeout(r, 0); });
            assertEq('the name spelled as in "' + query + '" leads', ids()[0], first);
            root.prksCloseCommandPalette();
        }
        root.fetchPersons = persons;
        delete root.fetchConcepts;
        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('adorno');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        navCalls.length = 0;
        const person = root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'person'; })[0];
        assert('person row', !!person);
        const rows = root.prksCommandPaletteGetResults();
        let i = 0;
        while (rows[root.prksCommandPaletteGetActiveIndex()] !== person && i < 20) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('person hash', navCalls[0] && navCalls[0].hash, '#/people/P-1');

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('frankfurt');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        navCalls.length = 0;
        const g = root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'group'; })[0];
        assert('group row', !!g);
        const rows = root.prksCommandPaletteGetResults();
        let i = 0;
        while (rows[root.prksCommandPaletteGetActiveIndex()] !== g && i < 20) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('group hash', navCalls[0] && navCalls[0].hash, '#/people/groups/G-1');

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('lectures');
        return new Promise(function (r) { setTimeout(r, 0); });
    })
    .then(function () {
        navCalls.length = 0;
        const p = root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'playlist'; })[0];
        assert('playlist row', !!p);
        const rows = root.prksCommandPaletteGetResults();
        let i = 0;
        while (rows[root.prksCommandPaletteGetActiveIndex()] !== p && i < 20) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('playlist hash', navCalls[0] && navCalls[0].hash, '#/playlists/PL-1');

        root.prksOpenCommandPalette({ scope: 'create' });
        assertEq('create scope', root.prksCommandPaletteScope(), 'create');
        const createIds = ids();
        assert('create only create cmds', createIds.every(function (id) { return id.indexOf('new-') === 0; }));
        assert('create no search', createIds.indexOf('search-all') < 0);
        modalCalls.length = 0;
        const personCmd = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'new-person'; })[0];
        const crows = root.prksCommandPaletteGetResults();
        i = 0;
        while (crows[root.prksCommandPaletteGetActiveIndex()] !== personCmd && i < 10) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assert('create closes palette', !root.prksCommandPaletteIsOpen());
        assertEq('new person modal', modalCalls[0], 'person-modal');

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('settings');
        modalCalls.length = 0;
        const settings = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'settings'; })[0];
        i = 0;
        const srows = root.prksCommandPaletteGetResults();
        while (srows[root.prksCommandPaletteGetActiveIndex()] !== settings && i < 20) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('settings modal', modalCalls[0], 'settings-modal');

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('link person');
        modalCalls.length = 0;
        const link = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'link-person'; })[0];
        i = 0;
        const lrows = root.prksCommandPaletteGetResults();
        while (lrows[root.prksCommandPaletteGetActiveIndex()] !== link && i < 20) {
            root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
            i += 1;
        }
        root.prksCommandPaletteExecuteActive();
        assertEq('link person modal', modalCalls[0], 'role-modal');
        ['work-modal', 'person-modal', 'settings-modal', 'role-modal'].forEach(function (id) {
            const el = document.getElementById(id);
            if (el) el.classList.add('hidden');
        });

        newMore.click();
        assertEq('New… does not open palette', root.prksCommandPaletteIsOpen(), false);
        root.prksOpenCommandPalette({ scope: 'create' });
        assertEq('create scope via API', root.prksCommandPaletteScope(), 'create');
        root.prksCloseCommandPalette();

        location.hash = '#/recent';
        root.prksOpenCommandPalette();
        const select = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'select-files'; })[0];
        assert('select files on recent', !!select);
        root.prksCloseCommandPalette();

        location.hash = '#/folders';
        root.prksOpenCommandPalette();
        const selectFolders = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'select-files'; })[0];
        assert('no select on folders index', !selectFolders);
        root.prksCloseCommandPalette();

        location.hash = '#/search?q=culture';
        root.prksOpenCommandPalette();
        const saveView = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'save-search-view'; })[0];
        assert('save current search as view', !!saveView);
        root.prksCloseCommandPalette();

        location.hash = '#/search?tag=ethics&q=duty';
        assert('a search no view can hold has no Save', !root.prksSearchQueryCodec.definitionFromRoute(
            root.prksParseRoute(location.hash)).ok);
        root.prksOpenCommandPalette();
        assert('such a search offers no Save', ids().indexOf('save-search-view') < 0);
        root.prksCloseCommandPalette();

        location.hash = '#/works/W-main';
        const focusedContext = root.prksGetFocusedTabContext;
        const pane = {
            generation: 3, lastResolvedRoute: { name: 'work', params: { workId: 'W-1' } },
            getEntity: function () { return { id: 'W-1', status: 'Planned' }; },
            isCurrent: function (generation) { return generation === pane.generation; },
        };
        root.prksGetFocusedTabContext = function () { return pane; };
        root.prksOpenCommandPalette();
        assert('an empty palette offers no status', ids().every(function (id) { return id.indexOf('set-status-') < 0; }));
        root.prksCommandPaletteSetQuery('set status');
        assertEq('an open file offers every status', ids().filter(function (id) { return id.indexOf('set-status-') === 0; }).length, 5);
        root.prksLibraryReadOnly = function () { return true; };
        root.prksCommandPaletteSetQuery('set status');
        assert('a Reader is offered no status', ids().every(function (id) { return id.indexOf('set-status-') < 0; }));
        delete root.prksLibraryReadOnly;
        const statusCalls = [];
        let place = null;
        root.prksSetWorkStatus = function (workId, status, where) { statusCalls.push([workId, status]); place = where; return Promise.resolve(true); };
        root.prksCommandPaletteSetQuery('set status: paused');
        root.prksCommandPaletteActivateFromPointer(ids().indexOf('set-status-paused'), {});
        assertEq('a status command sets the status of the file in the focused pane', JSON.stringify(statusCalls), '[["W-1","Paused"]]');
        assert('the command is live while the pane shows the file', place.live());
        assertEq('the command knows the status that the pane shows', place.shown()[0], 'Planned');
        pane.generation = 4;
        assert('the command ends when the pane shows something else', !place.live());
        root.prksCloseCommandPalette();
        root.prksGetFocusedTabContext = focusedContext;

        [['concept', '#/concepts/C-1'], ['position', '#/positions/P-1'], ['argument', '#/arguments/A-1']].forEach(function (row) {
            location.hash = row[1];
            root.prksOpenCommandPalette();
            const inGraph = root.prksCommandPaletteGetResults().filter(function (r) { return r.id === 'view-record-in-graph'; })[0];
            assertEq(row[0] + ' opens in the graph on itself', inGraph && inGraph.hash,
                '#/graph?focus=' + row[0] + '%3A' + row[1].split('/').pop());
            root.prksCloseCommandPalette();
        });

        root.prksOpenCommandPalette();
        root.prksCommandPaletteSetQuery('culture');
        return new Promise(function (r) { setTimeout(r, 0); })
            .then(function () {
                const svRows = root.prksCommandPaletteGetResults().filter(function (r) {
                    return r.entity === 'saved-view';
                });
                assert('saved view by name', svRows.some(function (r) { return r.entityId === 'SV-1'; }));
                // A Saved View write elsewhere re-reads the open palette's list.
                const records = root.prksSavedViewRecords;
                assertEq('open palette watches Saved View writes', records.listeners.size, 1);
                const previousList = records.list;
                records.list = function () { return Promise.resolve([]); };
                records.wrote();
                return new Promise(function (r) { setTimeout(r, 0); }).then(function () {
                    const after = root.prksCommandPaletteGetResults().filter(function (r) {
                        return r.entity === 'saved-view';
                    });
                    assertEq('deleted saved view leaves the open palette', after.length, 0);
                    records.list = previousList;
                    root.prksCloseCommandPalette();
                    assertEq('closed palette stops watching Saved View writes', records.listeners.size, 0);
                });
            })
            .then(function () {
                // Writes during a held palette read queue one read after it
                // settles, so the old answer is replaced without reopening.
                const records = root.prksSavedViewRecords;
                const previousList = records.list;
                const row = function (name) {
                    return { id: 'SV-1', name: name, search: { mode: 'all', q: '', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' } };
                };
                let calls = 0;
                let releaseHeld = function () {};
                records.list = function () {
                    calls += 1;
                    if (calls === 1) {
                        return new Promise(function (resolve) {
                            releaseHeld = function () { resolve([row('Culture Old')]); };
                        });
                    }
                    return Promise.resolve([row('Culture Renamed')]);
                };
                root.prksOpenCommandPalette();
                root.prksCommandPaletteSetQuery('culture');
                return new Promise(function (r) { setTimeout(r, 0); })
                    .then(function () {
                        assertEq('palette started one Saved Views read', calls, 1);
                        records.wrote();
                        records.wrote();
                        assertEq('writes during a read wait for it', calls, 1);
                        releaseHeld();
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        assertEq('one queued read after the held read', calls, 2);
                        const names = root.prksCommandPaletteGetResults()
                            .filter(function (r) { return r.entity === 'saved-view'; })
                            .map(function (r) { return r.label || r.title || r.name; });
                        assert('open palette shows the post-write row', names.join('|').indexOf('Culture Renamed') !== -1);
                        assert('open palette drops the pre-write row', names.join('|').indexOf('Culture Old') === -1);
                        // A queued read never outlives its palette session.
                        calls = 0;
                        records.list = function () {
                            calls += 1;
                            return new Promise(function (resolve) {
                                releaseHeld = function () { resolve([row('Culture Old')]); };
                            });
                        };
                        root.prksCloseCommandPalette();
                        root.prksOpenCommandPalette();
                        root.prksCommandPaletteSetQuery('culture');
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        records.wrote();
                        root.prksCloseCommandPalette();
                        releaseHeld();
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        assertEq('closing drops the queued read', calls, 1);
                        records.list = previousList;
                    });
            })
            .then(function () {
                const records = root.prksProjectRecords;
                records.list = function () {
                    return Promise.resolve([{ id: 'RP-1', title: 'Late style', purpose: 'PRIVATE_PURPOSE_K3' }]);
                };
                root.prksOpenCommandPalette();
                root.prksCommandPaletteSetQuery('late sty');
                const projects = function () {
                    return root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'project'; });
                };
                return new Promise(function (r) { setTimeout(r, 0); })
                    .then(function () {
                        assertEq('Research Project by title', projects().map(function (r) { return r.hash; }).join(),
                            '#/projects/RP-1');
                        assertEq('open palette watches Research Projects', records.listeners.size, 1);
                        records.list = function () {
                            return Promise.resolve([{ id: 'RP-1', title: 'Late style, renamed' }]);
                        };
                        records.changed();
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        assertEq('a rename reaches the open palette', projects().map(function (r) { return r.label; }).join(),
                            'Late style, renamed');
                        root.prksCommandPaletteSetQuery('PRIVATE_PURPOSE_K3');
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        assertEq('Research Project not matched by purpose', projects().length, 0);
                        records.list = function () { return Promise.resolve([]); };
                        root.prksCloseCommandPalette();
                        assertEq('closed palette stops watching Research Projects', records.listeners.size, 0);
                    });
            })
            .then(function () {
                const records = root.prksProjectRecords;
                records.list = function () {
                    return Promise.reject(Object.assign(new Error('unavailable'), {
                        known: [{ id: 'RP-NEW-1', title: 'Made offline' }],
                    }));
                };
                root.prksOpenCommandPalette();
                root.prksCommandPaletteSetQuery('made off');
                return new Promise(function (r) { setTimeout(r, 0); })
                    .then(function () {
                        const found = root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'project'; });
                        assertEq('an unavailable Project list still finds a Project made here',
                            found.map(function (r) { return r.hash; }).join(), '#/projects/RP-NEW-1');
                        assertEq('an unavailable Project list is not an empty one',
                            root.prksCommandPaletteView().status, root.prksI18n.t('palette.status.fetchFailed'));
                        records.list = function () { return Promise.resolve([{ id: 'RP-2', title: 'Made offline too' }]); };
                        records.changed();
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        const found = root.prksCommandPaletteGetResults().filter(function (r) { return r.entity === 'project'; });
                        assertEq('a Project list read again while the palette is open shows its rows',
                            found.map(function (r) { return r.hash; }).join(), '#/projects/RP-2');
                        assert('a Project list that reads again reports no failure',
                            root.prksCommandPaletteView().status !== root.prksI18n.t('palette.status.fetchFailed'));
                        records.list = function () { return Promise.resolve([]); };
                        root.prksCloseCommandPalette();
                    });
            })
            .then(function () {
                root.prksOpenCommandPalette();
                root.prksCommandPaletteSetQuery('PRIVATE_SAVED_QUERY_X9Q7');
                return new Promise(function (r) { setTimeout(r, 0); });
            })
            .then(function () {
                const leak = root.prksCommandPaletteGetResults().filter(function (r) {
                    return r.entity === 'saved-view';
                });
                assert('saved view not matched by definition', leak.length === 0);
                root.prksCloseCommandPalette();

                const tileCalls = [];
                root.prksWorkspaceSnapshot = function () {
                    return {
                        mode: 'stacked',
                        mainTabId: 'tab-1',
                        focusedTabId: 'tab-1',
                        secondaryTree: null,
                        tabs: [
                            { id: 'tab-1', title: 'Work A', route: '#/works/WA', icon: 'file-text' },
                            { id: 'tab-2', title: 'Work B', route: '#/works/WB', icon: 'file-text' },
                            { id: 'tab-3', title: 'Folders', route: '#/folders', icon: 'folder' },
                        ],
                    };
                };
                root.prksWorkspaceVisualTiled = function () { return false; };
                root.prksWorkspaceTileTab = function (id) {
                    tileCalls.push(id);
                    return Promise.resolve(true);
                };
                root.prksWorkspaceFindTabByRoute = function (hash, opts) {
                    const snap = root.prksWorkspaceSnapshot();
                    for (let i = 0; i < snap.tabs.length; i++) {
                        const t = snap.tabs[i];
                        if (opts && opts.excludeMain && t.id === snap.mainTabId) continue;
                        if (t.route === hash) return t;
                    }
                    return null;
                };
                root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                assertEq('split palette title', root.prksCommandPaletteView().title, 'Open in split view');
                const splitRows = root.prksCommandPaletteGetResults();
                assert('open tabs heading first', splitRows[0] && splitRows[0].section === 'open-tabs');
                assert('open tab is B', splitRows.some(function (r) { return r.workspaceTabId === 'tab-2'; }));
                assert('open tabs skip main', !splitRows.some(function (r) { return r.workspaceTabId === 'tab-1'; }));
                assert('open tabs skip folders tab', !splitRows.some(function (r) { return r.workspaceTabId === 'tab-3'; }));
                assert('split palette no folders goto', !splitRows.some(function (r) { return r.id === 'navigate-folders'; }));
                assert('split palette no people list', !splitRows.some(function (r) { return r.id === 'navigate-people'; }));
                assert('split palette no search-all', !splitRows.some(function (r) { return r.id === 'search-all'; }));
                navCalls.length = 0;
                tileCalls.length = 0;
                const idxB = splitRows.findIndex(function (r) { return r.workspaceTabId === 'tab-2'; });
                for (let i = 0; i < idxB; i++) root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));
                assert('split open-tab uses tileTab', tileCalls[0] === 'tab-2');
                assert('split open-tab no navigate', navCalls.length === 0);

                /* Split Down/Right lifecycle bug regression: the pane menu's explicit
                 * splitPlacement must be snapshotted by executeRow() BEFORE closePalette()
                 * clears state.splitPlacement, and executeTileSelection must receive that
                 * snapshot rather than re-reading (now-null) transient state. See AGENTS.md's
                 * command-palette operation-state invariant. */
                root.prksCloseCommandPalette();
                const splitLeafCalls = [];
                root.prksWorkspaceSplitLeaf = function (targetTabId, axis, opts) {
                    splitLeafCalls.push({ targetTabId: targetTabId, axis: axis, opts: opts });
                    return Promise.resolve(true);
                };
                root.prksOpenCommandPalette({
                    navigationTarget: 'tile',
                    splitPlacement: { targetLeafTabId: 'tab-9', axis: 'top-bottom', placement: 'second' },
                });
                const capturedBeforeClose = root.prksCommandPaletteSplitPlacement();
                assert('splitPlacement present while palette open', !!capturedBeforeClose);
                assertEq('captured target leaf', capturedBeforeClose.targetLeafTabId, 'tab-9');
                assertEq('captured axis', capturedBeforeClose.axis, 'top-bottom');
                assertEq('captured placement', capturedBeforeClose.placement, 'second');

                const splitRowsForDown = root.prksCommandPaletteGetResults();
                const idxSplitB = splitRowsForDown.findIndex(function (r) { return r.workspaceTabId === 'tab-2'; });
                for (let i = 0; i < idxSplitB; i++) root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));

                assertEq('splitPlacement cleared once palette closes', root.prksCommandPaletteSplitPlacement(), null);
                assertEq('one split-leaf call', splitLeafCalls.length, 1);
                assertEq('split-leaf received the captured target', splitLeafCalls[0].targetTabId, 'tab-9');
                assertEq('split-leaf received the captured axis', splitLeafCalls[0].axis, 'top-bottom');
                assertEq('split-leaf received the captured placement', splitLeafCalls[0].opts.placement, 'second');
                assertEq('split-leaf reused the selected open tab', splitLeafCalls[0].opts.tabId, 'tab-2');

                /* Ordinary Tile (no explicit splitPlacement) must be unaffected: it still goes
                 * through prksWorkspaceTileTab, not prksWorkspaceSplitLeaf. */
                tileCalls.length = 0;
                splitLeafCalls.length = 0;
                root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                assertEq('ordinary tile has no splitPlacement', root.prksCommandPaletteSplitPlacement(), null);
                const ordinaryRows = root.prksCommandPaletteGetResults();
                const idxOrdinaryB = ordinaryRows.findIndex(function (r) { return r.workspaceTabId === 'tab-2'; });
                for (let i = 0; i < idxOrdinaryB; i++) root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));
                assertEq('ordinary tile still uses tileTab', tileCalls[0], 'tab-2');
                assertEq('ordinary tile does not call split-leaf', splitLeafCalls.length, 0);

                /* #136: split-mode empty / no-match guidance (eligibility unchanged). */
                root.prksCloseCommandPalette();
                root.prksWorkspaceSnapshot = function () {
                    return {
                        mode: 'stacked',
                        mainTabId: 'tab-1',
                        focusedTabId: 'tab-1',
                        secondaryTree: null,
                        tabs: [{ id: 'tab-1', title: 'Work A', route: '#/works/WA', icon: 'file-text' }],
                    };
                };
                root.fetchSearch = function () { return Promise.resolve([]); };
                root.fetchFolders = function () { return Promise.resolve([]); };
                root.fetchPersons = function () { return Promise.resolve([]); };
                root.fetchPersonGroups = function () { return Promise.resolve([]); };
                root.fetchPlaylists = function () { return Promise.resolve([]); };
                root.prksSavedViewRecords.list = function () { return Promise.resolve([]); };
                root.fetchConcepts = function () { return Promise.resolve([]); };
                root.fetchPositions = function () { return Promise.resolve([]); };
                root.fetchArguments = function () { return Promise.resolve([]); };
                root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                function guidanceText() {
                    const view = root.prksCommandPaletteView();
                    return String((view && view.status) || '');
                }
                function paintedRows() {
                    const view = root.prksCommandPaletteView();
                    return view && view.rows ? view.rows.length : -1;
                }
                assert('split initial status present', !!guidanceText());
                assertEq('split status is the published view', typeof root.prksCommandPaletteView().status, 'string');
                assert(
                    'split initial empty mentions detail pages',
                    /detail page that supports split/i.test(guidanceText())
                );
                assert(
                    'split initial empty lists examples',
                    /Work, Person, Playlist, Concept, Position, Argument, or Folder/.test(guidanceText())
                );
                assertEq(
                    'split initial empty helper',
                    root.prksPaletteSplitEmptyMessage(),
                    'Search for a detail page that supports split — Work, Person, Playlist, Concept, Position, Argument, or Folder.'
                );
                assertEq('listbox empty while guiding', paintedRows(), 0);
                assertEq('split initial empty not a result row', root.prksCommandPaletteGetResults().length, 0);
                root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
                assertEq('guidance not selectable via ArrowDown', root.prksCommandPaletteGetActiveIndex(), 0);
                assertEq('still no selectable results', root.prksCommandPaletteGetResults().length, 0);

                function assertBlockedNav(query, labelNeedle) {
                    root.prksCommandPaletteSetQuery(query);
                    return new Promise(function (r) { setTimeout(r, 0); }).then(function () {
                        const text = guidanceText();
                        assert('blocked status for ' + query, !!text);
                        assert(
                            'blocked names destination for ' + query,
                            text.indexOf(labelNeedle) !== -1
                        );
                        assert(
                            'blocked says cannot open for ' + query,
                            /can.t open in split view/i.test(text)
                        );
                        assert(
                            'blocked does not look generic-broken for ' + query,
                            text.indexOf('Search for a page that can open in split view.') === -1
                        );
                        assertEq('no tile results for ' + query, root.prksCommandPaletteGetResults().length, 0);
                        assertEq('listbox has no options for ' + query, paintedRows(), 0);
                        const match = root.prksPaletteFindNonTileableMatch(query);
                        assert('helper finds non-tileable for ' + query, !!(match && match.label === labelNeedle));
                    });
                }
                return assertBlockedNav('Folders', 'Folders')
                    .then(function () { return assertBlockedNav('Recent', 'Recent'); })
                    .then(function () { return assertBlockedNav('Progress', 'Progress'); })
                    .then(function () {
                        root.prksCommandPaletteSetQuery('zzzz-no-such-page-9qx');
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        assert(
                            'nonsense no-results copy',
                            /No matching pages that can open in split view/.test(guidanceText())
                        );
                        assert(
                            'nonsense does not claim a named destination',
                            guidanceText().indexOf("can’t open in split view") === -1
                        );
                        assertEq('nonsense helper finds nothing', root.prksPaletteFindNonTileableMatch('zzzz-no-such-page-9qx'), null);

                        function assertWeakGenericNoResults(query, label) {
                            root.prksCommandPaletteSetQuery(query);
                            return new Promise(function (r) { setTimeout(r, 0); }).then(function () {
                                assertEq(label + ' helper finds nothing', root.prksPaletteFindNonTileableMatch(query), null);
                                assert(
                                    label + ' uses generic no-results',
                                    /No matching pages that can open in split view/.test(guidanceText())
                                );
                                assert(
                                    label + ' does not name a blocked destination',
                                    guidanceText().indexOf("can’t open in split view") === -1
                                );
                                assertEq(label + ' listbox empty', paintedRows(), 0);
                                assertEq(label + ' no selectable rows', root.prksCommandPaletteGetResults().length, 0);
                            });
                        }
                        return assertWeakGenericNoResults('s', 'short substring')
                            .then(function () {
                                return assertWeakGenericNoResults('the', 'keyword-only');
                            });
                    })
                    .then(function () {
                        root.prksCloseCommandPalette();
                        const shown = root.prksWorkspaceSnapshot();
                        shown.tabs[0].route = '#/folders/F-OPEN';
                        root.prksWorkspaceSnapshot = function () { return shown; };
                        root.fetchFolders = function () { return Promise.resolve([{ id: 'F-OPEN', title: 'Reading room' }]); };
                        root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                        root.prksCommandPaletteSetQuery('Reading room');
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        assertEq('a folder on screen is not offered again', paintedRows(), 0);
                        assert('a folder on screen is not called unable to split',
                            /No matching pages that can open in split view/.test(guidanceText()));

                        let answer;
                        root.fetchSearch = function () { return new Promise(function (r) { answer = r; }); };
                        root.prksCommandPaletteSetQuery('Folders');
                        assert('a running search shows before the split hint', /Searching library/.test(guidanceText()));
                        answer([]);
                        return new Promise(function (r) { setTimeout(r, 0); });
                    })
                    .then(function () {
                        root.prksCloseCommandPalette();
                        function stubList(fnName, rows) {
                            root[fnName] = function () {
                                return Promise.resolve(rows);
                            };
                        }
                        stubList('fetchSearch', [
                            { id: 'W-SPLIT', title: 'SplitCapable Work Title', author_text: 'Author', year: '2020' },
                        ]);
                        stubList('fetchPersons', [{ id: 'P-SPLIT', first_name: 'Split', last_name: 'Person' }]);
                        stubList('fetchPlaylists', [{ id: 'PL-SPLIT', title: 'Split Playlist' }]);
                        stubList('fetchConcepts', [{ id: 'C-SPLIT', name: 'Split Concept', aliases: [] }]);
                        stubList('fetchPositions', [{ id: 'POS-SPLIT', name: 'Split Position' }]);
                        stubList('fetchArguments', [{ id: 'A-SPLIT', name: 'Split Argument', kind: 'argument' }]);
                        root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                        root.prksCommandPaletteSetQuery('SplitCapable');
                        return new Promise(function (r) { setTimeout(r, 0); });
                    });
            })
            .then(function () {
                const workRows = root.prksCommandPaletteGetResults().filter(function (r) {
                    return r.entity === 'work' && r.entityId === 'W-SPLIT';
                });
                assert('tile-capable work appears', workRows.length >= 1);
                assertEq(
                    'no status guidance while work matches',
                    root.prksCommandPaletteView().status,
                    ''
                );

                navCalls.length = 0;
                const workIdx = root.prksCommandPaletteGetResults().findIndex(function (r) {
                    return r.entity === 'work' && r.entityId === 'W-SPLIT';
                });
                stateActiveTo(workIdx);
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));
                assertEq('work open used tile navigate', navCalls[0] && navCalls[0].hash, '#/works/W-SPLIT');

                root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                root.prksCommandPaletteSetQuery('SplitCapable');
                return new Promise(function (r) { setTimeout(r, 0); });
            })
            .then(function () {
                /* Something else opens the same Work in a tab while its row is on screen. */
                const shown = root.prksWorkspaceSnapshot();
                shown.tabs.push({ id: 'tab-late', title: 'SplitCapable Work Title', route: '#/works/W-SPLIT', icon: 'file-text' });
                root.prksWorkspaceSnapshot = function () { return shown; };
                navCalls.length = 0;
                const tiled = [];
                root.prksWorkspaceTileTab = function (id) {
                    tiled.push(id);
                    return Promise.resolve(true);
                };
                stateActiveTo(root.prksCommandPaletteGetResults().findIndex(function (r) { return r.entityId === 'W-SPLIT'; }));
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));
                assertEq('a Work that is open in a tab gets no second tab', tiled.join(), 'tab-late');
                assertEq('its tab moves instead of a navigation', navCalls.length, 0);

                root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                const tileEntityChecks = [
                    ['person', 'P-SPLIT', 'Split Person'],
                    ['playlist', 'PL-SPLIT', 'Split Playlist'],
                    ['concept', 'C-SPLIT', 'Split Concept'],
                ];
                function runTileEntityCheck(i) {
                    if (i >= tileEntityChecks.length) return Promise.resolve();
                    const spec = tileEntityChecks[i];
                    root.prksCommandPaletteSetQuery(spec[2]);
                    return new Promise(function (r) { setTimeout(r, 0); }).then(function () {
                        assert(
                            'tile-capable ' + spec[0] + ' appears',
                            root.prksCommandPaletteGetResults().some(function (row) {
                                return row.entity === spec[0] && row.entityId === spec[1];
                            })
                        );
                        return runTileEntityCheck(i + 1);
                    });
                }
                return runTileEntityCheck(0);
            })
            .then(function () {
                /* Normal Ctrl+K palette still surfaces sidebar destinations. */
                root.prksCloseCommandPalette();
                root.prksOpenCommandPalette();
                [['Folders', 'navigate-folders'], ['Recent', 'navigate-recent']].forEach(function (pair) {
                    root.prksCommandPaletteSetQuery(pair[0]);
                    assert(
                        'normal palette lists ' + pair[0],
                        root.prksCommandPaletteGetResults().some(function (r) {
                            return r.id === pair[1];
                        })
                    );
                });

                /* A typed DOI or ISBN: its rows stand first, and running one keeps the palette open. */
                const runs = [];
                const queries = [];
                let changed = null;
                let action = 'look-up';
                root.prksIdentifierRows = {
                    setQuery: function (text) { queries.push(text); },
                    rows: function () {
                        return [{ id: 'identifier-' + action, kind: 'identifier', actionId: action, label: 'Row', subtitle: '', note: 'Note',
                            action: 'Add', icon: 'search', section: 'identifier', heading: 'By DOI' }];
                    },
                    status: function () { return 'said ' + action; },
                    run: function (id, close) { runs.push(id); if (id === 'add') close(); return Promise.resolve(); },
                    subscribe: function (fn) { changed = fn; },
                };
                root.prksCloseCommandPalette();
                root.prksOpenCommandPalette();
                root.prksCommandPaletteSetQuery('10.1000/tide');
                const shown = root.prksCommandPaletteView();
                assert('identifier row stands first', shown.rows[0].heading === 'By DOI' && shown.rows[0].note === 'Note' &&
                    shown.rows[0].action === 'Add' && shown.rows.length > 1);
                assert('identifier status is announced', shown.status === 'said look-up');
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));
                assert('identifier row keeps the palette open', runs.join() === 'look-up' && root.prksCommandPaletteIsOpen());
                action = 'add';
                changed();
                assert('a changed identifier row is painted', root.prksCommandPaletteView().rows[0].id === 'identifier-add');
                root.prksCommandPaletteHandleKey(keyEvent('Enter'));
                assert('identifier row can close the palette', !root.prksCommandPaletteIsOpen() && queries.pop() === '');
                root.prksOpenCommandPalette({ navigationTarget: 'tile' });
                root.prksCommandPaletteSetQuery('10.1000/tide');
                assert('no identifier row when opening beside', !root.prksCommandPaletteView().rows.some(function (r) { return r.section === 'identifier'; }));
                delete root.prksIdentifierRows;

                console.log(passed + ' passed, ' + failed + ' failed');
                if (failed) process.exit(1);
            });
    })
    .catch(function (err) {
        console.error(err);
        process.exit(1);
    });

function stateActiveTo(idx) {
    const cur = root.prksCommandPaletteGetActiveIndex();
    if (idx < 0) return;
    if (idx >= cur) {
        for (let i = cur; i < idx; i++) root.prksCommandPaletteHandleKey(keyEvent('ArrowDown'));
    } else {
        for (let i = cur; i > idx; i--) root.prksCommandPaletteHandleKey(keyEvent('ArrowUp'));
    }
}
