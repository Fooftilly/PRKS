#!/usr/bin/env node
'use strict';

/* #2343: the sentences of a page, and the steps between them. */
const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const source = (name) => JSON.stringify(path.join(rootDir, 'tools/pdf-viewer/src', name));

const runner = `
import { textBlocks } from ${source('reading-text.ts')};
import { sentenceInView, sentencesOf } from ${source('sentences.ts')};
import { outlinesOf } from ${source('sentence-outline.ts')};
import { SentenceWalk, sentenceMove } from ${source('sentence-walk.ts')};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

const texts = (text) => sentencesOf([{ text, at: Array.from(text, (_, index) => index) }]).map((each) => each.text);
check('sentences end at their signs',
    texts('The first one. Is this the second? “It is!” Then a fourth…  And the last'),
    ['The first one.', 'Is this the second?', '“It is!”', 'Then a fourth…', 'And the last']);
check('an abbreviation, an initial and a lower case word go on',
    texts('See pp. 12 and cf. Smith, M. A. Jones et al. Later (ed. Brown) vs. others. J. Smith agrees.'),
    ['See pp. 12 and cf. Smith, M. A. Jones et al. Later (ed. Brown) vs. others.', 'J. Smith agrees.']);
check('a number with a point is not an end', texts('It grew by 4.5 percent. In 1890. Then less.'),
    ['It grew by 4.5 percent.', 'In 1890.', 'Then less.']);
check('the number of a footnote stays with its sentence', texts('So he wrote.12 Next he left.” [3] It ended.”4 Yes.'),
    ['So he wrote.12', 'Next he left.”', '[3] It ended.”4', 'Yes.']);
check('Cyrillic', texts('Прва реченица. Друга је краћа, нпр. ова. Трећа!'), ['Прва реченица.', 'Друга је краћа, нпр. ова.', 'Трећа!']);
check('Chinese', texts('第一句。第二句！'), ['第一句。', '第二句！']);
check('a page number is no sentence', texts('17'), []);
check('text without letters after a sentence is left out', texts('The end. * * *'), ['The end.']);
check('a Chinese word is a character', sentencesOf([{ text: '第一句。', at: [4, 5, 6, 7] }])[0].words,
    [{ text: '第', end: 5 }, { text: '一', end: 6 }, { text: '句', end: 7 }, { text: '。', end: 8 }]);

{
    // The first sentence goes from the foot of the left column to the head of the right one.
    const places = [[40, 300], [40, 320], [270, 20], [270, 40], [270, 180], [270, 200]];
    const box = (start, end) => {
        const chosen = places.slice(start, end);
        const x = Math.min(...chosen.map((at) => at[0]));
        const y = Math.min(...chosen.map((at) => at[1]));
        return { x, y, width: Math.max(...chosen.map((at) => at[0])) - x + 10, height: Math.max(...chosen.map((at) => at[1])) - y + 10 };
    };
    const inView = (y) => sentenceInView([{ start: 0, end: 4 }, { start: 4, end: 6 }], box, { x: 250, y, width: 100, height: 30 });
    check('the space between two columns belongs to no sentence', [inView(30), inView(195), inView(100)], [0, 1, -1]);
}

const page = (lines) => {
    const chars = [];
    for (const [text, x, y] of lines) {
        [...text].forEach((char, at) => chars.push([char, {
            upperLeft: { x: x + at * 5, y }, upperRight: { x: x + at * 5 + 5, y },
            lowerLeft: { x: x + at * 5, y: y + 10 }, lowerRight: { x: x + at * 5 + 5, y: y + 10 },
        }]));
        chars.push(['', null], ['\\n', null]);
    }
    return { charCount: chars.length, charText: (at) => chars[at]?.[0] ?? '', charQuad: (at) => chars[at]?.[1] ?? null };
};
const onPage = (lines) => sentencesOf(textBlocks(page(lines)));
const LEFT = ['The harbour clerks understood the consti-', 'tution of the old port. Their books hold', 'the names of the ships and of the crews.'];
const RIGHT = ['Nobody read them for a long time, because', 'the building stood empty for many years.', 'Then a student found the key in a drawer.'];
const columns = [...LEFT.map((text, at) => [text, 50, at * 12]), ...RIGHT.map((text, at) => [text, 320, at * 12])];
const found = onPage(columns);
check('a sentence goes over the ends of lines, and the columns stay apart', found.map((each) => each.text), [
    'The harbour clerks understood the constitution of the old port.',
    'Their books hold the names of the ships and of the crews.',
    'Nobody read them for a long time, because the building stood empty for many years.',
    'Then a student found the key in a drawer.',
]);
const raw = columns.map(([text]) => text + ' \\n').join('');
check('the places are those of the page', found.slice(0, 2).map((each) => raw.slice(each.start, each.end)), [
    'The harbour clerks understood the consti- \\ntution of the old port.',
    'Their books hold \\nthe names of the ships and of the crews.',
]);
check('the end of each word is its place on the page', found[0].words.slice(5, 8).map((word) => [word.text, raw.slice(0, word.end).slice(-6)]),
    [['constitution', 'tution'], ['of', 'ion of'], ['the', 'of the']]);

const pages = [
    onPage([['One is here. Two is here.', 50, 0]]), [], [], onPage([['Three is here. Four', 50, 0]]),
];
const walk = new SentenceWalk(() => pages.length, async (at) => pages[at]);
const at = async () => {
    const { start, end } = await walk.range();
    return [start.page, start.index, end.page, end.index];
};
const go = async (...moves) => {
    const answers = [];
    for (const move of moves) answers.push(await walk.move(move));
    return [answers.every(Boolean), await at()];
};
check('nothing is selected before the start', [await walk.move('next'), await walk.range()], [false, null]);
await walk.startAt({ page: 0, sentence: 0 });
check('the first sentence', await at(), [0, 0, 0, 12]);
check('there is nothing before it', await go('previous'), [false, [0, 0, 0, 12]]);
check('the next sentence', await go('next'), [true, [0, 13, 0, 25]]);
check('one more goes over pages without text', await go('more'), [true, [0, 13, 3, 14]]);
check('one word more, then one less', await go('longer'), [true, [0, 13, 3, 19]]);
check('there is nothing after it', await go('longer'), [false, [0, 13, 3, 19]]);
check('one sentence less', await go('less', 'less'), [true, [0, 13, 0, 25]]);
check('one word less', await go('shorter'), [true, [0, 13, 0, 19]]);
check('the last word of the selection', (await walk.ending()).word, 'is');
check('the first word stays', [await go('shorter'), await go('shorter')], [[true, [0, 13, 0, 16]], [false, [0, 13, 0, 16]]]);
check('one more completes the sentence first', await go('more'), [true, [0, 13, 0, 25]]);
check('the next sentence starts anew', await go('more', 'next'), [true, [3, 15, 3, 19]]);
check('and the one before the selection', await go('previous', 'previous'), [true, [0, 13, 0, 25]]);

const line = (x, y, width) => ({ x, y, width, height: 10 });
check('no lines, no frame', outlinesOf([]), []);
check('lines under each other share a frame, and a column has its own',
    outlinesOf([line(60, 0, 40), line(50, 12, 50), line(120, 0, 30)]),
    ['M100 0L100 11L100 11L100 22L50 22L50 11L60 11L60 0Z', 'M150 0L150 10L120 10L120 0Z']);
check('a line that starts after the end of the next one stands alone', outlinesOf([line(80, 0, 20), line(0, 12, 70)]).length, 2);

const press = (key, more = {}) => sentenceMove({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...more });
check('the keys', [press('ArrowDown'), press('ArrowUp', { shiftKey: true }), press('ArrowRight'), press('ArrowRight', { shiftKey: true }),
    press('ArrowDown', { altKey: true }), press('PageDown')], ['next', 'less', 'longer', null, null, null]);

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
let failed = 0;
if (result.status !== 0 || !rows.length) {
    failed += 1;
    console.log('FAIL  sentences runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (!ok) failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(rows.length - failed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
