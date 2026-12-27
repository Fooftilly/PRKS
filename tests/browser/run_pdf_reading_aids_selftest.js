#!/usr/bin/env node
'use strict';

/** The rules of the way back, the outline mark, fit width and the note about pages without text. */

const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (name) => import(pathToFileURL(path.resolve(__dirname, '../../tools/pdf-viewer/src', name)).href);

let passed = 0;
let failed = 0;
function check(name, got, want) {
    if (isDeepStrictEqual(got, want)) {
        passed += 1;
        return;
    }
    failed += 1;
    console.log('FAIL', name, JSON.stringify({ got, want }));
}

const at = (pageIndex, fractionY = 0) => ({ pageIndex, view: { anchor: { pageIndex, fractionX: 0, fractionY } } });
const page = (place) => place && place.pageIndex;

async function places() {
    const { PlaceHistory } = await load('place-history.ts');
    const history = new PlaceHistory();
    check('nowhere to go back at first', [history.previous(), history.step('back', at(0))], [null, null]);
    check('a jump that does not move is no jump', history.jumped(at(0, 0.5), at(0, 0.51), false), false);
    check('a jump', history.jumped(at(0), at(18), false), true);
    history.jumped(at(18), at(4), false);
    check('back, twice', [page(history.step('back', at(4))), page(history.step('back', at(18)))], [18, 0]);
    check('forward, twice, then no more',
        [page(history.step('forward', at(0))), page(history.step('forward', at(18))), history.step('forward', at(4))], [18, 4, null]);
    history.step('back', at(4));
    history.jumped(at(18), at(9), false);
    check('a new jump ends the way forward', history.step('forward', at(9)), null);

    const find = new PlaceHistory();
    find.jumped(at(2), at(5), true);
    find.jumped(at(5), at(7), true);
    find.jumped(at(7), at(9), true);
    check('one search is one step back', [page(find.step('back', at(9))), find.previous()], [2, null]);
    find.jumped(at(2), at(5), true);
    find.jumped(at(12), at(7), true);
    check('scrolling between two results keeps the place', page(find.previous()), 12);

    const long = new PlaceHistory();
    for (let index = 0; index < 60; index += 1) long.jumped(at(index), at(index + 1), false);
    let steps = 0;
    while (long.step('back', at(0))) steps += 1;
    check('the oldest places are dropped', steps, 50);
}

async function keys() {
    const { placeStep } = await load('reading-keys.ts');
    const press = (key, held) => placeStep({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...held });
    check('Alt and an arrow', [press('ArrowLeft', { altKey: true }), press('ArrowRight', { altKey: true })], ['back', 'forward']);
    check('other keys', [press('ArrowLeft', {}), press('ArrowUp', { altKey: true }),
        ...['shiftKey', 'ctrlKey', 'metaKey'].map((held) => press('ArrowLeft', { altKey: true, [held]: true }))], [null, null, null, null, null]);
}

async function outline() {
    const { markedEntry, outlineAt, outlineParents } = await load('outline.ts');
    const entry = (id, pageIndex, top, children = []) => ({ id, title: id, level: 1, page: pageIndex, pageIndex, top, children });
    const nodes = [
        entry('0', 0, null, [entry('0.0', 1, 100), entry('0.1', 1, 500)]),
        entry('1', null, null),
        entry('2', 6, 40, [entry('2.0', 6, 40, [entry('2.0.0', 8, null)])]),
        entry('3', 2, 0),
    ];
    check('the parents of an entry', [outlineParents('2.0.0'), outlineParents('2')], [['2', '2.0'], []]);
    check('the entry of a place', [[0, 10], [1, 50], [1, 300], [1, 700], [4, 0], [6, 60], [9, 0]].map(([p, y]) => outlineAt(nodes, p, y)),
        ['0', '0', '0.0', '0.1', '3', '2.0', '2.0.0']);
    check('before the first entry', outlineAt([entry('0', 3, null)], 1, 0), '');
    check('a closed branch marks the parent that shows', [markedEntry('2.0.0', new Set()), markedEntry('2.0.0', new Set(['2'])),
        markedEntry('2.0.0', new Set(['2', '2.0']))], ['2', '2.0', '2.0.0']);
}

async function widths() {
    const { pageRows, pairIsReadable, usualWidth } = await load('page-width.ts');
    check('one wide page does not count', usualWidth([595, 595.2, 1190, 595]), 595);
    check('the widest of the usual widths', [usualWidth([595, 842]), usualWidth([595, 595, 612, 612, 1684]), usualWidth([])], [842, 612, 0]);
    check('one width', usualWidth([612]), 612);
    check('one page in a row', pageRows(3, 'one'), [[0], [1], [2]]);
    check('two pages in a row', [pageRows(4, 'two'), pageRows(5, 'two')], [[[0, 1], [2, 3]], [[0, 1], [2, 3], [4]]]);
    check('a cover stands alone', [pageRows(5, 'cover'), pageRows(4, 'cover'), pageRows(0, 'cover')], [[[0], [1, 2], [3, 4]], [[0], [1, 2], [3]], []]);
    check('two pages need room', [pairIsReadable(1200, 794, 16), pairIsReadable(1000, 794, 16), pairIsReadable(1200, 0, 16)], [true, false, false]);
}

async function text() {
    const { emptySearchNote, isScan, readTextGap } = await load('text-gap.ts');
    const labels = { scan: 'a scan', pagesWithoutText: (without, pages) => `${without} of ${pages}` };
    const read = async (pages) => {
        const told = [];
        const gap = await readTextGap(pages.length, (index) => (pages[index] === null
            ? Promise.reject(new Error('unreadable')) : Promise.resolve(pages[index])), (state) => told.push(state.done));
        return [isScan(gap), emptySearchNote(gap, labels), told];
    };
    check('a scan is never "No matches"', await read([false, false]), [true, { label: '', note: 'a scan' }, [true]]);
    check('some pages have no text', await read([false, true, false]), [false, { label: 'No matches', note: '2 of 3' }, [false, true]]);
    check('every page has text', await read([true, true]), [false, { label: 'No matches', note: '' }, [false, true]]);
    check('a page that cannot be read is not a scan', (await read([null]))[0], false);
    check('an empty document is not a scan', (await read([]))[0], false);
    check('until the pages are read', [emptySearchNote(null, labels), emptySearchNote({ pages: 9, without: 4, hasText: false, done: false }, labels),
        emptySearchNote({ pages: 9, without: 0, hasText: true, done: false }, labels)],
    [{ label: 'Searching', note: '' }, { label: 'Searching', note: '' }, { label: 'No matches', note: '' }]);
}

async function main() {
    await places();
    await keys();
    await outline();
    await widths();
    await text();
    console.log(`${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
