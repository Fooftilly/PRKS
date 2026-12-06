#!/usr/bin/env node
'use strict';

/* Classic lookups beside the current runtime, and beside a cached older one. */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.join(__dirname, '..', '..');
const document = installMiniDocument('<main></main>');
require(path.join(rootDir, 'frontend/js/i18n.js'));
const current = globalThis.prksI18n;
const ui = fs.readFileSync(path.join(rootDir, 'frontend/js/ui.js'), 'utf8');
const api = fs.readFileSync(path.join(rootDir, 'frontend/js/api.js'), 'utf8');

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

function slice(source, start, end) {
    const at = source.indexOf(start);
    if (at < 0) throw new Error('missing ' + start);
    const stop = source.indexOf(end, at);
    return source.slice(at, stop + end.length);
}

function classic(runtime) {
    const ctx = { prksI18n: runtime, document: document, Object: Object, String: String };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(slice(api, 'function prksEscapeHtml(', '\n}\n'), ctx);
    vm.runInContext(slice(ui, 'function prksTHtml(', '\n}\n'), ctx);
    vm.runInContext(slice(ui, 'const PRKS_TAG_VOCABULARY_ACTIONS', '};\n'), ctx);
    vm.runInContext(slice(ui, 'function prksTagVocabularyMessage(', '\n}\n'), ctx);
    vm.runInContext(slice(ui, 'function prksEnsureHintPopoverEl(', '\n}\n'), ctx);
    return ctx;
}

const page = classic(current);
current.setPreference('en-XA');
const region = page.prksEnsureHintPopoverEl();
current.setPreference('en');
current.translateDom(document);
assertEq('the Help region is named in the new language', region.getAttribute('aria-label'), current.t('dialogs.help'));

const failure = new Error('write failed');
assertEq('a cached merge caller gets the merge message',
    page.prksTagVocabularyMessage(failure, 'merge these tags'), current.t('tags.vocabulary.mergeFailed'));
assertEq('a cached delete caller gets the delete message',
    page.prksTagVocabularyMessage(failure, 'delete this tag'), current.t('tags.vocabulary.deleteFailed'));
assertEq('a cached create caller gets the create message',
    page.prksTagVocabularyMessage(failure, 'create this tag'), current.t('tags.vocabulary.createFailed'));
assertEq('the current merge action', page.prksTagVocabularyMessage(failure, 'merge'), current.t('tags.vocabulary.mergeFailed'));

const deleteMessage = current.t('dialogs.deleteAnnotation.message');
const parentLink = page.prksTHtml('folders.panel.parent', { folder: '<a href="#/folders/F-1">Papers</a>' });

/* An older runtime knows none of the keys that newer classic scripts use. */
const older = {
    t: function (key) { return key === 'common.close' ? 'Schließen' : key; },
    format: { number: function (value) { return new Intl.NumberFormat('de-DE').format(value); } },
};
globalThis.prksI18n = older;
require(path.join(rootDir, 'frontend/js/i18n-english.js'));
const cached = classic(older);
assertEq('a cached runtime keeps its own messages', older.t('common.close'), 'Schließen');
assertEq('a cached runtime shows the English warning', older.t('dialogs.deleteAnnotation.message'), deleteMessage);
assertEq('a cached runtime keeps the parent link',
    cached.prksTHtml('folders.panel.parent', { folder: '<a href="#/folders/F-1">Papers</a>' }), parentLink);
assertEq('a cached runtime formats English counts with its own digits',
    older.t('concepts.detail.aliasCount', { count: 1234 }), '1.234 aliases');
assertEq('an unknown key stays the key', older.t('missing.key'), 'missing.key');
globalThis.prksI18n = current;

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
