#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const modulePath = path.join(rootDir, 'tools/pdf-viewer/src/passage-selection.ts');
const controllerPath = path.join(rootDir, 'tools/pdf-viewer/src/controller.ts');

const runner = `
import { captureSelection, markerBoxes, oneCaptureAtATime, passageSelection, regionDrag, regionRect, sameSelection, textSlicesUnder } from ${JSON.stringify(modulePath)};
import { ViewerController } from ${JSON.stringify(controllerPath)};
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

const markers = [
    { id: 'PS-1', pageIndex: 2, rects: [[50, 100, 150, 120], [50, 120, 90, 140]] },
    { id: 'PS-2', pageIndex: 3, rects: [[0, 0, 10, 10]] },
    { id: 'PS-3', pageIndex: 2, rects: [[1, 2, 3], [450, 780, 700, 900]] },
];
check('the marks of a page are its rectangles as parts of the page',
    markerBoxes(markers, 2, { width: 500, height: 800 }).slice(0, 2),
    [{ id: 'PS-1', left: 10, top: 12.5, width: 20, height: 2.5 }, { id: 'PS-1', left: 10, top: 15, width: 8, height: 2.5 }]);
check('a mark ends at the edge of the page and a rectangle that is not four numbers is left out',
    markerBoxes(markers, 2, { width: 500, height: 800 }).slice(2),
    [{ id: 'PS-3', left: 90, top: 97.5, width: 10, height: 2.5 }]);
check('a page without a size or without marks shows none',
    [markerBoxes(markers, 2, null), markerBoxes(markers, 0, { width: 500, height: 800 }), markerBoxes(null, 2, { width: 500, height: 800 })],
    [[], [], []]);

const shown = { width: 250, height: 400 };
const page = { width: 500, height: 800 };
check('a dragged rectangle is two corners in page units, first corner first',
    regionRect({ x: 200, y: 300 }, { x: 50, y: 100 }, shown, page), [100, 200, 400, 600]);
check('a rectangle dragged past the page ends at its edge',
    regionRect({ x: -20, y: 10 }, { x: 900, y: 900 }, shown, page), [0, 20, 500, 800]);
check('a click or a sliver is no region',
    [regionRect({ x: 10, y: 10 }, { x: 12, y: 200 }, shown, page), regionRect({ x: 10, y: 10 }, { x: 10, y: 10 }, shown, page)],
    [null, null]);
check('a page without a size gives no region', regionRect({ x: 0, y: 0 }, { x: 50, y: 50 }, shown, null), null);

{
    const drag = regionDrag();
    check('a pointer starts a drag', drag.down(1, { x: 1, y: 2 }), true);
    check('a second pointer during the drag starts nothing', drag.down(2, { x: 50, y: 60 }), false);
    check('a move of another pointer draws nothing', drag.move(2, { x: 70, y: 80 }), null);
    check('a move of the pointer draws from its start', drag.move(1, { x: 9, y: 9 }), { from: { x: 1, y: 2 }, to: { x: 9, y: 9 } });
    check('another pointer lifted ends nothing', drag.up(2, { x: 70, y: 80 }), null);
    check('another pointer cancelled ends nothing', drag.cancel(2), false);
    check('the pointer lifted gives its corners', drag.up(1, { x: 20, y: 30 }), { from: { x: 1, y: 2 }, to: { x: 20, y: 30 } });
    check('after the drag no move draws', drag.move(1, { x: 5, y: 5 }), null);
    drag.down(2, { x: 3, y: 3 });
    check('a cancel of the pointer ends its drag', drag.cancel(2), true);
    check('after a cancel the pointer gives no corners', drag.up(2, { x: 9, y: 9 }), null);
    drag.down(1, { x: 1, y: 1 });
    drag.reset();
    check('a reset ends the drag of any pointer', drag.up(1, { x: 9, y: 9 }), null);
    check('after a reset a new drag starts', drag.down(1, { x: 4, y: 4 }), true);
    check('the new drag starts where it began', drag.up(1, { x: 8, y: 8 }), { from: { x: 4, y: 4 }, to: { x: 8, y: 8 } });
}

{
    const drag = regionDrag();
    check('one pointer starts the drag of the pick on its page', drag.down(1, { x: 1, y: 1 }, 0), true);
    check('a second pointer on another page starts nothing', drag.down(2, { x: 5, y: 5 }, 1), false);
    check('the pointer over another page draws nothing there', drag.move(1, { x: 5, y: 5 }, 1), null);
    check('the pointer lifted over another page ends nothing there', drag.up(1, { x: 5, y: 5 }, 1), null);
    check('the pointer lifted on its page gives its corners', drag.up(1, { x: 9, y: 9 }, 0), { from: { x: 1, y: 1 }, to: { x: 9, y: 9 } });
    drag.down(1, { x: 1, y: 1 }, 0);
    check('another page that leaves keeps the drag', drag.release(1), false);
    check('the page of the drag that leaves ends it', drag.release(0), true);
    check('after its page left a drag starts on another page', drag.down(2, { x: 3, y: 3 }, 1), true);
    drag.reset();
    check('the page back starts a drag of its own', drag.down(1, { x: 7, y: 7 }, 0), true);
    check('that drag does not start where the lost one began', drag.up(1, { x: 20, y: 20 }, 0), { from: { x: 7, y: 7 }, to: { x: 20, y: 20 } });
}

{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    const pick = handle.pickPassageRegion();
    handle.cancelPassageRegion();
    check('the host can end a region pick with nothing', await Promise.race([pick, new Promise((done) => setTimeout(() => done('never'), 50))]), null);
}

{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    const went = [];
    let restoring = true;
    controller.bindInitialPageRestore(() => { restoring = false; });
    controller.attach({ goToPage: (page) => went.push(page) }, () => {});
    handle.goToPage(7);
    check('a jump goes to its page', went, [7]);
    check('a jump ends the restore of the last page read', restoring, false);
}

const settled = (promise) => Promise.race([promise, new Promise((done) => setTimeout(() => done('never'), 50))]);
{
    const controller = new ViewerController();
    const handle = controller.asHandle();
    const shown = [];
    controller.bindPassageRegionChrome((active) => shown.push(active));
    const first = handle.pickPassageRegion();
    const second = handle.pickPassageRegion();
    check('a second region pick ends the first with nothing', await settled(first), null);
    controller.finishPassageRegion({ pageIndex: 1, rect: [1, 2, 3, 4] });
    check('a pick gives the region the user dragged', await settled(second), { pageIndex: 1, rect: [1, 2, 3, 4] });
    const open = handle.pickPassageRegion();
    handle.destroy();
    check('a viewer that is destroyed ends its region pick with nothing', await settled(open), null);
    check('the page covers follow the pick', shown, [false, true, false, true, false, true, false]);
    check('a destroyed viewer starts no pick', await settled(handle.pickPassageRegion()), null);
}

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
const busyCapture = oneCaptureAtATime((busy) => states.push(busy));
const waiting = [];
let answer = null;
const saved = [];
busyCapture((done, failed) => waiting.push({ done, failed }), place, () => (selection) => {
    states.push(selection === null ? 'none' : 'heard');
    return new Promise((resolve) => { answer = resolve; });
}, (ok) => saved.push(ok));
check('the control is busy while the text is read', states.slice(), [true]);
waiting[0].done(['words']);
await settle();
check('the control stays busy while the host saves', states.slice(), [true, 'heard']);
check('a second activation while the host saves starts nothing', busyCapture(read, place, () => () => true), false);
answer(true);
await settle();
check('the control is idle once the host saved', states.slice(), [true, 'heard', false]);
check('the menu hears that the capture was saved', saved.slice(), [true]);
busyCapture((done, failed) => waiting.push({ done, failed }), place, () => () => false, (ok) => saved.push(ok));
waiting[1].done(['words']);
await settle();
check('the menu hears that the host refused the capture', saved.slice(), [true, false]);
busyCapture((done, failed) => waiting.push({ done, failed }), place, () => () => Promise.reject(new Error('quota')), (ok) => saved.push(ok));
waiting[2].done(['words']);
await settle();
check('a failed save is no saved capture', saved.slice(), [true, false, false]);
busyCapture((done, failed) => waiting.push({ done, failed }), place, () => () => { states.push('none'); }, (ok) => saved.push(ok));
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
{
    const reads = [];
    const cleared = [];
    let live = [box(1)];
    const scope = {
        getSelectedText: () => ({ wait: (done, failed) => reads.push({ done, failed }) }),
        getFormattedSelection: () => live,
        clear: () => cleared.push(live),
    };
    const shared = oneCaptureAtATime();
    const toProject = [];
    check('Add to Project starts', captureSelection(shared, scope, live, () => (selection) => { toProject.push(selection); return true; }), true);
    check('a competing action while the text is read starts nothing', captureSelection(shared, scope, live, () => () => true), false);
    live = [box(5)];
    reads[0].done(['words']);
    await settle();
    check('the old selection is handed over', toProject.length, 1);
    check('a delayed read does not clear a newer selection', cleared.length, 0);
    captureSelection(shared, scope, live, () => () => true);
    reads[1].done(['other words']);
    await settle();
    check('a saved selection that stays is cleared', cleared.length, 1);
    captureSelection(shared, scope, live, () => () => false);
    reads[2].done(['other words']);
    await settle();
    check('a refused selection stays', cleared.length, 1);
}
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
