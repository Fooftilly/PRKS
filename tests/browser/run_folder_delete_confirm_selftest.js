#!/usr/bin/env node
'use strict';

/**
 * Delete Folder confirm names the Reminders and tag links that go with the
 * folder, and never calls a folder with Reminders "empty" (#843).
 * No vm sandbox — Sonar S1523.
 */

const assert = require('assert');
const path = require('path');
const rootDir = path.resolve(__dirname, '../..');

globalThis.window = globalThis;
let fields = [];
const selectors = [];
globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: (selector) => {
        selectors.push(selector);
        return fields;
    },
};

let body = null;
let operations = [];
const confirms = [];
const deletes = [];
globalThis.prksSync = { store: { listOperations: async () => operations } };
globalThis.prksOfflineReadEntity = async function (kind, id) {
    if (!body) throw new Error('offline');
    return { value: Object.assign({ id }, body), source: 'network', cachedAt: null };
};
globalThis.prksConfirmDestructive = async function (options) {
    confirms.push(options);
    return false;
};
globalThis.deleteFolderCanonical = async function (id) {
    deletes.push(id);
};

require(path.join(rootDir, 'frontend/js/folder-state.js'));
require(path.join(rootDir, 'frontend/js/components/folders.js'));

const message = globalThis.prksFolderDeleteMessage;
const deleteFolder = globalThis.prksDeleteFolderFromDetail;

async function run() {
    assert.strictEqual(message('', 0), 'This folder has no files or subfolders. This cannot be undone.');
    assert.strictEqual(
        message('  Plan é  ', 2),
        'This folder has no files or subfolders. Its Reminders (6 characters) will be permanently deleted. ' +
            'Its 2 tags will be removed from it. This cannot be undone.');
    assert.strictEqual(
        message('x', 1),
        'This folder has no files or subfolders. Its Reminders (1 character) will be permanently deleted. ' +
            'Its tag will be removed from it. This cannot be undone.');
    assert.strictEqual(message('', null),
        'This folder has no files or subfolders. Any Reminders it has will be permanently deleted, ' +
            'and any tags removed from it. This cannot be undone.');
    assert.match(message('Plan', null), /Its Reminders \(4 characters\).*Any tags will be removed from it\./);
    for (const text of [message('', 0), message('Plan', 3), message('', null)]) {
        assert.ok(!/empty/i.test(text), text);
    }

    body = { private_notes: 'Server plan', tags: [{ id: 't1' }] };
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders \(11 characters\).*Its tag will be removed/);

    operations = [{
        operation: 'SET_FOLDER_FIELD', entity_type: 'folder', entity_id: 'f1', status: 'pending', sequence: 1,
        payload: { field: 'private_notes', value: 'Typed offline' },
    }];
    body = null;
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders \(13 characters\).*Any tags will be removed/);

    operations = [];
    fields = [{ value: 'Typed in the field' }];
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders \(18 characters\)/);
    assert.strictEqual(selectors.pop(), '[id="prks-private-notes-folder-f1"]');

    fields = [];
    body = { private_notes: '', tags: [] };
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const realRead = globalThis.prksOfflineReadEntity;
    globalThis.prksOfflineReadEntity = async (...args) => { await gate; return realRead(...args); };
    const first = deleteFolder('f1');
    await deleteFolder('f1');
    release();
    await first;
    globalThis.prksOfflineReadEntity = realRead;
    assert.strictEqual(confirms.length, 1, 'a second click while the first confirm is prepared asks nothing');
    confirms.pop();

    await deleteFolder('f1', () => false);
    assert.strictEqual(confirms.length, 0);
    assert.deepStrictEqual(deletes, []);
    console.log('PASS  folder delete confirm');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
