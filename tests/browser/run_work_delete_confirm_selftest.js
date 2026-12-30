#!/usr/bin/env node
'use strict';

/* The confirmation of a Work delete names what it removes. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
global.window = global;
require('../../frontend/js/i18n.js');
const api = fs.readFileSync(path.join(__dirname, '../../frontend/js/api.js'), 'utf8');
(0, eval)(api.slice(api.indexOf('function prksInferWorkSourceKind'), api.indexOf('function prksFolderSaveMessage')));
const { deleteWork } = require('../../frontend/js/components/works.js');

const pdf = { file_path: '/api/pdfs/a.pdf' };
const video = { source_kind: 'video', source_url: 'https://www.youtube.com/watch?v=x' };

async function asked(count, { work = pdf, drafts = false, mentions = 0 } = {}) {
    const messages = [];
    global.prksCountWorkPassages = async () => count;
    global.prksCountNoteMentions = async (type, id) => type === 'work' && id === 'W-1' ? mentions : assert.fail('another record');
    global.prksWorkHasNoteDrafts = async id => id === 'W-1' && drafts;
    global.prksConfirmDestructive = async options => { messages.push(options.message); return false; };
    await deleteWork('W-1', { generation: 1, isCurrent: () => true, getEntity: () => work });
    assert.equal(messages.length, 1);
    return messages[0];
}

async function main() {
    const final = ' You cannot undo it.';
    assert.equal(await asked(0), 'This deletes the PDF, its notes and its highlights.' + final);
    assert.equal(await asked(1), 'This deletes the PDF, its notes, its highlights and 1 Passage.' + final);
    assert.equal(await asked(3), 'This deletes the PDF, its notes, its highlights and 3 Passages.' + final);
    assert.equal(await asked(null), 'This deletes the PDF, its notes, its highlights and any Passages.' + final,
        'an unknown count still warns');
    assert.equal(await asked(0, { work: video }), 'This deletes the file and its notes.' + final,
        'a video has no PDF or highlights');
    assert.equal(await asked(null, { work: video }), 'This deletes the file and its notes.' + final);
    assert.equal(await asked(0, { drafts: true }), 'This deletes the PDF, its notes and its highlights.' + final +
        ' Text of its notes that is not saved yet can be lost too.', 'drafts are named only when there are some');

    assert.match(await asked(0, { mentions: 2 }), /highlights\. 2 .* You cannot undo it\.$/, 'the notes that link to it are counted');
    assert.equal(await asked(0, { mentions: null }), 'This deletes the PDF, its notes and its highlights.' +
        ' PRKS could not check which notes link to this file. Such links will stop working.' + final);

    let current = true;
    const opened = [];
    global.prksTabContextOwnsEntityRoute = () => current;
    global.prksCountWorkPassages = async () => { current = false; return 2; };
    global.prksConfirmDestructive = async options => { opened.push(options); return true; };
    await deleteWork('W-1', { generation: 1, isCurrent: () => current });
    assert.deepEqual(opened, [], 'a count read after the user left the Work opens no confirmation');
    delete global.prksTabContextOwnsEntityRoute;
    console.log('10 passed, 0 failed');
}

main().catch(error => { console.error(error); process.exit(1); });
