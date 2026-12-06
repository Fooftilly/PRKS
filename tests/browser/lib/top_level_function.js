'use strict';
/* The production API wrappers are top-level functions of classic browser
 * scripts (api.js, app.js, components/*.js). A Node selftest evaluates the
 * real function at global scope, so it cannot drift from a rebuilt copy. */
const fs = require('node:fs');
const path = require('node:path');

require('../../../frontend/js/i18n.js');

function loadTopLevelFunction(source, name) {
    const marker = 'function ' + name + '(';
    let at = source.indexOf('async ' + marker);
    if (at < 0) at = source.indexOf(marker);
    if (at < 0) throw new Error('missing production wrapper ' + name);
    /* The body starts after the parameter list, which may hold `= {}` defaults. */
    let close = source.indexOf('(', at);
    for (let parens = 0; close < source.length; close++) {
        if (source[close] === '(') parens++;
        if (source[close] === ')' && --parens === 0) break;
    }
    const brace = source.indexOf('{', close);
    let depth = 0;
    for (let i = brace; i < source.length; i++) {
        if (source[i] === '{') depth++;
        if (source[i] === '}' && --depth === 0) {
            (0, eval)(source.slice(at, i + 1));
            return;
        }
    }
    throw new Error('unclosed production wrapper ' + name);
}

/** Evaluate `names` from `frontend/<file>` at global scope. */
function loadFrontendFunctions(file, names) {
    const source = fs.readFileSync(path.join(__dirname, '../../../frontend', file), 'utf8');
    for (const name of names) loadTopLevelFunction(source, name);
}

module.exports = { loadTopLevelFunction, loadFrontendFunctions };
