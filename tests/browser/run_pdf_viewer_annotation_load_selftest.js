#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '../..');
const controllerPath = path.join(rootDir, 'tools/pdf-viewer/src/controller.ts');

const runner = `
import { ViewerController } from ${JSON.stringify(pathToFileURL(controllerPath).href)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const outcome = (promise) => Promise.race([
    promise.then(() => 'resolved', (error) => 'rejected: ' + error.message),
    new Promise((done) => setTimeout(() => done('pending'), 20)),
]);

const failing = new ViewerController();
const waiting = failing.whenAnnotationsLoaded();
failing.markAnnotationsFailed(new Error('error'));
check('a waiting host learns that the annotations could not load', await outcome(waiting), 'rejected: error');
check('a later wait is refused too', await outcome(failing.whenAnnotationsLoaded()), 'rejected: error');
failing.markAnnotationsLoading();
const retried = failing.whenAnnotationsLoaded();
failing.markAnnotationsLoaded();
check('a load after the failure settles the next wait', await outcome(retried), 'resolved');

const loading = new ViewerController();
check('a viewer still loading keeps the host waiting', await outcome(loading.whenAnnotationsLoaded()), 'pending');
const gone = new ViewerController();
const handle = gone.asHandle();
const beforeDestroy = handle.whenAnnotationsLoaded();
handle.destroy();
check('destroy ends the wait', await outcome(beforeDestroy), 'rejected: viewer destroyed');
gone.markAnnotationsLoaded();
check('a late load does not answer for a destroyed viewer', await outcome(handle.whenAnnotationsLoaded()), 'rejected: viewer destroyed');

const unopened = new ViewerController();
unopened.ready.catch(() => {});
const beforeOpen = unopened.whenAnnotationsLoaded();
unopened.fail(new Error('open failed'));
check('a document that fails to open ends the wait', await outcome(beforeOpen), 'rejected: open failed');

console.log(JSON.stringify(rows));
`;

const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', runner], {
    cwd: rootDir,
    encoding: 'utf8',
});
let rows = [];
try {
    rows = JSON.parse(result.stdout || '[]');
} catch (_e) {
    rows = [];
}
let passed = 0;
let failed = 0;
if (result.status !== 0 || !rows.length) {
    failed += 1;
    console.log('FAIL  annotation load runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
