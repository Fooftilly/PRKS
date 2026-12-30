"""The Tag VOCABULARY: CREATE_TAG, SET_TAG_FIELD, DELETE_TAG, and MERGE_TAG.

The Work-Tag *relationship* has been durable since Phase 2 (`work_tag_rules`).
This module is the other half: the Tags themselves.

`SET_TAG_FIELD` is scalar mutation with a conflict unit of one FIELD: a rename
on one device and a new colour on another both apply.

Tag identity is PERSISTENT. `delete_tag` and `merge_tags_into` are the only
operations that may destroy or transform it, and this module adds no third one:
an unused Tag stays in the catalogue.

A name is unique across canonical names AND aliases, case-insensitively, and
only the server sees every Tag -- so a client that minted an id for a name
somebody else already used is refused with `NAME_TAKEN`. It is deliberately not
converged onto the existing Tag: operations already queued behind the creation
name the id this device minted, and silently redirecting them to a different
Tag is exactly what the Work-Tag family refuses to do when a Tag turns out to
have been merged.
"""

import json
from typing import Any

from backend.domain.entity_ids import is_distributed
from backend.domain.organization.tag_color import normalized_tag_color

MAX_NAME_BYTES = 200
FIELDS = ("color", "name")
FIELD_SCOPE_TYPE = "tag-field"


def canonical_name(value):
    return ("" if value is None else str(value)).strip()


def scope_key(tag_id: str, field: str) -> str:
    return json.dumps([tag_id, field], ensure_ascii=True, separators=(",", ":"))


def _validate_name(name: object) -> None:
    if not isinstance(name, str) or not canonical_name(name):
        raise ValueError("INVALID_ENVELOPE")
    if len(canonical_name(name).encode("utf-8")) > MAX_NAME_BYTES:
        raise ValueError("INVALID_ENVELOPE")


def _validate_color(color: object) -> None:
    try:
        normalized_tag_color(color)
    except ValueError as exc:
        raise ValueError("INVALID_ENVELOPE") from exc


def validate_create(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
    if not is_distributed(op["entity_id"], "T"):
        raise ValueError("INVALID_ENVELOPE")
    payload = op["payload"]
    if set(payload) != {"name", "color"}:
        raise ValueError("INVALID_ENVELOPE")
    _validate_name(payload["name"])
    _validate_color(payload["color"])


def validate_field(op: dict[str, Any]) -> None:
    payload = op["payload"]
    if set(payload) != {"field", "value"}:
        raise ValueError("INVALID_ENVELOPE")
    if payload["field"] == "name":
        _validate_name(payload["value"])
    elif payload["field"] == "color":
        _validate_color(payload["value"])
    else:
        raise ValueError("INVALID_ENVELOPE")
    if op["base_revision"] is None:
        raise ValueError("INVALID_BASE_REVISION")


def validate_delete(op: dict[str, Any]) -> None:
    if op["payload"] != {}:
        raise ValueError("INVALID_ENVELOPE")
    # Destruction addresses an IDENTITY, not a value: absence is idempotent.
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")


def validate_merge(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
    payload = op["payload"]
    if set(payload) != {"target_tag_id"}:
        raise ValueError("INVALID_ENVELOPE")
    target = payload["target_tag_id"]
    if (not isinstance(target, str) or not target.strip() or target != target.strip()
            or len(target) > 200):
        raise ValueError("INVALID_ENVELOPE")
    if target == op["entity_id"]:
        raise ValueError("INVALID_ENVELOPE")


