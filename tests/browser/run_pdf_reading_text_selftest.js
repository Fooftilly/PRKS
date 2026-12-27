#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
const modulePath = path.join(rootDir, 'tools/pdf-viewer/src/reading-text.ts');

const runner = `
import { readingText } from ${JSON.stringify(modulePath)};
import { charRangesUnder } from ${JSON.stringify(path.join(rootDir, 'tools/pdf-viewer/src/passage-selection.ts'))};
const rows = [];
const check = (name, got, want) => rows.push({ name, got, want });

const CHAR = 5;
const STEP = 12;
/** A page of lines { text, x, y, size, turned }. A line that ends with ~ lost its hyphen in the engine. */
function page(lines) {
    const chars = [];
    lines.forEach((line, at) => {
        const size = line.size || 1;
        const cut = line.text.endsWith('~');
        const place = (u, v) => (line.turned ? { x: 700 - v, y: u } : { x: u, y: v });
        [...line.text].forEach((char, index) => {
            const u = (line.x || 50) + index * CHAR * size;
            const v = line.y;
            chars.push([cut && index === line.text.length - 1 ? '' : char, {
                upperLeft: place(u, v), upperRight: place(u + CHAR * size, v),
                lowerLeft: place(u, v + 10 * size), lowerRight: place(u + CHAR * size, v + 10 * size),
            }]);
        });
        if (!cut && at < lines.length - 1) chars.push(['', null], ['\\n', null]);
    });
    return { charCount: chars.length, charText: (i) => chars[i]?.[0] ?? '', charQuad: (i) => chars[i]?.[1] ?? null };
}
/** The text broken like a typesetter does it: a line takes each word that fits in \`width\` characters. */
function broken(text, width, { x = 50, y = 0, first = 0, ...rest } = {}) {
    const lines = [''];
    for (const word of text.split(' ')) {
        const room = width - (lines.length === 1 ? first : 0);
        const longer = lines[lines.length - 1] ? lines[lines.length - 1] + ' ' + word : word;
        if (longer.length <= room) lines[lines.length - 1] = longer;
        else lines.push(word);
    }
    return lines.map((line, at) => ({ text: line, x: x + (at ? 0 : first * CHAR), y: y + at * STEP, ...rest }));
}
const lines = (texts, { x = 50, y = 0, ...rest } = {}) => texts.map((text, at) => ({ text, x, y: y + at * STEP, ...rest }));
const below = (list, gap = 0) => list[list.length - 1].y + STEP + gap;
const all = (...pages) => readingText(pages.map((one) => ({ page: one, ranges: [{ start: 0, count: Infinity }] })));

const FIRST = 'The harbour records were kept by a small number of clerks who knew the old rules of the port, and their books '
    + 'describe the first offices and the fleet of the coast.';
const SECOND = 'Nobody read them for a long time, because the building stood empty and the papers were damp and hard to read.';
const first = broken(FIRST, 48);

check('the lines of a paragraph are one line', all(page(first)), FIRST);
check('an empty line separates two paragraphs',
    all(page([...first, ...broken(SECOND, 48, { y: below(first, 9) })])), FIRST + '\\n\\n' + SECOND);
const indented = broken(FIRST, 48, { first: 3 });
check('an indented first line starts a paragraph',
    all(page([...indented, ...broken(SECOND, 48, { first: 3, y: below(indented) })])), FIRST + '\\n\\n' + SECOND);
check('a sentence that ends early and a capital below start a paragraph',
    all(page([...first, ...broken(SECOND, 48, { y: below(first) })])), FIRST + '\\n\\n' + SECOND);
check('a paragraph on a turned page is one line', all(page(broken(FIRST, 48, { turned: true }))), FIRST);
check('a paragraph cut by hand is joined when a cut word shows that it is prose',
    all(page([...lines(['The records were kept by a number of clerks who understood the consti~', 'tution of the port and its long-standing',
        'rules. Their well-known books describe the', 'first offices and the fleet of the coast.']),
    ...lines(['A second paragraph starts here and ends', 'after two lines.'], { y: 70 })])),
    'The records were kept by a number of clerks who understood the constitution of the port and its long-standing rules. '
    + 'Their well-known books describe the first offices and the fleet of the coast.\\n\\n'
    + 'A second paragraph starts here and ends after two lines.');

const verse = ['The morning came with little light,', 'And all the boats were on the sand,', 'We heard the engines through the night,',
    'But no one walked along the land.'];
check('verse keeps its lines and its stanzas',
    all(page([...lines(verse), ...lines(verse, { y: 60 })])), verse.join('\\n') + '\\n\\n' + verse.join('\\n'));
const free = ['the boats', 'came in', 'with a load of salt and flour', 'and', 'nobody waited'];
check('verse without capitals keeps its lines', all(page(lines(free))), free.join('\\n'));
check('verse between paragraphs keeps its lines',
    all(page([...first, ...lines(free, { x: 80, y: below(first, 9) }), ...broken(SECOND, 48, { y: 200 })])),
    [FIRST, free.join('\\n'), SECOND].join('\\n\\n'));

const intro = broken('What the clerks wrote down each morning in the books of the harbour before the first ships came in:', 48);
const item = broken('goods that were sold in the market of the town and in the villages around it', 44, { x: 60, y: below(intro) + STEP });
check('a list keeps its items, and an item over two lines is one line',
    all(page([...intro, { text: '\\u2022 ships that came', y: below(intro) }, { ...item[0], x: 50, text: '\\u2022 ' + item[0].text },
        ...item.slice(1), { text: '1. first thing', y: below(item) }, { text: '2. second thing', y: below(item) + STEP }])),
    [intro.map((line) => line.text).join(' '), '\\u2022 ships that came', '\\u2022 ' + item.map((line) => line.text).join(' '),
        '1. first thing', '2. second thing'].join('\\n'));
check('a date at the start of a line stays in its sentence',
    all(page(broken('The council of the town met in the old building on the 12. maja and wrote a letter that nobody answered.', 55))),
    'The council of the town met in the old building on the 12. maja and wrote a letter that nobody answered.');
check('a heading keeps its line',
    all(page([{ text: 'Records', y: 0, size: 1.6 }, ...broken(FIRST, 48, { y: 30 })])), 'Records\\n\\n' + FIRST);
const table = ['Year        Ships        Goods', '1890        12           flour', '1891        14           salt'];
check('a table keeps its rows', all(page(lines(table))), table.join('\\n'));
const cells = ['semi-supervised', 'semi-supervised', 'semi-supervised', 'semi-supervised'];
check('equal cells below each other keep their lines', all(page(lines(cells))), cells.join('\\n'));
const source = broken('[1] A. Writer and B. Reader. On the books of a harbour and on the people who kept them. In a volume of papers, 1999.', 48);
check('an entry of a bibliography is one line',
    all(page([...source, ...source.map((line) => ({ ...line, y: line.y + below(source) }))])),
    [source, source].map((entry) => entry.map((line) => line.text).join(' ')).join('\\n'));
const code = ['for name in names:', '    print(name)', 'print("done")'];
check('code keeps its lines', all(page(lines(code))), code.join('\\n'));
for (const equal of [
    ['print("synthetic first message")', 'print("synthetic other message")', 'print("synthetic final message")'],
    ['first_total = count_of(first_list)', 'other_total = count_of(other_list)', 'final_total = count_of(final_list)'],
    ['let firstTotal = countOf(firstList);', 'let otherTotal = countOf(otherList);', 'let finalTotal = countOf(finalList);'],
]) check('code whose lines end at one edge keeps its lines: ' + equal[0], all(page(lines(equal))), equal.join('\\n'));
check('prose with a semicolon is joined', all(page(broken(FIRST.replace(/,/g, ';'), 48))), FIRST.replace(/,/g, ';'));

const left = lines(['The first column has a sentence that is cut at', 'the end of the column because there is not much',
    'room for the words that come after the longest']);
const right = lines(['line of it, and so it goes on in the second', 'column until the end of the sentence.'], { x: 320 });
const over = [...left, ...right].map((line) => line.text).join(' ');
check('a sentence goes on in the next column', all(page([...left, ...right])), over);
check('a sentence goes on on the next page', all(page(left), page(lines(right.map((line) => line.text)))), over);
check('a new page that starts with a capital keeps the break',
    all(page(left), page(broken(SECOND, 48))), left.map((line) => line.text).join(' ') + '\\n' + SECOND);
check('a word that is cut at the end of a page is whole',
    all(page(lines(['The first page has a sentence that is cut at the', 'end of the page, inside a long word: the consti-'])),
        page(lines(['tution of the port and of the town around it, as', 'the clerks wrote it.']))),
    'The first page has a sentence that is cut at the end of the page, inside a long word: the constitution of the port '
    + 'and of the town around it, as the clerks wrote it.');

check('a hyphen of the word itself stays when the page has the word whole',
    all(page(lines(['A well-known rule is a rule that all know well~', 'known as it is.']))),
    'A well-known rule is a rule that all know well-known as it is.');
check('a hyphen before a capital stays', all(page(lines(['It was the end of the first Anglo~', 'American council.']))),
    'It was the end of the first Anglo-American council.');

const whole = page(first);
const from = 'The harbour '.length;
check('a part of a paragraph reads like the whole one',
    readingText([{ page: whole, ranges: [{ start: from, count: 80 }] }]).startsWith('records were kept by a small number of clerks'), true);
for (const table of [
    ['1890  12000  2400000', '1891  14000  2800000', '1892  16000  3200000'],
    ['Ships 1890 12,000 45.5%', 'Ports 1891 14,000 47.1%', 'Crews 1892 16,000 49.8%'],
]) check('the rows of a table with small gaps stay: ' + table[0], all(page(lines(table))), table.join('\\n'));
const YEARS = 'The harbour of the old port had 12 ships in 1890 and 14 in 1891, and by 1892 there were 16 of them, which paid '
    + '2,400 crowns in 1890 and 3,200 in 1892 to the clerks.';
check('a sentence with years and sums is still one line', all(page(broken(YEARS, 40))), YEARS);
const cut = page(lines(['The harbour clerks understood the consti-', 'tution of the old port and its rules.']));
check('text under rectangles reads like the selected text',
    readingText([{ page: cut, ranges: charRangesUnder(cut.charCount, cut.charQuad, [[0, -5, 700, 100]]) }]),
    'The harbour clerks understood the constitution of the old port and its rules.');
check('characters in separate ranges keep their order',
    readingText([{ page: page(lines(['one two three four', 'five six seven', 'eight nine'])),
        ranges: [{ start: 0, count: 3 }, { start: 8, count: 5 }, { start: 36, count: 5 }] }]), 'one three\\neight');
check('no characters are no text', [all(page([])), readingText([]), readingText([{ page: whole, ranges: [] }])], ['', '', '']);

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
    console.log('FAIL  reading text runner ' + (result.stderr || result.stdout));
}
for (const row of rows) {
    const ok = JSON.stringify(row.got) === JSON.stringify(row.want);
    if (!ok) failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + row.name + (ok ? '' : ' got=' + JSON.stringify(row.got) + ' want=' + JSON.stringify(row.want)));
}
console.log(rows.length - failed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
