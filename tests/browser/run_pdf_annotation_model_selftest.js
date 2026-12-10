#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const modelPath = path.join(rootDir, 'tools/pdf-viewer/src/annotation-model.ts');

const runner = `
import { annotationId, toDraft, toPatch, toPrks } from ${JSON.stringify(modelPath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const box = (x, y, width, height) => ({ origin: { x, y }, size: { width, height } });
const mark = (blendMode) => ({ id: 'a', type: 9, rect: box(1, 2, 3, 4), segmentRects: [box(1, 2, 3, 4)], color: '#FFCD45', blendMode });

check('stored PDF name Multiply blends as multiply', toDraft(mark('Multiply')).blendMode, 'multiply');
check('stored number 1 blends as multiply', toDraft(mark(1)).blendMode, 'multiply');
check('stored Normal blends as normal', toDraft(mark('Normal')).blendMode, 'normal');
check('no blend mode is normal', toDraft(mark(undefined)).blendMode, 'normal');
check('a patch with the PDF name sets multiply', toPatch({ blendMode: 'Multiply' }).blendMode, 'multiply');
check('a patch with an unknown blend mode sets none', toPatch({ blendMode: 'Screen' }).blendMode, undefined);
check('markup keeps the PRKS id and quads', [toDraft(mark(1)).nm, toDraft(mark(1)).quadPoints.length], ['a', 1]);
check('square takes its rect', toDraft({ id: 's', type: 5, rect: box(72, 400, 80, 40), strokeWidth: 1 }).rect,
    { x: 72, y: 400, width: 80, height: 40 });
check('free text uses the engine subtype name', toDraft({ id: 'f', type: 3, rect: box(1, 1, 1, 1) }).subtype, 'free-text');
check('ink takes its strokes', toDraft({ id: 'i', type: 15, inkList: [{ points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }, { points: [] }] }).inkList,
    [[{ x: 1, y: 2 }, { x: 3, y: 4 }]]);
check('ink without strokes is not written', toDraft({ id: 'i', type: 15, inkList: [] }), null);
check('a link is not written', toDraft({ id: 'l', type: 2, rect: box(1, 1, 1, 1) }), null);

const ref = { kind: 'objectNumber', objectNumber: 7, page: { objectNumber: 3 } };
check('a record without a name takes its object number', annotationId({ ref, nm: null }), 'pdf-object-3-7');
check('a named record keeps its name', annotationId({ ref, nm: 'PRKS-1' }), 'PRKS-1');
const record = { ref, nm: 'PRKS-1', subtype: 'highlight', rect: { x: 1, y: 2, width: 3, height: 4 },
    createdAt: '2026-12-10T08:00:00', modifiedAt: '2026-12-10T08:00:00+02:00', blendMode: 'multiply',
    reply: { to: { kind: 'objectNumber', objectNumber: 5 }, type: 'reply' } };
const prks = toPrks(record, 2, null, () => 'parent');
check('a date without a zone is UTC', prks.created.toISOString(), '2026-12-10T08:00:00.000Z');
check('a date with a zone keeps it', prks.modified.toISOString(), '2026-12-10T06:00:00.000Z');
check('a reply names its parent', prks.inReplyToId, 'parent');
check('the engine blend mode is the stored number', prks.blendMode, 1);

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
    console.log('FAIL  annotation model runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
