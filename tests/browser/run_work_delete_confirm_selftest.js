#!/usr/bin/env node
'use strict';

/* The confirmation of a Work delete states the Passages it removes. */
const assert = require('node:assert/strict');
global.window = global;
require('../../frontend/js/i18n.js');
const { deleteWork } = require('../../frontend/js/components/works.js');

async function asked(count) {
    const messages = [];
    global.prksCountWorkPassages = async () => count;
    global.prksConfirmDestructive = async options => { messages.push(options.message); return false; };
    await deleteWork('W-1', { generation: 1, isCurrent: () => true });
    assert.equal(messages.length, 1);
    return messages[0];
}

async function main() {
    const base = global.prksI18n.t('work.delete.message');
    assert.equal(await asked(0), base, 'no Passage, no sentence');
    assert.equal(await asked(1), base + ' It also deletes 1 Passage on its files.');
    assert.equal(await asked(3), base + ' It also deletes 3 Passages on its files.');
    assert.equal(await asked(null), base + ' It also deletes any Passages on its files.',
        'an unknown count still warns');
    delete global.prksCountWorkPassages;
    assert.equal(await asked(undefined), base + ' It also deletes any Passages on its files.');

    let current = true;
    const opened = [];
    global.prksTabContextOwnsEntityRoute = () => current;
    global.prksCountWorkPassages = async () => { current = false; return 2; };
    global.prksConfirmDestructive = async options => { opened.push(options); return true; };
    await deleteWork('W-1', { generation: 1, isCurrent: () => current });
    assert.deepEqual(opened, [], 'a count read after the user left the Work opens no confirmation');
    delete global.prksTabContextOwnsEntityRoute;
    console.log('6 passed, 0 failed');
}

main().catch(error => { console.error(error); process.exit(1); });
