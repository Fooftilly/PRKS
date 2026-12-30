"""Work search for one actor: what ``backend/api/search.py`` calls (PG-C3 #642).

``GET /api/search`` in one :func:`~backend.domain.identity.library_scope.library_query`
snapshot, authorized for ``READ_LIBRARY``: the Tag filter, the keyword
search with its author and publisher filters (AND), the any-mode search (one
term OR-ed across the keyword, author and publisher matches) and any mode's
PDF text hits. The matching itself is :mod:`backend.domain.search.queries`
and :mod:`backend.domain.search.text`. Before PG-C3 the route made one facade
call per step, each its own snapshot; it now reads them all from one.

The rows are Work summaries (``projection.work_summary``) in result order.
The Tag filter's rows carry no ``folder_id``, which is the shape SQLite's Tag
filter selected.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, List, Optional

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext

if TYPE_CHECKING:
    from backend.domain.search.bangs import Clause

PDF_TEXT_LIMIT = 2000


def summaries(scope: LibraryScope, work_ids: List[str], *, with_folder: bool = True) -> List[dict]:
    """Work summaries in ``work_ids`` order; an id with no Work is skipped."""
    from backend.domain.works import projection, queries

    by_id = queries.works_by_ids(scope, work_ids)
    return [projection.work_summary(by_id[i], with_folder=with_folder) for i in work_ids if i in by_id]


def keyword_rows(scope: LibraryScope, search_term: str, author: str = "", publisher: str = "") -> List[dict]:
    """Keyword search, optionally restricted by author and publisher (AND when both).

    With no keyword the author and publisher matches alone are the result,
    most recently updated first. Nothing to match is no rows.
    """
    from backend.domain.search import queries

    q = (search_term or "").strip()
    author = (author or "").strip()
    publisher = (publisher or "").strip()
    if not q and not author and not publisher:
        return []
    allowed: Optional[set[str]] = None
    for matching, needle in ((queries.author_work_ids, author), (queries.publisher_work_ids, publisher)):
        if not needle:
            continue
        found = set(matching(scope, needle))
        allowed = found if allowed is None else allowed & found
        if not allowed:
            return []
    if q:
        ids = queries.keyword_work_ids(scope, q)
        if allowed is not None:
            ids = [wid for wid in ids if wid in allowed]
    else:
        ids = queries.by_recency(scope, sorted(allowed or ()))
    return summaries(scope, ids)


def _any_ids(scope: LibraryScope, term: str) -> tuple[List[str], set[str]]:
    """One term, OR-ed across the keyword search, the author filter and the publisher filter.

    Keyword hits come first in their order, then the Works only an author or
    publisher match adds, most recently updated first. A phrase in quotation
    marks is a rule for the text as a whole, so those filters add nothing. The
    second answer names the Works that only their publisher adds.
    """
    from backend.domain.search import queries

    t = (term or "").strip()
    if not t:
        return [], set()
    ids = queries.keyword_work_ids(scope, t)
    if queries.parse_query(t).phrases:
        return ids, set()
    seen = set(ids)
    by_author = set(queries.author_work_ids(scope, t))
    by_publisher = set(queries.publisher_work_ids(scope, t)) - by_author - seen
    return ids + queries.by_recency(scope, sorted((by_author | by_publisher) - seen)), by_publisher


def any_rows(scope: LibraryScope, term: str) -> List[dict]:
    """The Works that :func:`_any_ids` finds."""
    ids, by_publisher = _any_ids(scope, term)
    rows = summaries(scope, ids)
    for row in rows:
        if row["id"] in by_publisher:
            row["matches"] = [{"field": "publisher", "text": row["publisher"], "alias": None}]
    return rows


def files_with(scope: LibraryScope, term: str) -> Optional[int]:
    """How many Works a search of all fields and the PDF text finds; ``None`` for a term the search refuses."""
    from backend.domain.search import queries, text

    try:
        queries.split_query(term)
    except queries.QueryRefused:
        return None
    return len({*_any_ids(scope, term)[0], *map(str, text.pdf_text_work_ids(scope, term, PDF_TEXT_LIMIT))})


def tagged_rows(scope: LibraryScope, tag_name: str) -> List[dict]:
    """The Works tagged with the Tag whose name or alias is ``tag_name``, newest first."""
    from backend.domain.search import queries

    name = (tag_name or "").strip()
    if not name:
        return []
    return summaries(scope, queries.tagged_work_ids(scope, name), with_folder=False)


def _allowed(scope: LibraryScope, author: str, publisher: str) -> tuple[Optional[set[str]], Optional[set[str]]]:
    """The author and publisher matches as id sets, ``None`` for a blank filter."""
    from backend.domain.search import queries

    author_ids = set(queries.author_work_ids(scope, author.strip())) if author and author.strip() else None
    publisher_ids = (set(queries.publisher_work_ids(scope, publisher.strip()))
                     if publisher and publisher.strip() else None)
    return author_ids, publisher_ids


def _search(scope: LibraryScope, q: str, tag: str, author: str, publisher: str, any_mode: bool) -> List[dict]:
    """The rows of one search, each with ``matches``: where the words of ``q`` are, besides title and credits."""
    from backend.domain.search import bangs, queries

    limits: list[bangs.Clause] = []
    if tag:
        q = ""
    else:
        q, limits = (parsed := bangs.parse(q)).text, parsed.clauses
    if limits:
        rows = _limited(scope, q, limits, author, publisher, any_mode)
    else:
        rows = _found(scope, q, tag, author, publisher, any_mode)
    places = queries.matches(scope, q, [str(row["id"]) for row in rows])
    # Every Work found has the words of such a clause there.
    searched = [clause.kind for clause in limits if clause.kind in ("notes", "pdf")]
    for row in rows:
        named = row.setdefault("matches", places.get(str(row["id"]), []))
        for field in dict.fromkeys(searched):
            if all(match["field"] != field for match in named):
                named.append({"field": field, "text": None, "alias": None})
    return rows


def _limited(scope: LibraryScope, q: str, limits: list[Clause], author: str, publisher: str,
             any_mode: bool) -> List[dict]:
    """The Works that every bang allows and, with a text, that the text finds."""
    from backend.domain.search import bangs, queries

    allowed = bangs.work_ids(scope, limits)
    if q:
        return [row for row in _found(scope, q, "", author, publisher, any_mode, allowed) if row["id"] in allowed]
    for ids in _allowed(scope, author, publisher):
        if ids is not None:
            allowed &= ids
    return summaries(scope, queries.by_recency(scope, sorted(allowed)))


def _found(scope: LibraryScope, q: str, tag: str, author: str, publisher: str, any_mode: bool,
           allowed: Optional[set[str]] = None) -> List[dict]:
    """The Works of a search. The PDF matches are cut to a number after ``allowed`` and the filters, not before."""
    from backend.domain.search import text

    if tag:
        rows = tagged_rows(scope, tag)
        author_ids, publisher_ids = _allowed(scope, author, publisher)
        if author_ids is not None:
            rows = [w for w in rows if w.get("id") in author_ids]
        if publisher_ids is not None:
            rows = [w for w in rows if w.get("id") in publisher_ids]
        return rows
    if any_mode:
        rows = any_rows(scope, (q or author or publisher or "").strip())
    else:
        rows = keyword_rows(scope, q, author.strip() if author else "", publisher.strip() if publisher else "")
    if not (any_mode and q and str(q).strip()):
        return rows
    filtered = allowed is not None or bool((author or "").strip() or (publisher or "").strip())
    text_ids = text.pdf_text_work_ids(scope, q, None if filtered else PDF_TEXT_LIMIT)
    if not text_ids:
        return rows
    existing = {str(w.get("id")) for w in rows if w.get("id")}
    author_ids, publisher_ids = _allowed(scope, author, publisher)
    extra_ids = [
        wid for wid in text_ids
        if wid not in existing
        and (author_ids is None or wid in author_ids)
        and (publisher_ids is None or wid in publisher_ids)
        and (allowed is None or wid in allowed)
    ][:PDF_TEXT_LIMIT]
    if extra_ids:
        in_text = summaries(scope, [str(wid).strip() for wid in extra_ids if str(wid).strip()])
        rows.extend({**row, "matches": [{"field": "pdf", "text": None, "alias": None}]} for row in in_text)
    return rows


def search(db: Database, ctx: RequestContext, *, q: str = "", tag: str = "", author: str = "",
           publisher: str = "", any_mode: bool = False) -> List[Any]:
    """``GET /api/search``'s answer: Work summaries in result order.

    ``tag`` selects the Tag filter, narrowed by ``author`` and ``publisher``.
    Otherwise ``any_mode`` ORs one term (``q``, else ``author``, else
    ``publisher``) across the keyword, author and publisher matches, and adds
    the Works whose PDF text matches ``q`` (after the author and publisher
    filters); without it, ``q`` is the keyword search ANDed with the filters.
    Each row's ``matches`` names the fields that hold a word of ``q``, besides
    the title and the credits.
    ``q`` can hold bangs (:mod:`backend.domain.search.bangs`), which limit the
    Works that its text finds, or are the search without one.
    Raises :class:`~backend.domain.search.queries.QueryRefused` for a query
    past a limit.
    """
    from backend.domain.search import queries

    queries.split_query(q)  # refused even when a filter leaves nothing to search
    return library_query(db, ctx, lambda scope: _search(scope, q, tag, author, publisher, any_mode))


def queue_text_rebuild(db: Database, ctx: RequestContext) -> dict[str, Any]:
    """``POST /api/works/reindex-pdf-text``: queue the Library's ``text`` rebuild (§8.6).

    The counters are zero, because the work happens later in the worker, and
    ``queued`` says whether a rebuild was queued (False: one already is). A
    text rebuild re-extracts only an Asset whose current bytes and extractor
    version have no row, so the route's ``force`` asks for nothing more.
    """
    from backend.db.database import Isolation
    from backend.domain.identity.authorization import Capability
    from backend.domain.identity.library_scope import library_command
    from backend.domain.search import rebuild
    from backend.pdf.pdf_text import _empty_summary

    def enqueue(scope: LibraryScope) -> bool:
        return rebuild.enqueue(scope, ["text"]) is not None

    queued = library_command(db, ctx, Capability.EDIT_LIBRARY, enqueue, isolation=Isolation.READ_COMMITTED)
    return {**_empty_summary(), "queued": queued}
