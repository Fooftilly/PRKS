#!/usr/bin/env node
'use strict';

/**
 * The viewer handle's annotation load waiter (controller.ts) always settles:
 * a projection that waits for it must not wait for a viewer that is gone.
 */

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const controllerPath = path.join(rootDir, 'tools/pdf-viewer/src/controller.ts');

const runner = `
import { ViewerController } from ${JSON.stringify(controllerPath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const outcome = (promise) => Promise.race([
    promise.then(() => 'loaded', (err) => 'rejected: ' + err.message),
    new Promise((done) => setTimeout(() => done('pending'), 50)),
]);

{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    const waiting = handle.whenAnnotationsLoaded();
    controller.attach({}, () => {});
    handle.destroy();
    check('a viewer destroyed before its load rejects the waiter', await outcome(waiting), 'rejected: viewer destroyed');
    controller.markAnnotationsLoaded();
    check('a late load event does not make a destroyed viewer loaded', await outcome(handle.whenAnnotationsLoaded()), 'rejected: viewer destroyed');
}

{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    controller.ready.catch(() => {});
    controller.fail(new Error('open failed'));
    check('a viewer that fails to open rejects the waiter', await outcome(handle.whenAnnotationsLoaded()), 'rejected: open failed');
}

{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    controller.attach({}, () => {});
    controller.markAnnotationsLoaded();
    handle.destroy();
    check('a load that finished stays finished', await outcome(handle.whenAnnotationsLoaded()), 'loaded');
}

{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    controller.attach({}, () => {});
    controller.failAnnotationsLoaded();
    const code = await handle.whenAnnotationsLoaded().then(() => 'loaded', (err) => err.code);
    check('an opened PDF whose annotations cannot be read rejects the waiter', code, 'ANNOTATIONS_UNREADABLE');
    controller.markAnnotationsLoaded();
    check('a failed read is never made a load', await outcome(handle.whenAnnotationsLoaded()), 'rejected: annotations unreadable');
}

{
    const controller = new ViewerController();
    controller.attach({}, () => {});
    check('a waiter stays open until the viewer answers', await outcome(controller.asHandle().whenAnnotationsLoaded()), 'pending');
}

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
