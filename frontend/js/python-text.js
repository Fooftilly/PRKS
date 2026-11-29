/**
 * Python's `str.strip()` and `" ".join(str.split())`, which the server
 * applies to stored text (`canonical_wire`). JavaScript's `trim()` and `\s`
 * use another set: they keep U+001C-U+001F and U+0085, and they take U+FEFF.
 */
(function (root) {
    'use strict';

    const PY_SPACE = '\t\n\u000b\u000c\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000';
    const PY_STRIP = new RegExp('^[' + PY_SPACE + ']+|[' + PY_SPACE + ']+$', 'g');
    const PY_RUNS = new RegExp('[' + PY_SPACE + ']+', 'g');

    function pythonStrip(value) {
        return String(value == null ? '' : value).replace(PY_STRIP, '');
    }

    function pythonWords(value) {
        return pythonStrip(value).replace(PY_RUNS, ' ');
    }

    root.prksPythonStrip = pythonStrip;
    root.prksPythonWords = pythonWords;
    if (typeof module !== 'undefined' && module.exports) module.exports = { pythonStrip, pythonWords };
})(typeof window === 'undefined' ? globalThis : window);
