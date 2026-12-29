#!/usr/bin/env node
'use strict';

/* #2349: the word of a selection that a dictionary is asked for. */
const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const source = (name) => JSON.stringify(path.join(rootDir, 'tools/pdf-viewer/src', name));

const runner = `
import { wordToLookUp } from ${source('look-up.ts')};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

check('the signs around a word go', wordToLookUp(' “harbour,” ', false), 'harbour');
check('a short phrase over two lines', wordToLookUp('point\\nof view.', false), 'point of view');
check('signs inside a word stay', wordToLookUp("(well-known's)", false), "well-known's");
check('Cyrillic', wordToLookUp('„узрок“', false), 'узрок');
check('a sentence is no word', wordToLookUp('The harbour kept its archive.', false), '');
check('by sentence it is the last word', wordToLookUp('The harbour kept its archive.', true), 'archive');
check('a number or a sign alone', ['1890', '— …', ''].map((text) => wordToLookUp(text, false)), ['', '', '']);
check('no word is that long', wordToLookUp('a'.repeat(101), false), '');
process.stdout.write(JSON.stringify(rows));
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
let failed = 0;
if (result.status !== 0 || !rows.length) {
    failed += 1;
    console.log('FAIL  look-up runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (!ok) failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(rows.length - failed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
