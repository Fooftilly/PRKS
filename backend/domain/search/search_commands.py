"""Work search for one actor: what ``backend/api/search.py`` calls (PG-C3 #642).

``GET /api/search`` in one :func:`~backend.domain.identity.library_scope.library_query`
snapshot, authorized for ``READ_LIBRARY``: the Tag filter, the keyword
search with its filters (AND), the any-mode search (one
term OR-ed across the keyword, author, publisher and place matches) and any mode's
PDF text hits. The matching itself is :mod:`backend.domain.search.queries`
and :mod:`backend.domain.search.text`. Before PG-C3 the route made one facade
call per step, each its own snapshot; it now reads them all from one.

The rows are Work summaries (``projection.work_summary``) in result order.
The Tag filter's rows carry no ``folder_id``, which is the shape SQLite's Tag
filter selected.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, List, Optional

from backend.db.database import Database
from backend.domain.identity.library_scope import LibraryScope, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.works.paper import PAPER

if TYPE_CHECKING:
    from backend.domain.search.bangs import Clause

FILE_TEXT_LIMIT = 2000


def summaries(scope: LibraryScope, work_ids: List[str], *, with_folder: bool = True) -> List[dict]:
    """Work summaries in ``work_ids`` order; an id with no Work is skipped."""
    from backend.domain.works import projection, queries

    by_id = queries.works_by_ids(scope, work_ids)
    return [projection.work_summary(by_id[i], with_folder=with_folder) for i in work_ids if i in by_id]


@dataclass(frozen=True)
class Filters:
    """What narrows a search. ``copy_place`` counts only with ``copy_kind``."""

    author: str = ""
    publisher: str = ""
    copy_kind: str = ""
    copy_place: str = ""


def _allowed(scope: LibraryScope, filters: Filters) -> Optional[set[str]]:
    """The Works every filter matches; ``None`` when none is set."""
    from backend.domain.search import queries

    allowed: Optional[set[str]] = None
    for asked, matching, needle in (
        (filters.author.strip(), queries.author_work_ids, filters.author),
        (filters.publisher.strip(), queries.publisher_work_ids, filters.publisher),
        (filters.copy_kind == PAPER, queries.on_paper, filters.copy_place),
    ):
        if asked and (allowed is None or allowed):
            found = set(matching(scope, needle))
            allowed = found if allowed is None else allowed & found
    return allowed


def keyword_rows(scope: LibraryScope, search_term: str, filters: Filters = Filters()) -> List[dict]:
    """Keyword search, narrowed by ``filters``.

    With no keyword the filter matches alone are the result, most recently
    updated first. Nothing to match is no rows.
    """
    from backend.domain.search import queries

    q = (search_term or "").strip()
    allowed = _allowed(scope, filters)
    if allowed is not None and not allowed:
        return []
    if q:
        ids = queries.keyword_work_ids(scope, q)
        if allowed is not None:
            ids = [wid for wid in ids if wid in allowed]
    else:
        ids = queries.by_recency(scope, sorted(allowed or ()))
    return summaries(scope, ids)


def _any_ids(scope: LibraryScope, term: str) -> tuple[List[str], set[str], dict[str, str]]:
    """One term, OR-ed across the keyword search and the author, publisher and place filters.

    Keyword hits come first in their order, then the Works only a filter
    match adds, most recently updated first. A phrase in quotation marks is
    a rule for the text as a whole, so those filters add nothing. The second
    answer names the Works that only their publisher adds, the third the place
    of those that only their place adds.
    """
    from backend.domain.search import queries

    t = (term or "").strip()
    if not t:
        return [], set(), {}
    ids = queries.keyword_work_ids(scope, t)
    if queries.parse_query(t).phrases:
        return ids, set(), {}
    seen = set(ids)
    by_author = set(queries.author_work_ids(scope, t)) - seen
    by_publisher = set(queries.publisher_work_ids(scope, t)) - by_author - seen
    places = queries.on_paper(scope, t)
    by_place = set(places) - by_author - by_publisher - seen
    return (ids + queries.by_recency(scope, sorted(by_author | by_publisher | by_place)), by_publisher,
            {work: places[work] for work in by_place})


def any_rows(scope: LibraryScope, term: str) -> List[dict]:
    """The Works that :func:`_any_ids` finds."""
    ids, by_publisher, by_place = _any_ids(scope, term)
    rows = summaries(scope, ids)
    for row in rows:
        if row["id"] in by_publisher:
            row["matches"] = [{"field": "publisher", "text": row["publisher"], "alias": None}]
        elif row["id"] in by_place:
            row["matches"] = [{"field": "copy_place", "text": by_place[row["id"]], "alias": None}]
    return rows


def files_with(scope: LibraryScope, term: str) -> Optional[int]:
    """How many Works a search of all fields and the text of files finds; ``None`` for a term the search refuses."""
    from backend.domain.search import queries, text

    try:
        queries.split_query(term)
    except queries.QueryRefused:
        return None
    return len({*_any_ids(scope, term)[0], *text.file_text_matches(scope, term, FILE_TEXT_LIMIT)})


def tagged_rows(scope: LibraryScope, tag_name: str) -> List[dict]:
    """The Works tagged with the Tag whose name or alias is ``tag_name``, newest first."""
    from backend.domain.search import queries

    name = (tag_name or "").strip()
    if not name:
        return []
    return summaries(scope, queries.tagged_work_ids(scope, name), with_folder=False)


# What ``matches`` calls the text that ``!pdf`` found in a file that is no PDF.
_FILE_FIELDS = {"ebook": "book", "text": "text"}


def _search(scope: LibraryScope, q: str, tag: str, filters: Filters, any_mode: bool) -> List[dict]:
    """The rows of one search, each with ``matches``: where the words of ``q`` are, besides title and credits."""
    from backend.domain.search import bangs, queries

    limits: list[bangs.Clause] = []
    if tag:
        q = ""
    else:
        q, limits = (parsed := bangs.parse(q)).text, parsed.clauses
    if limits:
        rows = _limited(scope, q, limits, filters, any_mode)
    else:
        rows = _found(scope, q, tag, filters, any_mode)
    places = queries.matches(scope, q, [str(row["id"]) for row in rows])
    # Every Work found has the words of such a clause there.
    searched = dict.fromkeys(clause.kind for clause in limits if clause.kind in ("notes", "pdf", "highlights"))
    for row in rows:
        named = row.setdefault("matches", places.get(str(row["id"]), []))
        for kind in searched:
            field = _FILE_FIELDS.get(row["source_kind"], kind) if kind == "pdf" else kind
            if all(match["field"] != field for match in named):
                named.append({"field": field, "text": None, "alias": None})
    return rows


def part_of(scope: LibraryScope, written: str, kind: str, any_mode: bool) -> tuple[str, Optional[set[str]]]:
    """The words that a search with bangs looks for in the records of ``kind`` ("notes" or "highlights"), and
    the Works that its other parts allow; ``None`` when it has no other part.

    Without a bang of that kind the words are its text. ``any_mode`` is the mode of the search (:func:`search`).
    """
    from backend.domain.search import bangs, queries, text

    parsed = bangs.parse(written)
    bangs.check_number(parsed.clauses)
    own = [clause.value for clause in parsed.clauses if clause.kind == kind]
    others = [clause for clause in parsed.clauses if clause.kind != kind]
    allowed = bangs.work_ids(scope, others) if others else None
    if own and parsed.text and allowed != set():
        found = ({*_any_ids(scope, parsed.text)[0], *text.file_text_matches(scope, parsed.text, None)} if any_mode
                 else set(queries.keyword_work_ids(scope, parsed.text)))
        allowed = found if allowed is None else allowed & found
    return " ".join(own) or parsed.text, allowed


def _limited(scope: LibraryScope, q: str, limits: list[Clause], filters: Filters, any_mode: bool) -> List[dict]:
    """The Works that every bang allows and, with a text, that the text finds."""
    from backend.domain.search import bangs, queries

    allowed = bangs.work_ids(scope, limits)
    if q:
        return [row for row in _found(scope, q, "", filters, any_mode, allowed) if row["id"] in allowed]
    filtered = _allowed(scope, filters)
    if filtered is not None:
        allowed &= filtered
    return summaries(scope, queries.by_recency(scope, sorted(allowed)))


def _found(scope: LibraryScope, q: str, tag: str, filters: Filters, any_mode: bool,
           among: Optional[set[str]] = None) -> List[dict]:
    """The Works of a search. The matches in files are cut to a number after ``among`` and the filters, not before."""
    from backend.domain.search import text

    if not (tag or any_mode):
        return keyword_rows(scope, q, filters)
    allowed = _allowed(scope, filters)
    if tag:
        return [row for row in tagged_rows(scope, tag) if allowed is None or row.get("id") in allowed]
    rows = any_rows(scope, (q or filters.author or filters.publisher or "").strip())
    paper = _allowed(scope, Filters(copy_kind=filters.copy_kind, copy_place=filters.copy_place))
    if paper is not None:
        rows = [row for row in rows if row["id"] in paper]
    if not q.strip():
        return rows
    if among is not None:
        allowed = among if allowed is None else allowed & among
    existing = {str(row["id"]) for row in rows}
    fields = text.file_text_matches(scope, q, None if allowed is not None else FILE_TEXT_LIMIT)
    extra = [wid for wid in fields if wid not in existing and (allowed is None or wid in allowed)][:FILE_TEXT_LIMIT]
    in_text = summaries(scope, extra)
    return rows + [{**row, "matches": [{"field": fields[row["id"]], "text": None, "alias": None}]} for row in in_text]


def search(db: Database, ctx: RequestContext, *, q: str = "", tag: str = "", filters: Filters = Filters(),
           any_mode: bool = False) -> List[Any]:
    """``GET /api/search``'s answer: Work summaries in result order.

    ``tag`` selects the Tag filter, narrowed by ``filters``. Otherwise
    ``any_mode`` ORs one term (``q``, else the author, else the publisher)
    across the keyword, author, publisher and place matches, only on paper
    where the filters say so, and adds the
    Works whose PDF or transcript matches ``q`` (after the filters); without it, ``q``
    is the keyword search ANDed with the filters.
    Each row's ``matches`` names the fields that hold a word of ``q``, besides
    the title and the credits.
    ``q`` can hold bangs (:mod:`backend.domain.search.bangs`), which limit the
    Works that its text finds, or are the search without one.
    Raises :class:`~backend.domain.search.queries.QueryRefused` for a query
    past a limit.
    """
    from backend.domain.search import queries

    queries.split_query(q)  # refused even when a filter leaves nothing to search
    return library_query(db, ctx, lambda scope: _search(scope, q, tag, filters, any_mode))


def copy_places(db: Database, ctx: RequestContext) -> List[str]:
    """``GET /api/works/copy-places``: where the Library's paper copies are, the last used first."""
    from backend.domain.search import queries

    return library_query(db, ctx, queries.copy_places)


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
