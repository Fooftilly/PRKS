#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const modulePath = path.join(rootDir, 'tools/pdf-viewer/src/page-labels.ts');

const runner = `
import { pageLabel, pageName, pageText, resolvePageQuery, usablePageLabels } from ${JSON.stringify(modulePath)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

const book = ['Cover', 'i', 'ii', '', '1', '2', '12a', '3', '1', 'A-1'];

check('labels are kept in page order', usablePageLabels(book), book);
check('no label on any page is no labels', usablePageLabels(['', ' ', '']), null);
check('not a list is no labels', usablePageLabels('i'), null);
check('a value that is not text is a blank label', usablePageLabels(['i', 7, null]), ['i', '', '']);

check('label of a page', pageLabel(book, 2), 'i');
check('label of a blank page', pageLabel(book, 4), '');
check('label past the end', pageLabel(book, 40), '');
check('label without labels', pageLabel(null, 2), '');
check('text without labels is the position', pageText(null, 4), '4');
check('text of a labelled page', pageText(book, 3), 'ii');
check('text of a blank page marks the position', pageText(book, 4), '#4');
check('name of a labelled page', pageName(book, 7), 'page 12a, PDF page 7');
check('name of a blank page', pageName(book, 4), 'PDF page 4');

const total = book.length;
const go = (text, labels = book, count = total) => resolvePageQuery(text, labels, count);
check('unique label', go('ii'), { kind: 'page', page: 3 });
check('a number is a label, not the position', go('2'), { kind: 'page', page: 6 });
check('duplicate label asks', go('1'), { kind: 'choose', pages: [5, 9] });
check('label with a suffix', go('12a'), { kind: 'page', page: 7 });
check('prefixed label', go('A-1'), { kind: 'page', page: 10 });
check('case folds when no exact label', go('cover'), { kind: 'page', page: 1 });
check('exact case wins', go('I', ['I', 'i'], 2), { kind: 'page', page: 1 });
check('folded case can be ambiguous', go('II', ['ii', 'Ii'], 2), { kind: 'choose', pages: [1, 2] });
check('spaces around the text', go('  ii '), { kind: 'page', page: 3 });
check('hash is the position', go('#2'), { kind: 'page', page: 2 });
check('pdf is the position', go('PDF 4'), { kind: 'page', page: 4 });
check('position past the end', go('#11'), { kind: 'none' });
check('position zero', go('#0'), { kind: 'none' });
check('number without that label is not the position', go('10'), { kind: 'none' });
check('number without label past the end', go('99'), { kind: 'none' });
check('unknown label', go('xiv'), { kind: 'none' });
check('empty text', go('   '), { kind: 'none' });
check('no pages', go('1', book, 0), { kind: 'none' });
check('labels past the page count are ignored', go('A-1', book, 9), { kind: 'none' });

const marks = ['Cover', 'i', '#2', 'PDF 2', '1', '#6'];
check('a label that reads as a position asks', go('#2', marks, 6), { kind: 'choose', pages: [2, 3] });
check('a pdf label that reads as a position asks', go('PDF 2', marks, 6), { kind: 'choose', pages: [2, 4] });
check('a folded label that reads as a position asks', go('pdf 2', marks, 6), { kind: 'choose', pages: [2, 4] });
check('a label that is its own position', go('#6', marks, 6), { kind: 'page', page: 6 });
check('a position label past the end is the label', go('#6', ['#6', 'i'], 2), { kind: 'page', page: 1 });
check('a position with no such label', go('#5', marks, 6), { kind: 'page', page: 5 });

check('no labels: number', go('4', null), { kind: 'page', page: 4 });
check('no labels: number clamps high', go('99', null), { kind: 'page', page: 10 });
check('no labels: number clamps low', go('0', null), { kind: 'page', page: 1 });
check('no labels: text', go('iv', null), { kind: 'none' });
check('no labels: hash', go('#3', null), { kind: 'page', page: 3 });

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
    console.log('FAIL  page label runner ' + (result.stderr || result.stdout));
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
