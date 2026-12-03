#!/usr/bin/env node
'use strict';

/**
 * The browser annotation classifier (works-pdf.js) on the cases the backend
 * classifier also runs (tests/test_pdf_annotation_rules.py).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const strict = require('assert/strict');

const rootDir = path.resolve(__dirname, '../..');
global.window = global;

let pdfSource = fs.readFileSync(path.join(rootDir, 'frontend/js/components/works-pdf.js'), 'utf8');
pdfSource = pdfSource.replace(
    "import { prksPdfCacheInstallOutcome, prksPostPdfCacheInstall } from '/js/pdf-cache-install.js';\nimport { createPrksPdfViewer } from '/js/pdf-viewer-runtime.js';\n",
    'const prksPdfCacheInstallOutcome = null;\nconst prksPostPdfCacheInstall = null;\nconst createPrksPdfViewer = null;\n'
);
pdfSource = pdfSource.replace('export function initPdfViewerForWork', 'function initPdfViewerForWork');
const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prks-pdf-classifier-'));
const scriptFile = path.join(scriptDir, 'works-pdf.cjs');
fs.writeFileSync(scriptFile, pdfSource + '\nmodule.exports = { prksIsPdfLinkAnnotation, prksIsUserMarkupAnnotation };\n');
const { prksIsPdfLinkAnnotation, prksIsUserMarkupAnnotation } = require(scriptFile);

const cases = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'tests/fixtures/pdf_annotation_classifier_cases.json'), 'utf8')
);
let checks = 0;
for (const c of cases) {
    strict.equal(prksIsPdfLinkAnnotation(c.item), c.link, `${c.name}: link`);
    strict.equal(prksIsUserMarkupAnnotation(c.item), c.user, `${c.name}: user markup`);
    checks += 2;
}
fs.rmSync(scriptDir, { recursive: true, force: true });
console.log(`PDF annotation classifier selftest: ${checks} checks passed`);
