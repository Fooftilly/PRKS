#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const outlinePath = path.join(rootDir, 'tools/pdf-viewer/src/outline.ts');

const runner = `
import { buildOutline, outlineChapters, outlineKey, readOutline, visibleOutline } from ${JSON.stringify(outlinePath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

const XYZ = (page, y) => ({ kind: 'xyz', page, x: 72, y, zoom: null });
const goTo = (destination) => ({ kind: 'goto', destination });

const bookmarks = [
    { title: 'Part One', target: goTo(XYZ(0, 36)), children: [
        { title: 'Chapter 1.1', target: goTo(XYZ(1, 36)), children: [
            { title: 'Section 1.1.1', target: goTo(XYZ(2, 400)), children: [] },
        ] },
        { title: 'Chapter 1.2', target: goTo({ kind: 'fitH', page: 3, y: 92 }) },
    ] },
    { title: '  Part Two  ', target: goTo({ kind: 'fit', page: 4 }), children: [] },
    { title: '', target: { kind: 'uri', uri: 'https://example.com' } },
    { title: 'Remote', target: { kind: 'remoteGoto', destination: XYZ(0, 10) } },
    { title: 'Past the end', target: goTo(XYZ(9, 10)) },
    { title: 'No target' },
    { title: 'Top unknown', target: goTo(XYZ(1, null)) },
];

const childrenOf = (item) => item.children || [];
const pageIndexOf = (count) => (page) => (typeof page === 'number' && page < count ? page : -1);
const shape = (nodes) => nodes.map((n) => [n.id, n.level, n.title, n.pageIndex, n.top, shape(n.children)]);
const tree = buildOutline(bookmarks, childrenOf, pageIndexOf(5));
check('nested outline', shape(tree), [
    ['0', 1, 'Part One', 0, 36, [
        ['0.0', 2, 'Chapter 1.1', 1, 36, [
            ['0.0.0', 3, 'Section 1.1.1', 2, 400, []],
        ]],
        ['0.1', 2, 'Chapter 1.2', 3, 92, []],
    ]],
    ['1', 1, 'Part Two', 4, null, []],
    ['2', 1, 'Untitled', null, null, []],
    ['3', 1, 'Remote', null, null, []],
    ['4', 1, 'Past the end', null, null, []],
    ['5', 1, 'No target', null, null, []],
    ['6', 1, 'Top unknown', 1, null, []],
]);
check('linked entry keeps its page reference', tree[0].children[0].page, 1);
check('unlinked entry has no page reference', tree[2].page, null);
check('empty outline', buildOutline([], childrenOf, pageIndexOf(3)), []);

const ids = (list) => list.map((row) => row.node.id);
const small = buildOutline(bookmarks.slice(0, 2), childrenOf, pageIndexOf(5));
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

const source = (list) => ({
    ensureLoaded: async () => {},
    getChildren: (ref) => (ref ? ref.children || [] : list).map((item) => ({ ...item, ref: item })),
});
const chapters = async (list) => outlineChapters(await readOutline(source(list), { getPageIndex: pageIndexOf(5) }));
check('chapters are the first level', await chapters(bookmarks.slice(0, 2)), [
    { title: 'Part One', pageIndex: 0 }, { title: 'Part Two', pageIndex: 4 },
]);
check('one entry around the outline is no chapter', await chapters([{ title: 'The Book', children: bookmarks.slice(0, 1) }]), [
    { title: 'Chapter 1.1', pageIndex: 1 }, { title: 'Chapter 1.2', pageIndex: 3 },
]);
check('no outline', await chapters([]), []);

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
