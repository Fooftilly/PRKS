#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const rootDir = path.resolve(__dirname, '../..');
const joinPath = path.join(rootDir, 'tools/pdf-viewer/src/markup-join.ts');

const runner = `
import { planJoin } from ${JSON.stringify(pathToFileURL(joinPath).href)};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });
const at = (x, y) => ({ x, y });
/** Words from x0 to x1 on a line; lines are 14 points apart and 15 high, so neighbours overlap a little. */
const words = (line, x0, x1) => ({ upperLeft: at(x0, line * 14), upperRight: at(x1, line * 14), lowerLeft: at(x0, line * 14 + 15), lowerRight: at(x1, line * 14 + 15) });
/** The same words on a page turned by a quarter. */
const turn = (q) => Object.fromEntries(Object.entries(q).map(([corner, p]) => [corner, at(100 - p.y, p.x)]));
const lines = (quads) => quads.map((q) => [q.upperLeft.y / 14, q.upperLeft.x, q.upperRight.x].map((n) => Math.round(n * 100) / 100));
const mark = (ref, quads, commented = false) => ({ ref, quads, commented });
const shape = (plan) => ({ ...plan, ...(plan.quads ? { quads: lines(plan.quads) } : {}) });
const plan = (selected, held) => shape(planJoin(selected, held));

check('text without markup is new', plan([words(0, 0, 50)], []), { kind: 'new' });
check('the next word on the line is new', plan([words(0, 50, 80)], [mark('a', [words(0, 0, 50.2)])]), { kind: 'new' });
check('the line below is new', plan([words(1, 0, 50)], [mark('a', [words(0, 0, 50)])]), { kind: 'new' });
check('the same text is inside', plan([words(0, 0, 50)], [mark('a', [words(0, 0, 50)])]), { kind: 'inside', ref: 'a' });
check('a part of the text is inside', plan([words(1, 10, 20)], [mark('a', [words(0, 0, 50), words(1, 0, 50)])]), { kind: 'inside', ref: 'a' });
check('a line marked in two parts that touch holds the text', plan([words(0, 10, 90)], [mark('a', [words(0, 0, 50), words(0, 50, 100)])]), { kind: 'inside', ref: 'a' });
check('text past the end extends it', plan([words(0, 30, 80)], [mark('a', [words(0, 0, 50)])]), { kind: 'extend', ref: 'a', quads: [[0, 0, 80]], absorbed: [] });
check('text around it extends it to both sides', plan([words(0, 0, 90)], [mark('a', [words(0, 30, 50)])]), { kind: 'extend', ref: 'a', quads: [[0, 0, 90]], absorbed: [] });
check('lines before it stay before it', plan([words(0, 40, 100), words(1, 0, 100), words(2, 0, 60)], [mark('a', [words(2, 0, 100), words(3, 0, 20)])]),
    { kind: 'extend', ref: 'a', quads: [[0, 40, 100], [1, 0, 100], [2, 0, 100], [3, 0, 20]], absorbed: [] });
check('lines after it stay after it', plan([words(1, 10, 100), words(2, 0, 100), words(3, 0, 5)], [mark('a', [words(0, 0, 100), words(1, 0, 30)])]),
    { kind: 'extend', ref: 'a', quads: [[0, 0, 100], [1, 0, 100], [2, 0, 100], [3, 0, 5]], absorbed: [] });
check('text between two marks joins them', plan([words(0, 20, 80)], [mark('a', [words(0, 0, 30)]), mark('b', [words(0, 70, 100)])]),
    { kind: 'extend', ref: 'a', quads: [[0, 0, 100]], absorbed: ['b'] });
check('the mark with the comment stays', plan([words(0, 20, 80)], [mark('a', [words(0, 0, 30)]), mark('b', [words(0, 70, 100)], true)]),
    { kind: 'extend', ref: 'b', quads: [[0, 0, 100]], absorbed: ['a'] });
check('a second comment is not lost', plan([words(0, 20, 80)], [mark('a', [words(0, 0, 30)], true), mark('b', [words(0, 70, 100)], true)]),
    { kind: 'extend', ref: 'a', quads: [[0, 0, 80]], absorbed: [] });
check('a mark elsewhere is not touched', plan([words(0, 30, 80)], [mark('x', [words(5, 0, 100)]), mark('a', [words(0, 0, 50)])]).ref, 'a');
const turned = planJoin([turn(words(0, 30, 80))], [mark('a', [turn(words(0, 0, 50))])]);
check('turned text joins along its own line', turned.quads?.map((q) => [q.upperLeft, q.upperRight, q.lowerLeft].map((p) => [Math.round(p.x), Math.round(p.y)])), [[[100, 0], [100, 80], [85, 0]]]);
check('turned text of the next line is new', planJoin([turn(words(1, 0, 50))], [mark('a', [turn(words(0, 0, 50))])]).kind, 'new');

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
    console.log('FAIL  markup join runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
