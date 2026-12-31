"""Note templates (#2386): the texts a user starts notes with.

A template belongs to the user who made it, in one Library. Every statement
filters by the acting user, so a template of another member reads as absent.
Only a user who can write notes has use for one: a write needs
``EDIT_LIBRARY``. The browser fills the fields of a template, such as
``{{title}}``; the server stores the text as it came.

A create is keyed (``request_outcomes.keyed``). An update names the revision
that its editor opened on; any other revision is ``409 revision_conflict``.
"""

from __future__ import annotations

from typing import Any, Callable, LiteralString, Optional, TypeVar

from backend.db.database import Database
from backend.domain import request_outcomes
from backend.domain.entity_ids import generate
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.request_outcomes import RequestKey
from backend.domain.research.rules import CONTROL_RE

T = TypeVar("T")

ID_PREFIX = "NT"
NAME_MAX = 80
BODY_MAX_BYTES = 64 * 1024
TEMPLATES_MAX = 50

NOT_FOUND = "Template not found."
REVISION_CONFLICT = "revision_conflict"


class TemplateRefused(ValueError):
    """A refusal for the user, with its HTTP status and, when a client acts on it, a code."""

    def __init__(self, message: str, http_status: int = 400, code: str | None = None):
        super().__init__(message)
        self.http_status = http_status
        self.code = code


_COLUMNS: LiteralString = """
id, name, body, revision, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at
"""
_MINE: LiteralString = "library_id = %(library_id)s AND user_id = %(user_id)s"
_LIST_SQL: LiteralString = (
    "SELECT " + _COLUMNS + " FROM prks.note_templates WHERE " + _MINE
    + " ORDER BY name COLLATE prks.name_order, id COLLATE \"C\""
)
_COUNT_SQL: LiteralString = "SELECT count(*) AS n FROM prks.note_templates WHERE " + _MINE
# Serializes the creates of one user, so two at once cannot pass the limit together.
_LOCK_SQL: LiteralString = """
SELECT pg_advisory_xact_lock(hashtextextended('prks.note_templates:' || %(library_id)s || ':' || %(user_id)s, 0))
"""
_INSERT_SQL: LiteralString = (
    "INSERT INTO prks.note_templates (library_id, user_id, id, name, body)"
    " VALUES (%(library_id)s, %(user_id)s, %(id)s, %(name)s, %(body)s) RETURNING " + _COLUMNS
)
_HOLD_SQL: LiteralString = (
    "SELECT revision FROM prks.note_templates WHERE " + _MINE + " AND id = %(id)s FOR UPDATE"
)
_UPDATE_SQL: LiteralString = (
    "UPDATE prks.note_templates SET name = %(name)s, body = %(body)s, revision = revision + 1, updated_at = now()"
    " WHERE " + _MINE + " AND id = %(id)s RETURNING " + _COLUMNS
)
_DELETE_SQL: LiteralString = (
    "DELETE FROM prks.note_templates WHERE " + _MINE + " AND id = %(id)s RETURNING id"
)


def _user(scope: LibraryScope) -> str:
    if scope.actor is None:
        raise AccessRefused(Refusal.FORBIDDEN)
    return scope.actor


def _utf8_size(value: str) -> Optional[int]:
    """None for a lone surrogate, which PostgreSQL text cannot hold."""
    try:
        return len(value.encode("utf-8"))
    except UnicodeEncodeError:
        return None


def check_name(value: Any) -> str:
    if not isinstance(value, str):
        raise TemplateRefused("Name must be a string.")
    name = " ".join(value.split())
    if not name:
        raise TemplateRefused("Name is required.")
    if len(name) > NAME_MAX:
        raise TemplateRefused(f"Name must be at most {NAME_MAX} characters.")
    if CONTROL_RE.search(name) or _utf8_size(name) is None:
        raise TemplateRefused("Name contains invalid characters.")
    return name


def check_body(value: Any) -> str:
    if not isinstance(value, str):
        raise TemplateRefused("Text must be a string.")
    if not value.strip():
        raise TemplateRefused("Text is required.")
    size = _utf8_size(value)
    if size is None or CONTROL_RE.search(value):
        raise TemplateRefused("Text contains invalid characters.")
    if size > BODY_MAX_BYTES:
        raise TemplateRefused("The template is larger than 64 KB.")
    return value


def _row(row: Any) -> dict[str, Any]:
    return dict(row)


def _list(scope: LibraryScope) -> list[dict[str, Any]]:
    return [_row(row) for row in scope.execute(_LIST_SQL, {"user_id": _user(scope)}).fetchall()]


def _create(scope: LibraryScope, template_id: str, name: str, body: str) -> dict[str, Any]:
    mine = {"user_id": _user(scope)}
    scope.execute(_LOCK_SQL, mine)
    held = scope.execute(_COUNT_SQL, mine).fetchone()
    if held is not None and int(held["n"]) >= TEMPLATES_MAX:
        raise TemplateRefused(f"You have {TEMPLATES_MAX} templates. Delete one before you add another.", 409)
    return _row(scope.execute(_INSERT_SQL, {**mine, "id": template_id, "name": name, "body": body}).fetchone())


def _update(scope: LibraryScope, template_id: str, base_revision: int, name: str, body: str) -> dict[str, Any]:
    named = {"user_id": _user(scope), "id": template_id}
    held = scope.execute(_HOLD_SQL, named).fetchone()
    if held is None:
        raise TemplateRefused(NOT_FOUND, 404)
    if int(held["revision"]) != base_revision:
        raise TemplateRefused(
            "This template changed in another tab or on another device after you started editing.",
            409, REVISION_CONFLICT)
    return _row(scope.execute(_UPDATE_SQL, {**named, "name": name, "body": body}).fetchone())


def _delete(scope: LibraryScope, template_id: str) -> None:
    if scope.execute(_DELETE_SQL, {"user_id": _user(scope), "id": template_id}).fetchone() is None:
        raise TemplateRefused(NOT_FOUND, 404)


def _command(db: Database, ctx: RequestContext, fn: Callable[[LibraryScope], T]) -> T:
    return library_command(db, ctx, Capability.EDIT_LIBRARY, fn)


def _id(value: Optional[str]) -> str:
    if not value or "\x00" in value:
        raise TemplateRefused(NOT_FOUND, 404)
    return value


def listing(db: Database, ctx: RequestContext) -> list[dict[str, Any]]:
    return library_query(db, ctx, _list)


def create(db: Database, ctx: RequestContext, name: Any, body: Any, key: RequestKey) -> dict[str, Any]:
    checked = check_name(name), check_body(body)
    template_id = generate(ID_PREFIX)
    return _command(db, ctx, lambda scope: request_outcomes.keyed(
        scope, ctx, key, lambda keyed: _create(keyed, template_id, *checked)))


def update(db: Database, ctx: RequestContext, template_id: Optional[str], base_revision: Any,
           name: Any, body: Any) -> dict[str, Any]:
    checked = check_name(name), check_body(body)
    if isinstance(base_revision, bool) or not isinstance(base_revision, int) or base_revision < 0:
        raise TemplateRefused("base_revision must be a non-negative integer.")
    named = _id(template_id)
    return _command(db, ctx, lambda scope: _update(scope, named, base_revision, *checked))


def delete(db: Database, ctx: RequestContext, template_id: Optional[str]) -> None:
    named = _id(template_id)
    _command(db, ctx, lambda scope: _delete(scope, named))
