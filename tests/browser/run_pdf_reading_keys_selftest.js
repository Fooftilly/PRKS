#!/usr/bin/env node
'use strict';

const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const modulePath = path.resolve(__dirname, '../../tools/pdf-viewer/src/reading-keys.ts');

const CASES = [
    ['ArrowDown', {}, { x: 0, y: 60 }],
    ['ArrowUp', {}, { x: 0, y: -60 }],
    ['ArrowRight', {}, { x: 60, y: 0 }],
    ['ArrowLeft', {}, { x: -60, y: 0 }],
    ['PageDown', {}, { x: 0, y: 900 }],
    [' ', {}, { x: 0, y: 900 }],
    ['PageUp', {}, { x: 0, y: -900 }],
    [' ', { shiftKey: true }, { x: 0, y: -900 }],
    ['Home', {}, 'first'],
    ['End', {}, 'last'],
    // Shift with an arrow extends a text selection.
    ['ArrowDown', { shiftKey: true }, null],
    ...['ctrlKey', 'altKey', 'metaKey'].flatMap((held) =>
        ['Home', 'ArrowLeft', ' ', 'PageDown'].map((key) => [key, { [held]: true }, null])),
    ...['a', 'Enter', 'Tab', 'Escape'].map((key) => [key, {}, null]),
];

async function main() {
    const { readingKeyMove } = await import(pathToFileURL(modulePath).href);
    let failed = 0;
    for (const [key, held, want] of CASES) {
        const event = { key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...held };
        const got = readingKeyMove(event, 1000);
        if (isDeepStrictEqual(got, want)) continue;
        failed += 1;
        console.log('FAIL', JSON.stringify({ key, held, got, want }));
    }
    console.log(`${CASES.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
