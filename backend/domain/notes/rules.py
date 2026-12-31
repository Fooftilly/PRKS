"""The rules of a Note and of its sync operations.

A Note has a title and a text, two independent fields with a revision each.
The title is one line and can be empty. The text has the limits and the
markup of a Research Note (:mod:`backend.domain.works.note_rules`).
"""

from __future__ import annotations

import json
from typing import Any

from backend.domain.entity_ids import is_distributed
from backend.domain.research import rules as research_rules
from backend.domain.research.rules import ResearchError
from backend.domain.works import note_rules

ID_PREFIX = "N"
TITLE_MAX = 240
EXCERPT_CHARS = 300  # What a list has of the text.
FIELDS = ("title", "text")
FIELD_SET = frozenset(FIELDS)
FIELD_SCOPE_TYPE = "note-field"


def scope_key(note_id: str, field: str) -> str:
    return json.dumps([note_id, field], ensure_ascii=True, separators=(",", ":"))


def canonical_wire(field: str, value: Any) -> str:
    """``value`` as it is stored; raises ``ResearchError`` for one that cannot be."""
    if field == "text":
        try:
            note_rules.validate_text(note_rules.RESEARCH_OPERATION, value)
        except ValueError:
            raise research_rules.research_note_refusal(value) from None
        return str(value)
    if not isinstance(value, str) or research_rules.CONTROL_RE.search(value):
        raise ResearchError("invalid_title", "Title contains invalid characters.")
    title = " ".join(value.split())
    if len(title) > TITLE_MAX:
        raise ResearchError("invalid_title", "Title is too long.")
    return title


def validate_create(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
    payload = op["payload"]
    if not is_distributed(op["entity_id"], ID_PREFIX) or set(payload) != FIELD_SET:
        raise ValueError("INVALID_ENVELOPE")
    try:
        for field in FIELDS:
            canonical_wire(field, payload[field])
    except ResearchError:
        raise ValueError("INVALID_ENVELOPE") from None


def validate_field(op: dict[str, Any]) -> None:
    research_rules.validate_field_op(op, FIELD_SET, canonical_wire)


def validate_delete(op: dict[str, Any]) -> None:
    if op["payload"] != {}:
        raise ValueError("INVALID_ENVELOPE")
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
