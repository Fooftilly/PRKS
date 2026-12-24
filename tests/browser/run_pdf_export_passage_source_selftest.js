#!/usr/bin/env node
'use strict';

/**
 * An annotation export keeps the document a capture names. The shipped
 * export (pdf-managed-write.js) reads the asset pages again once it is stored. Until
 * that read answers, and when it fails, a viewer that still shows its own
 * export keeps the source it held. A remounted viewer holds none.
 */

const strict = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createHash } = require('crypto');
require('../../frontend/js/pdf-annotation-state.js');
const { exportHarness, loadManagedWrite, loadViewerReplacement } = require('./pdf_module_loader.js');

const managedWrite = loadManagedWrite();
const { createPdfViewerReplacement } = loadViewerReplacement();

let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

const source = fs.readFileSync(path.join(__dirname, '../../frontend/js/components/works-pdf.js'), 'utf8');

function topLevel(name) {
    const at = source.indexOf('\nfunction ' + name + '(');
    assert.ok(at >= 0, name + ' is shipped');
    return source.slice(at, source.indexOf('\n}\n', at) + 3);
}

const OLD = '/api/assets/AS-W1/content?v=aaaa';
const NEW = '/api/assets/AS-W1/content?v=bbbb';
const COPY = new Uint8Array([37, 80, 68, 70]);
const COPY_SHA = createHash('sha256').update(Buffer.from(COPY)).digest('hex');

function harness(options) {
    const reads = [];
    const viewer = { saveCopy: async () => COPY.slice().buffer, setMutationEnabled() {} };
    const held = { asset_id: 'AS-W1', document_version: 'doc-1', source_sha256: 'old', content_url: OLD };
    const runtime = {
        viewer, viewerFilePath: OLD, filePath: options.servedPath === NEW ? OLD : options.servedPath,
        passageSource: held, work: {},
    };
    const ctx = {
        Number, JSON, Error, Object, Promise, String, Array,
        runtime,
        prksManagedPdfApiPath: managedWrite.prksManagedPdfApiPath,
        prksViewerBoundToManagedPath: managedWrite.prksViewerBoundToManagedPath,
    };
    ctx.window = ctx;
    ctx.prksReadAssetPages = (assetId) => new Promise((resolve, reject) => {
        reads.push({ assetId, resolve, reject });
    });
    vm.createContext(ctx);
    vm.runInContext([
        topLevel('prksPdfAssetId'),
        topLevel('prksReadPdfPassageSource'),
    ].join('\n'), ctx);
    global.window = global;
    const replacement = createPdfViewerReplacement({
        runtime,
        stillLive: () => true,
        liveViewer: () => runtime.viewer || viewer,
    });
    const body = { file_path: options.servedPath, pdf_missing_annotation_ids: options.missing };
    if (options.sameDocument !== false) body.export_sha256 = COPY_SHA;
    const { coordinator, syncState } = exportHarness({
        managedWrite,
        runtime,
        revisions: { claim: 1 },
        respond: async () => ({ ok: true, json: async () => body }),
        deps: {
            readPassageSource: () => ctx.prksReadPdfPassageSource(runtime.filePath, runtime, true),
            rebindToStoredExport: replacement.rebindToStoredExport,
            // A replacement remounts: the new viewer reads its own source there.
            replaceViewer: async (newPath) => {
                runtime.viewer = { saveCopy: viewer.saveCopy, setMutationEnabled() {} };
                runtime.viewerFilePath = newPath;
                runtime.filePath = newPath;
                ctx.prksReadPdfPassageSource(newPath, runtime);
                return true;
            },
        },
    });
    async function exported() {
        await coordinator.requestFlush('materialize');
        return syncState.lastError === '' && global.prksPdfAnnotationExportClaim(runtime) === null;
    }
    return { exported, runtime, reads, held };
}

async function settle() {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function pagesAt(url) {
    return { value: { asset_id: 'AS-W1', document_version: 'doc-1', source_sha256: 'new', content_url: url } };
}

async function aRebindKeepsTheSourceWhenTheReadFails() {
    const { exported, runtime, reads, held } = harness({ servedPath: NEW });
    assert.equal(await exported(), true);
    assert.equal(runtime.viewerStoredExport && runtime.viewerStoredExport.path, NEW, 'the viewer is rebound');
    assert.equal(runtime.passageSource, held, 'the held source stays while the read runs');
    assert.equal(reads.length, 1, 'one read decides');
    reads[0].reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(runtime.passageSource, held, 'a failed read keeps the held source');
}

/* The export changes the file size on every card, and annotation text can link
 * People to the Work. */
async function anExportStalesThePagesThatShowTheFile() {
    const marks = ['prksOfflineMarkPeopleChanged', 'prksOfflineMarkPersonGroupsChanged',
        'prksMarkWorkBrowseDisplayChanged'];
    const called = [];
    for (const name of marks) global[name] = () => { called.push(name); };
    try {
        const { exported } = harness({ servedPath: NEW });
        assert.equal(await exported(), true);
        assert.deepEqual(called.sort(), [...marks].sort());
    } finally {
        for (const name of marks) delete global[name];
    }
}

async function aRebindTakesTheLaterAnswer() {
    const { exported, runtime, reads } = harness({ servedPath: NEW });
    await exported();
    reads[reads.length - 1].resolve(pagesAt(NEW));
    await settle();
    assert.equal(runtime.passageSource && runtime.passageSource.source_sha256, 'new');
}

async function anExportUnderTheSameKeyKeepsTheSource() {
    const { exported, runtime, reads, held } = harness({ servedPath: OLD });
    assert.equal(await exported(), true);
    assert.equal(runtime.passageSource, held);
    assert.equal(reads.length, 1);
    reads[0].reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(runtime.passageSource, held);
    const again = harness({ servedPath: OLD });
    await again.exported();
    again.reads[0].resolve(pagesAt(OLD));
    await settle();
    assert.equal(again.runtime.passageSource.source_sha256, 'new');
}

async function aRemountHoldsNoSourceUntilItsRead() {
    const { exported, runtime, reads } = harness({ servedPath: NEW, sameDocument: false });
    assert.equal(await exported(), true);
    assert.equal(runtime.passageSource, null, 'another document proves nothing');
    reads[reads.length - 1].reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(runtime.passageSource, null);
}

async function theStoredCopyReportsWhatTheServerFoundMissing() {
    const { exported, runtime } = harness({ servedPath: NEW, missing: ['stamp-1', 7] });
    assert.equal(await exported(), true);
    assert.equal(JSON.stringify(global.prksPdfAnnotationsMissingFromPdf(runtime)), '["stamp-1","7"]');
}

(async function main() {
    await theStoredCopyReportsWhatTheServerFoundMissing();
    await aRebindKeepsTheSourceWhenTheReadFails();
    await anExportStalesThePagesThatShowTheFile();
    await aRebindTakesTheLaterAnswer();
    await anExportUnderTheSameKeyKeepsTheSource();
    await aRemountHoldsNoSourceUntilItsRead();
    console.log('All ' + checks + ' export Passage source checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
