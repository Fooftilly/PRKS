#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '../..');
const modelPath = path.join(rootDir, 'tools/pdf-viewer/src/annotation-model.ts');

const runner = `
import { annotationId, baseOf, holdsWritten, importRecord, meaningOf, rememberMeanings, toDraft, toPatch, toPrks, writtenNew } from ${JSON.stringify(pathToFileURL(modelPath).href)};
import { HighlightMeanings, savedSubject } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(modelPath), 'markup.ts')).href)};
import { meaningKey } from ${JSON.stringify(pathToFileURL(path.join(path.dirname(modelPath), 'reading-keys.ts')).href)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const box = (x, y, width, height) => ({ origin: { x, y }, size: { width, height } });
const mark = (blendMode) => ({ id: 'a', type: 9, rect: box(1, 2, 3, 4), segmentRects: [box(1, 2, 3, 4)], color: '#FFCD45', blendMode });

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
const drawn = (color, contents = '') => ({ ref: { kind: 'objectNumber', objectNumber: 9 }, nm: 'h', subtype: 'highlight', rect: { x: 1, y: 2, width: 3, height: 4 },
    quadPoints: [quad], color, opacity: 1, blendMode: 'multiply', contents, print: true });
const claim = writtenNew(drawn('#ffcd45'), 0, 'claim');
check('a new highlight holds the meaning of its color', [toPrks(drawn('#ffcd45'), 0, claim).custom, toPrks(drawn('#ffcd45'), 0, claim).color], [{ prksMeaning: 'claim' }, '#ffcd45']);
const asked = { ...claim.stored, color: '#f9a8d4', strokeColor: '#f9a8d4', contents: 'Why', custom: { prksMeaning: 'question', prksComment: 'Why' } };
const changed = rememberMeanings({ stored: asked, fields: { ...claim.fields, color: '#f9a8d4', contents: 'Why' }, meanings: claim.meanings }, claim.stored, asked);
check('a changed highlight holds the new meaning', meaningOf(toPrks(drawn('#f9a8d4', 'Why'), 0, changed)), 'question');
check('an undo of the color brings its meaning back and keeps the comment', toPrks(drawn('#ffcd45', 'Why'), 0, changed).custom, { prksComment: 'Why', prksMeaning: 'claim' });
const old = { id: 'h', type: 9, color: '#ffcd45', custom: null };
const named = rememberMeanings({ stored: { ...old, color: '#86efac', custom: { prksMeaning: 'evidence' } }, fields: { color: '#86efac' } }, old, { ...old, color: '#86efac', custom: { prksMeaning: 'evidence' } });
check('an undo to a highlight without a meaning leaves none', toPrks(drawn('#ffcd45'), 0, named).custom, null);
check('a highlight in a color PRKS never wrote keeps what is stored', toPrks(drawn('#123456'), 0, named).custom, { prksMeaning: 'evidence' });

const listed = [{ id: 'claim', name: 'Claim', icon: 'flag', color: '#ffcd45' }, { id: 'evidence', name: 'Evidence', icon: 'check', color: '#86efac' }];
const host = new HighlightMeanings({ read: () => listed, chosen: () => 'evidence', choose() {}, subscribe: () => () => {} });
check('Highlight takes the chosen color, Underline its own', [host.look('highlight').color, host.look('underline').color], ['#86efac', '#2563eb']);
check('a new highlight means what its color means', [host.ofNew('#FFCD45'), host.ofNew('#2563eb'), host.ofNew(null)], ['claim', null, null]);
check('a meaning the library removed has no name', [host.nameOf('claim'), host.nameOf('gone'), host.nameOf(null)], ['Claim', null, null]);
const alone = new HighlightMeanings(undefined);
check('a reader without the colors highlights in yellow without a meaning', [alone.look('highlight').color, alone.ofNew('#ffcd45'), alone.chosen()], ['#ffcd45', null, null]);
check('the saved file names the meaning of an own highlight', [savedSubject('Claim', null, true), savedSubject('Claim', 'Evidence', true), savedSubject(null, 'Claim', true)], ['Claim', 'Claim', null]);
check('the saved file keeps the subject another program wrote', [savedSubject('Claim', 'Highlight', false), savedSubject('Claim', null, false), savedSubject(null, 'Highlight', false)], ['Highlight', 'Claim', 'Highlight']);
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
