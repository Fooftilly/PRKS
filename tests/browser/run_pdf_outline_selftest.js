#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const outlinePath = path.join(rootDir, 'tools/pdf-viewer/src/outline.ts');

const runner = `
import { buildOutline, outlineKey, outlineScrollTarget, visibleOutline } from ${JSON.stringify(outlinePath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

const XYZ = (pageIndex, y) => ({ pageIndex, zoom: { mode: 1, params: { x: 72, y, zoom: 0 } }, view: [] });
const goTo = (destination) => ({ type: 'action', action: { type: 1, destination } });
const dest = (destination) => ({ type: 'destination', destination });

const bookmarks = [
    { title: 'Part One', target: goTo(XYZ(0, 756)), children: [
        { title: 'Chapter 1.1', target: goTo(XYZ(1, 756)), children: [
            { title: 'Section 1.1.1', target: goTo(XYZ(2, 392)), children: [] },
        ] },
        { title: 'Chapter 1.2', target: dest({ pageIndex: 3, zoom: { mode: 3 }, view: [700] }) },
    ] },
    { title: '  Part Two  ', target: dest({ pageIndex: 4, zoom: { mode: 2 }, view: [] }), children: [] },
    { title: '', target: { type: 'action', action: { type: 3, uri: 'https://example.com' } } },
    { title: 'Remote', target: { type: 'action', action: { type: 2, destination: XYZ(0, 10) } } },
    { title: 'Past the end', target: dest(XYZ(9, 10)) },
    { title: 'No target' },
    { title: 'Top unknown', target: dest(XYZ(1, 0)) },
];

const shape = (nodes) => nodes.map((n) => [n.id, n.level, n.title, n.pageIndex, n.top, shape(n.children)]);
const tree = buildOutline(bookmarks, 5);
check('nested outline', shape(tree), [
    ['0', 1, 'Part One', 0, 756, [
        ['0.0', 2, 'Chapter 1.1', 1, 756, [
            ['0.0.0', 3, 'Section 1.1.1', 2, 392, []],
        ]],
        ['0.1', 2, 'Chapter 1.2', 3, 700, []],
    ]],
    ['1', 1, 'Part Two', 4, null, []],
    ['2', 1, 'Untitled', null, null, []],
    ['3', 1, 'Remote', null, null, []],
    ['4', 1, 'Past the end', null, null, []],
    ['5', 1, 'No target', null, null, []],
    ['6', 1, 'Top unknown', 1, null, []],
]);
check('empty outline', buildOutline([], 3), []);
const negative = buildOutline([
    { title: 'Below origin', target: dest(XYZ(0, -400)) },
    { title: 'FitH below origin', target: dest({ pageIndex: 0, zoom: { mode: 3 }, view: [-400] }) },
    { title: 'FitH without top', target: dest({ pageIndex: 0, zoom: { mode: 3 }, view: [] }) },
], 1);
check('negative destination y is kept', negative.map((n) => n.top), [-400, -400, null]);
check('negative crop box space converts to page coordinates', outlineScrollTarget(negative[0], 792, -792), {
    pageNumber: 1,
    pageCoordinates: { x: 0, y: 400 },
});

const section = tree[0].children[0].children[0];
check('xyz target converts to page top coordinates', outlineScrollTarget(section, 792), {
    pageNumber: 3,
    pageCoordinates: { x: 0, y: 400 },
});
check('fit page target is the page top', outlineScrollTarget(tree[1], 792), { pageNumber: 5 });
check('top at the page edge is the page top', outlineScrollTarget({ ...section, top: 792 }, 792), { pageNumber: 3 });
check('top above the page clamps to the page top', outlineScrollTarget({ ...section, top: 900 }, 792), { pageNumber: 3 });
check('top below the page clamps to the page bottom', outlineScrollTarget({ ...section, top: -5 }, 792), {
    pageNumber: 3,
    pageCoordinates: { x: 0, y: 792 },
});
check('unknown page height is the page top', outlineScrollTarget(section, 0), { pageNumber: 3 });
check('crop box origin offsets the destination', outlineScrollTarget(section, 692, 100), {
    pageNumber: 3,
    pageCoordinates: { x: 0, y: 400 },
});
check('top below the crop box clamps to the page bottom', outlineScrollTarget({ ...section, top: 50 }, 692, 100), {
    pageNumber: 3,
    pageCoordinates: { x: 0, y: 692 },
});
check('unlinked entry has no target', outlineScrollTarget(tree[2], 792), null);

const ids = (list) => list.map((row) => row.node.id);
const small = buildOutline(bookmarks.slice(0, 2), 5);
check('collapsed shows top level', ids(visibleOutline(small, new Set())), ['0', '1']);
check('expanded shows children', ids(visibleOutline(small, new Set(['0']))), ['0', '0.0', '0.1', '1']);
check('collapsed parent hides expanded child', ids(visibleOutline(small, new Set(['0.0']))), ['0', '1']);
check('parents are tracked', visibleOutline(small, new Set(['0', '0.0'])).map((r) => r.parentId), [
    null, '0', '0.0', '0', null,
]);

const key = (expanded, focus, k) => {
    const result = outlineKey(small, new Set(expanded), focus, k);
    return result && { focus: result.focusId, expanded: [...result.expanded].sort(), activate: result.activate };
};
check('down moves to next row', key([], '0', 'ArrowDown'), { focus: '1', expanded: [], activate: false });
check('down stops at last row', key([], '1', 'ArrowDown'), { focus: '1', expanded: [], activate: false });
check('up stops at first row', key([], '0', 'ArrowUp'), { focus: '0', expanded: [], activate: false });
check('up enters expanded sibling', key(['0'], '1', 'ArrowUp'), { focus: '0.1', expanded: ['0'], activate: false });
check('home', key(['0'], '1', 'Home'), { focus: '0', expanded: ['0'], activate: false });
check('end', key(['0'], '0', 'End'), { focus: '1', expanded: ['0'], activate: false });
check('right expands', key([], '0', 'ArrowRight'), { focus: '0', expanded: ['0'], activate: false });
check('right on open parent enters child', key(['0'], '0', 'ArrowRight'), {
    focus: '0.0', expanded: ['0'], activate: false,
});
check('right on leaf stays', key(['0'], '0.1', 'ArrowRight'), { focus: '0.1', expanded: ['0'], activate: false });
check('left collapses', key(['0'], '0', 'ArrowLeft'), { focus: '0', expanded: [], activate: false });
check('left on child moves to parent', key(['0'], '0.1', 'ArrowLeft'), {
    focus: '0', expanded: ['0'], activate: false,
});
check('left on top-level leaf stays', key([], '1', 'ArrowLeft'), { focus: '1', expanded: [], activate: false });
check('enter activates', key(['0'], '0.1', 'Enter'), { focus: '0.1', expanded: ['0'], activate: true });
check('space activates', key([], '1', ' '), { focus: '1', expanded: [], activate: true });
check('unknown focus starts at first row', key([], 'gone', 'ArrowDown'), { focus: '1', expanded: [], activate: false });
check('other keys stay with the page', key([], '0', 'PageDown'), null);
check('empty tree owns no keys', outlineKey([], new Set(), '', 'ArrowDown'), null);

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
    console.log('FAIL  outline runner ' + (result.stderr || result.stdout));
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
