#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const mapPath = path.join(rootDir, 'tools/pdf-viewer/src/document-map.ts');

const runner = `
import { chapterAt, chaptersOf, joinMarks, markAt, markColors } from ${JSON.stringify(mapPath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

const node = (title, pageIndex, top = null, children = []) => ({ title, pageIndex, top, children });
// Ten pages, each 100 high.
const placeOf = (pageIndex, top) => (pageIndex < 10 ? (pageIndex * 100 + top) / 1000 : null);
const chapters = chaptersOf(
    [node('One', 1, null, [node('Inside', 2)]), node('Figures', 0, 50), node('Web', null), node('Two', 6, 25), node('Gone', 40)],
    placeOf,
);
check('chapters stand by their place in the file, the last one up to its end', chapters, [
    { title: 'Figures', from: 0.05, to: 0.1 },
    { title: 'One', from: 0.1, to: 0.625 },
    { title: 'Two', from: 0.625, to: 1 },
]);
check('no chapter before the first', chapterAt(chapters, 0.01), null);
check('chapter of a place', [0.05, 0.6, 1].map((at) => chapterAt(chapters, at).title), ['Figures', 'One', 'Two']);
check('no outline', chaptersOf([], placeOf), []);

const joined = joinMarks([0.5, 0.1, 0.102, 0.505, 0.11].map((at) => ({ at })), 1000);
check('near marks are joined, in the order of the file', joined.map(({ at, items }) => [at, items.length]), [[100, 2], [110, 1], [500, 2]]);
check('a run of near marks does not become one mark', joinMarks(Array.from({ length: 64 }, (_, at) => ({ at: at / 64 })), 128).length, 22);
check('mark under the pointer', [94, 97, 106, 109, 130].map((y) => markAt(joined, y, 5)?.at ?? null), [null, 100, 100, 110, null]);
check('the lower edge of a mark is still that mark', markAt([{ at: 100, items: [] }, { at: 106, items: [] }], 104, 5).at, 100);

check('one color', markColors(['#111111', '#111111']), '#111111');
check('colors side by side', markColors(['red', 'blue', 'red', 'red']), 'linear-gradient(to right, red 0.0% 75.0%, blue 75.0% 100.0%)');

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
    console.log('FAIL  document map runner ' + (result.stderr || result.stdout));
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
