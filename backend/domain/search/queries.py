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
  in the abstract 0.4, in the Research Note 0.2, a substring anywhere else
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
from typing import LiteralString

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


def _pieces(token: str) -> int:
    """How many parts punctuation and symbols split ``token`` into."""
    runs = itertools.groupby(token, key=lambda char: unicodedata.category(char)[0] in "PS")
    return sum(not separator for separator, _run in runs)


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
-- Each token on its own: its prefix query and its substring needle.
token AS (
  SELECT i,
         to_tsquery('prks.prks_search'::regconfig, prks.tsquery_word(t)) AS tq,
         CASE WHEN prks.search_token(t) <> ''
              THEN ARRAY['%%' || prks.like_escape(prks.search_token(t)) || '%%',
                         '%%' || prks.like_escape(prks.search_token(prks.search_dj(t))) || '%%'] END AS needle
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
              WHEN ts_filter(s.doc, '{c}') @@ k.tq THEN 0.4
              WHEN ts_filter(s.doc, '{d}') @@ k.tq THEN 0.2
              WHEN s.text_norm LIKE ANY (k.needle) THEN 0.15
              ELSE 0.0 END AS w
  FROM found f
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
    tokens = split_query(text)
    if not tokens:
        return []
    params = {"tokens": tokens, "phrase": " ".join(tokens)}
    return [str(row["work_id"]) for row in scope.execute(_KEYWORD_SQL, params)]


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
SELECT w.id AS work_id
FROM prks.works w, needle
WHERE w.library_id = %(library_id)s AND w.copy_kind = 'paper'
  AND (%(place)s = '' OR prks.search_spellings(w.copy_place) LIKE ANY (needle.p))
"""


def on_paper_work_ids(scope: LibraryScope, place: str) -> list[str]:
    """The Works with a copy on paper whose place holds ``place``; every one of them for a blank place."""
    rows = scope.execute(_ON_PAPER_SQL, {"place": (place or "").strip()})
    return sorted(str(row["work_id"]) for row in rows)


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
