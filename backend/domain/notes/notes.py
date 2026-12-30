"""Notes on PostgreSQL: construction, two independent fields and destruction (#2346).

The decisions are those of a Position (:mod:`backend.domain.research.positions`):
only a change advances a field's revision, construction advances none, and a
deleted Note leaves both revisions one on, so a base seen before the delete is
stale for a Note created again under the id.

A saved text has the effects of a Research Note's: the Concepts it names are
created when missing, and they and the Arguments it names are held until
COMMIT, so a delete of one sees the reference. A refused text reports sizes,
never prose.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.domain import field_revisions
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.notes import index, rules
from backend.domain.objects import pasted_pictures
from backend.domain.research import arguments, concepts
from backend.domain.works import note_rules, revisions

# The start of the text that a list shows below the title.
EXCERPT_CHARS = 300

_TIMES: LiteralString = """
to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
to_char(n.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
"""
_SUMMARY: LiteralString = "SELECT n.id, n.title, left(n.body, %(excerpt)s) AS excerpt, " + _TIMES + " FROM prks.notes n"
_ALL_SQL: LiteralString = (
    _SUMMARY + " WHERE n.library_id = %(library_id)s ORDER BY n.updated_at DESC, n.id COLLATE \"C\"")
_SOME_SQL: LiteralString = _SUMMARY + """
JOIN unnest(%(ids)s::text[]) WITH ORDINALITY AS wanted (id, i) ON wanted.id = n.id
WHERE n.library_id = %(library_id)s ORDER BY wanted.i
"""
_DETAIL_SQL: LiteralString = (
    "SELECT n.id, n.title, n.body AS text, " + _TIMES
    + " FROM prks.notes n WHERE n.library_id = %(library_id)s AND n.id = %(note_id)s")
_FIELDS_SQL: LiteralString = """
SELECT title, body AS text FROM prks.notes WHERE library_id = %(library_id)s AND id = %(note_id)s
"""
_LOCK_SQL: LiteralString = """
SELECT id FROM prks.notes WHERE library_id = %(library_id)s AND id = %(note_id)s FOR NO KEY UPDATE
"""
_LOCK_KEY_SQL: LiteralString = """
SELECT id FROM prks.notes WHERE library_id = %(library_id)s AND id = %(note_id)s FOR UPDATE
"""
_SHARE_SQL: LiteralString = """
SELECT id FROM prks.notes WHERE library_id = %(library_id)s AND id = %(note_id)s FOR KEY SHARE
"""
_INSERT_SQL: LiteralString = """
INSERT INTO prks.notes (library_id, id, title, body)
VALUES (%(library_id)s, %(note_id)s, %(title)s, %(text)s)
ON CONFLICT DO NOTHING
RETURNING id
"""
_SET_SQL: dict[str, LiteralString] = {
    "title": "UPDATE prks.notes SET title = %(value)s, updated_at = now()"
             " WHERE library_id = %(library_id)s AND id = %(note_id)s",
    "text": "UPDATE prks.notes SET body = %(value)s, updated_at = now()"
            " WHERE library_id = %(library_id)s AND id = %(note_id)s",
}
_DELETE_SQL: LiteralString = "DELETE FROM prks.notes WHERE library_id = %(library_id)s AND id = %(note_id)s"


class ForeignNoteId(Exception):
    """The id is a Note of another Library."""


def _usable(note_id: str) -> bool:
    # PostgreSQL text cannot hold NUL; no stored id does.
    return bool(note_id) and "\x00" not in note_id


def _held(scope: LibraryScope, statement: LiteralString, note_id: str) -> bool:
    return _usable(note_id) and scope.execute(statement, {"note_id": note_id}).fetchone() is not None


def _fields(scope: LibraryScope, note_id: str) -> dict[str, str]:
    """Both fields of a Note the caller holds."""
    found = scope.execute(_FIELDS_SQL, {"note_id": note_id}).fetchone()
    assert found is not None
    return {field: str(found[field]) for field in rules.FIELDS}


def _revision(scope: LibraryScope, note_id: str, field: str) -> int:
    key = rules.scope_key(note_id, field)
    return revisions.read(scope, rules.FIELD_SCOPE_TYPE, [key])[key]


def _hold_named(scope: LibraryScope, text: str) -> None:
    concepts.ensure_referenced(scope, text)
    arguments.share_referenced(scope, text)
    pasted_pictures.keep_named(scope, text)


def _insert(scope: LibraryScope, note_id: str, values: dict[str, str]) -> bool:
    """False when the Library has the Note; it is then held until COMMIT."""
    # Twice: the winner of a same-id race can be deleted between its COMMIT and this hold.
    for _ in range(2):
        if scope.execute(_INSERT_SQL, {"note_id": note_id, **values}).fetchone() is not None:
            return True
        if _held(scope, _SHARE_SQL, note_id):
            return False
    raise ForeignNoteId(note_id)


def create(scope: LibraryScope, note_id: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """``CREATE_NOTE``: a known id acknowledges the stored Note and changes nothing.

    Raises :class:`ForeignNoteId` for an id of another Library.
    """
    values = {field: rules.canonical_wire(field, payload[field]) for field in rules.FIELDS}
    created = not _held(scope, _SHARE_SQL, note_id) and _insert(scope, note_id, values)
    if created:
        _hold_named(scope, values["text"])
        index.refresh(scope, [note_id])
    return 200, {"note_id": note_id, "code": "ACKNOWLEDGED", "changed": created}


def set_field(scope: LibraryScope, note_id: str, field: str, value: str,
              base_revision: int) -> tuple[int, dict[str, Any]]:
    """``SET_NOTE_FIELD``: the decision table of a scalar field."""
    desired = rules.canonical_wire(field, value)
    result: dict[str, Any] = {"note_id": note_id, "field": field}
    if not _held(scope, _LOCK_SQL, note_id):
        result["code"] = "ENTITY_NOT_FOUND"
        return 404, result
    # Read, not ensured: a refused or converged operation must not create a scope.
    revision = _revision(scope, note_id, field)
    current = _fields(scope, note_id)[field]
    if base_revision > revision or (base_revision < revision and current != desired):
        if field == "title":
            refused = field_revisions.refusal(result, base_revision=base_revision, revision=revision,
                                              current=current, desired=desired)
            assert refused is not None
            return refused
        future = base_revision > revision
        result.update(code="FUTURE_REVISION" if future else "REVISION_CONFLICT", current_revision=revision,
                      **note_rules._disagreement(current, desired))
        return 400 if future else 409, result
    changed = current != desired
    if changed:
        key = rules.scope_key(note_id, field)
        revisions.lock(scope, rules.FIELD_SCOPE_TYPE, key)
        if field == "text":
            _hold_named(scope, desired)
        scope.execute(_SET_SQL[field], {"note_id": note_id, "value": desired})
        index.refresh(scope, [note_id])
        revision = revisions.advance(scope, rules.FIELD_SCOPE_TYPE, key)
    result.update(code="ACKNOWLEDGED", server_revision=revision, changed=changed, value_omitted=True)
    return 200, result


def delete(scope: LibraryScope, note_id: str) -> bool:
    """``DELETE_NOTE``: the Note and its Project links; False when there is none."""
    if not _held(scope, _LOCK_KEY_SQL, note_id):
        return False
    # A scope no edit touched reads as revision 0, the base of a Note created again: ensured, it advances too.
    revisions.advance_many(scope, revisions.lock_many(
        scope, [(rules.FIELD_SCOPE_TYPE, rules.scope_key(note_id, field)) for field in rules.FIELDS]))
    scope.execute(_DELETE_SQL, {"note_id": note_id})
    index.forget(scope, note_id)
    return True


def listing(scope: LibraryScope, query: str = "") -> list[dict[str, Any]]:
    """Every Note, the one changed last first; with ``query``, the Notes it finds, best first."""
    if query.strip():
        rows = scope.execute(_SOME_SQL, {"ids": index.search(scope, query), "excerpt": EXCERPT_CHARS})
    else:
        rows = scope.execute(_ALL_SQL, {"excerpt": EXCERPT_CHARS})
    return [dict(row) for row in rows]


def detail(scope: LibraryScope, note_id: str) -> Optional[dict[str, Any]]:
    """The Note with the revision of each field; None when there is none."""
    if not _usable(note_id):
        return None
    found = scope.execute(_DETAIL_SQL, {"note_id": note_id}).fetchone()
    if found is None:
        return None
    return {**found, **{field + "_revision": _revision(scope, note_id, field) for field in rules.FIELDS}}
