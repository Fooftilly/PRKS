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
    // Each script has a heading of its own, so that the headings keep the order of the names.
    const SCRIPTS = [
        ...['Latn', 'Grek', 'Copt', 'Cyrl', 'Glag', 'Geor', 'Armn', 'Hebr', 'Syrc', 'Samr', 'Mand', 'Arab', 'Thaa', 'Nkoo',
            'Tfng', 'Ethi', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh', 'Mtei', 'Cham',
            'Thai', 'Laoo', 'Lana', 'Tibt', 'Khmr', 'Mymr', 'Tglg', 'Java', 'Sund', 'Bali', 'Mong', 'Olck', 'Cher', 'Cans',
            'Vaii', 'Adlm', 'Yiii', 'Bopo', 'Hani'].map(code => [code, new RegExp('\\p{Script=' + code + '}', 'u')]),
        ['Kore', /\p{Script=Hangul}/u], ['Jpan', /[\p{Script=Hiragana}\p{Script=Katakana}]/u], ['Zzzz', /./u],
    ];

    /**
     * The name from its first letter with a place in the alphabet: Latin text
     * writes ayin, hamza and the ʻokina with signs that no script owns.
     */
    const nameStart = name => String(name == null ? '' : name).trim().replace(/^(?=\p{L})\p{Script=Common}+(?=\p{L})/u, '');

    /**
     * The heading a name stands under in that order: a letter A to Z (Č, Đ and
     * Ł have the place of C, D and L), a Latin letter that comes after Z, `#`
     * for numbers and signs, or the ISO 15924 code of another script, `Zzzz`
     * for one that has no code here.
     */
    function nameLetter(name) {
        const text = nameStart(name).normalize('NFC');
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
    root.prksNameStart = nameStart;
    root.prksNameLetters = LETTERS;
    if (typeof module !== 'undefined' && module.exports) module.exports = { compareNames, nameLetter };
})(typeof window === 'undefined' ? globalThis : window);
