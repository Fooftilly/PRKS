'use strict';

/**
 * Loads the browser PDF modules in Node. They import each other by site path
 * ('/js/...'); a temporary copy imports the files on disk instead.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '../..');
const jsDir = path.join(rootDir, 'frontend', 'js');
const MODULE_GLOBALS = {
    'pdf-managed-write.js': '__prksManagedWrite',
    'pdf-annotation-edits.js': '__prksAnnotationEdits',
    'pdf-annotation-catch-up.js': '__prksAnnotationCatchUp',
    'pdf-viewer-replacement.js': '__prksViewerReplacement',
};

const moduleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prks-pdf-module-'));
const copies = new Map();

/** A copy of a frontend/js module, and of each module it imports, whose site paths name the copies. */
function copyModule(rel) {
    if (!copies.has(rel)) {
        const file = path.join(moduleDir, rel.replace(/\.js$/, '.mjs'));
        copies.set(rel, file);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, withSitePathsOnDisk(fs.readFileSync(path.join(jsDir, rel), 'utf8')), { flag: 'wx' });
    }
    return copies.get(rel);
}

function withSitePathsOnDisk(source) {
    return source.replace(/from '\/js\/([\w./-]+)'/g, (_m, rel) => `from '${pathToFileURL(copyModule(rel)).href}'`);
}

/** The exports of one module in frontend/js. */
function loadModule(name) {
    return require(copyModule(name));
}

/** The exports of frontend/js/pdf-managed-write.js. */
function loadManagedWrite() {
    return loadModule('pdf-managed-write.js');
}

/** The exports of frontend/js/pdf-annotation-edits.js. */
function loadAnnotationEdits() {
    return loadModule('pdf-annotation-edits.js');
}

/** The exports of frontend/js/pdf-annotation-catch-up.js. */
function loadCatchUp() {
    return loadModule('pdf-annotation-catch-up.js');
}

/** The exports of frontend/js/pdf-viewer-replacement.js. */
function loadViewerReplacement() {
    return loadModule('pdf-viewer-replacement.js');
}

/**
 * works-pdf.js as a classic script: each PDF module it imports reads its
 * names from a global (`globalThis.__prksManagedWrite`, which the caller
 * sets; the others are set here when absent).
 */
function worksPdfScriptSource() {
    let source = fs.readFileSync(path.join(jsDir, 'components', 'works-pdf.js'), 'utf8');
    for (const [name, global] of Object.entries(MODULE_GLOBALS)) {
        if (name !== 'pdf-managed-write.js' && !globalThis[global]) globalThis[global] = loadModule(name);
    }
    const replaced = new Set();
    source = source.replace(/import \{([^}]*)\} from '\/js\/([\w.-]+)';\n/g, (line, list, name) => {
        const global = MODULE_GLOBALS[name];
        if (!global) return line;
        replaced.add(name);
        const names = list.split(',').map((n) => n.trim()).filter(Boolean);
        return `const { ${names.join(', ')} } = globalThis.${global};\n`;
    });
    for (const name of Object.keys(MODULE_GLOBALS)) {
        if (!replaced.has(name)) throw new Error(`works-pdf.js no longer imports ${name}`);
    }
    return source;
}

/**
 * One export coordinator over a runtime that holds `revisions` (its export
 * claim included) and a viewer whose copy is `saveCopy`. Requests go to
 * `respond(url, init)`. `deps` replaces any coordinator dependency. Needs
 * pdf-annotation-state.js loaded on `global`.
 */
function exportHarness(options) {
    const opts = options || {};
    const managed = opts.managedWrite || loadManagedWrite();
    global.window = global;
    const requests = [];
    const calls = { catchUp: 0, restore: 0, retries: 0 };
    const viewer = {
        saveCopy: opts.saveCopy || (async () => new Uint8Array([37, 80, 68, 70]).buffer),
        setMutationEnabled() {},
    };
    const runtime = Object.assign(opts.runtime || {}, Object.assign({ viewer, mode: 'work', annotationMutationDurable: true, filePath: '' }, opts.runtime || {}));
    runtime.viewerDocument = { viewer: runtime.viewer, document: { asset_id: 'AS-1', source_sha256: 'a'.repeat(64) } };
    global.prksNotePdfAnnotationSnapshot(runtime, {});
    Object.assign(runtime.annotationRevisions, opts.revisions || {});
    global.prksWorkHasUnresolvedPdfAnnotationOps = opts.unresolved || (async () => false);
    global.prksRefreshPendingPdfAnnotations = async () => {};
    global.prksRequest = async (url, init) => {
        requests.push({ url, init });
        return opts.respond ? opts.respond(url, init) : { ok: false, status: 500, json: async () => ({}) };
    };
    const syncState = { pendingChanges: false, inFlight: false, lastError: '' };
    const coordinator = managed.createPdfExportCoordinator(Object.assign({
        runtime,
        workId: 'W-1',
        syncState,
        stillLive: () => true,
        liveViewer: () => runtime.viewer,
        renderSyncIndicator() {},
        catchUp: () => { calls.catchUp += 1; },
        restoreEffective: async () => { calls.restore += 1; return true; },
        holdsUnsavedAnnotation: () => false,
        isManaged: () => true,
        readPassageSource() {},
        rebindToStoredExport: async () => false,
        replaceViewer: async () => true,
        lockPendingRemount() {},
        scheduleRemount() {},
    }, opts.deps || {}));
    coordinator.attachWorker({ destroyed: false, paused: false, scheduleRetry: () => { calls.retries += 1; } });
    return { coordinator, runtime, viewer, syncState, requests, calls, managed };
}

module.exports = { exportHarness, loadAnnotationEdits, loadCatchUp, loadManagedWrite, loadViewerReplacement, worksPdfScriptSource };
