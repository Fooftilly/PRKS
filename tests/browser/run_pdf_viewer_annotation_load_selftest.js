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

for (const status of ['error', 'forbidden']) {
    const engine = new ViewerController();
    const reported = [];
    engine.setErrorSink((error) => reported.push(error.code));
    const before = engine.asHandle().whenAnnotationsLoaded().catch((error) => error.code);
    engine.applyAnnotationStatus(status);
    check('the engine status ' + status + ' rejects a waiting host as unreadable', await outcome(before.then((code) => { throw new Error(code); })),
        'rejected: ANNOTATIONS_UNREADABLE');
    check('the engine status ' + status + ' is reported', reported, ['ANNOTATIONS_UNREADABLE']);
    engine.applyAnnotationStatus('loading');
    const again = engine.asHandle().whenAnnotationsLoaded();
    engine.applyAnnotationStatus('ready');
    check('the engine status ready after ' + status + ' settles the next wait', await outcome(again), 'resolved');
}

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

const gate = new ViewerController();
const allows = () => [gate.allowsUserAnnotationMutation(), gate.allowsAnnotationMutation()];
check('an unlocked viewer takes user edits and reconcile writes', allows(), [true, true]);
gate.asHandle().setMutationEnabled(false);
check('a locked viewer takes neither', allows(), [false, false]);
gate.beginProgrammaticAnnotationMutation();
gate.beginProgrammaticAnnotationMutation();
check('a reconcile opens a locked viewer to its own writes only', allows(), [false, true]);
gate.endProgrammaticAnnotationMutation();
check('the outer reconcile still writes after the inner one', allows(), [false, true]);
gate.endProgrammaticAnnotationMutation();
gate.endProgrammaticAnnotationMutation();
check('the lock returns after the last reconcile', allows(), [false, false]);
gate.beginProgrammaticAnnotationMutation();
check('an extra end does not block the next reconcile', allows(), [false, true]);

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
