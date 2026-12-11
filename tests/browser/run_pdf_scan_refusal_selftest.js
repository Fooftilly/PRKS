#!/usr/bin/env node
'use strict';

/**
 * A PDF export the malware scan refuses (pdf-managed-write.js). The server
 * keeps the old file and the canonical annotations. The coordinator keeps its
 * claim, never counts the refused bytes as saved, and does not send the same
 * export again: a detection waits for a new claim or another file, and an
 * incomplete scan retries with a bounded backoff.
 */

const strict = require('assert/strict');
require('../../frontend/js/pdf-annotation-state.js');
const { exportHarness, loadManagedWrite } = require('./pdf_module_loader.js');

const managedWrite = loadManagedWrite();
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

function refusing(code, status) {
    const harness = exportHarness({
        revisions: { claim: 2, ack: 2, snapshot: 1, materialized: 1 },
        runtime: { filePath: 'works/W-1/a.pdf' },
        respond: () => ({ ok: false, status, json: async () => ({ error: code, code, message: 'refused' }) }),
        managedWrite,
    });
    // The live capability answer; the harness default reads no Work and ends durability.
    global.prksResolvePdfAnnotationMutationCapability = async () => ({ mode: 'work', durable: true });
    const delays = [];
    harness.coordinator.attachWorker({ destroyed: false, paused: false, scheduleRetry: (ms) => delays.push(ms) });
    return Object.assign(harness, { delays });
}

async function aDetectedExportIsNotSentAgain() {
    const { coordinator, requests, syncState, runtime, delays } = refusing('MALWARE_DETECTED', 422);
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 1);
    assert.equal(syncState.pdfScanRefused, 'MALWARE_DETECTED');
    assert.equal(syncState.lastError, '', 'the annotations are saved; nothing failed to save');
    assert.equal(syncState.pendingChanges, false, 'leaving the Work loses nothing');
    assert.equal(syncState.lastSuccessAt, undefined, 'the refused bytes never count as saved');
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 2, 'the claim stays');
    assert.equal(runtime.annotationRevisions.materialized, 1, 'the PDF stays behind the set');
    assert.deepEqual(delays, [], 'no automatic retry');

    await coordinator.requestFlush('retry');
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 1, 'the same export is not sent again');

    runtime.annotationRevisions.ack = 3;
    runtime.annotationRevisions.claim = 3;
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 2, 'a new claim exports once');
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 2);

    runtime.filePath = 'works/W-1/b.pdf';
    await coordinator.requestFlush('materialize');
    assert.equal(requests.length, 3, 'another file exports once');
}

async function anIncompleteScanBacksOffAndThenWaits() {
    const { coordinator, requests, syncState, runtime, delays } = refusing('MALWARE_SCAN_INCOMPLETE', 503);
    for (let i = 0; i < 6; i += 1) await coordinator.requestFlush('retry');
    assert.equal(requests.length, 4, 'one export and three retries');
    assert.deepEqual(delays, [30000, 120000, 600000], 'each retry waits longer');
    assert.equal(syncState.pdfScanRefused, 'MALWARE_SCAN_INCOMPLETE');
    assert.equal(syncState.lastError, '');
    assert.equal(global.prksPdfAnnotationExportClaim(runtime), 2);
    assert.equal(runtime.annotationRevisions.materialized, 1);
}

async function anotherFailureStillRetriesAsBefore() {
    const { coordinator, requests, syncState, delays } = refusing('SERVICE_UNAVAILABLE', 503);
    await coordinator.requestFlush('materialize');
    await coordinator.requestFlush('retry');
    assert.equal(requests.length, 2);
    assert.equal(syncState.pdfScanRefused, undefined);
    assert.equal(syncState.lastError, 'PDF save failed (503)');
    assert.deepEqual(delays, [undefined, undefined]);
}

(async function main() {
    await aDetectedExportIsNotSentAgain();
    await anIncompleteScanBacksOffAndThenWaits();
    await anotherFailureStillRetriesAsBefore();
    console.log('All ' + checks + ' scan refusal checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
