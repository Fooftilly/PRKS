#!/usr/bin/env node
'use strict';

const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.join(__dirname, '..', '..');
const document = installMiniDocument('<div id="app"></div>');
require(path.join(rootDir, 'frontend/js/i18n.js'));
require(path.join(rootDir, 'frontend/js/i18n-english.js'));
require(path.join(rootDir, 'frontend/js/workspace-overview.js'));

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
const title = i18n.t('workspaces.overview.title');
const close = i18n.t('workspaces.overview.close');
i18n.setPreference('en-XA');
try {
    globalThis.prksWorkspaceOverviewOpen();
    const dialog = document.querySelector('#prks-workspace-overview');
    const closeBtn = dialog.querySelector('[data-prks-overview-close]');
    assertEq('dialog opens in the active language', dialog.getAttribute('aria-label').indexOf('⟦') >= 0, true);
    dialog.hidden = true;
    i18n.setPreference('en');
    globalThis.prksWorkspaceOverviewOpen();
    assertEq('the same dialog is reused', document.querySelectorAll('#prks-workspace-overview').length, 1);
    assertEq('dialog name follows the language', dialog.getAttribute('aria-label'), title);
    assertEq('heading follows the language', dialog.querySelector('#prks-workspace-overview-title').textContent, title);
    assertEq('close button name follows the language', closeBtn.getAttribute('aria-label'), close);
} finally {
    i18n.setPreference('en');
}

setTimeout(function () {
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
}, 10);
