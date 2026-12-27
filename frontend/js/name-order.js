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

    /** The text that orders a Person: the last name first, as the server sends it in `sort_name`. */
    function personSortName(person) {
        return person ? ((person.last_name || '') + ' ' + (person.first_name || '')).trim() : '';
    }

    root.prksCompareNames = compareNames;
    root.prksPersonSortName = personSortName;
    if (typeof module !== 'undefined' && module.exports) module.exports = { compareNames, personSortName };
})(typeof window === 'undefined' ? globalThis : window);
