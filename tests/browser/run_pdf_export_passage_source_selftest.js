#!/usr/bin/env node
'use strict';

/**
 * An annotation export keeps the document a capture names. The shipped
 * export (works-pdf.js) reads the asset pages again once it is stored. Until
 * that read answers, and when it fails, a viewer that still shows its own
 * export keeps the source it held. A remounted viewer holds none.
 */

const strict = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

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

function inPersistence(name) {
    const at = source.indexOf('\n    ' + name + '(');
    assert.ok(at >= 0 && source.indexOf('\n    ' + name + '(', at + 1) < 0, name + ' is shipped once');
    return source.slice(at, source.indexOf('\n    }\n', at) + 7);
}

const OLD = '/api/assets/AS-W1/content?v=aaaa';
const NEW = '/api/assets/AS-W1/content?v=bbbb';

function harness(options) {
    const reads = [];
    const viewer = { saveCopy: async () => new Uint8Array([37, 80, 68, 70]).buffer };
    const held = { asset_id: 'AS-W1', document_version: 'doc-1', source_sha256: 'old', content_url: OLD };
    const runtime = {
        viewer, viewerFilePath: OLD, filePath: options.servedPath === NEW ? OLD : options.servedPath,
        passageSource: held, work: {},
    };
    const ctx = {
        Number, JSON, Error, Object, Promise, String, Array,
        PRKS_MANAGED_PDF_URL: /^\/api\/assets\/AS-[0-9A-Za-z-]+\/content(\?.*)?$/,
        workId: 'W-1',
        runtime,
        viewer,
        stillLive: () => true,
        liveAnnotationViewer: () => runtime.viewer || viewer,
        managedPdfApiPath: (p) => ctx.prksManagedPdfApiPath(p),
        viewerBoundToManagedPath: (p) => ctx.prksViewerBoundToManagedPath(runtime, p),
        cacheManagedPdfBytes: async () => true,
        prksSha256Hex: async () => 'sha',
        prksStoredPdfBytes: async (_body, _path, buffer) => buffer,
        prksStoredExportMatches: async () => options.sameDocument !== false,
        prksRequest: async () => ({ ok: true, json: async () => ({
            file_path: options.servedPath, pdf_missing_annotation_ids: options.missing,
        }) }),
    };
    ctx.window = ctx;
    ctx.prksReadAssetPages = (assetId) => new Promise((resolve, reject) => {
        reads.push({ assetId, resolve, reject });
    });
    // A replacement remounts: the new viewer reads its own source there.
    ctx.applyCowPdfRetarget = async (newPath) => {
        runtime.viewer = { saveCopy: viewer.saveCopy };
        runtime.viewerFilePath = newPath;
        runtime.filePath = newPath;
        ctx.prksReadPdfPassageSource(newPath, runtime);
        return true;
    };
    vm.createContext(ctx);
    vm.runInContext([
        topLevel('prksManagedPdfApiPath'),
        topLevel('prksViewerBoundToManagedPath'),
        topLevel('prksPdfAssetId'),
        topLevel('prksReadPdfPassageSource'),
        inPersistence('async function rebindViewerToStoredExport'),
        inPersistence('function staleClaim'),
        inPersistence('async function exportAndPersistPdfCopy'),
    ].join('\n'), ctx);
    return { ctx, runtime, reads, held };
}

async function settle() {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function pagesAt(url) {
    return { value: { asset_id: 'AS-W1', document_version: 'doc-1', source_sha256: 'new', content_url: url } };
}

async function aRebindKeepsTheSourceWhenTheReadFails() {
    const { ctx, runtime, reads, held } = harness({ servedPath: NEW });
    assert.equal(JSON.stringify(await ctx.exportAndPersistPdfCopy()), '{"missing":[]}');
    assert.equal(runtime.viewerStoredExport && runtime.viewerStoredExport.path, NEW, 'the viewer is rebound');
    assert.equal(runtime.passageSource, held, 'the held source stays while the read runs');
    assert.equal(reads.length, 1, 'one read decides');
    reads[0].reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(runtime.passageSource, held, 'a failed read keeps the held source');
}

async function aRebindTakesTheLaterAnswer() {
    const { ctx, runtime, reads } = harness({ servedPath: NEW });
    await ctx.exportAndPersistPdfCopy();
    reads[reads.length - 1].resolve(pagesAt(NEW));
    await settle();
    assert.equal(runtime.passageSource && runtime.passageSource.source_sha256, 'new');
}

async function anExportUnderTheSameKeyKeepsTheSource() {
    const { ctx, runtime, reads, held } = harness({ servedPath: OLD });
    assert.equal(JSON.stringify(await ctx.exportAndPersistPdfCopy()), '{"missing":[]}');
    assert.equal(runtime.passageSource, held);
    assert.equal(reads.length, 1);
    reads[0].reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(runtime.passageSource, held);
    const again = harness({ servedPath: OLD });
    await again.ctx.exportAndPersistPdfCopy();
    again.reads[0].resolve(pagesAt(OLD));
    await settle();
    assert.equal(again.runtime.passageSource.source_sha256, 'new');
}

async function aRemountHoldsNoSourceUntilItsRead() {
    const { ctx, runtime, reads } = harness({ servedPath: NEW, sameDocument: false });
    assert.equal(JSON.stringify(await ctx.exportAndPersistPdfCopy()), '{"missing":[]}');
    assert.equal(runtime.passageSource, null, 'another document proves nothing');
    reads[reads.length - 1].reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(runtime.passageSource, null);
}

async function theStoredCopyReportsWhatTheServerFoundMissing() {
    const { ctx } = harness({ servedPath: NEW, missing: ['stamp-1', 7] });
    assert.equal(JSON.stringify(await ctx.exportAndPersistPdfCopy()), '{"missing":["stamp-1","7"]}');
}

(async function main() {
    await theStoredCopyReportsWhatTheServerFoundMissing();
    await aRebindKeepsTheSourceWhenTheReadFails();
    await aRebindTakesTheLaterAnswer();
    await anExportUnderTheSameKeyKeepsTheSource();
    await aRemountHoldsNoSourceUntilItsRead();
    console.log('All ' + checks + ' export Passage source checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
