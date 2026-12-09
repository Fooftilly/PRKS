#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const modulePath = path.join(rootDir, 'tools/pdf-viewer/src/passage-selection.ts');

const runner = `
import { passageSelection, oneCaptureAtATime, sameSelection } from ${JSON.stringify(modulePath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const rect = (x, y, width, height) => ({ origin: { x, y }, size: { width, height } });

check('each segment is two corners',
    passageSelection([{ pageIndex: 3, rect: rect(10, 20, 100, 24), segmentRects: [rect(10, 20, 100, 12), rect(10, 32, 40, 12)] }],
        ['two lines']),
    { text: ['two lines'], pages: [{ pageIndex: 3, rects: [[10, 20, 110, 32], [10, 32, 50, 44]] }] });
check('a page without segments gives its bounding rectangle',
    passageSelection([{ pageIndex: 0, rect: rect(1, 2, 3, 4), segmentRects: [] }], ['words']),
    { text: ['words'], pages: [{ pageIndex: 0, rects: [[1, 2, 4, 6]] }] });
check('pages keep their order and their text',
    passageSelection([{ pageIndex: 1, rect: rect(0, 0, 1, 1), segmentRects: [rect(0, 0, 1, 1)] },
        { pageIndex: 2, rect: rect(0, 0, 2, 2), segmentRects: [rect(0, 0, 2, 2)] }], ['end', 'start']),
    { text: ['end', 'start'], pages: [{ pageIndex: 1, rects: [[0, 0, 1, 1]] }, { pageIndex: 2, rects: [[0, 0, 2, 2]] }] });
check('a segment without an area is left out',
    passageSelection([{ pageIndex: 0, rect: rect(1, 2, 3, 4), segmentRects: [rect(1, 2, 0, 4), rect(1, 2, 3, 4)] }], ['words']),
    { text: ['words'], pages: [{ pageIndex: 0, rects: [[1, 2, 4, 6]] }] });
check('no selected text is no selection',
    passageSelection([{ pageIndex: 0, rect: rect(1, 2, 3, 4), segmentRects: [] }], ['  ', '']), null);
check('no place is no selection', passageSelection([], ['words']), null);
check('text that is not a list is no selection',
    passageSelection([{ pageIndex: 0, rect: rect(1, 2, 3, 4), segmentRects: [] }], null), null);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const place = [{ pageIndex: 0, rect: rect(1, 2, 3, 4), segmentRects: [] }];
const heard = [];
const pending = [];
const capture = oneCaptureAtATime();
const read = (done, failed) => pending.push({ done, failed });
check('a capture starts', capture(read, place, (selection) => heard.push(selection)), true);
check('a second activation while the text is read starts nothing', capture(read, place, (selection) => heard.push(selection)), false);
pending[0].done(['words']);
await settle();
check('the host hears the one selection', heard.slice(), [{ text: ['words'], pages: [{ pageIndex: 0, rects: [[1, 2, 4, 6]] }] }]);
check('after the answer a new capture starts', capture(read, place, (selection) => heard.push(selection)), true);
pending[1].done(['  ']);
await settle();
check('the host hears that a selection without text cannot be saved', heard[1], null);
capture(read, place, (selection) => heard.push(selection));
pending[2].failed();
await settle();
check('the host hears that the text could not be read', heard[2], null);
check('after a failure a new capture starts', capture(read, place, () => undefined), true);

const states = [];
const shown = oneCaptureAtATime((busy) => states.push(busy));
const waiting = [];
let answer = null;
const saved = [];
shown((done, failed) => waiting.push({ done, failed }), place, (selection) => {
    states.push(selection === null ? 'none' : 'heard');
    return new Promise((resolve) => { answer = resolve; });
}, (ok) => saved.push(ok));
check('the control is busy while the text is read', states.slice(), [true]);
waiting[0].done(['words']);
await settle();
check('the control stays busy while the host saves', states.slice(), [true, 'heard']);
check('a second activation while the host saves starts nothing', shown(read, place, () => true), false);
answer(true);
await settle();
check('the control is idle once the host saved', states.slice(), [true, 'heard', false]);
check('the menu hears that the capture was saved', saved.slice(), [true]);
shown((done, failed) => waiting.push({ done, failed }), place, () => false, (ok) => saved.push(ok));
waiting[1].done(['words']);
await settle();
check('the menu hears that the host refused the capture', saved.slice(), [true, false]);
shown((done, failed) => waiting.push({ done, failed }), place, () => Promise.reject(new Error('quota')), (ok) => saved.push(ok));
waiting[2].done(['words']);
await settle();
check('a failed save is no saved capture', saved.slice(), [true, false, false]);
shown((done, failed) => waiting.push({ done, failed }), place, () => { states.push('none'); }, (ok) => saved.push(ok));
waiting[3].failed();
await settle();
check('a failed read leaves the control idle and saves nothing', [states.slice(-2), saved.slice(-1)], [['none', false], [false]]);

const box = (x) => ({ pageIndex: 0, rect: rect(x, 2, 3, 4), segmentRects: [rect(x, 2, 3, 4)] });
check('the same place is the same selection', sameSelection([box(1)], [box(1)]), true);
check('another place is another selection', sameSelection([box(1)], [box(5)]), false);
check('no selection is not the one that was saved', sameSelection([], [box(1)]), false);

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
    console.log('FAIL  passage selection runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (ok) passed += 1;
    else failed += 1;
    console.log(
        (ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want))
    );
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
