#!/usr/bin/env node
'use strict';

/** What one export pass of pdf-managed-write.js counts as saved, and what it keeps for later. */

const strict = require('assert/strict');
require('../../frontend/js/pdf-annotation-state.js');
const { exportHarness } = require('./pdf_module_loader.js');

let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

const CLAIMED = { claim: 2 };
global.prksResolvePdfAnnotationMutationCapability = async () => ({ mode: 'work', durable: true, reason: 'online_durable' });

async function aPassWithNothingToExportIsNoSave() {
    const { coordinator, syncState, requests } = exportHarness();
    await coordinator.requestFlush();
    assert.equal(requests.length, 0);
    assert.equal(syncState.lastSuccessAt, undefined);
    assert.equal(syncState.pendingChanges, false);
}

async function anExportWithoutBytesIsTriedAgain() {
    const detached = { saveCopy: null, setMutationEnabled() {} };
    for (const options of [{ saveCopy: async () => new ArrayBuffer(0) }, { runtime: { viewer: detached } }]) {
        const { coordinator, runtime, syncState, requests, calls } = exportHarness({ revisions: CLAIMED, ...options });
        await coordinator.requestFlush();
        assert.equal(requests.length, 0);
        assert.equal(syncState.lastSuccessAt, undefined);
        assert.equal(syncState.pendingChanges, true, 'a resume asks for it again');
        assert.equal(calls.retries, 1);
        assert.equal(global.prksPdfAnnotationExportClaim(runtime), 2, 'the claim stays');
    }
}

async function aPausedPageSendsNothingUntilItResumes() {
    const { coordinator, syncState, requests } = exportHarness({ revisions: CLAIMED });
    const worker = { destroyed: false, paused: true, scheduleRetry() {} };
    coordinator.attachWorker(worker);
    await coordinator.requestFlush();
    assert.equal(requests.length, 0);
    assert.equal(syncState.pendingChanges, true);
    worker.paused = false;
    await coordinator.requestFlush();
    assert.equal(requests.length, 1);
}

async function unsavedMarkupHoldsTheExport() {
    let unsaved = true;
    const { coordinator, requests } = exportHarness({ revisions: CLAIMED, deps: { holdsUnsavedAnnotation: () => unsaved } });
    await coordinator.requestFlush();
    coordinator.releaseHeldMaterialization();
    assert.equal(requests.length, 0);
    unsaved = false;
    coordinator.releaseHeldMaterialization();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
}

async function anExportKeepsAFailedLocalSave() {
    const { coordinator, syncState } = exportHarness({ revisions: CLAIMED });
    syncState.lastError = 'local_save_failed';
    await coordinator.requestFlush();
    assert.equal(syncState.lastError, 'local_save_failed');
}

(async function main() {
    await aPassWithNothingToExportIsNoSave();
    await anExportWithoutBytesIsTriedAgain();
    await aPausedPageSendsNothingUntilItResumes();
    await unsavedMarkupHoldsTheExport();
    await anExportKeepsAFailedLocalSave();
    console.log('All ' + checks + ' PDF export pass checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
