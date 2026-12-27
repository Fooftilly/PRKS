#!/usr/bin/env node
'use strict';

const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.join(__dirname, '..', '..');
const document = installMiniDocument(
    '<div id="pane-a"><div class="page-header"></div></div><div id="pane-b"><div class="page-header"></div></div>'
);
require(path.join(rootDir, 'frontend/js/i18n.js'));
require(path.join(rootDir, 'frontend/js/route-model.js'));
const nav = require(path.join(rootDir, 'frontend/js/navigation.js'));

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

function withInsert(header) {
    header.insertAdjacentHTML = function (_where, html) {
        const holder = document.createElement('div');
        holder.innerHTML = html;
        holder.querySelectorAll('a').forEach(function (child) { header.appendChild(child); });
    };
    return header;
}

function mounted(paneId, fromRoute, entity) {
    const pane = document.getElementById(paneId);
    withInsert(pane.querySelector('.page-header'));
    const ctx = {
        root: pane,
        navigation: { origins: new Map() },
        getEntity: function (type) { return type === 'folder' ? entity : null; },
    };
    const dest = nav.prksParseRoute('#/works/WB');
    nav.prksRememberOrigin(dest, nav.prksParseRoute(fromRoute), ctx);
    nav.prksMountContextualBack(ctx, dest, undefined, pane);
    return pane.querySelector('.prks-nav-back');
}

const i18n = globalThis.prksI18n;
i18n.setPreference('en-XA');
try {
    const builtIn = mounted('pane-a', '#/tags', null);
    const record = mounted('pane-b', '#/folders/F1', { id: 'F1', title: 'Tags' });
    assertEq('built-in Back label mounts in the active language', builtIn.getAttribute('aria-label').indexOf('⟦') >= 0, true);
    i18n.setPreference('en');
    assertEq('mounted Back label follows the language', builtIn.querySelector('.prks-nav-back__label').textContent, 'Tags');
    assertEq('mounted Back accessible name follows the language', builtIn.getAttribute('aria-label'), 'Back to Tags');
    assertEq('mounted Back tooltip follows the language', builtIn.getAttribute('title'), 'Back to Tags');
    assertEq('the same link stays mounted', document.getElementById('pane-a').querySelectorAll('.prks-nav-back').length, 1);
    assertEq('a record name stays verbatim', record.querySelector('.prks-nav-back__label').textContent, 'Tags');
    assertEq('a record name stays in the accessible name', record.getAttribute('aria-label'), 'Back to Tags');
    i18n.setPreference('en-XA');
    assertEq('a record name stays verbatim in another language', record.querySelector('.prks-nav-back__label').textContent, 'Tags');
    assertEq('built-in label repaints again', builtIn.querySelector('.prks-nav-back__label').textContent.indexOf('⟦'), 0);
} finally {
    i18n.setPreference('en');
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
