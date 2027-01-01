#!/usr/bin/env node
'use strict';

/* A Research Notes refusal painted in one language must clear after a language change once its row is gone. */
const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.join(__dirname, '..', '..');
const document = installMiniDocument('<div data-prks-role="editor-status"></div>');
globalThis.ResizeObserver = function () {
    this.observe = function () {};
    this.disconnect = function () {};
};
require(path.join(rootDir, 'frontend/js/i18n.js'));
require(path.join(rootDir, 'frontend/js/i18n-english.js'));
globalThis.prksNoteSave = require(path.join(rootDir, 'frontend/js/note-save.js'));
require(path.join(rootDir, 'frontend/js/note-state.js'));
require(path.join(rootDir, 'frontend/js/work-notes-state.js'));
require(path.join(rootDir, 'frontend/js/components/works.js'));

let passed = 0;
let failed = 0;
function assertEq(name, actual, expected) {
    if (actual === expected) {
        passed += 1;
        console.log('PASS  ' + name);
    } else {
        failed += 1;
        console.log('FAIL  ' + name + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
    }
}

const i18n = globalThis.prksI18n;
const statusEl = document.querySelector('[data-prks-role="editor-status"]');
const notes = { workId: 'W-1', drafting: false, pendingSave: false, editor: { value: () => 'Body' } };
const ctx = {
    query: (sel) => document.querySelector(sel),
    getEntity: (type) => (type === 'work' ? { id: 'W-1' } : null),
    getResource: (key) => (key === 'workNotes' ? notes : null),
    isCurrent: () => true,
};
let queue = [{ operation: 'SET_WORK_RESEARCH_NOTE', status: 'conflict', payload: { text: 'Body' }, server_result: { code: 'VALIDATION_ERROR' } }];
let queueReads = 0;
globalThis.prksPendingWorkNoteRows = () => queue;
globalThis.prksReadPendingWorkNotesSnapshot = async () => {
    queueReads += 1;
    return { rows: queue };
};
globalThis.prksWorkNoteOperations = (all) => all.rows;

async function main() {
    i18n.setPreference('en-XA');
    try {
        assertEq('a refusal paints', globalThis.prksPaintResearchNotesRefused(ctx, notes, queue), true);
        assertEq('it paints in the active language', statusEl.innerText.indexOf('⟦') >= 0, true);
        i18n.setPreference('en');
        assertEq('it repaints in the new language', statusEl.textContent, i18n.t('work.notes.refused'));
        queue = [];
        await globalThis.prksCheckResearchNotesRefused(ctx, notes, 1);
        assertEq('the queue is read after the language change', queueReads, 1);
        assertEq('the discarded refusal clears', statusEl.innerText, '');
        assertEq('its status key clears with it', statusEl.getAttribute('data-i18n'), null);
    } finally {
        i18n.setPreference('en');
    }
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
