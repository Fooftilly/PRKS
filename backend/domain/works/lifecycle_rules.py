"""Work lifecycle: CREATE_WORK (a video or no file), DELETE_WORK destruction and MERGE_WORKS.

Construction is a video, or a Work without a file (a null `source`),
which also names its bibliographic fields, its
copy on paper and the address it was found at. PDF binary ingestion stays
intentionally online-only until a durable Blob design exists. Creation shares
`canonical_new_source` / `canonical_source` with ordinary `POST /api/works` and
`SET_WORK_SOURCE`, so identity cannot diverge across paths, and its fields
with `new_work`, so no create path stores a value another refuses.

Deletion is a null-base destruction operation: cascade like the ordinary
DELETE, absence is convergence, filesystem and derived-index cleanup stay
post-commit best-effort via `backend.work_deletion`.

A merge names the source as its entity and carries the target, the token of
the preview the user confirmed and an answer per decision (`MERGE_CHOICES`).
It carries no base revision: the token pins every value the merge reads.
"""
from __future__ import annotations

import re
from typing import Any

from backend.domain.works.rules import normalize_doc_type
from backend.domain.entity_ids import is_distributed
from backend.domain.works import metadata_rules, new_work
from backend.domain.people import role_rules
from backend.domain.works import source_rules, video_sites


# Construction payload: these keys, all of them. Source is INTENT form {kind, url};
# provider columns are derived inside the mutation boundary, never asserted by the client.
CREATE_FIELDS = (
    "title",
    "status",
    "doc_type",
    "abstract",
    "author_text",
    "year",
    "published_date",
    "urldate",
    "private_notes",
    "thumb_url",
    "source",
    "folder_id",
    "playlist_id",
    "roles",
)
CREATE_FIELD_SET = frozenset(CREATE_FIELDS)
#: What only a Work without a file may name as well.
REFERENCE_FIELDS = ("publisher", "location", "edition", "journal", "volume", "issue", "pages", "isbn", "doi",
                    "copy_kind", "copy_place", "borrowed_until", "source_url")
#: Of these, what a Work played by an outside source may name too, when the source has books.
PUBLICATION_FIELDS = REFERENCE_FIELDS[:9]

# Scalar fields stored as strings (empty allowed).
_STRING_FIELDS = (
    "title",
    "status",
    "doc_type",
    "abstract",
    "author_text",
    "year",
    "published_date",
    "urldate",
    "private_notes",
    "thumb_url",
    "folder_id",
    "playlist_id",
)


MAX_THUMB_URL_BYTES = 2048


def _string_field(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("INVALID_ENVELOPE")
    return value


def canonical_create_payload(payload: object) -> dict[str, Any]:
    """Validate and normalize a CREATE_WORK payload, or raise INVALID_ENVELOPE."""
    if not isinstance(payload, dict) or not CREATE_FIELD_SET <= set(payload):
        raise ValueError("INVALID_ENVELOPE")
    without_file = payload["source"] is None
    source = None if without_file else source_rules.canonical_source(payload["source"])
    if source is None and not without_file:
        raise ValueError("INVALID_ENVELOPE")
    own_type = source is not None and video_sites.keeps_doc_type(source["provider"])
    if not set(payload) - CREATE_FIELD_SET <= set(
            REFERENCE_FIELDS if without_file else PUBLICATION_FIELDS if own_type else ()):
        raise ValueError("INVALID_ENVELOPE")
    out: dict[str, Any] = {}
    strings = (*_STRING_FIELDS, *(name for name in REFERENCE_FIELDS if name in payload))
    for name in strings:
        out[name] = _string_field(payload[name])
    try:
        new_work.check({name: out[name].strip() for name in strings if name != "status"})
    except ValueError:
        raise ValueError("INVALID_ENVELOPE") from None
    out["source"] = {"kind": "video", "url": source["source_url"]} if source else None
    # Persist-ready identity columns for insert (derived, not client-asserted).
    out["_identity"] = source
    status = out["status"].strip() or "Not Started"
    if status not in metadata_rules.WORK_STATUS_SET:
        raise ValueError("INVALID_ENVELOPE")
    out["status"] = status
    out["doc_type"] = normalize_doc_type(out["doc_type"] or ("article" if without_file else "online"))
    if not without_file and not own_type and out["doc_type"] != "online":
        # Video construction always stores online; refuse other claims rather
        # than silently rewriting a deliberate non-video doc_type.
        if (payload.get("doc_type") or "").strip() and normalize_doc_type(
                payload["doc_type"]) != "online":
            raise ValueError("INVALID_ENVELOPE")
        out["doc_type"] = "online"
    roles = payload["roles"]
    if not isinstance(roles, list):
        raise ValueError("INVALID_ENVELOPE")
    normalized_roles = []
    seen = set()
    for entry in roles:
        if not isinstance(entry, dict):
            raise ValueError("INVALID_ENVELOPE")
        person_id = entry.get("person_id")
        role_type = entry.get("role_type")
        credit = entry.get("credit_name", "")
        if credit is None:
            credit = ""
        if not isinstance(person_id, str) or not person_id.strip():
            raise ValueError("INVALID_ENVELOPE")
        if not isinstance(role_type, str) or not isinstance(credit, str):
            raise ValueError("INVALID_ENVELOPE")
        try:
            role_rules.validate_role_type(role_type)
            role_rules.validate_credit_name(credit)
        except ValueError:
            raise ValueError("INVALID_ENVELOPE") from None
        key = (person_id.strip(), role_type)
        if key in seen:
            continue
        seen.add(key)
        normalized_roles.append({
            "person_id": person_id.strip(),
            "role_type": role_type,
            "credit_name": credit,
        })
    out["roles"] = normalized_roles
    if len(out["thumb_url"].encode("utf-8")) > MAX_THUMB_URL_BYTES:
        raise ValueError("INVALID_ENVELOPE")
    return out


def validate_create(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
    if not is_distributed(op["entity_id"], "W"):
        raise ValueError("INVALID_ENVELOPE")
    canonical_create_payload(op["payload"])


def validate_delete(op: dict[str, Any]) -> None:
    if op["payload"] != {}:
        raise ValueError("INVALID_ENVELOPE")
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")




# The decisions of a merge preview, and the answers each takes.
MERGE_CHOICES: dict[str, frozenset[str]] = {
    "folder": frozenset({"source", "target"}),
    "playlist": frozenset({"source", "target"}),
    "status": frozenset({"source", "target"}),
    "author_text": frozenset({"source", "target"}),
    "quote_permission": frozenset({"source", "target"}),
    "paper": frozenset({"source", "target"}),
    "note:research": frozenset({"source", "target", "both"}),
    "note:private": frozenset({"source", "target", "both"}),
}
# A moved Version keeps its inherited value ("source", the default) or inherits the target's.
_VERSION_CHOICE = re.compile(r"^version:MF-([0-9A-F]{8}|[0-9A-F]{32}):(title|abstract)$")
_VERSION_ANSWERS = frozenset({"source", "target"})
_WORK_ID = re.compile(r"^W-[0-9A-F]{32}$")
_PLAN_TOKEN = re.compile(r"^[0-9a-f]{64}$")


def canonical_merge_choices(choices: object) -> dict[str, str]:
    """The choices, shaped; raises ``ValueError`` for an unknown name or answer."""
    if not isinstance(choices, dict):
        raise ValueError("INVALID_ENVELOPE")
    out: dict[str, str] = {}
    for name, value in choices.items():
        answers = _VERSION_ANSWERS if isinstance(name, str) and _VERSION_CHOICE.fullmatch(name) \
            else MERGE_CHOICES.get(name, frozenset())
        if not isinstance(value, str) or value not in answers:
            raise ValueError("INVALID_ENVELOPE")
        out[name] = value
    return out


def validate_merge(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
    payload = op["payload"]
    if set(payload) != {"target_work_id", "plan_token", "choices"}:
        raise ValueError("INVALID_ENVELOPE")
    target, plan_token = payload["target_work_id"], payload["plan_token"]
    if not isinstance(target, str) or not _WORK_ID.fullmatch(target) or target == op["entity_id"]:
        raise ValueError("INVALID_ENVELOPE")
    if not isinstance(plan_token, str) or not _PLAN_TOKEN.fullmatch(plan_token):
        raise ValueError("INVALID_ENVELOPE")
    canonical_merge_choices(payload["choices"])
