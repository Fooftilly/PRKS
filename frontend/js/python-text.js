/**
 * Python's `str.strip()`, which the server applies to stored text
 * (`canonical_wire`). JavaScript's `trim()` strips another set: it keeps
 * U+001C-U+001F and U+0085, and it strips U+FEFF.
 */
(function (root) {
    'use strict';

    const PY_SPACE = '\t\n\u000b\u000c\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000';
    const PY_STRIP = new RegExp('^[' + PY_SPACE + ']+|[' + PY_SPACE + ']+$', 'g');

    function pythonStrip(value) {
        return String(value == null ? '' : value).replace(PY_STRIP, '');
    }

    root.prksPythonStrip = pythonStrip;
    if (typeof module !== 'undefined' && module.exports) module.exports = { pythonStrip };
})(typeof window === 'undefined' ? globalThis : window);
