/**
 * Research-note references: legacy literal [[concept:Name]], encoded
 * [[concept-encoded:URIComponent(Name)]] for names with delimiters, and
 * [[argument:A-ID|Label]]. Keep parity with backend/domain/research/research_markup.py.
 */
(function (root) {
    'use strict';

    const CONCEPT_REF_MAX = 160;
    const ARGUMENT_LABEL_MAX = 240;
    const ARGUMENT_ID_RE = /^A-[A-Za-z0-9]{1,32}$/;
    const ENCODED_CONCEPT_PREFIX = '[[concept-encoded:';
    const ENCODED_CONCEPT_BODY_MAX = CONCEPT_REF_MAX * 12;
    const ENCODED_CONCEPT_BODY_RE = /^(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2})+$/;
    /* What Python's str.split()/str.strip() treat as whitespace, character for
     * character the class in backend/domain/text_identity.py and
     * prks.identity_key. JavaScript's \s differs: it adds U+FEFF and leaves
     * out U+001C..U+001F. */
    const WHITESPACE = '\t\n\u000b\f\r\u001c\u001d\u001e\u001f \u0085\u00a0\u1680' +
        '\u2000-\u200a\u2028\u2029\u202f\u205f\u3000';
    const WHITESPACE_RUN_RE = new RegExp('[' + WHITESPACE + ']+', 'g');
    const WHITESPACE_EDGES_RE = new RegExp('^[' + WHITESPACE + ']+|[' + WHITESPACE + ']+$', 'g');

    function stripWhitespace(text) {
        return text.replace(WHITESPACE_EDGES_RE, '');
    }

    function canonicalConceptName(raw) {
        return stripWhitespace(String(raw == null ? '' : raw)
            .normalize('NFC')
            .replace(WHITESPACE_RUN_RE, ' '));
    }

    /* Two names share a key exactly when Python's str.casefold() (and
     * prks.identity_key) folds them alike. Upper-then-lower case mapping is
     * locale-free and matches full case folding on every assigned code point
     * except two, mapped here: dotless i stays apart from i, and capital
     * sharp s folds to "ss" like sharp s. tests/test_research_markup_differential.py
     * checks the equivalence on every code point. */
    function foldCase(text) {
        return text.split('\u0131')
            .map(function (part) { return part.toUpperCase().toLowerCase().replace(/\u00df/g, 'ss'); })
            .join('\u0131');
    }

    function normalizeConceptKey(raw) {
        return foldCase(canonicalConceptName(raw));
    }

    function sameSpelling(a, b) {
        return normalizeConceptKey(a) === normalizeConceptKey(b);
    }

    /** Matched picker rows with the names spelled as typed first: Enter takes the first row. */
    function spelledFirst(rows, query, nameOf) {
        const spelled = rows.filter(function (row) { return sameSpelling(nameOf(row), query); });
        return spelled.length ? spelled.concat(rows.filter(function (row) { return !spelled.includes(row); })) : rows;
    }

    /* Serbian Cyrillic in Latin letters without accents, as prks.search_fold writes it. */
    const SERBIAN = new Map((
        'аa бb вv гg дd ђđ еe жz зz иi јj кk лl љlj мm нn њnj оo пp рr сs тt ћc уu фf хh цc чc џdz шs ёe ѐe ѝi'
    ).split(' ').map(function (pair) { return [pair.charAt(0), pair.slice(1)]; }));
    const SERBIAN_RE = new RegExp('[' + Array.from(SERBIAN.keys()).join('') + ']', 'g');

    /* Letters and punctuation that Unicode does not decompose, with the text
     * PostgreSQL's unaccent gives them. "đ" stays: keySpellings reads it. */
    const UNACCENTED = new Map((
        'ªa ºo æae ðd øo þth ħh ıi ĳij ĸq ŀl łl ŋn œoe ŧt ǆdz ǉlj ǌnj ǳdz ' +
        'ςσ ¡! ¿? «<< »>> ‹< ›> ‐- ‑- ‒- –- —- ―- ʼ\' ‘\' ’\' ‚, ‛\' “" ”" „,, ‟" ′\' ″" …...'
    ).split(' ').map(function (pair) { return [pair.charAt(0), pair.slice(1)]; }));
    const UNACCENTED_RE = new RegExp('[' + Array.from(UNACCENTED.keys()).join('') + ']', 'g');

    /* What an in-page filter compares. It folds a name as Search does
     * (prks.search_norm), so "culno" finds "Čulno". Two different names can
     * share this key: use sameSpelling to decide whether a name exists, and
     * keyHas, keyStarts and keyIs to compare two keys. */
    function nameFilterKey(raw) {
        const key = normalizeConceptKey(raw);
        if (!/[^\x00-\x7f]/.test(key)) return key;
        return key.replace(SERBIAN_RE, function (char) { return SERBIAN.get(char); })
            .normalize('NFD')
            .replace(/([\p{Script=Latin}\p{Script=Greek}])\p{Mn}+/gu, '$1')
            .normalize('NFC')
            .replace(/[\u0300-\u0362]/g, '')
            .replace(UNACCENTED_RE, function (char) { return UNACCENTED.get(char); });
    }

    /** "đ" is typed as "d" and as "dj". Two keys match when they match in one of these spellings. */
    function keySpellings(key) {
        return [key.replaceAll('đ', 'd'), key.replaceAll('đ', 'dj')];
    }

    function inOneSpelling(key, needle, matches) {
        if (!key.includes('đ') && !needle.includes('đ')) return matches(key, needle);
        const typed = keySpellings(needle);
        return keySpellings(key).some(function (spelling, i) { return matches(spelling, typed[i]); });
    }

    function keyHas(key, needle) {
        return inOneSpelling(key, needle, function (a, b) { return a.includes(b); });
    }

    function keyStarts(key, needle) {
        return inOneSpelling(key, needle, function (a, b) { return a.startsWith(b); });
    }

    function keyIs(key, needle) {
        return inOneSpelling(key, needle, function (a, b) { return a === b; });
    }

    function wordsOf(key) {
        return key.split(/[\s,.'/-]+/).filter(Boolean);
    }

    function nameWords(raw) {
        return wordsOf(nameFilterKey(raw));
    }

    /** Whether every word typed is in one of the texts (or their keys), in any order. One letter is an initial. */
    function textsHaveWords(texts, query) {
        const typed = nameWords(query);
        if (!typed.length) return false;
        const words = texts.flatMap(nameWords);
        return typed.every(function (word) {
            return words.some(function (one) { return word.length > 1 ? keyHas(one, word) : keyStarts(one, word); });
        });
    }

    /** "Čolić, Ana" finds "Ana Čolić". */
    function nameHasWords(name, query) {
        return textsHaveWords([name], query);
    }

    /** Whether a filter finds a record by its texts (or their keys): one has the query as typed, or together they have its words. */
    function textsMatch(texts, query) {
        const needle = nameFilterKey(query);
        return texts.some(function (text) { return keyHas(nameFilterKey(text), needle); }) || textsHaveWords(texts, query);
    }

    /** Whether a filter finds a name (or its key): as typed, or with the words in another order. */
    function nameMatches(name, query) {
        return textsMatch([name], query);
    }

    /* Letters added, left out, changed or swapped with the next one, up to `limit`; else Infinity. */
    function lettersApart(a, b, limit) {
        if (Math.abs(a.length - b.length) > limit) return Infinity;
        let before = [];
        let above = Array.from({ length: b.length + 1 }, function (_v, j) { return j; });
        for (let i = 1; i <= a.length; i += 1) {
            const row = [i];
            for (let j = 1; j <= b.length; j += 1) {
                const changed = a[i - 1] === b[j - 1] ? 0 : 1;
                row[j] = Math.min(above[j] + 1, row[j - 1] + 1, above[j - 1] + changed);
                if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                    row[j] = Math.min(row[j], before[j - 2] + 1);
                }
            }
            if (Math.min.apply(null, row) > limit) return Infinity;
            before = above;
            above = row;
        }
        return above[b.length] <= limit ? above[b.length] : Infinity;
    }

    function singular(word) {
        return word.length > 4 ? word.replace(/ies$/, 'y') : word;
    }

    /* Short names differ by a letter without being related, and so do longer
     * ones that start differently ("realism", "dualism"). */
    function lettersAllowed(a, b) {
        const shorter = Math.min(a.length, b.length);
        if (shorter < 4) return 0;
        if (a[0] !== b[0]) return shorter > 5 ? 1 : 0;
        return shorter > 6 ? 2 : 1;
    }

    /**
     * How far a typed name is from an existing one: 0 for the same words in
     * any order (commas and hyphens do not count), 1 when only accents differ,
     * 2 or 3 for one or two wrong letters, Infinity for another name or other
     * numbers ("Volume 1.2" is not "Volume 12").
     */
    function nameDistance(name, query) {
        const typed = keySpellings(nameFilterKey(query));
        const distances = keySpellings(nameFilterKey(name)).map(function (spelling, i) {
            return keyDistance(spelling, typed[i], name, query);
        });
        return Math.min.apply(null, distances);
    }

    function keyDistance(nameKey, queryKey, name, query) {
        const a = wordsOf(nameKey).map(singular);
        const b = wordsOf(queryKey).map(singular);
        if (!a.length || !b.length) return Infinity;
        const digits = function (words) { return words.join(' ').replace(/[^\p{N}]+/gu, ' ').trim(); };
        if (digits(a) !== digits(b)) return Infinity;
        const sorted = function (words) { return words.slice().sort().join(' '); };
        if (sorted(a) === sorted(b) || a.join('') === b.join('')) {
            const spelled = [name, query].map(function (raw) { return wordsOf(normalizeConceptKey(raw)); });
            return sorted(spelled[0]) === sorted(spelled[1]) || spelled[0].join('') === spelled[1].join('') ? 0 : 1;
        }
        const apart = function (left, right) {
            return lettersApart(left, right, lettersAllowed(left, right));
        };
        return 1 + Math.min(apart(a.join(''), b.join('')), apart(sorted(a), sorted(b)));
    }

    /** The rows with a name close to the one typed, nearest first. */
    function similarNames(rows, query, namesOf) {
        if (!nameWords(query).length) return [];
        const tiers = [[], [], [], []];
        for (const row of rows) {
            const distance = Math.min.apply(null, namesOf(row).map(function (name) { return nameDistance(name, query); }));
            if (tiers[distance]) tiers[distance].push(row);
        }
        return tiers.flat();
    }

    /** Two names with the same words are one person, as `same_person` in backend/domain/name_match.py compares. */
    function personWords(name) {
        return wordsOf(nameFilterKey(name)).map(function (word) { return word.replace(/đ|dj/g, 'd'); }).sort().join(' ');
    }

    /**
     * Every author of a file when only some of them are linked: where Author
     * (text) has more names and each linked name is one of them, its names in
     * their order. Null where the linked names are the author list.
     */
    function wholeAuthorList(authorText, linked) {
        const names = String(authorText || '').split(';').map(function (name) { return name.trim(); }).filter(Boolean);
        if (!linked.length || names.length <= linked.length) return null;
        const open = linked.slice();
        const list = names.map(function (name) {
            const at = open.findIndex(function (other) {
                return personWords(other) === personWords(name);
            });
            if (at >= 0) return open.splice(at, 1)[0];
            const comma = name.indexOf(',');
            return comma < 0 ? name : (name.slice(comma + 1).trim() + ' ' + name.slice(0, comma).trim()).trim();
        });
        return open.length ? null : list;
    }

    /** The author line of a file that credits some authors only as text; else "". */
    function wholeAuthors(work) {
        if (work.source_kind === 'video' || !Array.isArray(work.linked_people)) return '';
        const of = function (role) { return work.linked_people.filter(function (person) { return person.role_type === role; }); };
        const authors = of('Author');
        const linked = (authors.length ? authors : of('Interviewee')).filter(function (person) { return person.display_name; });
        const list = wholeAuthorList(work.author_text, linked.map(function (person) { return person.display_name; }));
        return list ? list.join(', ') : '';
    }

    /* The first index of `needle` at or after `from`, for a scan whose `from`
     * never decreases: each part of the text is searched once, so a note of
     * unclosed markers stays linear. */
    function nextOccurrence(text, needle) {
        let found = -2;
        return function (from) {
            if (found === -1 || found >= from) return found;
            found = text.indexOf(needle, from);
            return found;
        };
    }

    function atLineStart(text, i) {
        return i === 0 || text.charAt(i - 1) === '\n';
    }

    function openFence(text, i) {
        const n = text.length;
        let j = i;
        let spaces = 0;
        while (spaces < 3 && j < n && text.charAt(j) === ' ') {
            spaces += 1;
            j += 1;
        }
        if (j >= n) return null;
        const ch = text.charAt(j);
        if (ch !== '`' && ch !== '~') return null;
        let k = j;
        while (k < n && text.charAt(k) === ch) k += 1;
        const flen = k - j;
        if (flen < 3) return null;
        while (k < n && text.charAt(k) !== '\n') k += 1;
        if (k < n) k += 1;
        const closer = findFenceClose(text, k, ch, flen);
        return { start: i, closer: closer };
    }

    function findFenceClose(text, start, ch, flen) {
        const n = text.length;
        let i = start;
        while (i < n) {
            if (atLineStart(text, i)) {
                let j = i;
                let spaces = 0;
                while (spaces < 3 && j < n && text.charAt(j) === ' ') {
                    spaces += 1;
                    j += 1;
                }
                let k = j;
                while (k < n && text.charAt(k) === ch) k += 1;
                if (k - j >= flen) {
                    let rest = k;
                    while (rest < n && (text.charAt(rest) === ' ' || text.charAt(rest) === '\t')) rest += 1;
                    if (rest >= n || text.charAt(rest) === '\n') {
                        return rest >= n ? n : rest + 1;
                    }
                }
            }
            i += 1;
        }
        return n;
    }

    /* The end of the inline code span that opens at the backtick `i`: the rest
     * of its run opens the span, and the next whole run of that length closes
     * it. `i` never decreases, so each backtick run is passed once and a note
     * of unclosed runs stays linear. */
    function inlineCodeEnds(text) {
        const runEnds = [];
        const startsByLength = new Map();
        const runs = /`+/g;
        let match;
        while ((match = runs.exec(text)) !== null) {
            const length = match[0].length;
            runEnds.push(match.index + length);
            if (!startsByLength.has(length)) startsByLength.set(length, { starts: [], next: 0 });
            startsByLength.get(length).starts.push(match.index);
        }
        let run = 0;
        return function (i) {
            while (runEnds[run] <= i) run += 1;
            const opened = runEnds[run];
            const length = opened - i;
            const closers = startsByLength.get(length);
            if (!closers) return null;
            while (closers.starts[closers.next] < opened) closers.next += 1;
            return closers.next < closers.starts.length ? closers.starts[closers.next] + length : null;
        };
    }

    function liveMask(text) {
        const n = text.length;
        const flags = new Array(n);
        for (let i = 0; i < n; i++) flags[i] = 'Y';
        const codeEnd = inlineCodeEnds(text);
        let i = 0;
        while (i < n) {
            if (atLineStart(text, i)) {
                const fence = openFence(text, i);
                if (fence) {
                    for (let k = fence.start; k < fence.closer; k++) flags[k] = 'N';
                    i = fence.closer;
                    continue;
                }
            }
            if (text.charAt(i) === '`') {
                // No line-start case: a fence was tried first, and three or
                // more backticks at a line start always open one.
                const end = codeEnd(i);
                if (end != null) {
                    for (let k = i; k < end; k++) flags[k] = 'N';
                    i = end;
                    continue;
                }
            }
            i += 1;
        }
        return flags.join('');
    }

    function spanLive(live, start, end) {
        for (let i = start; i < end; i++) {
            if (live.charAt(i) !== 'Y') return false;
        }
        return true;
    }

    /* A legacy or argument marker [start, close + 2): on one line and outside
     * code. The finders answer in constant time per marker. */
    function markerSpan(scan, start, innerStart) {
        const close = scan.close(innerStart);
        if (close < 0) return null;
        const end = close + 2;
        const newline = scan.newline(start);
        if (newline >= 0 && newline < end) return null;
        const dead = scan.dead(start);
        if (dead >= 0 && dead < end) return null;
        return { close: close, end: end };
    }

    function parseResearchMarkup(text) {
        const out = { conceptRefs: [], argumentRefs: [] };
        if (!text) return out;
        const live = liveMask(text);
        const n = text.length;
        const scan = {
            close: nextOccurrence(text, ']]'),
            newline: nextOccurrence(text, '\n'),
            dead: nextOccurrence(live, 'N'),
        };
        let i = 0;
        while (i < n) {
            if (live.charAt(i) !== 'Y') {
                i += 1;
                continue;
            }
            if (text.charAt(i) === '\\' && i + 2 < n && text.charAt(i + 1) === '[' && text.charAt(i + 2) === '[') {
                i += 3;
                continue;
            }
            if (text.startsWith(ENCODED_CONCEPT_PREFIX, i)) {
                const parsedEncoded = tryEncodedConcept(text, live, i);
                if (parsedEncoded) {
                    out.conceptRefs.push(parsedEncoded);
                    i = parsedEncoded.end;
                    continue;
                }
            }
            if (text.startsWith('[[concept:', i)) {
                const parsed = tryConcept(text, scan, i);
                if (parsed) {
                    out.conceptRefs.push(parsed);
                    i = parsed.end;
                    continue;
                }
            }
            if (text.startsWith('[[argument:', i)) {
                const parsed = tryArgument(text, scan, i);
                if (parsed) {
                    out.argumentRefs.push(parsed);
                    i = parsed.end;
                    continue;
                }
            }
            i += 1;
        }
        return out;
    }

    function tryConcept(text, scan, start) {
        /* Legacy markers remain literal, including backslashes immediately
         * before a bracket and doubled backslashes. */
        const innerStart = start + '[[concept:'.length;
        const span = markerSpan(scan, start, innerStart);
        if (!span) return null;
        const close = span.close;
        const end = span.end;
        const name = canonicalConceptName(text.slice(innerStart, close));
        if (!name || Array.from(name).length > CONCEPT_REF_MAX) return null;
        return { start: start, end: end, raw: text.slice(start, end), name: name };
    }

    function tryEncodedConcept(text, live, start) {
        const innerStart = start + ENCODED_CONCEPT_PREFIX.length;
        /* Constant-bounded search: malformed markers cannot trigger a
         * quadratic scan of a large note. */
        const slice = text.slice(innerStart, innerStart + ENCODED_CONCEPT_BODY_MAX + 2);
        const endOfBody = slice.indexOf(']]');
        if (endOfBody < 0) return null;
        const end = innerStart + endOfBody + 2;
        if (!spanLive(live, start, end)) return null;
        const body = slice.slice(0, endOfBody);
        if (!ENCODED_CONCEPT_BODY_RE.test(body)) return null;
        let decoded;
        try {
            decoded = decodeURIComponent(body);
        } catch (_e) { return null; }
        // Match the accepted Concept names: C1 characters are not forbidden.
        if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
        const name = canonicalConceptName(decoded);
        if (!name || Array.from(name).length > CONCEPT_REF_MAX) return null;
        return { start: start, end: end, raw: text.slice(start, end),
            name: name, encoded: true };
    }

    function tryArgument(text, scan, start) {
        const innerStart = start + '[[argument:'.length;
        const span = markerSpan(scan, start, innerStart);
        if (!span) return null;
        const close = span.close;
        const end = span.end;
        const inner = text.slice(innerStart, close);
        const pipe = inner.indexOf('|');
        let idRaw;
        let label = '';
        if (pipe >= 0) {
            idRaw = stripWhitespace(inner.slice(0, pipe));
            label = stripWhitespace(inner.slice(pipe + 1));
        } else {
            idRaw = stripWhitespace(inner);
        }
        if (!ARGUMENT_ID_RE.test(idRaw)) return null;
        // Code points, as Python counts: an emoji is one character, not two.
        if (Array.from(label).length > ARGUMENT_LABEL_MAX) return null;
        return {
            start: start,
            end: end,
            raw: text.slice(start, end),
            argumentId: idRaw,
            label: label,
        };
    }

    function esc(s) {
        if (typeof root.prksEscapeHtml === 'function') return root.prksEscapeHtml(s);
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function replaceResearchRefs(plainText, refs, transformPlain) {
        if (plainText == null || plainText === '') return plainText;
        // Apply later wiki/PDF passes only to raw note spans. Concept labels
        // rendered below must not become input to another marker parser.
        const renderPlain = typeof transformPlain === 'function'
            ? transformPlain : function (text) { return text; };
        const map = refs || {};
        const concepts = new Map();
        const argumentsMap = new Map();
        (map.concepts || []).forEach(function (c) {
            if (c && c.id) {
                concepts.set(normalizeConceptKey(c.name || ''), c);
                if (Array.isArray(c.aliases)) {
                    c.aliases.forEach(function (a) {
                        concepts.set(normalizeConceptKey(a), c);
                    });
                }
            }
        });
        (map.arguments || []).forEach(function (a) {
            if (a && a.id) argumentsMap.set(a.id, a);
        });
        const markup = parseResearchMarkup(plainText);
        const parts = [];
        let cursor = 0;
        const events = [];
        markup.conceptRefs.forEach(function (r) {
            events.push({ start: r.start, end: r.end, kind: 'concept', ref: r });
        });
        markup.argumentRefs.forEach(function (r) {
            events.push({ start: r.start, end: r.end, kind: 'argument', ref: r });
        });
        events.sort(function (a, b) {
            return a.start - b.start;
        });
        events.forEach(function (ev) {
            parts.push(renderPlain(plainText.slice(cursor, ev.start)));
            if (ev.kind === 'concept') {
                const rec = concepts.get(normalizeConceptKey(ev.ref.name));
                if (rec && rec.id) {
                    parts.push(
                        '<a href="#/concepts/' +
                            encodeURIComponent(rec.id) +
                            '" class="wiki-link-internal">' +
                            esc(ev.ref.name) +
                            '</a>'
                    );
                } else {
                    parts.push(ev.ref.encoded
                        ? '<span class="wiki-link-unresolved" title="Unresolved concept">' +
                            esc(ev.ref.name) + '</span>'
                        : plainText.slice(ev.start, ev.end));
                }
            } else {
                const rec = argumentsMap.get(ev.ref.argumentId);
                if (rec && rec.id) {
                    const label = ev.ref.label || rec.name || rec.id;
                    parts.push(
                        '<a href="#/arguments/' +
                            encodeURIComponent(rec.id) +
                            '" class="wiki-link-internal">' +
                            esc(label) +
                            '</a>'
                    );
                } else {
                    parts.push(
                        '<span class="wiki-link-unresolved" title="Unresolved argument">' +
                            esc(ev.ref.raw) +
                            '</span>'
                    );
                }
            }
            cursor = ev.end;
        });
        parts.push(renderPlain(plainText.slice(cursor)));
        return parts.join('');
    }

    const api = {
        PRKS_CONCEPT_REF_MAX: CONCEPT_REF_MAX,
        PRKS_ARGUMENT_LABEL_MAX: ARGUMENT_LABEL_MAX,
        prksCanonicalConceptName: canonicalConceptName,
        prksNormalizeConceptKey: normalizeConceptKey,
        prksNameFilterKey: nameFilterKey,
        prksKeySpellings: keySpellings,
        prksKeyHas: keyHas,
        prksKeyStarts: keyStarts,
        prksKeyIs: keyIs,
        prksSameSpelling: sameSpelling,
        prksSpelledFirst: spelledFirst,
        prksNameHasWords: nameHasWords,
        prksTextsMatch: textsMatch,
        prksNameMatches: nameMatches,
        prksNameDistance: nameDistance,
        prksSimilarNames: similarNames,
        prksWholeAuthorList: wholeAuthorList,
        prksWholeAuthors: wholeAuthors,
        prksParseResearchMarkup: parseResearchMarkup,
        prksReplaceResearchRefs: replaceResearchRefs,
    };
    Object.keys(api).forEach(function (k) {
        root[k] = api[k];
    });
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this);
