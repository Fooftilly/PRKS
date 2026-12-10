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
const MANAGED_WRITE_IMPORT = /import \{[^}]*\} from '\/js\/pdf-managed-write\.js';\n/;

function withSitePathsOnDisk(source) {
    return source.replace(/from '\/js\/([\w./-]+)'/g, (_m, rel) => `from '${pathToFileURL(path.join(jsDir, rel)).href}'`);
}

/** The exports of frontend/js/pdf-managed-write.js. */
function loadManagedWrite() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prks-managed-write-'));
    const file = path.join(dir, 'pdf-managed-write.mjs');
    fs.writeFileSync(file, withSitePathsOnDisk(fs.readFileSync(path.join(jsDir, 'pdf-managed-write.js'), 'utf8')));
    return require(file);
}

/**
 * works-pdf.js as a classic script: its import of pdf-managed-write.js reads
 * the names from `globalThis.__prksManagedWrite`, which the caller sets.
 */
function worksPdfScriptSource() {
    let source = fs.readFileSync(path.join(jsDir, 'components', 'works-pdf.js'), 'utf8');
    const block = source.match(MANAGED_WRITE_IMPORT);
    if (!block) throw new Error('works-pdf.js no longer imports pdf-managed-write.js');
    const names = block[0].slice(block[0].indexOf('{') + 1, block[0].indexOf('}')).split(',').map((n) => n.trim()).filter(Boolean);
    source = source.replace(block[0], `const { ${names.join(', ')} } = globalThis.__prksManagedWrite;\n`);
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

module.exports = { exportHarness, loadManagedWrite, worksPdfScriptSource };
