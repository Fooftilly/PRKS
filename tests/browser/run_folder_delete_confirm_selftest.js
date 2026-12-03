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
let bodySource = 'server';
let operations = [];
const confirms = [];
const deletes = [];
const syncListeners = new Set();
globalThis.prksSync = {
    store: { listOperations: async () => operations },
    subscribe: (fn) => { syncListeners.add(fn); return () => syncListeners.delete(fn); },
};
const emitSync = (event) => syncListeners.forEach((fn) => fn(event));
let promptOpen = false;
globalThis.prksModalHost = { isConfirmOpen: () => promptOpen, isUnsavedConfirmOpen: () => false };
globalThis.prksOfflineReadEntity = async function (kind, id) {
    if (!body) throw new Error('offline');
    return { value: Object.assign({ id }, body), source: bodySource, cachedAt: null };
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
    const lead = 'This folder has no files or subfolders. ';
    assert.strictEqual(message([''], true, 0), lead + 'This cannot be undone.');
    assert.strictEqual(message(['  Plan é  ', 'Plan é'], true, 2),
        lead + 'Its Reminders (6 characters) will be permanently deleted. ' +
            'Its 2 tags will be removed from it. This cannot be undone.');
    assert.strictEqual(message(['x'], true, 1),
        lead + 'Its Reminders (1 character) will be permanently deleted. ' +
            'Its tag will be removed from it. This cannot be undone.');
    assert.strictEqual(message(['Saved', 'Queued'], true, 0),
        lead + 'Its Reminders will be permanently deleted. This cannot be undone.');
    assert.strictEqual(message([], false, null),
        lead + 'Any Reminders it has will be permanently deleted. Any tags will be removed from it. ' +
            'This cannot be undone.');
    assert.strictEqual(message(['Queued'], false, null),
        lead + 'Its Reminders will be permanently deleted. Any tags will be removed from it. This cannot be undone.');
    for (const text of [message([''], true, 0), message(['Plan'], true, 3), message([], false, null)]) {
        assert.ok(!/empty/i.test(text), text);
    }

    body = { private_notes: 'Server plan', tags: [{ id: 't1' }] };
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders \(11 characters\).*Its tag will be removed/);

    /* A queued clear is cancelled by the delete, so the saved text is still what goes. */
    operations = [{
        operation: 'SET_FOLDER_FIELD', entity_type: 'folder', entity_id: 'f1', status: 'pending', sequence: 1,
        payload: { field: 'private_notes', value: '' },
    }];
    fields = [{ value: '' }];
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders \(11 characters\)/);

    operations[0].payload.value = 'Typed offline';
    fields = [];
    body = null;
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders will be permanently deleted\. Any tags will be removed/);

    /* An attempted tag link reaches the server before the delete, so a zero-tag read is no count. */
    for (const status of ['syncing', 'pending', 'conflict']) {
        operations = [{
            operation: 'ADD_FOLDER_TAG', entity_type: 'folder', entity_id: 'f1', status, attempt_count: 1,
            sequence: 1, payload: { tag_id: 't2' },
        }];
        body = { private_notes: '', tags: [] };
        await deleteFolder('f1');
        assert.strictEqual(confirms.pop().message,
            lead + 'Any tags will be removed from it. This cannot be undone.', status);
    }
    operations[0].entity_id = 'f2';
    await deleteFolder('f1');
    assert.strictEqual(confirms.pop().message, lead + 'This cannot be undone.', 'another folder\'s tag change');

    /* A tag link acknowledged between the body read and the queue read is in neither. */
    operations = [];
    body = { private_notes: '', tags: [] };
    for (const relayed of [false, true]) {
        let releaseRead;
        const held = new Promise((resolve) => { releaseRead = resolve; });
        const plainRead = globalThis.prksOfflineReadEntity;
        globalThis.prksOfflineReadEntity = async (...args) => { await held; return plainRead(...args); };
        const pending = deleteFolder('f1');
        await new Promise((resolve) => setImmediate(resolve));
        const ack = { acknowledged: { code: 'ACKNOWLEDGED' }, operation: 'ADD_FOLDER_TAG',
            op: { operation: 'ADD_FOLDER_TAG', entity_type: 'folder', entity_id: 'f1' } };
        emitSync(relayed ? { relayed: ack } : ack);
        releaseRead();
        await pending;
        globalThis.prksOfflineReadEntity = plainRead;
        assert.strictEqual(confirms.pop().message,
            lead + 'Any Reminders it has will be permanently deleted. Any tags will be removed from it. ' +
                'This cannot be undone.', relayed ? 'relayed' : 'local');
    }
    emitSync({ acknowledged: {}, op: { entity_type: 'folder', entity_id: 'f1' } });
    await deleteFolder('f1');
    assert.strictEqual(confirms.pop().message, lead + 'This cannot be undone.', 'an earlier acknowledgement does not count');
    assert.strictEqual(syncListeners.size, 0, 'the watch ends with the read');

    /* A cached blank folder does not prove there is nothing to lose. */
    operations = [];
    body = { private_notes: '', tags: [] };
    bodySource = 'cache';
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Any Reminders it has will be permanently deleted\. Any tags will be removed/);
    body = { private_notes: 'Cached plan', tags: [{ id: 't1' }] };
    await deleteFolder('f1');
    assert.match(confirms.pop().message, /Its Reminders will be permanently deleted\. Any tags will be removed/);
    bodySource = 'server';

    /* Nor does an unreadable queue. */
    body = { private_notes: '', tags: [] };
    const listOperations = globalThis.prksSync.store.listOperations;
    globalThis.prksSync.store.listOperations = async () => { throw new Error('blocked'); };
    await deleteFolder('f1');
    assert.strictEqual(confirms.pop().message,
        lead + 'Any Reminders it has will be permanently deleted. Any tags will be removed from it. ' +
            'This cannot be undone.');
    globalThis.prksSync.store.listOperations = listOperations;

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

    /* A confirm prepared while the user moved to another tab, or opened a prompt, is dropped. */
    const tabA = { tabId: 'a' };
    const tabB = { tabId: 'b' };
    let focused = tabA;
    globalThis.prksGetFocusedTabContext = () => focused;
    for (const move of [() => { focused = tabB; }, () => { promptOpen = true; }]) {
        focused = tabA;
        promptOpen = false;
        let releaseRead;
        const held = new Promise((resolve) => { releaseRead = resolve; });
        globalThis.prksOfflineReadEntity = async (...args) => { await held; return realRead(...args); };
        const pending = deleteFolder('f1');
        move();
        releaseRead();
        await pending;
        globalThis.prksOfflineReadEntity = realRead;
        assert.strictEqual(confirms.length, 0, 'the open prompt and its text survive');
    }
    focused = tabA;
    promptOpen = false;
    await deleteFolder('f1');
    assert.strictEqual(confirms.length, 1, 'an undisturbed delete still asks');
    confirms.pop();
    delete globalThis.prksGetFocusedTabContext;

    await deleteFolder('f1', () => false);
    assert.strictEqual(confirms.length, 0);
    assert.deepStrictEqual(deletes, []);
    console.log('PASS  folder delete confirm');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
