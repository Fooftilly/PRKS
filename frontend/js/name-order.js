/**
 * The order of names on a page: Unicode's root order, with numbers in a name
 * compared as numbers, so "Chapter 2" comes before "Chapter 10". The server
 * sorts with the same rules (`prks.name_order`), so a list keeps its order when
 * this device sorts it, and offline.
 */
(function (root) {
    'use strict';

    // English has no letters of its own in the collation data, so its order is the root order.
    const names = new Intl.Collator('en', { numeric: true });

    function compareNames(a, b) {
        const left = String(a == null ? '' : a);
        const right = String(b == null ? '' : b);
        // "Chapter 02" and "Chapter 2" have one place in that order; PostgreSQL then compares the text.
        return names.compare(left, right) || Number(left > right) - Number(left < right);
    }

    const base = new Intl.Collator('en', { sensitivity: 'base' });
    const LETTERS = Object.freeze(Array.from({ length: 26 }, (_, at) => String.fromCharCode(65 + at)));
    const SCRIPTS = [
        ['Latn', /\p{Script=Latin}/u], ['Grek', /\p{Script=Greek}/u], ['Cyrl', /\p{Script=Cyrillic}/u],
        ['Geor', /\p{Script=Georgian}/u], ['Armn', /\p{Script=Armenian}/u], ['Hebr', /\p{Script=Hebrew}/u],
        ['Arab', /\p{Script=Arabic}/u], ['Deva', /\p{Script=Devanagari}/u], ['Thai', /\p{Script=Thai}/u],
        ['Kore', /\p{Script=Hangul}/u], ['Jpan', /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
        ['Hani', /\p{Script=Han}/u], ['Zzzz', /./u],
    ];

    /**
     * The heading a name stands under in that order: a letter A to Z (Č, Đ and
     * Ł have the place of C, D and L), a Latin letter that comes after Z, `#`
     * for numbers and signs, or the ISO 15924 code of another script, `Zzzz`
     * for one that has no code here.
     */
    function nameLetter(name) {
        const text = String(name == null ? '' : name).trim().normalize('NFC');
        const first = String.fromCodePoint(text.codePointAt(0) || 35);
        if (!/\p{L}/u.test(first)) return '#';
        const script = SCRIPTS.find(entry => entry[1].test(first))[0];
        if (script !== 'Latn') return script;
        const after = LETTERS.findIndex(letter => base.compare(letter, first) > 0);
        if (after > 0) return LETTERS[after - 1];
        const last = LETTERS[LETTERS.length - 1];
        return base.compare(last, first) === 0 ? last : first.toLocaleUpperCase('en');
    }

    root.prksCompareNames = compareNames;
    root.prksNameLetter = nameLetter;
    root.prksNameLetters = LETTERS;
    if (typeof module !== 'undefined' && module.exports) module.exports = { compareNames, nameLetter };
})(typeof window === 'undefined' ? globalThis : window);
