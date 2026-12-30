#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '../..');
const modelPath = path.join(rootDir, 'tools/pdf-viewer/src/annotation-model.ts');

const runner = `
import { annotationId, baseOf, holdsWritten, importRecord, rememberMeanings, subjectFor, toDraft, toPatch, toPrks, writtenNew } from ${JSON.stringify(pathToFileURL(modelPath).href)};
import { HighlightMeanings } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(modelPath), 'markup.ts')).href)};
import { layLines, textRows } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(modelPath), 'comment-lines.ts')).href)};
import { firstLine, hasComment, inkOf, placesOf, takesComment } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(modelPath), 'comment-places.ts')).href)};
import { meaningKey } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(modelPath), 'reading-keys.ts')).href)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const box = (x, y, width, height) => ({ origin: { x, y }, size: { width, height } });
const mark = (blendMode) => ({ id: 'a', type: 9, rect: box(1, 2, 3, 4), segmentRects: [box(1, 2, 3, 4)], color: '#FFCD45', blendMode });

const at = (x, y) => ({ upperLeft: { x, y }, upperRight: { x: x + 10, y }, lowerLeft: { x, y: y + 2 }, lowerRight: { x: x + 10, y: y + 2 } });
check('a comment stands at the first line that it marks', [firstLine({ rect: { x: 0, y: 0, width: 9, height: 9 }, quadPoints: [at(5, 20), at(0, 23)] }),
    firstLine({ rect: { x: 1, y: 2, width: 3, height: 4 } })], [{ x: 5, y: 20, width: 10, height: 2 }, { x: 1, y: 2, width: 3, height: 4 }]);
const said = (id, page, y, comment) => ({ page, line: { x: 1, y, width: 10, height: 2 }, rect: { x: 1, y, width: 10, height: 6 }, annotation: { id, pageIndex: page, comment } });
const near = [said('b', 1, 5, 'B'), said('a2', 0, 9, 'A2'), said('a1', 0, 3, 'A1'), said('none', 0, 1, ' '), said('far', 7, 1, 'F')];
const view = { isVisible: (page) => page < 2, toViewport: (page, rect) => ({ ...rect, x: rect.x * 2, y: page * 100 + rect.y * 2, width: rect.width * 2, height: rect.height * 2 }) };
check('the pages in view tell their comments from top to bottom', layLines(placesOf(near, '', view), []).map(({ annotation, top, bottom, end, right }) => [annotation.id, top, bottom, end, right]),
    [['a1', 6, 10, 18, 22], ['a2', 18, 22, 30, 22], ['b', 110, 114, 122, 22]]);
check('the one being written is told also without a comment and out of view', [layLines(placesOf(near, 'none', view), [])[0].annotation.id, layLines(placesOf(near, 'far', view), [])[3].annotation.id, hasComment({ comment: ' ' })], ['none', 'far', false]);
const textRow = (left, right, y) => ({ left, right, top: y, bottom: y + 8 });
const placed = (id, right, y, height = 10) => ({ id, top: y, bottom: y + height, right });
const lanes = (...marks) => layLines(marks, []).map(({ id, lane }) => [id, lane]);
/** The heights at which the lines pass one place of the page, by the id of the mark. */
const heightsAt = (x, laid) => Object.fromEntries(laid.map(({ id, path }) => {
    let [px, py, y] = [0, 0, null];
    for (const [, step, one, two] of path.matchAll(/([MLH]) ([0-9.]+)(?: ([0-9.]+))?/g)) {
        const [nx, ny] = step === 'H' ? [Number(one), py] : [Number(one), Number(two)];
        if (step !== 'M' && px <= x && x <= nx) y = nx === px ? ny : py + (ny - py) * (x - px) / (nx - px);
        [px, py] = [nx, ny];
    }
    return [id, y];
}));
check('without text a line leaves below its mark', lanes(placed('a', 10, 50), placed('b', 10, 90)), [['a', 60], ['b', 100]]);
check('lines of one row of marks do not lie on each other', lanes(placed('right', 70, 50), placed('left', 10, 50.4), placed('middle', 40, 49, 12)), [['left', 47], ['middle', 49], ['right', 60]]);
check('nor do those of two rows that touch', lanes(placed('above', 10, 40), placed('left', 10, 50), placed('right', 40, 50)), [['above', 48], ['left', 50], ['right', 60]]);
// Two columns with rows of 8 and gaps of 4. The rows of the second one stand 5 lower.
const columns = [0, 1, 2, 3, 4, 5].flatMap((row) => [textRow(0, 100, 20 + row * 12), textRow(120, 220, 25 + row * 12)]);
const inColumns = layLines([placed('one', 30, 43), placed('two', 60, 43), placed('three', 160, 48), placed('far', 40, 67)], columns);
const free = (x) => Object.values(heightsAt(x, inColumns)).every((y) => y === null || !columns.some((row) => row.left < x && x < row.right && row.top < y && y < row.bottom));
check('a line runs between the rows of text, in each column', [35, 65, 99, 121, 165, 219].map(free), [true, true, true, true, true, true]);
check('lines keep their order and their distance on the way', [99, 165, 300].map((x) => {
    const heights = heightsAt(x, inColumns);
    const order = inColumns.map(({ id }) => heights[id]).filter((y) => y !== null);
    return order.every((y, index) => !index || y - order[index - 1] >= 2);
}), [true, true, true]);
// Six marks on one row, with gaps of 4 above and below it.
const three = [38, 50, 62].map((y) => textRow(0, 100, y));
const crowded = layLines([10, 20, 30, 40, 50, 60].map((right) => placed('m' + right, right, 49)), three);
const outside = crowded.flatMap(({ id }) => { const y = heightsAt(95, crowded)[id]; return three.some((row) => y > row.top && y < row.bottom) ? [id] : []; });
check('many marks of one row share the gaps on both sides of it', [outside, crowded.length], [[], 6]);
check('and no line crosses another one', [15, 25, 35, 45, 55, 95].map((x) => {
    const heights = heightsAt(x, crowded);
    const order = crowded.map(({ id }) => heights[id]).filter((y) => y !== null);
    return order.every((y, index) => !index || y - order[index - 1] >= 1.3);
}), [true, true, true, true, true, true]);
const letters = (text, x, y, more = {}) => ({ glyphs: [...text].map((letter, index) => letter === ' ' ? { loose: { x: x + index * 5, y, width: 5, height: 10 }, space: true }
    : { loose: { x: x + index * 5, y, width: 5, height: 10 }, tight: { x: x + index * 5, y: y + 2, width: 5, height: letter === 'g' ? 8 : 6 } }), ...more });
check('rows are as high as their letters, columns stay apart, and turned text has none',
    textRows([letters('no', 0, 0), letters('ng', 12, 0), letters('on on', 60, 0), letters('no', 0, 12), letters('up', 200, 0, { rotation: 90 })]),
    [{ left: 0, right: 22, top: 2, bottom: 10 }, { left: 0, right: 10, top: 14, bottom: 20 }, { left: 60, right: 85, top: 2, bottom: 8 }]);
const light = (hex) => { const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
check('each highlight color has a line that is clear on white', ['#FFCD45', '#86efac', '#93c5fd', '#f9a8d4', '#fdba74', '#c4b5fd', '#5eead4', '#fca5a5', '#d9f99d', '#cbd5e1']
    .filter((color) => !inkOf(color).startsWith('#') || 1.05 / (light(inkOf(color)) + 0.05) < 4.5), []);
check('another color is darkened', inkOf('#E44234'), 'color-mix(in srgb, #e44234 55%, #0f172a)');
check('notes, markup, shapes and ink tell their comments, page text, links and fields do not', [1, 5, 9, 11, 12, 15, 2, 3, 16, 20].map(takesComment),
    [true, true, true, true, true, true, false, false, false, false]);

check('stored PDF name Multiply blends as multiply', toDraft(mark('Multiply')).blendMode, 'multiply');
check('stored number 1 blends as multiply', toDraft(mark(1)).blendMode, 'multiply');
check('stored Normal blends as normal', toDraft(mark('Normal')).blendMode, 'normal');
check('no blend mode is normal', toDraft(mark(undefined)).blendMode, 'normal');
check('a patch with the PDF name sets multiply', toPatch({ blendMode: 'Multiply' }).blendMode, 'multiply');
check('a patch with an unknown blend mode sets none', toPatch({ blendMode: 'Sparkle' }).blendMode, undefined);
check('stored number 2 blends as screen', toDraft(mark(2)).blendMode, 'screen');
check('stored PDF name ColorDodge blends as color-dodge', toDraft(mark('ColorDodge')).blendMode, 'color-dodge');
check('stored number 15 blends as luminosity', toDraft(mark(15)).blendMode, 'luminosity');
check('every stored blend number comes back from the engine', Array.from({ length: 16 }, (_, n) =>
    toPrks({ ref: { kind: 'objectNumber', objectNumber: 1 }, subtype: 'highlight', rect: { x: 0, y: 0, width: 1, height: 1 },
        blendMode: toDraft(mark(n)).blendMode }, 0).blendMode), Array.from({ length: 16 }, (_, n) => n));
const line = { id: 'ln', type: 4, linePoints: { start: { x: 10, y: 20 }, end: { x: 110, y: 20 } },
    lineEndings: { start: 0, end: 5 }, strokeWidth: 2, strokeColor: '#E44234' };
check('a line takes its end points and endings', [toDraft(line).subtype, toDraft(line).linePoints, toDraft(line).lineEndings, toDraft(line).strokeWidth],
    ['line', line.linePoints, { start: 'none', end: 'closed-arrow' }, 2]);
check('a line without end points is not written', toDraft({ id: 'ln', type: 4, linePoints: { start: { x: 1, y: 1 } } }), null);
const lineRecord = { ref: { kind: 'objectNumber', objectNumber: 13 }, nm: 'ln', subtype: 'line', rect: { x: 8, y: 18, width: 104, height: 4 },
    linePoints: { start: { x: 10, y: 20 }, end: { x: 110, y: 20 } }, lineEndings: { start: 'none', end: 'closed-arrow' }, strokeWidth: 2, color: '#e44234' };
check('a line record stores its end points and ending numbers', [toPrks(lineRecord, 0).type, toPrks(lineRecord, 0).linePoints, toPrks(lineRecord, 0).lineEndings],
    [4, line.linePoints, { start: 0, end: 5 }]);
check('an unmoved line patches nothing', toPatch({ linePoints: line.linePoints, lineEndings: line.lineEndings, strokeWidth: 2 }, lineRecord), {});
check('a moved line end patches its end points', toPatch({ linePoints: { start: { x: 10, y: 20 }, end: { x: 90, y: 40 } } }, lineRecord).linePoints,
    { start: { x: 10, y: 20 }, end: { x: 90, y: 40 } });
check('a line record holds the line PRKS wrote', holdsWritten(lineRecord, toDraft(line)), true);
const caret = { id: 'ct', type: 14, rect: { origin: { x: 40, y: 50 }, size: { width: 12, height: 10 } }, color: '#E44234' };
check('a caret takes its box', [toDraft(caret).subtype, toDraft(caret).rect], ['caret', { x: 40, y: 50, width: 12, height: 10 }]);
check('a square keeps its blend mode', toDraft({ id: 'sq', type: 5, rect: caret.rect, blendMode: 1 }).blendMode, 'multiply');
check('a square without a blend mode states none', 'blendMode' in toDraft({ id: 'sq', type: 5, rect: caret.rect }), false);
check('a stamp is not written without its drawing', toDraft({ id: 'st', type: 13, rect: caret.rect }), null);
check('markup keeps the PRKS id and quads', [toDraft(mark(1)).nm, toDraft(mark(1)).quadPoints.length], ['a', 1]);
check('square takes its rect', toDraft({ id: 's', type: 5, rect: box(72, 400, 80, 40), strokeWidth: 1 }).rect,
    { x: 72, y: 400, width: 80, height: 40 });
check('free text uses the engine subtype name', toDraft({ id: 'f', type: 3, rect: box(1, 1, 1, 1) }).subtype, 'free-text');
check('ink takes its strokes', toDraft({ id: 'i', type: 15, inkList: [{ points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }, { points: [] }] }).inkList,
    [[{ x: 1, y: 2 }, { x: 3, y: 4 }]]);
check('ink without strokes is not written', toDraft({ id: 'i', type: 15, inkList: [] }), null);
check('ink takes bare point arrays too', toDraft({ id: 'i', type: 15, inkList: [[{ x: 5, y: 6 }]] }).inkList, [[{ x: 5, y: 6 }]]);
check('a polygon takes its vertices', toDraft({ id: 'p', type: 7, vertices: [{ x: 1, y: 1 }, { x: 4, y: 1 }, { x: 4, y: 5 }] }).vertices,
    [{ x: 1, y: 1 }, { x: 4, y: 1 }, { x: 4, y: 5 }]);
const flagged = { ...mark(1), flags: ['print', 'hidden', 'locked'] };
check('stored flags reach the draft', [toDraft(flagged).hidden, toDraft(flagged).locked, toDraft(flagged).print, toDraft(flagged).readOnly],
    [true, true, true, false]);
check('no stored flag list leaves the engine defaults', 'hidden' in toDraft(mark(1)), false);
const hiddenMark = { ref: { kind: 'objectNumber', objectNumber: 11 }, nm: 'a', subtype: 'highlight', rect: { x: 1, y: 2, width: 3, height: 4 },
    hidden: true, locked: true, print: true };
check('a flags patch clears dropped flags', [toPatch({ flags: ['print'] }, hiddenMark).hidden, toPatch({ flags: ['print'] }, hiddenMark).locked,
    'print' in toPatch({ flags: ['print'] }, hiddenMark)], [false, false, false]);
check('a record without the written lock does not hold it', holdsWritten({ ...hiddenMark, locked: false }, { locked: true }), false);
check('a stamp is not written', toDraft({ id: 't', type: 13, rect: box(1, 1, 1, 1) }), null);
const square = { ref: { kind: 'objectNumber', objectNumber: 9 }, nm: 's', subtype: 'square',
    rect: { x: 72, y: 400, width: 80, height: 40 }, strokeWidth: 1 };
check('a moved square patches its rect', toPatch({ rect: box(10, 20, 80, 40) }, square).rect, { x: 10, y: 20, width: 80, height: 40 });
check('an unmoved square patches nothing', toPatch({ rect: box(72, 400, 80, 40), strokeWidth: 1 }, square), {});
const ink = { ref: { kind: 'objectNumber', objectNumber: 10 }, nm: 'i', subtype: 'ink', rect: { x: 0, y: 0, width: 1, height: 1 },
    inkList: [[{ x: 1, y: 2 }]] };
check('changed ink strokes patch the strokes', toPatch({ inkList: [{ points: [{ x: 3, y: 4 }] }] }, ink).inkList, [[{ x: 3, y: 4 }]]);
check('a record that kept an older rect does not hold the written one',
    holdsWritten(square, { rect: { x: 10, y: 20, width: 80, height: 40 } }), false);
check('a link is not written', toDraft({ id: 'l', type: 2, rect: box(1, 1, 1, 1) }), null);
const highlight = { ref: { kind: 'objectNumber', objectNumber: 12 }, nm: 'h', subtype: 'highlight', rect: { x: 1, y: 2, width: 3, height: 4 },
    quadPoints: [{ upperLeft: { x: 1, y: 6 }, upperRight: { x: 4, y: 6 }, lowerLeft: { x: 1, y: 2 }, lowerRight: { x: 4, y: 2 } }] };
const lineAt = (x, width) => ({ upperLeft: { x, y: 10 }, upperRight: { x: x + width, y: 10 }, lowerLeft: { x, y: 20 }, lowerRight: { x: x + width, y: 20 } });
const markOf = (width, contents = '') => ({ ref: { kind: 'objectNumber', objectNumber: 5 }, nm: 'a', subtype: 'highlight', contents,
    rect: { x: 10, y: 10, width, height: 10 }, quadPoints: [lineAt(10, width)] });
const commented = { stored: { id: 'a', type: 9, rect: box(10, 10, 30, 10), segmentRects: [box(10, 10, 30, 10)], contents: 'old', custom: { prksComment: 'old' } },
    fields: { contents: 'old', quadPoints: [lineAt(10, 30)] } };
const longer = baseOf(markOf(90, 'old'), 0, commented);
check('a comment on a joined highlight keeps the new lines',
    [longer.stored.rect.size.width, longer.stored.segmentRects[0].size.width, longer.stored.custom, holdsWritten(markOf(90, 'old'), longer.fields)],
    [90, 90, { prksComment: 'old' }, true]);
check('a highlight that did not move keeps its stored object', baseOf(markOf(30, 'old'), 0, commented).stored, commented.stored);
check('a highlight PRKS did not write yet comes from the record', baseOf(markOf(30), 0, null).stored.rect, box(10, 10, 30, 10));
check('a moved highlight without segments patches its quad from the rect',
    toPatch({ rect: box(10, 20, 3, 4) }, highlight).quadPoints.map((q) => q.upperLeft), [{ x: 10, y: 20 }]);
check('a comment patch leaves the highlight where it is', 'quadPoints' in toPatch({ contents: 'x' }, highlight), false);
check('a comment held only in custom reaches the engine', toDraft({ ...mark(1), custom: { prksComment: 'Note' } }).contents, 'Note');
check('a patch of the custom comment writes the engine comment', toPatch({ custom: { prksComment: 'Later' } }, highlight).contents, 'Later');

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

const undone = { ...record, contents: 'Before' };
const savedEdit = { stored: { id: 'PRKS-1', contents: 'After', custom: { prksComment: 'After', tags: ['kept'] } },
    fields: { contents: 'After' } };
check('an undone comment keeps the other custom fields', toPrks(undone, 2, savedEdit).custom,
    { prksComment: 'Before', tags: ['kept'] });
const printOnly = { ...mark(1), flags: ['print', 'noView'] };
check('a print-only mark stays hidden on screen when drawn again',
    [toDraft(printOnly).print, toDraft(printOnly).noView, toDraft(printOnly).invisible, toDraft(printOnly).toggleNoView],
    [true, true, false, false]);
const printOnlyRecord = { ref: { kind: 'objectNumber', objectNumber: 12 }, nm: 'p', subtype: 'highlight',
    rect: { x: 1, y: 2, width: 3, height: 4 }, print: true, noView: true };
check('a print-only record keeps its flags in bit order', toPrks(printOnlyRecord, 0).flags, ['print', 'noView']);
check('a record that lost noView does not hold a print-only write',
    holdsWritten({ ...printOnlyRecord, noView: false }, toDraft(printOnly)), false);

const pageRef = { kind: 'objectNumber', objectNumber: 3 };
const two = { ...mark(1), segmentRects: [box(10, 20, 30, 5), box(8, 26, 20, 5)], author: 'Ana',
    created: new Date('2020-01-02T03:04:05Z'), modified: '2021-05-06T07:08:09' };
const loaded = importRecord(two, toDraft(two), pageRef);
check('an import record sits on its page', [loaded.page, loaded.ref.page], [pageRef, pageRef]);
check('an import record of markup bounds its quads', loaded.rect, { x: 8, y: 20, width: 32, height: 11 });
check('an import record keeps the stored author and dates',
    [loaded.author, loaded.createdAt, loaded.modifiedAt], ['Ana', '2020-01-02T03:04:05.000Z', '2021-05-06T07:08:09.000Z']);
check('an import record keeps the PRKS name', loaded.nm, 'a');
const bare = importRecord(mark(1), toDraft(mark(1)), pageRef);
check('an import record without stored attribution names none',
    [bare.author === null, bare.createdAt === null, bare.modifiedAt === null], [true, true, true]);
const boxed = { id: 's', type: 5, rect: box(72, 400, 80, 40), strokeWidth: 1 };
check('an import record of a box keeps its rect', importRecord(boxed, toDraft(boxed), pageRef).rect, { x: 72, y: 400, width: 80, height: 40 });


const quad = { upperLeft: { x: 1, y: 2 }, upperRight: { x: 4, y: 2 }, lowerLeft: { x: 1, y: 6 }, lowerRight: { x: 4, y: 6 } };
const drawn = (color, subject = null, contents = '') => ({ ref: { kind: 'objectNumber', objectNumber: 9 }, nm: 'h', subtype: 'highlight', rect: { x: 1, y: 2, width: 3, height: 4 },
    quadPoints: [quad], color, opacity: 1, blendMode: 'multiply', contents, subject, print: true });
const nameOf = (id) => ({ claim: 'Claim', question: 'Question', evidence: 'Evidence' })[id] ?? null;
/** What PRKS holds after \`custom\` and \`color\` were set on the record, and the subject the record gets. */
const set = (record, written, custom, color, naming = nameOf) => {
    const base = baseOf(record, 0, written);
    const before = base.stored;
    const { stored, subject } = subjectFor(record, before, { ...before, custom, color, strokeColor: color }, naming);
    return { subject, written: rememberMeanings({ stored, fields: { ...base.fields, color, subject }, meanings: written?.meanings }, [before, record.subject], [stored, subject]) };
};
const claim = writtenNew(drawn('#ffcd45', 'Claim'), 0, 'claim');
const held = { prksMeaning: 'claim', prksSubject: 'Claim' };
check('a new highlight holds the meaning of its color and its name as the subject', [toPrks(drawn('#ffcd45', 'Claim'), 0, claim).custom, toPrks(drawn('#ffcd45', 'Claim'), 0, claim).color], [held, '#ffcd45']);
const changed = set(drawn('#ffcd45', 'Claim'), claim, { ...held, prksMeaning: 'question', prksComment: 'Why' }, '#f9a8d4');
check('a new meaning brings its name', [changed.subject, toPrks(drawn('#f9a8d4', 'Question', 'Why'), 0, changed.written).custom], ['Question', { prksComment: 'Why', prksMeaning: 'question', prksSubject: 'Question', prksEarlierSubjects: ['Claim'] }]);
check('an undo brings the meaning back and keeps the comment', toPrks(drawn('#ffcd45', 'Claim', 'Why'), 0, changed.written).custom, { prksComment: 'Why', ...held, prksEarlierSubjects: ['Question'] });
const none = set(drawn('#ffcd45', 'Claim'), claim, { prksSubject: 'Claim' }, '#ffcd45');
check('no meaning in the same color takes the subject away', [none.subject, none.written.stored.custom], [null, { prksEarlierSubjects: ['Claim'] }]);
check('an undo and a redo of it know the two states apart', [toPrks(drawn('#ffcd45', 'Claim'), 0, none.written).custom, toPrks(drawn('#ffcd45'), 0, none.written).custom], [held, { prksEarlierSubjects: ['Claim'] }]);
const again = set(drawn('#ffcd45', 'Claim'), none.written, (({ prksMeaning: _m, ...rest }) => rest)(toPrks(drawn('#ffcd45', 'Claim'), 0, none.written).custom), '#ffcd45');
check('no meaning again after an undo takes the subject away again', [again.subject, again.written.stored.custom], [null, { prksEarlierSubjects: ['Claim'] }]);
{
    const evidence = writtenNew(drawn('#86efac', 'Evidence'), 0, 'evidence');
    const question = set(drawn('#86efac', 'Evidence'), evidence, { prksMeaning: 'question', prksSubject: 'Evidence' }, '#f9a8d4').written;
    const undone = toPrks(drawn('#86efac', 'Evidence'), 0, question).custom;
    const empty = set(drawn('#86efac', 'Evidence'), question, { ...undone, prksMeaning: undefined }, '#86efac').written;
    const last = set(drawn('#86efac'), empty, { ...empty.stored.custom, prksMeaning: 'claim' }, '#ffcd45').written;
    check('a change after an undo starts from what the highlight shows', toPrks(drawn('#86efac'), 0, last).custom.prksMeaning ?? null, null);
}
{
    const kept = (custom) => () => custom.prksSubject ?? null;
    const evidence = { prksMeaning: 'evidence', prksSubject: 'Evidence', prksEarlierSubjects: ['Claim'] };
    const newer = set(drawn('#ffcd45', 'Claim'), null, evidence, '#86efac', kept(evidence));
    check('a file that is behind takes the name of the newer meaning', [newer.subject, newer.written.stored.custom], ['Evidence', evidence]);
    const gone = { prksEarlierSubjects: ['Claim'] };
    const without = set(drawn('#ffcd45', 'Claim'), null, gone, '#ffcd45', kept(gone));
    check('and loses its name when the meaning is gone', [without.subject, without.written.stored.custom], [null, gone]);
}
const old = set(drawn('#ffcd45'), null, { prksMeaning: 'claim' }, '#ffcd45');
check('an old highlight in the color of the meaning gets it, and an undo takes it away', [old.subject, toPrks(drawn('#ffcd45'), 0, old.written).custom], ['Claim', { prksEarlierSubjects: ['Claim'] }]);
const foreign = set(drawn('#123456', 'Review later'), null, { prksMeaning: 'claim' }, '#ffcd45');
check('the subject of another program stays', [foreign.subject, foreign.written.stored.custom], ['Review later', { prksMeaning: 'claim' }]);
const cleared = set(drawn('#ffcd45', 'Review later'), foreign.written, null, '#ffcd45');
check('and stays when the meaning goes', [cleared.subject, cleared.written.stored.custom], ['Review later', null]);
check('a subject that another program changed is not of PRKS any more', set(drawn('#ffcd45', 'Mine'), { stored: { ...claim.stored }, fields: {} }, { ...held, prksMeaning: 'question' }, '#f9a8d4').subject, 'Mine');
check('a comment changes no subject', set(drawn('#ffcd45', 'Old name'), { stored: { ...claim.stored, custom: { prksMeaning: 'claim', prksSubject: 'Old name' } }, fields: {} }, { prksMeaning: 'claim', prksSubject: 'Old name', prksComment: 'x' }, '#ffcd45').subject, 'Old name');
check('a stored highlight loads with its subject', toDraft(claim.stored).subject, 'Claim');

const listed = [{ id: 'claim', name: 'Claim', icon: 'flag', color: '#ffcd45' }, { id: 'evidence', name: 'Evidence', icon: 'check', color: '#86efac' }];
const host = new HighlightMeanings({ read: () => listed, chosen: () => 'evidence', choose() {}, subscribe: () => () => {} });
check('Highlight takes the chosen color, Underline its own', [host.look('highlight').color, host.look('highlight').subject, host.look('underline').color], ['#86efac', 'Evidence', '#2563eb']);
check('a new highlight means what its color means', [host.ofNew('#FFCD45'), host.ofNew('#2563eb'), host.ofNew(null)], ['claim', null, null]);
check('a meaning the library removed has no name', [host.nameOf('claim'), host.nameOf('gone'), host.nameOf(null)], ['Claim', null, null]);
const alone = new HighlightMeanings(undefined);
check('a reader without the colors highlights in yellow without a meaning', [alone.look('highlight').color, alone.ofNew('#ffcd45'), alone.chosen()], ['#ffcd45', null, null]);
const press = (key, more = {}) => meaningKey({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...more });
check('a digit names a color, also with Shift, never with Ctrl, Alt or Cmd', [press('1'), press('8'), press('0'), press('a'), press('2', { shiftKey: true }), press('2', { ctrlKey: true }), press('2', { altKey: true }), press('2', { metaKey: true })],
    [0, 7, -1, -1, 1, -1, -1, -1]);

console.log(JSON.stringify(rows));
`;

const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', runner], {
    cwd: rootDir,
    encoding: 'utf8',
    // A zone-less engine date must read as UTC, which a UTC host cannot tell from local time.
    env: { ...process.env, TZ: 'America/New_York' },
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
