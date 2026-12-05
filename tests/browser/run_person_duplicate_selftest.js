#!/usr/bin/env node
'use strict';

/**
 * New Person and Person quick-create ask before they make a second Person
 * with a name People already has (#807).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.resolve(__dirname, '../..');

installMiniDocument([
    '<div id="modal-backdrop" class="hidden"></div>',
    '<input id="person-search" />',
    '<input id="person-id" />',
].join(''));

let people = [];
let peopleReadFails = false;
let peopleGate = null;
const reads = [];
global.prksOfflinePeopleFetch = async function (signal, options) {
    reads.push({ signal, options });
    if (peopleGate) await peopleGate;
    if (peopleReadFails) throw new Error('offline');
    return { value: people, source: 'cache' };
};
const confirms = [];
let answer = false;
let otherPromptOpen = false;
let whileAsking = null;
global.prksModalHost = {
    confirm: async function (options) {
        confirms.push(options);
        if (whileAsking) whileAsking();
        return answer;
    },
    isConfirmOpen: function () { return otherPromptOpen; },
    isUnsavedConfirmOpen: function () { return false; },
};
const created = [];
global.prksCreatePersonDurably = async function (fields) {
    created.push(fields);
    return { entity_id: 'P-' + 'A'.repeat(32), payload: fields };
};
global.prksPendingPersonDetail = function () { return null; };
global.prksAlertMessage = async function () {};

require(path.join(rootDir, 'frontend/js/research-links.js'));
require(path.join(rootDir, 'frontend/js/i18n.js'));
(0, eval)(fs.readFileSync(path.join(rootDir, 'frontend/js/ui.js'), 'utf8'));

const ask = global.prksConfirmCreateAnotherPerson;

async function run() {
    people = [
        { id: 'P-1', first_name: 'Testperson', last_name: 'Delta1020', aliases: '', assigned_roles: ['Author'] },
        { id: 'P-2', first_name: 'Immanuel', last_name: 'Kant', aliases: 'I. Kant, Kant' },
    ];

    assert.strictEqual(await ask('Ada Lovelace'), true, 'a new name asks nothing');
    assert.strictEqual(confirms.length, 0);

    answer = false;
    assert.strictEqual(await ask('  testperson   DELTA1020 '), false, 'the identity key ignores case and spacing');
    const asked = confirms.pop();
    assert.strictEqual(asked.title, 'Create another Person?');
    assert.strictEqual(asked.confirmLabel, 'Create anyway');
    assert.strictEqual(asked.danger, false);
    assert.match(asked.message, /People already has a Person named "testperson {3}DELTA1020": Testperson Delta1020 \(Roles: Author\)\. Create a separate Person anyway\?/);

    answer = true;
    assert.strictEqual(await ask('I. Kant'), true, 'an alias matches too');
    assert.match(confirms.pop().message, /Immanuel Kant/);

    people = people.concat([1, 2, 3].map((n) => ({ id: 'P-K' + n, first_name: '', last_name: 'Kant', aliases: '' })));
    await ask('Kant');
    assert.match(confirms.pop().message, /Persons named "Kant": .*; 1 more\./);

    peopleReadFails = true;
    assert.strictEqual(await ask('Testperson Delta1020'), true, 'an unreadable list does not block a create');
    assert.strictEqual(confirms.length, 0);
    peopleReadFails = false;

    /* Quick-create from a Person field asks first and creates nothing when declined. */
    answer = false;
    const declined = await global.prksQuickCreatePersonForSearchField(
        'Testperson Delta1020', 'person-search', 'person-id', '', { localError: true });
    assert.deepStrictEqual(declined, { ok: false });
    assert.strictEqual(created.length, 0);
    assert.strictEqual(document.getElementById('person-id').value, '');
    confirms.pop();

    answer = true;
    const accepted = await global.prksQuickCreatePersonForSearchField(
        'Testperson Delta1020', 'person-search', 'person-id', '', { localError: true });
    assert.strictEqual(accepted.ok, true);
    assert.strictEqual(created.length, 1);
    confirms.pop();

    await global.prksQuickCreatePersonForSearchField(
        'Ada Lovelace', 'person-search', 'person-id', '', { localError: true });
    assert.strictEqual(confirms.length, 0, 'a new name is created without a question');
    assert.strictEqual(created.length, 2);

    /* A late read never asks for a form that moved on, and never creates for it. */
    answer = true;
    let release;
    peopleGate = new Promise((resolve) => { release = resolve; });
    let formOpen = true;
    const late = global.prksQuickCreatePersonForSearchField(
        'Testperson Delta1020', 'person-search', 'person-id', '',
        { localError: true, stillApplies: () => formOpen });
    formOpen = false;
    release();
    peopleGate = null;
    assert.deepStrictEqual(await late, { ok: false });
    assert.strictEqual(confirms.length, 0, 'no question for a closed form');
    assert.strictEqual(created.length, 2, 'and no Person');

    /* A form closed while the user answers creates nothing either. */
    formOpen = true;
    whileAsking = () => { formOpen = false; };
    const closing = await global.prksQuickCreatePersonForSearchField(
        'Testperson Delta1020', 'person-search', 'person-id', '',
        { localError: true, stillApplies: () => formOpen });
    whileAsking = null;
    assert.deepStrictEqual(closing, { ok: false });
    assert.strictEqual(confirms.length, 1);
    confirms.pop();
    assert.strictEqual(created.length, 2);

    /* Another open prompt is never displaced. */
    otherPromptOpen = true;
    assert.strictEqual(await ask('Testperson Delta1020'), false);
    assert.strictEqual(confirms.length, 0, 'the open prompt keeps the host');
    otherPromptOpen = false;

    /* The check reads the cache when PRKS is offline, and never waits out a stalled server. */
    assert.deepStrictEqual(reads[reads.length - 1].options, { preferCacheWhenOffline: true });
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 3000 ? 0 : ms, ...args);
    peopleGate = new Promise(() => {});
    global.window.allPersons = [{ id: 'P-9', first_name: 'Ada', last_name: 'Lovelace', aliases: '' }];
    answer = false;
    assert.strictEqual(await ask('Ada Lovelace'), false, 'a stalled read falls back to the loaded catalogue');
    assert.match(confirms.pop().message, /Ada Lovelace/);
    assert.strictEqual(reads[reads.length - 1].signal.aborted, true, 'and the stalled read is cancelled');
    global.window.allPersons = [];
    assert.strictEqual(await ask('Ada Lovelace'), true, 'with no catalogue either, the create goes ahead');
    assert.strictEqual(confirms.length, 0);
    peopleGate = null;
    global.setTimeout = realSetTimeout;

    console.log('PASS  person duplicate check');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
