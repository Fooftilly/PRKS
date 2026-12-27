#!/usr/bin/env node
'use strict';

/**
 * New Person and the Person fields ask before they make a second Person
 * with a name People already has (#807, #2302).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.resolve(__dirname, '../..');

installMiniDocument([
    '<div id="modal-backdrop" class="hidden"></div>',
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
global.prksModalHost = {
    confirm: async function (options) {
        confirms.push(options);
        if (answer === 'alternative') options.onAlternative();
        return answer === true;
    },
    isConfirmOpen: function () { return otherPromptOpen; },
    isUnsavedConfirmOpen: function () { return false; },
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

    /* A late read never asks for a form that moved on. */
    answer = true;
    let release;
    peopleGate = new Promise((resolve) => { release = resolve; });
    let formOpen = true;
    const late = global.prksConfirmCreateAnotherPerson('Testperson Delta1020', () => formOpen);
    formOpen = false;
    release();
    peopleGate = null;
    assert.strictEqual(await late, false);
    assert.strictEqual(confirms.length, 0, 'no question for a closed form');

    /* A form that can open a Person also asks about a similar name. */
    people.push({ id: 'P-C', first_name: 'Ana', last_name: 'Čolić', aliases: '' });
    assert.strictEqual(await ask('Colic Ana'), true, 'only the same spelling asks elsewhere');
    assert.strictEqual(confirms.length, 0);
    const opened = [];
    const askSimilar = (name) => global.prksConfirmCreateAnotherPerson(name, () => true, (id) => opened.push(id));
    for (const name of ['Ana Colic', 'Čolić, Ana']) {
        answer = true;
        assert.strictEqual(await askSimilar(name), false, 'opening the Person creates none');
        const similar = confirms.pop();
        assert.strictEqual(similar.confirmLabel, 'Open Ana Čolić');
        assert.strictEqual(similar.alternativeLabel, 'Create anyway');
        assert.match(similar.message, /People already has Ana Čolić\./);
        assert.strictEqual(opened.pop(), 'P-C');
    }
    answer = 'alternative';
    assert.strictEqual(await askSimilar('Ana Colic'), true);
    answer = false;
    assert.strictEqual(await askSimilar('Ana Colic'), false);
    assert.deepStrictEqual(opened, []);
    confirms.length = 0;
    assert.strictEqual(await askSimilar('Ana Čorić'), true, 'another letter is another name');
    assert.strictEqual(confirms.length, 0);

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
