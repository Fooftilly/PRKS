"""Work search reads on PostgreSQL (L-S-1 #637; ``docs/postgresql-architecture.md`` §8.3).

The query side of ``derived.work_search``. Python only splits the query
(:func:`split_query`): every Unicode step, folding, accent stripping and
punctuation cleanup, happens in SQL through the same functions the refresh
indexed with, so the stored and queried sides cannot drift.

A keyword search finds what Phase 1 (L-S-1) found: Works whose ``doc``
holds every token as a prefix, Works whose ``text_norm`` holds every token
as a substring, and Works whose linked people (``people_norm``) hold the
whole query. L-S-2 (#638) orders them by one score (§8.3, Ranking):

* each token weighs the best field it matches in, counted once however
  often it repeats there: a prefix in the title 1.0, in people or author
  text 0.9, a substring of the title 0.8, of a linked person 0.6, a prefix
  in a detail (journal, publisher, place, year, ISBN, DOI, Tag) 0.5, in the
  abstract 0.4, in the Research Note 0.2, a substring anywhere else
  0.15; the Work's base score is the mean over the tokens;
* plus 0.3 times the trigram similarity of the displayed title to the
  whole query, so a short exact title comes before a longer one;
* equal scores are then ordered by ``ts_rank_cd`` (normalization 32), a
  density tie-break that never outweighs a difference in score.

Only the first 50000 characters of each field are in ``doc`` (the schema's
tsvector bound); a token found only further on matches through
``text_norm`` and weighs 0.15, the substring weight.

Equal scores and density, and the filter-only lists, put the most recently
updated Work first, then the most recently created, then the id. The weights are
measured on ``tests/pg/search_corpus.py`` by ``tests/pg/search_ranking.py``.
"""

from __future__ import annotations

import itertools
import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from typing import LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope

# Today's token breaks: whitespace, "-" and "_" (``_prks_search_tokens``).
_BREAKS = re.compile(r"[\s\-_]+")

# SearchRoute.vue's maxlength, and the limit of a Saved View's query.
MAX_QUERY_CHARS = 500
# Ranking weighs every found Work against every token.
MAX_QUERY_TOKENS = 100
# PostgreSQL matches the pieces of one token as a phrase, one stack level each.
MAX_TOKEN_PIECES = 50


class QueryRefused(ValueError):
    """A free-text query past a limit; ``code`` is stable."""

    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


# A pair of quotation marks holds a phrase. Each opening mark has its own
# closing marks, so an apostrophe or a mark without its pair is plain text.
PHRASE = re.compile("\"([^\"]*)\"|[\u201c\u201d\u201e\u201f]([^\u201c\u201d\u201e\u201f\"]*)[\u201c\u201d\u201f\"]"
                     "|\u00ab([^\u00ab\u00bb]*)\u00bb|\u00bb([^\u00ab\u00bb]*)\u00ab|\u300c([^\u300c\u300d]*)\u300d")


# The address of a DOI, which finds the Work that keeps the DOI alone.
_DOI_ADDRESS = re.compile(r"(?i)(?<!\S)(?:(?:https?://)?(?:dx\.)?doi\.org/|doi:\s*)(?=10\.)")


@dataclass(frozen=True)
class Query:
    """A free-text query: every word it holds, and the phrases among them."""

    tokens: list[str]
    phrases: list[str]
    #: The words outside the phrases.
    words: list[str]


def _pieces(token: str) -> int:
    """How many parts punctuation and symbols split ``token`` into."""
    runs = itertools.groupby(token, key=lambda char: unicodedata.category(char)[0] in "PS")
    return sum(not separator for separator, _run in runs)


def parse_query(text: str) -> Query:
    """The words of a free-text query and its phrases in quotation marks.

    The words of a phrase are tokens too: they find the candidates and rank
    them, and the phrase then decides. Raises as :func:`split_query`.
    """
    phrases: list[str] = []

    def unquoted(match: re.Match[str]) -> str:
        words = next(part for part in match.groups() if part is not None)
        phrase = _DOI_ADDRESS.sub("", words.strip())
        if phrase:
            phrases.append(phrase)
        return " " + words + " "

    written = text or ""
    text = PHRASE.sub(unquoted, written)
    loose = PHRASE.sub(" ", written)
    return Query(split_query(_DOI_ADDRESS.sub("", text)), phrases, split_query(_DOI_ADDRESS.sub("", loose)))


def split_query(text: str) -> list[str]:
    """The tokens of a free-text query, unchanged otherwise (§8.3).

    No lowercasing, NFC or character filter: those happen in SQL, so a
    decomposed letter reaches PostgreSQL whole. Raises :class:`QueryRefused`
    for a query past a limit.
    """
    text = (text or "").strip()
    if len(text) > MAX_QUERY_CHARS:
        raise QueryRefused(f"The search is longer than {MAX_QUERY_CHARS} characters.", "QUERY_TOO_LONG")
    tokens = [token for token in _BREAKS.split(text) if token]
    if len(tokens) > MAX_QUERY_TOKENS:
        raise QueryRefused(f"The search has more than {MAX_QUERY_TOKENS} words.", "QUERY_TOO_COMPLEX")
    if any(_pieces(token) > MAX_TOKEN_PIECES for token in tokens):
        raise QueryRefused(f"A word of the search has more than {MAX_TOKEN_PIECES} parts.", "QUERY_TOO_COMPLEX")
    return tokens


_KEYWORD_SQL: LiteralString = r"""
WITH terms AS (
  SELECT t, i FROM unnest(%(tokens)s::text[]) WITH ORDINALITY AS u(t, i)
),
q AS (
  SELECT to_tsquery('prks.prks_search'::regconfig,
                    string_agg(prks.tsquery_word(t), ' & ' ORDER BY i)) AS query
  FROM terms
),
-- `p` and `dj` hold the two spellings of each token (§8.3). A row for each
-- spelling of the first token: UNION leaves one for a token without a "đ".
patterns AS (
  SELECT array_agg('%%' || prks.like_escape(n) || '%%' ORDER BY i) AS p,
         array_agg('%%' || prks.like_escape(d) || '%%' ORDER BY i) AS dj
  FROM (SELECT prks.search_token(t) AS n, prks.search_token(prks.search_dj(t)) AS d, i FROM terms) cleaned
  WHERE n <> ''
),
needles AS (
  SELECT p[1] AS first, p, dj FROM patterns
  UNION
  SELECT dj[1], p, dj FROM patterns
),
phrase AS (
  SELECT '%%' || prks.like_escape(prks.search_norm(spelling)) || '%%' AS p
  FROM (VALUES (%(phrase)s), (prks.search_dj(%(phrase)s))) AS spellings(spelling)
  WHERE %(phrase)s <> ''
),
-- Which Works a query finds is unchanged from Phase 1 (L-S-1): a full-text
-- hit, every token as a substring, or the whole query in a linked person.
-- The substring branch keeps Phase 1's primary-Manifestation join, so the
-- set is exactly the one L-S-1 returned.
found AS (
  SELECT s.work_id
  FROM derived.work_search s, q
  WHERE s.library_id = %(library_id)s AND s.doc @@ q.query
  UNION
  -- The first needle is the trigram index condition; the rest checks them all.
  SELECT s.work_id
  FROM derived.work_search s
  CROSS JOIN needles
  JOIN prks.works w ON w.library_id = s.library_id AND w.id = s.work_id
  JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
  WHERE s.library_id = %(library_id)s AND w.library_id = %(library_id)s
    AND s.text_norm LIKE needles.first
    AND (s.text_norm LIKE ALL (needles.p) OR (needles.p <> needles.dj AND NOT EXISTS (
      SELECT 1 FROM unnest(needles.p, needles.dj) AS spelled(d, dj)
      WHERE s.text_norm NOT LIKE spelled.d AND s.text_norm NOT LIKE spelled.dj)))
  UNION
  SELECT s.work_id
  FROM derived.work_search s, phrase
  WHERE s.library_id = %(library_id)s AND s.people_norm LIKE phrase.p ESCAPE '\'
),
quoted AS MATERIALIZED (
  SELECT prks.phrase_patterns(p) AS patterns FROM unnest(%(phrases)s::text[]) AS p
),
kept AS (
  SELECT f.work_id
  FROM found f
  JOIN derived.work_search s ON s.library_id = %(library_id)s AND s.work_id = f.work_id
  WHERE NOT EXISTS (SELECT 1 FROM quoted WHERE NOT (s.phrases LIKE ANY (quoted.patterns)))
),
-- Each token on its own: its prefix query and its substring needle.
token AS (
  SELECT i,
         to_tsquery('prks.prks_search'::regconfig, prks.tsquery_word(t)) AS tq,
         CASE WHEN prks.search_token(t) <> ''
              THEN ARRAY['%%' || prks.like_escape(prks.search_token(t)) || '%%',
                         '%%' || prks.like_escape(prks.search_token(prks.search_dj(t))) || '%%'] END AS needle,
         -- A DOI keeps its punctuation.
         '%%' || prks.like_escape(prks.search_norm(t)) || '%%' AS written
  FROM terms
),
-- A token's weight is the best field it matches in, counted once however
-- often it repeats there (§8.3, Ranking).
token_weight AS (
  SELECT f.work_id, k.i,
         CASE WHEN ts_filter(s.doc, '{a}') @@ k.tq THEN 1.0
              WHEN ts_filter(s.doc, '{b}') @@ k.tq THEN 0.9
              WHEN s.title_norm LIKE ANY (k.needle) THEN 0.8
              WHEN s.people_norm LIKE ANY (k.needle) THEN 0.6
              WHEN ts_filter(s.doc, '{c}') @@ k.tq AND s.details_norm LIKE ANY (k.needle || k.written) THEN 0.5
              WHEN ts_filter(s.doc, '{c}') @@ k.tq THEN 0.4
              WHEN ts_filter(s.doc, '{d}') @@ k.tq THEN 0.2
              WHEN s.text_norm LIKE ANY (k.needle) THEN 0.15
              ELSE 0.0 END AS w
  FROM kept f
  JOIN derived.work_search s ON s.library_id = %(library_id)s AND s.work_id = f.work_id
  CROSS JOIN token k
),
base AS (
  SELECT work_id, avg(w) AS w FROM token_weight GROUP BY work_id
),
scored AS (
  SELECT b.work_id,
         b.w
         + 0.3 * ext.similarity(split_part(s.title_norm, E'\n', 1), prks.search_norm(%(phrase)s)) AS score,
         ts_rank_cd(s.doc, q.query, 32) AS density
  FROM base b
  JOIN derived.work_search s ON s.library_id = %(library_id)s AND s.work_id = b.work_id
  CROSS JOIN q
)
SELECT scored.work_id
FROM scored
JOIN prks.works w ON w.library_id = %(library_id)s AND w.id = scored.work_id
ORDER BY scored.score DESC, scored.density DESC, w.updated_at DESC, w.created_at DESC, scored.work_id COLLATE "C"
"""


def keyword_work_ids(scope: LibraryScope, text: str) -> list[str]:
    """The Works a free-text query finds, best score first (module docs)."""
    query = parse_query(text)
    if not query.tokens:
        return []
    params = {"tokens": query.tokens, "phrases": query.phrases, "phrase": " ".join(query.tokens)}
    return [str(row["work_id"]) for row in scope.execute(_KEYWORD_SQL, params)]


# Where each part of the query is, for the Works a search returns: every field
# that holds a word or a phrase which is not in the title or a credit. A part
# matches a field as the search matches it: `needle` and `tq` a word, `phrase`
# the whole words of a quoted phrase in their order.
_MATCHES_SQL: LiteralString = r"""
WITH part AS (
  SELECT i, to_tsquery('prks.prks_search'::regconfig, prks.tsquery_word(t)) AS tq,
         ARRAY['%%' || prks.like_escape(prks.search_token(t)) || '%%',
               '%%' || prks.like_escape(prks.search_token(prks.search_dj(t))) || '%%',
               '%%' || prks.like_escape(prks.search_norm(t)) || '%%'] AS needle,
         NULL::text[] AS phrase
  FROM unnest(%(words)s::text[]) WITH ORDINALITY AS u(t, i)
  WHERE prks.search_token(t) <> ''
  UNION ALL
  SELECT -i, NULL, NULL, prks.phrase_patterns(p)
  FROM unnest(%(phrases)s::text[]) WITH ORDINALITY AS u(p, i)
  WHERE prks.phrase_patterns(p) IS NOT NULL
),
elsewhere AS MATERIALIZED (
  SELECT s.work_id, k.i, k.tq, k.needle, k.phrase, s.doc, s.text_norm, s.phrases,
         CASE WHEN k.phrase IS NULL AND NOT ts_filter(s.doc, '{c}') @@ k.tq THEN s.details_norm LIKE ANY (k.needle)
              ELSE prks.search_holds(s.details_norm, k.needle, k.tq, k.phrase) END AS in_details
  FROM derived.work_search s
  JOIN prks.works w ON w.library_id = s.library_id AND w.id = s.work_id
  CROSS JOIN part k
  WHERE s.library_id = %(library_id)s AND s.work_id = ANY(%(work_ids)s::text[])
    AND CASE WHEN k.phrase IS NULL
      THEN NOT (ts_filter(s.doc, '{a,b}') @@ k.tq OR s.title_norm LIKE ANY (k.needle) OR s.people_norm LIKE ANY (k.needle)
                OR coalesce(prks.search_spellings(w.author_text) LIKE ANY (k.needle), false))
      ELSE NOT (prks.search_holds(s.title_norm, NULL, NULL, k.phrase)
                OR prks.search_holds(s.people_norm, NULL, NULL, k.phrase)
                OR prks.search_holds(prks.search_spellings(w.author_text), NULL, NULL, k.phrase)) END
),
hits AS (
  SELECT e.work_id, e.i, hit.place, hit.field, hit.value, hit.alias, hit.region_id
  FROM elsewhere e
  JOIN prks.works w ON w.library_id = %(library_id)s AND w.id = e.work_id
  JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
  CROSS JOIN LATERAL (
    SELECT f.place, f.field, f.value, NULL::text AS alias, NULL::text AS region_id
    FROM (VALUES (1, 'journal', m.journal), (3, 'subtitle', m.subtitle), (4, 'publisher', m.publisher),
                 (5, 'location', m.location), (6, 'year', m.year), (7, 'doi', m.doi),
                 (8, 'isbn', m.isbn), (9, 'archive', concat_ws(', ', nullif(m.archive_name, ''), nullif(m.archive_collection, '')))) AS f(place, field, value)
    WHERE prks.search_holds(prks.search_spellings(f.value), e.needle, e.tq, e.phrase)
       OR (f.field = 'isbn' AND prks.search_holds(replace(f.value, '-', ''), e.needle, e.tq, e.phrase))
    UNION ALL
    SELECT 2, 'tag', t.name, CASE WHEN named.by_name THEN NULL ELSE named.alias END, NULL
    FROM prks.work_tags wt
    JOIN prks.tags t ON t.library_id = wt.library_id AND t.id = wt.tag_id
    CROSS JOIN LATERAL (
      SELECT prks.search_holds(prks.search_spellings(t.name), e.needle, e.tq, e.phrase) AS by_name,
             (SELECT min(a.alias COLLATE "C") FROM prks.tag_aliases a
              WHERE a.library_id = t.library_id AND a.tag_id = t.id
                AND prks.search_holds(prks.search_spellings(a.alias), e.needle, e.tq, e.phrase)) AS alias
    ) named
    WHERE wt.library_id = w.library_id AND wt.work_id = w.id AND (named.by_name OR named.alias IS NOT NULL)
    UNION ALL
    SELECT 10, CASE WHEN r.name = '' THEN 'region' ELSE 'place' END, coalesce(nullif(r.name, ''), left(r.comment, 200)), NULL, r.id
    FROM prks.assets a
    JOIN prks.picture_regions r ON r.library_id = a.library_id AND r.asset_id = a.id
    WHERE a.library_id = w.library_id AND a.manifestation_id = m.id
      AND prks.search_holds(prks.search_spellings(concat_ws(E'\n', nullif(r.name, ''), r.comment)), e.needle, e.tq, e.phrase)
  ) hit
  WHERE e.in_details
  UNION ALL
  SELECT e.work_id, e.i,
         CASE place.field WHEN 'abstract' THEN 9 WHEN 'summary' THEN 10 ELSE 11 END, place.field, NULL, NULL, NULL
  FROM elsewhere e
  JOIN prks.works w ON w.library_id = %(library_id)s AND w.id = e.work_id
  JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
  CROSS JOIN LATERAL (
    SELECT coalesce(CASE WHEN e.phrase IS NOT NULL
                           THEN prks.search_phrase(coalesce(m.abstract, w.abstract)) LIKE ANY (e.phrase)
                                OR prks.search_phrase(w.my_summary) LIKE ANY (e.phrase)
                         WHEN ts_filter(e.doc, '{c}') @@ e.tq THEN true
                         WHEN ts_filter(e.doc, '{d}') @@ e.tq THEN false
                         ELSE prks.search_spellings(coalesce(m.abstract, w.abstract)) LIKE ANY (e.needle)
                              OR prks.search_spellings(w.my_summary) LIKE ANY (e.needle)
                    END, false) AS said
  ) here
  CROSS JOIN LATERAL (
    SELECT CASE WHEN NOT here.said THEN 'notes'
                WHEN w.my_summary = '' THEN 'abstract'
                WHEN e.phrase IS NOT NULL
                  THEN CASE WHEN prks.search_phrase(coalesce(m.abstract, w.abstract)) LIKE ANY (e.phrase)
                       THEN 'abstract' ELSE 'summary' END
                WHEN NOT prks.search_holds(prks.search_spellings(left(coalesce(m.abstract, w.abstract), 50000)),
                                           e.needle, e.tq, NULL)
                  AND prks.search_holds(prks.search_spellings(w.my_summary), e.needle, e.tq, NULL) THEN 'summary'
                ELSE 'abstract' END AS field
  ) place
  WHERE NOT e.in_details AND (e.doc @@ e.tq OR e.text_norm LIKE ANY (e.needle) OR e.phrases LIKE ANY (e.phrase))
)
SELECT work_id, i, field, value AS text, alias, region_id FROM hits ORDER BY work_id, place, value COLLATE "C", i, region_id COLLATE "C"
"""


Match = dict[str, Optional[str]]
# (field, text) -> the words it holds, the aliases that matched instead of the text, and the region of each such word.
_Places = dict[tuple[str, Optional[str]], tuple[set[int], set[str], list[str]]]


def matches(scope: LibraryScope, text: str, work_ids: list[str]) -> dict[str, list[Match]]:
    """Per Work of ``work_ids``, where the words are that its title and credits do not hold.

    As few fields as name every such word: the field that holds the most of
    them first, so an ISBN is not also the year that holds one of its parts.
    """
    query = parse_query(text)
    places: dict[str, _Places] = {}
    if not query.tokens or not work_ids:
        return {}
    for row in scope.execute(_MATCHES_SQL, {"words": query.words, "phrases": query.phrases, "work_ids": work_ids}):
        place = (row["field"], row["text"])
        words, aliases, regions = places.setdefault(str(row["work_id"]), {}).setdefault(place, (set(), set(), []))
        words.add(row["i"])
        if row["alias"]:
            aliases.add(row["alias"])
        if row["region_id"]:
            regions.append(row["region_id"])
    return {work_id: _fewest(fields) for work_id, fields in places.items()}


def _fewest(fields: _Places) -> list[Match]:
    missing: set[int] = set()
    for words, _aliases, _regions in fields.values():
        missing |= words
    chosen: list[tuple[str, Optional[str]]] = []
    while missing:
        place = max(fields, key=lambda name: len(fields[name][0] & missing))
        chosen.append(place)
        missing -= fields[place][0]
    return [{"field": place[0], "text": place[1], "alias": ", ".join(sorted(aliases)) or None,
             **({"region_id": Counter(regions).most_common(1)[0][0]} if regions else {})}
            for place, (_words, aliases, regions) in fields.items() if place in chosen]


# A whole-string filter keeps punctuation on both sides (§8.3): the needle is
# search_norm of the trimmed filter, escaped after folding.
_AUTHOR_SQL: LiteralString = r"""
WITH needle AS (
  SELECT '%%' || prks.like_escape(prks.search_norm(spelling)) || '%%' AS p
  FROM (VALUES (%(author)s), (prks.search_dj(%(author)s))) AS spellings(spelling)
)
SELECT w.id AS work_id
FROM prks.works w, needle
WHERE w.library_id = %(library_id)s AND prks.search_spellings(w.author_text) LIKE needle.p ESCAPE '\'
UNION
SELECT s.work_id
FROM derived.work_search s, needle
WHERE s.library_id = %(library_id)s AND s.people_norm LIKE needle.p ESCAPE '\'
"""


def author_work_ids(scope: LibraryScope, author: str) -> list[str]:
    """Works whose author text or a linked person's name or alias holds ``author``.

    The people side is ``people_norm``: each credited person's name and
    aliases, in credits scope, as SQLite's ``credits_scope_sql``.
    """
    needle = (author or "").strip()
    if not needle:
        return []
    rows = scope.execute(_AUTHOR_SQL, {"author": needle})
    return sorted(str(row["work_id"]) for row in rows)


# The displayed publisher is the primary Manifestation's. A publisher record
# whose name or an alias holds the filter also brings in every Work whose
# displayed publisher has the identity key of one of that record's labels.
# The identity key collapses spaces, so labels that are the same name match alike.
_PUBLISHER_SQL: LiteralString = r"""
WITH needle AS (
  SELECT array_agg('%%' || prks.like_escape(prks.search_norm(spelling)) || '%%') AS p
  FROM (VALUES (prks.identity_key(%(publisher)s)),
               (prks.search_dj(prks.identity_key(%(publisher)s)))) AS spellings(spelling)
),
named AS (
  SELECT p.id FROM prks.publishers p, needle
  WHERE p.library_id = %(library_id)s AND prks.search_spellings(prks.identity_key(p.name)) LIKE ANY (needle.p)
  UNION
  SELECT a.publisher_id FROM prks.publisher_aliases a, needle
  WHERE a.library_id = %(library_id)s AND prks.search_spellings(prks.identity_key(a.alias)) LIKE ANY (needle.p)
),
labels AS (
  SELECT k.key FROM prks.publisher_keys k
  WHERE k.library_id = %(library_id)s AND k.publisher_id IN (SELECT id FROM named)
)
SELECT w.id AS work_id
FROM prks.works w
JOIN prks.manifestations m ON m.library_id = w.library_id AND m.id = w.primary_manifestation_id
CROSS JOIN needle
WHERE w.library_id = %(library_id)s
  AND (prks.search_spellings(prks.identity_key(m.publisher)) LIKE ANY (needle.p)
       OR prks.identity_key(m.publisher) IN (SELECT key FROM labels))
"""


def publisher_work_ids(scope: LibraryScope, publisher: str) -> list[str]:
    """Works whose displayed publisher holds ``publisher``, or names a matching publisher record."""
    needle = (publisher or "").strip()
    if not needle:
        return []
    rows = scope.execute(_PUBLISHER_SQL, {"publisher": needle})
    return sorted(str(row["work_id"]) for row in rows)


_ON_PAPER_SQL: LiteralString = r"""
WITH needle AS (
  SELECT array_agg('%%' || prks.like_escape(prks.search_norm(spelling)) || '%%') AS p
  FROM (VALUES (%(place)s), (prks.search_dj(%(place)s))) AS spellings(spelling)
)
SELECT w.id AS work_id, w.copy_place
FROM prks.works w, needle
WHERE w.library_id = %(library_id)s AND w.copy_kind = 'paper'
  AND (%(place)s = '' OR prks.search_spellings(w.copy_place) LIKE ANY (needle.p))
"""


def on_paper(scope: LibraryScope, place: str) -> dict[str, str]:
    """The place of each paper copy whose place holds ``place``, by Work; of every paper copy for a blank place."""
    rows = scope.execute(_ON_PAPER_SQL, {"place": (place or "").strip()})
    return {str(row["work_id"]): str(row["copy_place"]) for row in rows}


_COPY_PLACES_SQL: LiteralString = """
SELECT copy_place FROM prks.works
WHERE library_id = %(library_id)s AND copy_kind = 'paper' AND copy_place <> ''
GROUP BY copy_place
ORDER BY max(updated_at) DESC, copy_place COLLATE "C"
LIMIT 200
"""


def copy_places(scope: LibraryScope) -> list[str]:
    """The places paper copies are at, the last used first."""
    return [str(row["copy_place"]) for row in scope.execute(_COPY_PLACES_SQL)]


_BY_RECENCY_SQL: LiteralString = """
SELECT id FROM prks.works
WHERE library_id = %(library_id)s AND id = ANY(%(work_ids)s::text[])
ORDER BY updated_at DESC, created_at DESC, id COLLATE "C"
"""


def by_recency(scope: LibraryScope, work_ids: list[str]) -> list[str]:
    """The named Works of this Library, most recently updated first."""
    if not work_ids:
        return []
    return [str(row["id"]) for row in scope.execute(_BY_RECENCY_SQL, {"work_ids": work_ids})]


_TAGGED_SQL: LiteralString = """
SELECT w.id FROM prks.works w
JOIN prks.work_tags wt ON wt.library_id = w.library_id AND wt.work_id = w.id
WHERE w.library_id = %(library_id)s AND wt.tag_id = %(tag_id)s
ORDER BY w.created_at DESC, w.id COLLATE "C"
"""


def tagged_work_ids(scope: LibraryScope, label: str) -> list[str]:
    """``get_works_by_tag_name``: the Works tagged with the Tag whose name or alias is ``label``, newest first."""
    from backend.domain.organization import tags

    tag_id = tags.resolve_label(scope, (label or "").strip())
    if tag_id is None:
        return []
    return [str(row["id"]) for row in scope.execute(_TAGGED_SQL, {"tag_id": tag_id})]
