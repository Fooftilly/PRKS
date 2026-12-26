#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const modulePath = path.resolve(__dirname, '../../tools/pdf-viewer/src/reading-keys.ts');

async function main() {
    const { readingKeyMove } = await import(pathToFileURL(modulePath).href);
    const press = (key, held = {}) => readingKeyMove(
        { key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...held }, 1000);

    assert.deepEqual(press('ArrowDown'), { x: 0, y: 60 });
    assert.deepEqual(press('ArrowUp'), { x: 0, y: -60 });
    assert.deepEqual(press('ArrowRight'), { x: 60, y: 0 });
    assert.deepEqual(press('ArrowLeft'), { x: -60, y: 0 });
    for (const screen of [press('PageDown'), press(' ')]) assert.deepEqual(screen, { x: 0, y: 900 });
    for (const back of [press('PageUp'), press(' ', { shiftKey: true })]) assert.deepEqual(back, { x: 0, y: -900 });
    assert.equal(press('Home'), 'first');
    assert.equal(press('End'), 'last');

    for (const held of ['ctrlKey', 'altKey', 'metaKey']) {
        for (const key of ['Home', 'ArrowLeft', ' ', 'PageDown']) assert.equal(press(key, { [held]: true }), null);
    }
    assert.equal(press('ArrowDown', { shiftKey: true }), null, 'Shift with an arrow extends a text selection');
    for (const key of ['a', 'Enter', 'Tab', 'Escape']) assert.equal(press(key), null);
    console.log('PDF reading keys self-test: OK');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
