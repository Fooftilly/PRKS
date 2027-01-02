"""The Passage sync family: ``CREATE_PASSAGE``, ``SET_PASSAGE_FIELDS``, ``DELETE_PASSAGE`` (#50).

  * ``CREATE_PASSAGE`` is construction: a client-minted ``PS-`` id, no base
    revision. The payload is every field a capture sends and names the
    document the selection was made on. The server derives the Work, the
    source hash and the page labels when it records the capture.
  * ``SET_PASSAGE_FIELDS`` changes ``title`` on the Passage's one revision.
  * ``DELETE_PASSAGE`` is destruction and carries no base revision. A
    citation that quotes the Passage keeps its Work and its pages.

A recorded capture answers with the Passage as stored (``passage``), so a
device shows what the server derived without a second read. A create of an
id this Library holds acknowledges the stored Passage (``changed: false``,
no ``passage``): a captured Passage never takes other text, and its
current page labels are a read's to give.
"""

from __future__ import annotations

import sys
from typing import Any, Callable, Optional

from backend.domain.entity_ids import is_distributed
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.passages import passages, rules
from backend.domain.passages.rules import PassageError

PREFIX = "PS"
CREATE_KEYS = frozenset((
    "asset_id", "base_document_version", "page_index_start", "page_index_end", "quote", "prefix", "suffix",
    "title", "geometry", "capture_method", "capture_detail", "annotation_id", "corrects_passage_id"))
FIELDS = frozenset(("title",))

Result = tuple[int, dict[str, Any]]


class ForeignPassageId(Exception):
    """The id names a Passage of another Library."""


def _id(op: dict[str, Any]) -> None:
    if not is_distributed(op["entity_id"], PREFIX):
        raise ValueError("INVALID_ENVELOPE")


def validate_create(op: dict[str, Any]) -> None:
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")
    _id(op)
    payload = op["payload"]
    if set(payload) != CREATE_KEYS:
        raise ValueError("INVALID_ENVELOPE")
    corrects, annotation = payload["corrects_passage_id"], payload["annotation_id"]
    try:
        rules.quote(payload["quote"])
        rules.context(payload["prefix"], field="prefix")
        rules.context(payload["suffix"], field="suffix")
        rules.title(payload["title"])
        method, detail = rules.capture(payload["capture_method"], payload["capture_detail"])
        rules.base_document_version(payload["base_document_version"])
        # The file's page count bounds the pages when the capture is recorded.
        first, last = rules.pages(payload["page_index_start"], payload["page_index_end"],
                                   rules.SECTIONS_MAX if method == "reader_text" else sys.maxsize)
        rules.geometry(payload["geometry"], first, last, method)
        if method == "reader_text":
            rules.section(first, last, detail)
    except PassageError:
        raise ValueError("INVALID_ENVELOPE") from None
    if not passages.usable(payload["asset_id"]) or (annotation is not None and not passages.usable(annotation)):
        raise ValueError("INVALID_ENVELOPE")
    if corrects is not None and (not is_distributed(corrects, PREFIX) or corrects == op["entity_id"]):
        raise ValueError("INVALID_ENVELOPE")


def validate_fields(op: dict[str, Any]) -> None:
    _id(op)
    if op["base_revision"] is None:
        raise ValueError("INVALID_BASE_REVISION")
    payload = op["payload"]
    fields = payload.get("fields")
    if set(payload) != {"fields"} or not isinstance(fields, dict) or not fields or set(fields) - FIELDS:
        raise ValueError("INVALID_ENVELOPE")
    try:
        rules.title(fields["title"])
    except PassageError:
        raise ValueError("INVALID_ENVELOPE") from None


def validate_delete(op: dict[str, Any]) -> None:
    _id(op)
    if op["payload"] != {}:
        raise ValueError("INVALID_ENVELOPE")
    if op["base_revision"] is not None:
        raise ValueError("INVALID_BASE_REVISION")


def _acknowledged(passage_id: str, changed: bool, revision: Optional[int] = None) -> Result:
    result: dict[str, Any] = {"passage_id": passage_id, "code": "ACKNOWLEDGED", "changed": changed}
    if revision is not None:
        result["server_revision"] = revision
    return 200, result


def apply_create(scope: LibraryScope, passage_id: str, payload: dict[str, Any],
                 pages: Optional[tuple[Optional[int], Callable[[int], str]]], seen: Optional[passages.Version],
                 version: Callable[[LibraryScope], Optional[passages.Version]]) -> Result:
    """Record the capture; ``pages``, ``seen`` and ``version`` as :func:`passages.create` takes them.

    Raises :class:`ForeignPassageId` for an id of another Library and
    :class:`passages.SourceMoved` when the page labels changed after the read.
    """
    held = passages.held(scope, passage_id)
    if held is not None:
        return _acknowledged(passage_id, False, held[1])
    try:
        item = passages.create(scope, passage_id, payload, pages, seen, version)
    except passages.IdTaken:
        held = passages.held(scope, passage_id)
        if held is None:
            raise ForeignPassageId(passage_id) from None
        return _acknowledged(passage_id, False, held[1])
    except PassageError as refusal:
        # Another operation stored this id while this one waited for the file's row.
        held = passages.held(scope, passage_id)
        if held is not None:
            return _acknowledged(passage_id, False, held[1])
        # A page the file does not have is a state of the file, not a malformed operation.
        status = 409 if refusal.http_status == 400 else refusal.http_status
        return status, {"passage_id": passage_id, "code": refusal.code.upper()}
    status, result = _acknowledged(passage_id, True, int(item["revision"]))
    # At capture the pages show the labels captured.
    result["passage"] = {**item, "current_page_label_start": item["page_label_start"],
                         "current_page_label_end": item["page_label_end"]}
    return status, result


def apply_fields(scope: LibraryScope, passage_id: str, fields: dict[str, Any], base_revision: int) -> Result:
    result: dict[str, Any] = {"passage_id": passage_id}
    held = passages.held(scope, passage_id, lock="edit")
    if held is None:
        result["code"] = "ENTITY_NOT_FOUND"
        return 404, result
    stored, revision = held
    title = rules.title(fields["title"])
    if base_revision > revision:
        result.update(code="FUTURE_REVISION", current_revision=revision)
        return 400, result
    if title == stored:
        return _acknowledged(passage_id, False, revision)
    if base_revision < revision:
        result.update(code="REVISION_CONFLICT", current_revision=revision, fields=["title"])
        return 409, result
    passages.set_title(scope, passage_id, title)
    return _acknowledged(passage_id, True, revision + 1)


def apply_delete(scope: LibraryScope, passage_id: str) -> Result:
    if passages.held(scope, passage_id, lock="delete") is None:
        return _acknowledged(passage_id, False)
    passages.remove(scope, passage_id)
    return _acknowledged(passage_id, True)
