#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const modulePath = path.join(rootDir, 'tools/pdf-viewer/src/passage-selection.ts');

const runner = `
import { passageSelection, oneCaptureAtATime, sameSelection, textSlicesUnder } from ${JSON.stringify(modulePath)};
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

const glyph = (x, y, width = 5, height = 10) => ({ x, y, width, height, flags: 0 });
// Two lines of five characters; a line break between them has no box.
const geometry = { runs: [
    { charStart: 0, glyphs: [glyph(10, 100), glyph(15, 100), glyph(20, 100), glyph(25, 100), glyph(30, 100)] },
    { charStart: 5, glyphs: [glyph(0, 0, 0, 0)] },
    { charStart: 6, glyphs: [glyph(10, 112), glyph(15, 112), glyph(20, 112), glyph(25, 112), glyph(30, 112)] },
] };
check('the characters whose centre is in a rectangle are one slice',
    textSlicesUnder(4, geometry, [[14, 99, 31, 111]]), [{ pageIndex: 4, charIndex: 1, charCount: 3 }]);
check('each line under the rectangles is a slice, in text order',
    textSlicesUnder(4, geometry, [[10, 112, 26, 122], [19, 100, 35, 110]]),
    [{ pageIndex: 4, charIndex: 2, charCount: 3 }, { pageIndex: 4, charIndex: 6, charCount: 3 }]);
check('a character under two rectangles is read once',
    textSlicesUnder(4, geometry, [[10, 100, 22, 110], [14, 100, 35, 110]]), [{ pageIndex: 4, charIndex: 0, charCount: 5 }]);
check('a rectangle over no text gives no slice', textSlicesUnder(4, geometry, [[200, 200, 300, 300]]), []);
check('a rectangle that is not four numbers is left out', textSlicesUnder(4, geometry, [[1, 2, 3], null]), []);
check('a page without geometry gives no slice', textSlicesUnder(4, null, [[0, 0, 500, 500]]), []);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const place = [{ pageIndex: 0, rect: rect(1, 2, 3, 4), segmentRects: [] }];
const heard = [];
const pending = [];
const capture = oneCaptureAtATime();
const read = (done, failed) => pending.push({ done, failed });
check('a capture starts', capture(read, place, () => (selection) => heard.push(selection)), true);
check('a second activation while the text is read starts nothing', capture(read, place, () => (selection) => heard.push(selection)), false);
pending[0].done(['words']);
await settle();
check('the host hears the one selection', heard.slice(), [{ text: ['words'], pages: [{ pageIndex: 0, rects: [[1, 2, 4, 6]] }] }]);
check('after the answer a new capture starts', capture(read, place, () => (selection) => heard.push(selection)), true);
pending[1].done(['  ']);
await settle();
check('the host hears that a selection without text cannot be saved', heard[1], null);
capture(read, place, () => (selection) => heard.push(selection));
pending[2].failed();
await settle();
check('the host hears that the text could not be read', heard[2], null);
check('after a failure a new capture starts', capture(read, place, () => () => undefined), true);

const states = [];
const shown = oneCaptureAtATime((busy) => states.push(busy));
const waiting = [];
let answer = null;
const saved = [];
shown((done, failed) => waiting.push({ done, failed }), place, () => (selection) => {
    states.push(selection === null ? 'none' : 'heard');
    return new Promise((resolve) => { answer = resolve; });
}, (ok) => saved.push(ok));
check('the control is busy while the text is read', states.slice(), [true]);
waiting[0].done(['words']);
await settle();
check('the control stays busy while the host saves', states.slice(), [true, 'heard']);
check('a second activation while the host saves starts nothing', shown(read, place, () => () => true), false);
answer(true);
await settle();
check('the control is idle once the host saved', states.slice(), [true, 'heard', false]);
check('the menu hears that the capture was saved', saved.slice(), [true]);
shown((done, failed) => waiting.push({ done, failed }), place, () => () => false, (ok) => saved.push(ok));
waiting[1].done(['words']);
await settle();
check('the menu hears that the host refused the capture', saved.slice(), [true, false]);
shown((done, failed) => waiting.push({ done, failed }), place, () => () => Promise.reject(new Error('quota')), (ok) => saved.push(ok));
waiting[2].done(['words']);
await settle();
check('a failed save is no saved capture', saved.slice(), [true, false, false]);
shown((done, failed) => waiting.push({ done, failed }), place, () => () => { states.push('none'); }, (ok) => saved.push(ok));
waiting[3].failed();
await settle();
check('a failed read leaves the control idle and saves nothing', [states.slice(-2), saved.slice(-1)], [['none', false], [false]]);

const order = [];
const begun = oneCaptureAtATime();
const later = [];
begun((done) => { order.push('read'); later.push(done); }, place, () => {
    order.push('activated');
    return (selection) => { order.push(selection ? 'heard' : 'none'); };
});
check('a second activation while one runs does not reach the host', begun(read, place, () => { order.push('again'); return () => true; }), false);
later[0](['words']);
await settle();
check('the host hears the activation before the text is read', order.slice(), ['activated', 'read', 'heard']);
const unread = [];
check('a host that does not start the capture leaves the control idle', begun(() => unread.push('read'), place, () => null), false);
check('a capture the host did not start reads no text', unread, []);
check('after that a new capture starts', begun(read, place, () => () => true), true);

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
