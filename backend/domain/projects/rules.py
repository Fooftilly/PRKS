"""Research Project field rules (#315). Pure: no store.

The bounds are ``180_research_projects.sql``'s, in characters. A one-line
field is stored canonical (``" ".join(raw.split())``); a long field keeps its
text and refuses control characters other than tab, line feed and carriage
return.
"""

from __future__ import annotations

import re
from typing import Any, Optional

from backend.domain import looks

TITLE_MAX = 240
PURPOSE_MAX = 4000
DESCRIPTION_MAX = 100_000
SCOPE_MAX = 20_000
STATEMENT_MAX = 2000
NOTES_MAX = 100_000
RESOLUTION_MAX = 100_000
LOCATOR_MAX = 100
LINK_NOTE_MAX = 20_000

# One Project's size bounds keep the detail read a single bounded answer.
QUESTIONS_MAX = 1000
LINKS_MAX = 5000

PROJECT_STATES = ("active", "paused", "completed", "archived")
QUESTION_KINDS = ("question", "open_problem")
QUESTION_STATES = ("open", "partly_answered", "resolved", "deferred")
LINK_ROLES = ("related", "supports", "contrary", "answer")
# The wire name of a link target and its column.
TARGET_COLUMNS: dict[str, str] = {
    "work": "work_id",
    "person": "person_id",
    "concept": "concept_id",
    "position": "position_id",
    "argument": "argument_id",
    "question": "linked_question_id",
    "passage": "passage_id",
    "note": "note_id",
}
TARGET_TYPES = tuple(TARGET_COLUMNS)
# A Passage without a title is named by the start of its quote.
PASSAGE_LABEL_CHARS = 80

PROJECT_CREATE_FIELDS = ("title", "purpose", "description", "scope", "state")
PROJECT_FIELDS = (*PROJECT_CREATE_FIELDS, *looks.FIELDS)
QUESTION_FIELDS = ("statement", "notes", "state", "resolution", "kind", "parent_question_id")
LINK_FIELDS = ("role", "locator", "note")

_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class ProjectError(ValueError):
    """A refused Project request: a stable ``code``, a message and its HTTP status."""

    def __init__(self, code: str, message: str, http_status: int = 400):
        super().__init__(message)
        self.code = code
        self.http_status = http_status


def one_line(raw: Any, *, field: str, max_len: int) -> str:
    """A required one-line text, canonical."""
    if not isinstance(raw, str):
        raise ProjectError("invalid_" + field, f"{field.capitalize()} must be a string.")
    if _CONTROL_RE.search(raw):
        raise ProjectError("invalid_" + field, f"{field.capitalize()} contains invalid characters.")
    text = " ".join(raw.split())
    if not text:
        raise ProjectError("invalid_" + field, f"{field.capitalize()} is required.")
    if len(text) > max_len:
        raise ProjectError("invalid_" + field, f"{field.capitalize()} is too long.")
    return text


def long_text(raw: Any, *, field: str, max_len: int) -> str:
    """An optional long text; ``""`` is empty."""
    if not isinstance(raw, str):
        raise ProjectError("invalid_" + field, f"{field.capitalize()} must be a string.")
    if _CONTROL_RE.search(raw):
        raise ProjectError("invalid_" + field, f"{field.capitalize()} contains invalid characters.")
    if len(raw) > max_len:
        raise ProjectError("invalid_" + field, f"{field.capitalize()} is too long.")
    return raw


def choice(raw: Any, *, field: str, allowed: tuple[str, ...]) -> str:
    if not isinstance(raw, str) or raw not in allowed:
        raise ProjectError("invalid_" + field, f"{field.capitalize()} must be one of: {', '.join(allowed)}.")
    return raw


def locator(raw: Any) -> str:
    """A Work link's pages or section, canonical; ``""`` names none."""
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise ProjectError("invalid_locator", "Locator must be a string.")
    if _CONTROL_RE.search(raw) or "\t" in raw or "\n" in raw or "\r" in raw:
        raise ProjectError("invalid_locator", "Locator contains invalid characters.")
    text = " ".join(raw.split())
    if len(text) > LOCATOR_MAX:
        raise ProjectError("invalid_locator", "Locator is too long.")
    return text


def project_field(field: str, raw: Any) -> str:
    """``field`` of a Project, canonical."""
    if field == "title":
        return one_line(raw, field="title", max_len=TITLE_MAX)
    if field == "purpose":
        return long_text(raw, field="purpose", max_len=PURPOSE_MAX)
    if field == "description":
        return long_text(raw, field="description", max_len=DESCRIPTION_MAX)
    if field == "scope":
        return long_text(raw, field="scope", max_len=SCOPE_MAX)
    if field == "state":
        return choice(raw, field="state", allowed=PROJECT_STATES)
    if field in looks.FIELDS:
        if not isinstance(raw, str) or not looks.is_look(field, raw):
            raise ProjectError("invalid_" + field, f"Not a {field} of PRKS.")
        return raw
    raise ProjectError("invalid_field", "Not a Project field.")


def question_field(field: str, raw: Any) -> Optional[str]:
    """``field`` of a question, canonical; ``parent_question_id`` may be None (top level)."""
    if field == "statement":
        return one_line(raw, field="statement", max_len=STATEMENT_MAX)
    if field == "notes":
        return long_text(raw, field="notes", max_len=NOTES_MAX)
    if field == "resolution":
        return long_text(raw, field="resolution", max_len=RESOLUTION_MAX)
    if field == "state":
        return choice(raw, field="state", allowed=QUESTION_STATES)
    if field == "kind":
        return choice(raw, field="kind", allowed=QUESTION_KINDS)
    if field == "parent_question_id":
        if raw is None or raw == "":
            return None
        if not isinstance(raw, str):
            raise ProjectError("invalid_parent", "Parent must be a question id.")
        return raw.strip()
    raise ProjectError("invalid_field", "Not a question field.")


def link_note(raw: Any) -> str:
    if raw is None:
        return ""
    return long_text(raw, field="note", max_len=LINK_NOTE_MAX)


def link_target(raw: Any) -> tuple[str, str]:
    """``(type, id)`` of a link target ``{"type", "id"}``."""
    if not isinstance(raw, dict):
        raise ProjectError("invalid_target", "Target must be an object with a type and an id.")
    kind, target_id = raw.get("type"), raw.get("id")
    if not isinstance(kind, str) or kind not in TARGET_COLUMNS:
        raise ProjectError("invalid_target", f"Target type must be one of: {', '.join(TARGET_TYPES)}.")
    if not isinstance(target_id, str) or not target_id.strip() or "\x00" in target_id:
        raise ProjectError("invalid_target", "Target id is required.")
    return kind, target_id.strip()


def base_revision(raw: Any) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        raise ProjectError("invalid_base_revision", "base_revision must be a non-negative integer.")
    return raw
