/**
 * The Latin letter that a key press means for a shortcut, in lower case, or ''.
 * A layout that types Latin letters names the printed letter, so QWERTZ and
 * AZERTY keep their own places. A layout that types another script (Cyrillic,
 * Greek) names none: there the place of the key decides, as on a US keyboard.
 */
(function (root) {
    'use strict';

    /** @param {{ key?: string, code?: string } | null | undefined} event */
    function prksShortcutLetter(event) {
        const key = (event && event.key) || '';
        if (!/^\p{L}$/u.test(key)) return '';
        // With Option a Mac types another letter, such as ƒ.
        if (/^\p{Script=Latin}$/u.test(key) && !(event.altKey && /[^a-z]/i.test(key))) return key.toLowerCase();
        const place = /^Key([A-Z])$/.exec((event && event.code) || '');
        return place ? place[1].toLowerCase() : '';
    }

    root.prksShortcutLetter = prksShortcutLetter;
    if (typeof module === 'object' && module.exports) module.exports = { prksShortcutLetter };
})(typeof window !== 'undefined' ? window : globalThis);
