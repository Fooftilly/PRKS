'use strict';

/* Settings -> Diagnostics renders once per refresh: overlapping renders must not list a change twice. */

const path = require('path');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : ' got=' + JSON.stringify(actual) + ' want=' + JSON.stringify(expected)));
}

function node(tag) {
    const el = {
        tagName: String(tag).toUpperCase(), children: [], parentElement: null, dataset: {}, textContent: '',
        append() { for (const child of arguments) el.appendChild(child); },
        appendChild(child) {
            if (child && typeof child === 'object') child.parentElement = el;
            el.children.push(child);
            return child;
        },
        replaceChildren() { el.children = []; },
        after(other) {
            const parent = el.parentElement;
            other.parentElement = parent;
            parent.children.splice(parent.children.indexOf(el) + 1, 0, other);
        },
        querySelector(selector) {
            if (selector !== '[data-sync-diagnostics]') throw new Error('unexpected selector ' + selector);
            return el.children.find((child) => child && child.dataset && 'syncDiagnostics' in child.dataset) || null;
        },
        remove() {},
    };
    return el;
}

global.window = global;
global.document = {
    createElement: node,
    createTextNode: (text) => String(text),
    querySelectorAll: () => [],
};
global.prksI18n = { t: (key) => key };

const reads = [];
let restoredReads = null;
global.prksSync = {
    store: {
        listOperations: () => new Promise((resolve) => reads.push(resolve)),
        listRestored: () => (restoredReads ? new Promise((resolve) => restoredReads.push(resolve)) : Promise.resolve([])),
    },
};

require(path.join(__dirname, '../../frontend/js/sync-diagnostics.js'));

const op = {
    op_id: 'op-1', operation: 'SET_WORK_PRIVATE_NOTE', entity_type: 'work', entity_id: 'W-1', status: 'conflict',
    payload: { text: 'kept words' }, server_result: { code: 'WORK_MERGED', target_work_id: 'W-2' },
};

async function main() {
    const panel = node('div');
    const host = node('div');
    panel.appendChild(host);
    const first = global.prksRenderSyncDiagnostics(host);
    const second = global.prksRenderSyncDiagnostics(host);
    reads[1]([op]);
    await second;
    reads[0]([op]);
    await first;
    const section = panel.querySelector('[data-sync-diagnostics]');
    const rows = section.children.filter((child) => child && child.dataset && child.dataset.prksRole === 'merged-change');
    check('an older render that ends last adds no second row', rows.length, 1);

    restoredReads = [];
    const restored = { op_id: 'op-r', operation: 'SET_WORK_PRIVATE_NOTE', entity_type: 'work', entity_id: 'W-3', payload: { text: 'old' } };
    const older = global.prksRenderSyncDiagnostics(host);
    reads[2]([]);
    await new Promise((resolve) => setImmediate(resolve));
    const newer = global.prksRenderSyncDiagnostics(host);
    reads[3]([]);
    await new Promise((resolve) => setImmediate(resolve));
    restoredReads[1]([restored]);
    await newer;
    restoredReads[0]([restored]);
    await older;
    const headings = section.children.filter((child) => child && child.dataset && child.dataset.prksRole === 'restored-changes-heading');
    check('an older render adds no second list of restored changes', headings.length, 1);
    console.log((failed ? 'FAILED ' : 'OK ') + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
