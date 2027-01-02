"""Every route's identifier inputs, sent with another Library's id (#1466).

Two Libraries, A and B, each served by its own PRKS server on one database,
hold the same entity kinds, made through the same routes. For each route and
each identifier input of its contract, the sweep sends a request that is
valid in A as A's owner, with that one input set to B's entity, and checks
the answer the route defines for an id it cannot see (:data:`EXPECTED`).
Every Library-scoped row of both Libraries is the same afterwards. Then the
same request with A's own entity gets the route's success: the request is
real, and the refusal came from the Library boundary.

The inputs are derived from the route table, not listed: every path
parameter, every query parameter and every request body key named ``id``,
``*_id`` or ``*_ids`` (nested in objects, lists and unions) of each route's
contract (:mod:`backend.api_contract.operation`). A new route, or a contract
that gains such an input, fails :class:`RegistryTests` until it has a case
or a reason it names no Library row (:data:`NOT_LIBRARY_INPUTS`).

Each answer is also the one the route gives for an id no Library holds,
and holds no name or text made in B. Lists take no identifier, so
:meth:`CrossLibraryRouteTests.test_lists_omit_the_other_librarys_rows` reads
every collection route as A after B holds one of each kind, linked, and
finds none of B's ids or names in the answer.
"""

from __future__ import annotations

import base64
import base64
import hashlib
import io
import json
import os
import re
import threading
import unittest
import uuid
from collections.abc import Callable, Iterator
from itertools import count
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Optional, Union
from urllib.parse import quote
from unittest import mock

from PIL import Image
from pydantic import BaseModel, TypeAdapter

from backend.api import ROUTES
from backend.domain.entity_ids import generate
from backend.domain.identity.web_start import WebAuth
from backend.domain.maintenance import jobs as backup_jobs
from backend.domain.maintenance.format import BACKUP_EXTENSION
from backend.domain.projects import rules as project_rules
from backend.domain.research import argument_rules
from backend.domain.works import player_sites
from backend.web.routing import Route, compile_pattern
from tests.iiif_library import MANIFEST as IIIF_MANIFEST, library
from tests.pg.http_fixtures import HttpAuthTestCase, Response
from tests.pg.test_http_processing import ProcessingHttpTestCase
from tests.pg.test_search_text import pdf_bytes
from tests.pg.test_server_api_people import portrait_png

A, B = "A", "B"
_VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
_OTHER_PAGE = "pages names a page that base does not have."
_HIGHLIGHT: dict[str, Any] = {
    "type": 9, "pageIndex": 0, "color": "#FFCD45", "opacity": 0.5,
    "rect": {"origin": {"x": 72, "y": 700}, "size": {"width": 160, "height": 14}},
    "segmentRects": [{"origin": {"x": 72, "y": 700}, "size": {"width": 160, "height": 14}}],
}


def _is_identifier(key: str) -> bool:
    return key == "id" or key.endswith("_id") or key.endswith("_ids")


def _json_schema(schema: Any) -> dict[str, Any]:
    if isinstance(schema, dict):
        return schema
    if isinstance(schema, type) and issubclass(schema, BaseModel):
        return schema.model_json_schema()
    return TypeAdapter(schema).json_schema()


def body_inputs(schema: Any) -> set[str]:
    """``body.<path>`` of each identifier key a request body schema allows, lists as ``[]``."""
    root = _json_schema(schema)
    defs = root.get("$defs", {})
    out: set[str] = set()

    def walk(node: dict[str, Any], prefix: str, seen: frozenset[str]) -> None:
        if "$ref" in node:
            name = node["$ref"].rsplit("/", 1)[-1]
            if name not in seen:
                walk(defs[name], prefix, seen | {name})
            return
        for key in ("anyOf", "oneOf", "allOf"):
            for sub in node.get(key, ()):
                walk(sub, prefix, seen)
        if isinstance(node.get("items"), dict):
            walk(node["items"], prefix + "[]", seen)
        for name, sub in node.get("properties", {}).items():
            path = f"{prefix}.{name}"
            if _is_identifier(name):
                out.add(path)
            walk(sub, path, seen)

    walk(root, "body", frozenset())
    return out


def route_inputs(found: Route) -> set[str]:
    """The identifier inputs ``found``'s contract declares."""
    assert found.contract is not None, found
    names = {f"path.{one.name}" for one in compile_pattern(found.pattern) if one.literal is None}
    names |= {f"query.{param.name}" for param in found.contract.params if param.where == "query"}
    if found.contract.request is not None:
        names |= body_inputs(found.contract.request.schema)
    return names


# The random part of an id (32 hex digits), a token or a name made here (12).
_TOKEN = re.compile(r"(?<![0-9A-Fa-f])(?:[0-9A-F]{32}|[0-9a-f]{32}|[0-9a-f]{12})(?![0-9A-Fa-f])")
_TIME = re.compile(r"\d{4}-\d\d-\d\dT[\d:.]+Z")


def said(res: Response) -> Optional[str]:
    """A JSON answer's ``code``, ``error`` or ``status``, or a text answer's message, ids masked; else None."""
    kind = (res.header("Content-Type") or [""])[0]
    text: Optional[str] = None
    if res.raw and kind.startswith("application/json"):
        body = res.body
        text = body.get("code") or body.get("error") or body.get("status") if isinstance(body, dict) else None
    elif res.raw and kind.startswith("text/plain"):
        text = res.raw.decode().strip().partition(" ")[2]
    return None if text is None else _TOKEN.sub("<id>", text)


def answer(res: Response) -> tuple[int, Optional[str]]:
    return res.status, said(res)


def whole(res: Response) -> tuple[int, str]:
    """The status and the whole body, ids and times masked."""
    return res.status, _TIME.sub("<at>", _TOKEN.sub("<id>", res.raw.decode(errors="replace")))


def unknown(value: Any) -> Any:
    """``value`` with each run of hex digits replaced: an id, name or token no Library holds."""
    if isinstance(value, list):
        return [unknown(item) for item in value]
    if not isinstance(value, str):
        return value

    def fresh(match: re.Match[str]) -> str:
        digits = uuid.uuid4().hex * 2
        text = digits[:len(match[0])]
        return text.upper() if match[0].isupper() else text

    return _TOKEN.sub(fresh, value)


def key(found: Route) -> str:
    return f"{found.method} {found.pattern}"


ROUTE_BY_KEY = {key(one): one for one in ROUTES}


# -- the two Libraries -----------------------------------------------------------------

_CSL = ('<style xmlns="http://purl.org/net/xbiblio/csl" class="in-text" version="1.0">'
        '<info><title>{title}</title></info>'
        '<citation><layout><text variable="title"/></layout></citation>'
        '<bibliography><layout><text variable="title"/></layout></bibliography></style>')
_REF = re.compile(r"^@([a-z]+)(\d*)(?:\.([a-z_]+))?$")


def _picture() -> Any:
    from PIL import Image

    from backend.media.person_image import PortraitImage

    data = io.BytesIO()
    Image.new("RGB", (4, 4), (200, 30, 30)).save(data, format="JPEG")
    return PortraitImage(data.getvalue(), "jpeg")


@dataclass
class Side:
    """One Library, its server and its owner's session."""

    library: str
    port: int
    cookies: dict[str, str]
    names: list[str] = field(default_factory=list)
    """Every unique name and text made in this Library: no answer to the other Library holds one."""


class Built:
    """The entities one request names, made in one Library on first use (``@work``, ``@work2.asset``)."""

    def __init__(self, test: CrossLibraryRouteTests, side: str) -> None:
        self.test, self.side, self.entities = test, side, {}

    def entity(self, name: str) -> dict[str, Any]:
        if name not in self.entities:
            self.entities[name] = self.test.make(self.side, name.rstrip("0123456789"))
        return self.entities[name]

    def value(self, ref: str) -> Any:
        match = _REF.fullmatch(ref)
        assert match is not None, ref
        return self.entity(match[1] + match[2])[match[3] or "id"]

    def render_path(self, path: str) -> str:
        return "/".join(str(self.render(part)) for part in path.split("/"))

    def render(self, template: Any) -> Any:
        if isinstance(template, str):
            return self.value(template) if _REF.fullmatch(template) else template
        if isinstance(template, dict):
            return {k: self.render(v) for k, v in template.items()}
        if isinstance(template, list):
            return [self.render(v) for v in template]
        return template


Setup = Callable[["CrossLibraryRouteTests", str, Built], None]


@dataclass(frozen=True)
class Case:
    """A request valid in one Library: ``@kind`` names an entity made there (``@work2.asset`` its asset).

    ``setup`` links the entities first, in each Library. ``ok`` is the
    control's status. ``shows`` names a value the control's answer lists
    and an answer to the other Library's input never holds.
    """

    path: dict[str, str] = field(default_factory=dict)
    query: dict[str, str] = field(default_factory=dict)
    body: Any = None
    setup: Optional[Setup] = None
    ok: tuple[int, ...] = (200,)
    shows: Optional[str] = None

    def bound(self) -> dict[str, list[tuple[str, ...]]]:
        """``input -> the template locations it fills``; a list item is ``[]``."""
        out: dict[str, list[tuple[str, ...]]] = {}
        for name in self.path:
            out.setdefault(f"path.{name}", []).append(("path", name))
        for name in self.query:
            out.setdefault(f"query.{name}", []).append(("query", name))

        def walk(node: Any, label: str, where: tuple[Any, ...]) -> None:
            if isinstance(node, dict):
                for k, v in node.items():
                    walk(v, f"{label}.{k}", (*where, k))
            elif isinstance(node, list):
                for index, v in enumerate(node):
                    # A list of ids is one input; a list of objects holds inputs.
                    walk(v, f"{label}[]" if isinstance(v, dict) else label, (*where, index))
            elif isinstance(node, str) and _REF.fullmatch(node):
                if label in _TYPED:
                    label += f"({_get(self.body, where[1:-1])['type']})"
                out.setdefault(label, []).append(where)

        walk(self.body, "body", ("body",))
        return out


class _Unknown:
    """``built``'s values, each made into one no Library holds."""

    def __init__(self, built: Built) -> None:
        self.built = built

    def render(self, template: Any) -> Any:
        return unknown(self.built.render(template))


def _get(template: Any, where: tuple[Any, ...]) -> Any:
    for part in where:
        template = template[part]
    return template


def _link(method: str, path: str, body: Any = None) -> Setup:
    """A setup that sends one request in the Library, its refs filled there."""

    def run(test: CrossLibraryRouteTests, side: str, built: Built) -> None:
        test.ok(side, method, built.render_path(path), built.render(body))

    return run


def _steps(*setups: Setup) -> Setup:
    def run(test: CrossLibraryRouteTests, side: str, built: Built) -> None:
        for one in setups:
            one(test, side, built)

    return run


def _alias(kind: str, collection: str) -> Setup:
    def run(test: CrossLibraryRouteTests, side: str, built: Built) -> None:
        entity = built.entity(kind)
        entity["alias"] = f"Xlib alias {uuid.uuid4().hex[:12]}"
        test.ok(side, "POST", f"/api/{collection}/{entity['id']}/aliases", {"alias": entity["alias"]})
        test.sides[side].names.append(entity["alias"])

    return run


_ROLE = {"person_id": "@person", "role_type": "Author"}
_LINK_ROLE = _link("POST", "/api/roles", {**_ROLE, "work_id": "@work"})
_LINK_TAG = _link("POST", "/api/works/@work/tags", {"tag_id": "@tag"})
_SOURCE = {"work_id": "@work", "manifestation_id": "@work.version", "pages": ""}
_QUOTING_SOURCE = {"work_id": "@passage.work", "pages": "1", "passage_id": "@passage"}
_PASSAGE = {"page_index_start": 0, "page_index_end": 0, "quote": "Xlib quote", "capture_method": "pdf_text",
            "geometry": [{"page_index": 0, "rects": [[10, 10, 90, 20]]}]}
_POSITION_TARGET = {"type": "position", "id": "@position", "verdict_id": "supports"}
_ARGUMENT_TARGET = {"type": "argument", "id": "@argument2", "verdict_id": "opposes"}


def _work_routes(*suffixes: str, ref: str = "@work") -> dict[str, Case]:
    return {f"GET /api/works/{{work_id}}{suffix}": Case(path={"work_id": ref}) for suffix in suffixes}


def _state(collection: str, param: str, kind: str, *suffixes: str) -> dict[str, Case]:
    return {f"GET /api/{collection}/{{{param}}}{suffix}": Case(path={param: f"@{kind}"}) for suffix in suffixes}


# One or more requests per route with an identifier input. Each input is filled
# with the other Library's entity in turn; everything else stays the caller's.
CASES: dict[str, tuple[Case, ...]] = {key: (case,) for key, case in {
    **_work_routes("", "/metadata-state", "/source-state", "/notes-state", "/people-state", "/folder-state",
                   "/note-mentions", "/playlist-state", "/annotations-state", "/pdf-materialization"),
    "GET /api/works/{work_id}/annotations-snapshot": Case(path={"work_id": "@pdfwork"}, query={"asset_id": "@pdfwork.asset"}, shows="@pdfwork.annotation"),
    "GET /api/annotations/{annotation_id}": Case(path={"annotation_id": "@pdfwork.annotation"},
                                                      query={"work_id": "@pdfwork"}, shows="@pdfwork"),
    "GET /api/works/{work_id}/annotations": Case(path={"work_id": "@pdfwork"}, shows="@pdfwork.annotation"),
    # A Folder holding another Work credited to the same Person.
    "GET /api/works/{work_id}/related_folders": Case(path={"work_id": "@work"}, shows="@folder", setup=_steps(
        _LINK_ROLE, _link("POST", "/api/roles", {**_ROLE, "work_id": "@work2"}),
        _link("PATCH", "/api/works/@work2", {"folder_id": "@folder"}))),
    **_work_routes("/thumbnail", "/page-labels", "/pdf-copy", "/pdf-details", "/pdf-original", ref="@pdfwork"),
    "PUT /api/works/{work_id}/page-labels": Case(path={"work_id": "@pdfwork"},
                                                 body={"base_revision": 0, "ranges": [],
                                                       "base_document_version": "@pdfwork.document"}),
    "GET /api/bibtex/{work_id}": Case(path={"work_id": "@work"}),
    "PATCH /api/members/{user_id}": Case(path={"user_id": "@member"}, body={"role": "reader"}),
    "DELETE /api/members/{user_id}": Case(path={"user_id": "@member"}),
    "POST /api/members/{user_id}/setup-code": Case(path={"user_id": "@member"}, ok=(201,)),
    "POST /api/members/{user_id}/disable": Case(path={"user_id": "@member"}),
    # Disabled first in both Libraries, so a crossed enable that went through would show.
    "POST /api/members/{user_id}/enable": Case(path={"user_id": "@member"},
                                               setup=_link("POST", "/api/members/@member/disable")),
    "DELETE /api/works/{work_id}": Case(path={"work_id": "@work"}),
    "POST /api/works/{work_id}/opened": Case(path={"work_id": "@work"}, body={}),
    "POST /api/works/{work_id}/merge-preview": Case(path={"work_id": "@work"},
                                                    body={"target_work_id": "@work2"}),
    # A token no preview gave: the control is refused before any write.
    "POST /api/works/{work_id}/merge": Case(path={"work_id": "@work"}, body={
        "target_work_id": "@work2", "plan_token": "0" * 64, "choices": {}}, ok=(409,)),
    "POST /api/works/{work_id}/annotations": Case(path={"work_id": "@pdfwork"}, body={
        "annotations_json": "[]", "canonical_annotation_set_revision": 1, "asset_id": "@pdfwork.asset"}),
    "POST /api/works/{work_id}/annotations/adopt": Case(path={"work_id": "@paper"},
                                                       body={"viewer_annotations": [],
                                                             "asset_id": "@paper.asset",
                                                             "source_sha256": "@paper.source"}),
    "POST /api/works/{work_id}/pdf": Case(path={"work_id": "@paper"}, body=pdf_bytes("Xlib replacement")),
    "POST /api/works/{work_id}/pdf/repair": Case(path={"work_id": "@pdfwork"},
                                                  body={"file_path": "@pdfwork.file_path"}),
    "PUT /api/works/{work_id}/files/{asset_id}": Case(
        path={"work_id": "@more.work", "asset_id": "@more"}, body={"name": "Other.mp3", "changed": "@more.changed"}),
    "DELETE /api/works/{work_id}/files/{asset_id}": Case(
        path={"work_id": "@more.work", "asset_id": "@more"}, query={"changed": "@more.changed", "made": "@more.made"}),
    "PUT /api/works/{work_id}/main-file": Case(path={"work_id": "@more.work"}, body={"asset_id": "@more", "instead_of": None, "changed": "@more.changed"}),
    "HEAD /api/assets/{asset_id}/content": Case(path={"asset_id": "@pdfwork.asset"}),
    "PUT /api/assets/{asset_id}/reading-place": Case(
        path={"asset_id": "@pdfwork.asset"}, body={"user_id": "@account", "page": 1, "age_ms": 0}),
    "PUT /api/assets/{asset_id}/recording": Case(path={"asset_id": "@recording.asset"}, body={"duration_ms": 9}),
    "PUT /api/assets/{asset_id}/marks/{mark_id}": Case(
        path={"asset_id": "@recording.asset", "mark_id": "@recording"}, body={"at_ms": 9, "name": "", "revision": 1}),
    "DELETE /api/assets/{asset_id}/marks/{mark_id}": Case(
        path={"asset_id": "@recording.asset", "mark_id": "@recording"}, query={"revision": "1"}),
    "GET /api/assets/{asset_id}/transcripts/{transcript_id}": Case(
        path={"asset_id": "@recording.asset", "transcript_id": "@recording.transcript"}, shows="@recording.name"),
    "PUT /api/assets/{asset_id}/transcripts/{transcript_id}": Case(
        path={"asset_id": "@recording.asset", "transcript_id": "@recording.transcript"},
        body={"name": "talk.vtt", "cues": [{"at_ms": 9, "text": "Other"}], "revision": 1}),
    "DELETE /api/assets/{asset_id}/transcripts/{transcript_id}": Case(
        path={"asset_id": "@recording.asset", "transcript_id": "@recording.transcript"}, query={"revision": "1"}),
    "PUT /api/assets/{asset_id}/cover": Case(path={"asset_id": "@film"}, body={"picture_id": "@film.picture"}),
    "GET /api/assets/{asset_id}/picture": Case(path={"asset_id": "@picture"}),
    "GET /api/assets/{asset_id}/picture/small": Case(path={"asset_id": "@picture"}),
    "GET /api/assets/{asset_id}/picture/copy": Case(path={"asset_id": "@picture"}),
    "GET /api/assets/{asset_id}/picture/{level}/{column}/{row}": Case(
        path={"asset_id": "@picture", "level": "0", "column": "0", "row": "0"}),
    "GET /api/assets/{asset_id}/iiif-picture": Case(path={"asset_id": "@iiif"}),
    "GET /api/assets/{asset_id}/iiif-picture/small": Case(path={"asset_id": "@iiif"}),
    "GET /api/assets/{asset_id}/iiif-picture/{level}/{column}/{row}": Case(
        path={"asset_id": "@iiif", "level": "0", "column": "0", "row": "0"}),
    "PUT /api/assets/{asset_id}/iiif-picture/file": Case(path={"asset_id": "@iiif"}, body={}),
    "GET /api/works/{work_id}/iiif-search": Case(path={"work_id": "@iiif.work"}, query={"q": "arca"}),
    "PUT /api/works/{work_id}/iiif-source": Case(path={"work_id": "@work"}, body={"url": IIIF_MANIFEST}),
    "PUT /api/works/{work_id}/tours/{tour_id}": Case(
        path={"work_id": "@picture.work", "tour_id": "@picture.tour"}, body={"title": "Other", "revision": 1, "steps": [
            {"asset_id": "@picture", "box": [0, 0, 1, 1], "title": "", "note": ""}]}),
    "DELETE /api/works/{work_id}/tours/{tour_id}": Case(
        path={"work_id": "@picture.work", "tour_id": "@picture.tour"}, query={"revision": "1"}),
    "PUT /api/assets/{asset_id}/regions/{region_id}": Case(
        path={"asset_id": "@picture", "region_id": "@picture.region"},
        body={"shape": "rect", "points": [0, 0, 1, 1], "color": "#5eead4", "comment": "", "revision": 1}),
    "DELETE /api/assets/{asset_id}/regions/{region_id}": Case(
        path={"asset_id": "@picture", "region_id": "@picture.region"}, query={"revision": "1"}),
    "PUT /api/assets/{asset_id}/regions/{region_id}/links/{kind}/{target_id}": Case(
        path={"asset_id": "@picture", "region_id": "@picture.place", "kind": "person", "target_id": "@person"}, body={}),
    "DELETE /api/assets/{asset_id}/regions/{region_id}/links/{kind}/{target_id}": Case(
        path={"asset_id": "@picture", "region_id": "@picture.place", "kind": "person", "target_id": "@person"}),
    "PUT /api/assets/{asset_id}/regions/{region_id}/same": Case(
        path={"asset_id": "@picture", "region_id": "@picture.place"}, body={"region_id": "@picture.twin"}),
    "PUT /api/assets/{asset_id}/transcription": Case(path={"asset_id": "@picture"}, body={"text": "Other", "revision": 1}),
    "GET /api/works/{work_id}/transcriptions": Case(path={"work_id": "@picture.work"}, query={"pages": "@picture"}, shows="@picture.name"),
    "PUT /api/works/{work_id}/pages": Case(path={"work_id": "@picture.work"}, body={
        "base": [{"asset_id": "@picture", "turn": 0}], "pages": [{"asset_id": "@picture", "turn": 90}]}),
    "PUT /api/activity": Case(body={"user_id": "@account", "opened": [
        {"type": "work", "id": "@work", "age_ms": 0}, {"type": "project", "id": "@project", "age_ms": 0}]}, shows="@work.name"),
    # A key counts once, so the control after a crossed change does not list its record.
    "PUT /api/pins": Case(body={"user_id": "@account", "changes": [
        {"key": "@work.name", "type": "work", "id": "@work", "pinned": True}, {"key": "@project.name", "type": "project", "id": "@project", "pinned": True},
        {"key": "@person.name", "type": "person", "id": "@person", "pinned": True}, {"key": "@playlist.name", "type": "playlist", "id": "@playlist", "pinned": True},
        {"key": "@view.name", "type": "saved_view", "id": "@view", "pinned": True},
        {"key": "@folder.name", "type": "folder", "id": "@folder", "pinned": True, "before": {"type": "folder", "id": "@folder2"}}]}),
    "POST /api/citations": Case(body={"work_ids": ["@work"], "format": "csl-json"}, shows="@work.name"),
    # tests/pg/test_works_alike.py has the item whose bytes another Library's Work holds.
    "POST /api/works/alike": Case(body={"processing_item_id": "@item"}),
    "POST /api/works/facts": Case(body={"work_ids": ["@work"]}, shows="@work"),
    "POST /api/roles": Case(body={**_ROLE, "work_id": "@work"}),
    "PATCH /api/works/{work_id}/roles": Case(path={"work_id": "@work"}, setup=_LINK_ROLE,
                                             body={**_ROLE, "credit_name": "A. Lovelace", "order_index": 0}),
    "DELETE /api/works/{work_id}/roles": Case(path={"work_id": "@work"}, setup=_LINK_ROLE,
                                              query={"person_id": "@person", "role_type": "Author"}),
    "POST /api/tags/merge": Case(body={"source_tag_id": "@tag", "target_tag_id": "@tag2"}),
    "DELETE /api/tags/{tag_id}": Case(path={"tag_id": "@tag"}),
    "POST /api/tags/{tag_id}/aliases": Case(path={"tag_id": "@tag"}, body={"alias": "Xlib new alias"}),
    "DELETE /api/tags/{tag_id}/aliases": Case(path={"tag_id": "@tag"}, setup=_alias("tag", "tags"),
                                              query={"alias": "@tag.alias"}),
    "GET /api/works/{owner_id}/tag-options": Case(path={"owner_id": "@work"}),
    "GET /api/folders/{owner_id}/tag-options": Case(path={"owner_id": "@folder"}),
    "POST /api/works/{owner_id}/tags": Case(path={"owner_id": "@work"}, body={"tag_id": "@tag"}),
    "POST /api/folders/{owner_id}/tags": Case(path={"owner_id": "@folder"}, body={"tag_id": "@tag"}),
    "DELETE /api/works/{owner_id}/tags/{tag_id}": Case(path={"owner_id": "@work", "tag_id": "@tag"},
                                                       setup=_LINK_TAG),
    "DELETE /api/folders/{owner_id}/tags/{tag_id}": Case(
        path={"owner_id": "@folder", "tag_id": "@tag"},
        setup=_link("POST", "/api/folders/@folder/tags", {"tag_id": "@tag"})),
    "POST /api/folders": Case(body={"title": "Xlib child folder", "parent_id": "@folder"}),
    **_state("folders", "folder_id", "folder", "", "/sync-state"),
    "DELETE /api/folders/{folder_id}": Case(path={"folder_id": "@folder"}),
    "POST /api/folders/{folder_id}/works": Case(path={"folder_id": "@folder"}, body={"work_id": "@work"},
                                                setup=_link("PATCH", "/api/works/@work", {"folder_id": None})),
    **_state("playlists", "playlist_id", "playlist", "", "/sync-state"),
    "PATCH /api/playlists/{playlist_id}": Case(path={"playlist_id": "@playlist"}, body={"description": "Edited"}),
    "DELETE /api/playlists/{playlist_id}": Case(path={"playlist_id": "@playlist"}),
    "POST /api/playlists/{playlist_id}/items": Case(path={"playlist_id": "@playlist"}, body={"work_id": "@work"}),
    "DELETE /api/playlists/{playlist_id}/items/{work_id}": Case(
        path={"playlist_id": "@playlist", "work_id": "@work"},
        setup=_link("POST", "/api/playlists/@playlist/items", {"work_id": "@work"})),
    "POST /api/playlists/{playlist_id}/reorder": Case(
        path={"playlist_id": "@playlist"}, body={"work_ids": ["@work"]},
        setup=_link("POST", "/api/playlists/@playlist/items", {"work_id": "@work"})),
    **_state("persons", "person_id", "person", "", "/group-state", "/note-mentions"),
    "DELETE /api/persons/{person_id}": Case(path={"person_id": "@person"}),
    "PUT /api/persons/{person_id}/portrait": Case(path={"person_id": "@person"}, query={"base_revision": "0"},
                                                 body=portrait_png()),
    "DELETE /api/persons/{person_id}/portrait": Case(path={"person_id": "@person"}, query={"base_revision": "0"}),
    "POST /api/persons/{person_id}/merge-preview": Case(path={"person_id": "@person"},
                                                        body={"target_person_id": "@person2"}),
    # A token no preview gave: the control is refused before any write.
    "POST /api/persons/{person_id}/merge": Case(path={"person_id": "@person"}, body={
        "target_person_id": "@person2", "plan_token": "0" * 64}, ok=(409,)),
    "POST /api/person-groups": Case(body={"name": "Xlib child group", "parent_id": "@group"}),
    **_state("person-groups", "group_id", "group", "", "/sync-state"),
    "DELETE /api/person-groups/{group_id}": Case(path={"group_id": "@group"}),
    "POST /api/person-groups/{group_id}/members": Case(path={"group_id": "@group"}, body={"person_id": "@person"}),
    "DELETE /api/person-groups/{group_id}/members/{person_id}": Case(
        path={"group_id": "@group", "person_id": "@person"},
        setup=_link("POST", "/api/person-groups/@group/members", {"person_id": "@person"})),
    "PATCH /api/publishers/{publisher_id}": Case(path={"publisher_id": "@publisher"}, body={"name": "Xlib renamed"}),
    "DELETE /api/publishers/{publisher_id}": Case(path={"publisher_id": "@publisher"}),
    "POST /api/publishers/{publisher_id}/aliases": Case(path={"publisher_id": "@publisher"},
                                                        body={"alias": "Xlib new alias"}),
    "DELETE /api/publishers/{publisher_id}/aliases": Case(
        path={"publisher_id": "@publisher"}, setup=_alias("publisher", "publishers"),
        query={"alias": "@publisher.alias"}),
    **_state("concepts", "concept_id", "concept", "", "/sync-state"),
    "PATCH /api/concepts/{concept_id}": Case(path={"concept_id": "@concept"}, body={"description": "Edited"}),
    "DELETE /api/concepts/{concept_id}": Case(path={"concept_id": "@concept"}),
    "PUT /api/concepts/{concept_id}/parents": Case(path={"concept_id": "@concept"},
                                                   body={"parent_ids": ["@concept2"]}),
    "PUT /api/concepts/{concept_id}/aliases": Case(path={"concept_id": "@concept"},
                                                   body={"aliases": ["Xlib concept alias"]}),
    **_state("arguments", "argument_id", "argument", "", "/sync-state"),
    "GET /api/arguments/{argument_id}/usage": Case(path={"argument_id": "@argument"}),
    "PATCH /api/arguments/{argument_id}": Case(path={"argument_id": "@argument"}, body={"main_text": "Edited"}),
    "DELETE /api/arguments/{argument_id}": Case(path={"argument_id": "@argument"}),
    **_state("positions", "position_id", "position", "", "/sync-state"),
    "PATCH /api/positions/{position_id}": Case(path={"position_id": "@position"}, body={"description": "Edited"}),
    "DELETE /api/positions/{position_id}": Case(path={"position_id": "@position"}),
    **_state("notes", "note_id", "note", "", "/note-mentions"),
    **_state("saved-views", "view_id", "view", ""),
    "PATCH /api/note-templates/{template_id}": Case(path={"template_id": "@template"},
                                                    body={"base_revision": 0, "name": "Edited", "body": "Edited"}),
    "DELETE /api/note-templates/{template_id}": Case(path={"template_id": "@template"}),
    "PATCH /api/saved-views/{view_id}": Case(path={"view_id": "@view"}, body={"base_revision": 0, "name": "Edited"}),
    "DELETE /api/saved-views/{view_id}": Case(path={"view_id": "@view"}),
    "GET /api/works": Case(query={"projection": "browse", "ids": "@work"}, shows="@work"),
    "GET /api/dictionaries/word": Case(query={"text": "Xlib", "work": "@work"}),
    "GET /api/projects/references": Case(query={"type": "person", "id": "@link.person"}, shows="@link.project"),
    **_state("projects", "project_id", "project", ""),
    "PATCH /api/projects/{project_id}": Case(path={"project_id": "@project"},
                                             body={"base_revision": 0, "title": "Edited"}),
    "DELETE /api/projects/{project_id}": Case(path={"project_id": "@project"}),
    "DELETE /api/projects/{project_id}/questions/{question_id}": Case(
        path={"project_id": "@question.project", "question_id": "@question"}),
    "PATCH /api/projects/{project_id}/links/{link_id}": Case(
        path={"project_id": "@link.project", "link_id": "@link"}, body={"base_revision": 0, "note": "Edited"}),
    "DELETE /api/projects/{project_id}/links/{link_id}": Case(
        path={"project_id": "@link.project", "link_id": "@link"}),
    "GET /api/works/{work_id}/passages": Case(path={"work_id": "@passage.work"}, shows="@passage"),
    "GET /api/works/{work_id}/passage-ids": Case(path={"work_id": "@passage.work"}, shows="@passage"),
    "GET /api/assets/{asset_id}/pages": Case(path={"asset_id": "@pdfwork.asset"}),
    "GET /api/passages/{passage_id}": Case(path={"passage_id": "@passage"}),
    "PATCH /api/passages/{passage_id}": Case(path={"passage_id": "@passage"},
                                             body={"base_revision": 0, "title": "Edited"}),
    "DELETE /api/passages/{passage_id}": Case(path={"passage_id": "@passage"}),
    **_state("citation-styles", "style_id", "style", ""),
    "DELETE /api/citation-styles/{style_id}": Case(path={"style_id": "@style"}),
    "PATCH /api/player-sites/{site_id}": Case(path={"site_id": "@playersite"}, body={"enabled": False}),
    "DELETE /api/player-sites/{site_id}": Case(path={"site_id": "@playersite"}),
    "GET /api/player-sites/{site_id}/frame": Case(path={"site_id": "@playersite"}, query={"video": "abc"}),
    "POST /api/processing-items/import": Case(body={"item_ids": ["@item"]}),
    **_state("processing-items", "item_id", "item", "", "/pdf", "/thumbnail"),
    "HEAD /api/processing-items/{item_id}/pdf": Case(path={"item_id": "@item"}),
    "GET /api/processing-items/{item_id}/sound": Case(path={"item_id": "@sound"}),
    "HEAD /api/processing-items/{item_id}/sound": Case(path={"item_id": "@sound"}),
    "DELETE /api/processing-items/{item_id}": Case(path={"item_id": "@item"}),
}.items()}

# Routes whose inputs one request cannot all fill: one request per shape.
CASES.update({
    "GET /api/persons/{person_id}/profile-image": (Case(path={"person_id": "@portrait"}),),
    "GET /api/assets/{asset_id}/content": (Case(path={"asset_id": "@pdfwork.asset"}),
                                           Case(path={"asset_id": "@picture"})),
    "GET /api/remote-images": (Case(query={"url": "@video.thumb"}),),
    "GET /api/processing-items": (Case(query={"cursor": "@cursor"}, shows="@cursor.next"),),
    "GET /api/backups/download": (Case(query={"token": "@backup"}),),
    "POST /api/works": (Case(body={"title": "Xlib filed", "folder_id": "@folder", "playlist_id": "@playlist",
                                   "roles": [{**_ROLE, "credit_name": ""}]}),),
    "POST /api/works/import": (Case(body={"format": "bibtex", "text": "@book{one, title = {Xlib imported}}",
                                          "entries": [1], "folder_id": "@folder"}),),
    "PATCH /api/works/{work_id}": (Case(path={"work_id": "@work"}, body={"title": "Edited"}),
                                   Case(path={"work_id": "@work"}, body={"folder_id": "@folder"})),
    "POST /api/works/bulk": (Case(body={"work_ids": ["@work"], "action": "move_folder", "folder_id": "@folder"}),
                             Case(body={"work_ids": ["@work"], "action": "add_tags", "tag_ids": ["@tag"]})),
    "PATCH /api/folders/{folder_id}": (Case(path={"folder_id": "@folder"}, body={"description": "Edited"}),
                                       Case(path={"folder_id": "@folder"}, body={"parent_id": "@folder2"})),
    "PATCH /api/persons/{person_id}": (Case(path={"person_id": "@person"}, body={"about": "Edited"}),
                                       Case(path={"person_id": "@person"}, body={"group_ids": ["@group"]})),
    "PATCH /api/person-groups/{group_id}": (
        Case(path={"group_id": "@group"}, body={"description": "Edited"}),
        Case(path={"group_id": "@group"}, body={"parent_id": "@group2"})),
    "POST /api/arguments": (
        Case(body={"name": "Xlib new argument", "kind": "argument", "sources": [_SOURCE],
                   "targets": [_POSITION_TARGET]}, ok=(201,)),
        Case(body={"name": "Xlib new argument", "kind": "argument", "targets": [_ARGUMENT_TARGET]}, ok=(201,)),
        Case(body={"name": "Xlib new argument", "kind": "argument", "sources": [_QUOTING_SOURCE]}, ok=(201,))),
    "PUT /api/arguments/{argument_id}/sources": (
        Case(path={"argument_id": "@argument"}, body={"sources": [_SOURCE]}),
        Case(path={"argument_id": "@argument"}, body={"sources": [_QUOTING_SOURCE]})),
    "PUT /api/arguments/{argument_id}/targets": (
        Case(path={"argument_id": "@argument"}, body={"targets": [_POSITION_TARGET]}),
        Case(path={"argument_id": "@argument"}, body={"targets": [_ARGUMENT_TARGET]})),
    "POST /api/processing-items/{item_id}/import": (Case(
        path={"item_id": "@item"}, body={"target_folder_id": "@folder", "person_ids": ["@person"],
                                         "tag_ids": ["@tag"]}, ok=(201,),
        setup=_link("PATCH", "/api/processing-items/@item", {"revision": 0, "roles": [_ROLE],
                                                             "tags": [{"id": "@tag"}]})),
        Case(path={"item_id": "@item"}, body={"work_id": "@work"}),
        Case(path={"item_id": "@picture.item"}, body={"page_items": [{"id": "@picture.further", "revision": 0}]}, ok=(201,))),
    "PATCH /api/processing-items/{item_id}": (Case(path={"item_id": "@item"}, body={
        "revision": 0, "target_folder_id": "@folder",
        "roles": [{"person_id": "@person", "person_name": "@person.name", "role_type": "Author", "order_index": 0}],
        "tags": [{"id": "@tag", "name": "@tag.name", "color": None, "created_at": None}]}),
        Case(path={"item_id": "@item"}, body={"revision": 0, "tags": [{"tag_id": "@tag"}]})),
    "PUT /api/projects/{project_id}/questions/order": (
        Case(path={"project_id": "@question.project"},
             body={"question_ids": ["@question.sibling", "@question"],
                   "base_question_ids": ["@question", "@question.sibling"]}),
        Case(path={"project_id": "@question.project"},
             body={"parent_question_id": "@question", "question_ids": [], "base_question_ids": []})),
    "POST /api/projects/{project_id}/questions": (
        Case(path={"project_id": "@project"}, body={"statement": "Xlib question"}, ok=(201,)),
        Case(path={"project_id": "@question.project"},
             body={"statement": "Xlib subquestion", "parent_question_id": "@question"}, ok=(201,))),
    "PATCH /api/projects/{project_id}/questions/{question_id}": (
        Case(path={"project_id": "@question.project", "question_id": "@question"},
             body={"base_revision": 0, "statement": "Edited"}),
        Case(path={"project_id": "@question.project", "question_id": "@question"},
             body={"base_revision": 0, "parent_question_id": "@question.sibling"})),
    "POST /api/passages": (
        Case(body={**_PASSAGE, "asset_id": "@pdfwork.asset", "base_document_version": "@pdfwork.document",
                   "annotation_id": "@pdfwork.annotation"}, ok=(201,)),
        Case(body={**_PASSAGE, "asset_id": "@passage.asset", "base_document_version": "@passage.document",
                   "corrects_passage_id": "@passage"}, ok=(201,))),
    "POST /api/projects/{project_id}/links": tuple(
        Case(path={"project_id": "@project"}, body={"target": {"type": kind, "id": f"@{kind}"}}, ok=(201,))
        for kind in project_rules.TARGET_TYPES
    ) + (Case(path={"project_id": "@question.project"}, ok=(201,),
              body={"target": {"type": "person", "id": "@person"}, "question_id": "@question", "role": "supports"}),),
    "GET /api/folders": (
        Case(query={"tag": "@tag.name"}, shows="@folder",
             setup=_link("POST", "/api/folders/@folder/tags", {"tag_id": "@tag"})),),
    "GET /api/map-places": (Case(query={"kind": "person", "id": "@picture.person"}, shows="@picture.name"),
                            Case(query={"kind": "place", "id": "@picture.place"}, shows="@picture.twin",
                                 setup=_link("PUT", "/api/assets/@picture/regions/@picture.place/same", {"region_id": "@picture.twin"})),
                            Case(shows="@picture.name")),
    "GET /api/highlights": (
        Case(query={"work_id": "@pdfwork"}, shows="@pdfwork.annotation"),
        Case(query={"q": "@pdfwork.name"}, shows="@pdfwork.annotation"),
        Case(query={"search": "@pdfwork.name"}, shows="@pdfwork.annotation"),
        Case(query={"folder_id": "@folder"}, shows="@pdfwork.annotation",
             setup=_link("PATCH", "/api/works/@pdfwork", {"folder_id": "@folder"})),
        Case(query={"project_id": "@project"}, shows="@pdfwork.annotation",
             setup=_link("POST", "/api/projects/@project/links", {"target": {"type": "work", "id": "@pdfwork"}}))),
    "GET /api/notes": (Case(query={"q": "@note.name"}, shows="@note"),),
    "GET /api/search/notes": (Case(query={"q": "@note.name"}, shows="@note"),),
    "GET /api/search": (
        Case(query={"q": "@work.name"}, shows="@work"),
        Case(query={"tag": "@tag.name"}, setup=_LINK_TAG, shows="@work"),
        Case(query={"author": "@person.name"}, setup=_LINK_ROLE, shows="@work"),
        Case(query={"publisher": "@publisher.name"}, shows="@work",
             setup=_link("PATCH", "/api/works/@work", {"publisher": "@publisher.name"})),
        Case(query={"copy_kind": "paper", "copy_place": "@publisher.name"}, shows="@work",
             setup=_link("PATCH", "/api/works/@work", {"copy_kind": "paper", "copy_place": "@publisher.name"}))),
})


# What an id names depends on its item's ``type``, from this vocabulary.
_TYPED = {"body.changes[].id": ("work", "project", "person", "playlist", "saved_view", "folder"),
          "body.opened[].id": ("work", "project"), "body.targets[].id": argument_rules.TARGET_TYPES,
          "body.target.id": project_rules.TARGET_TYPES}

# Inputs that name no row of a Library: for every route, then by route.
_REQUEST_KEY = ("a client-made request key: prks.request_outcomes is keyed by Library, "
                "so another Library's is a new one")
_UPLOAD_ID = "a client-made name of an upload: tests/pg/test_file_uploads.py keeps those of two accounts apart"
NOT_LIBRARY_INPUTS: dict[str, dict[str, str]] = {
    "*": {
        "query.limit": "a page size",
        "query.offset": "a position in the list",
        "query.passages": "a flag",
        "query.meaning": "an id in the Library's own setting highlight_meanings, compared as text",
        "path.language": "a language code from a fixed list, the same for every Library",
        "query.text": "a text of the reader, answered from public data and a count of the Library's own Files",
        "query.app": "a language code from a fixed list, the same for every Library",
        "query.tags": "a flag",
        "query.revision": "a number compared with the item's own",
        "query.v": "a cache-busting version the client sends back",
        "query.base_revision": "a revision number",
        "query.page": "a PDF page number",
        "query.projection": "the shape of the list",
        "query.used": "a flag",
        "query.usage": "a flag",
        "query.kind": "the record kind, argument or stance",
        "query.people": "a flag",
        "query.any": "a flag",
        "query.copy_kind": "a flag",
        "query.utc_offset": "the browser's time zone",
        "query.role_type": "the role vocabulary",
        "query.order_index": "a position in the Work's credits",
        "body.targets[].verdict_id": "a key of the global seed prks.argument_verdicts",
    },
    "POST /api/sync/operations": {
        name: "an envelope field: tests/pg/test_cross_library_sync.py sends every operation's ids"
        for name in ("body.op_id", "body.device_id", "body.entity_id")},
    "GET /api/projects/references": {"query.type": "the record type vocabulary"},
    "GET /api/map-places": {"query.kind": "the record type vocabulary"},
    "PUT /api/assets/{asset_id}/regions/{region_id}/links/{kind}/{target_id}": {"path.kind": "the record type vocabulary"},
    "DELETE /api/assets/{asset_id}/regions/{region_id}/links/{kind}/{target_id}": {"path.kind": "the record type vocabulary"},
    "POST /api/backups/bring-back": {
        "body.entries[].id": "an entry of the uploaded archive, which must be the caller's Library's: "
                             "tests/pg/test_bring_back.py"},
    "GET /api/assets/{asset_id}/picture/small": {"query.turn": "degrees"},
    "GET /api/assets/{asset_id}/picture/{level}/{column}/{row}": {
        "path.level": "a number of a tile", "path.column": "a number of a tile", "path.row": "a number of a tile"},
    "DELETE /api/works/{work_id}/files/{asset_id}": {
        "query.changed": "a time compared with that of the Work's files",
        "query.made": "a digest compared with that of the file"},
    "GET /api/assets/{asset_id}/iiif-picture/small": {"query.turn": "degrees"},
    "GET /api/assets/{asset_id}/iiif-picture/{level}/{column}/{row}": {
        "path.level": "a number of a tile", "path.column": "a number of a tile", "path.row": "a number of a tile"},
    "GET /api/works/{work_id}/iiif-search": {"query.q": "words that the other library is asked for"},
    "GET /api/player-sites/{site_id}/frame": {"query.video": "the site's own name of a video", "query.autoplay": "a flag"},
    "GET /api/player-sites/test-frame": {"query.player": "an address on another site"},
    "PATCH /api/settings": {
        "body.highlight_meanings[].id": "a key in the Library's own list, which the request replaces"},
    "POST /api/client-errors": {"body.request_id": "the browser's own request id, stored nowhere"},
    "PUT /api/note-images/{picture_id}": {
        "path.picture_id": "a client-made id: prks.remote_images is keyed by Library and URL"},
    "POST /api/request-outcomes/{request_key}/close": {"path.request_key": _REQUEST_KEY},
    "GET /api/file-uploads/{upload_id}": {"path.upload_id": _UPLOAD_ID, "query.check": "whether the answer has a checksum"},
    "DELETE /api/file-uploads/{upload_id}": {"path.upload_id": _UPLOAD_ID, "query.generation": "random, and compared with that of the account's own upload"},
    "POST /api/file-uploads/{upload_id}/finish": {"path.upload_id": _UPLOAD_ID},
    "PUT /api/file-uploads/{upload_id}": {
        "path.upload_id": _UPLOAD_ID, "query.offset": "a number of bytes", "query.size": "a number of bytes",
        "query.type": "a content type", "query.generation": "random, and compared with that of the account's own upload", "query.takes": "random, and compared with that of the account's own upload"},
    "POST /api/sources/describe": {"body.id": "an item of an outside source"},
    "POST /api/processing-items/from-source": {"body.id": "an item of an outside source"},
    "POST /api/processing-items/{item_id}/import": {"body.saved_from.id": "an item of an outside source"},
    "POST /api/works": {"body.provider_id": "the video provider's id of the video"},
    "POST /api/works/{work_id}/pdf": {"query.materialized_annotation_set_revision": "a revision of the Work's own set",
                                      "query.asset_id": "compared with the Work's own file",
                                      "query.source_sha256": "compared with the Work's own document",
                                      "query.replaces": "compared with the Work's own document",
                                      "query.keep_page_labels": "a flag", "query.first": "a flag"},
}


@dataclass(frozen=True)
class Writes:
    """The route's answer when it skips the other Library's id and does the rest in the caller's."""

    status: int
    said: Optional[str]
    tables: frozenset[str]


Outcome = Union[tuple[int, Optional[str]], Writes]
"""``(status, said)``: :func:`said` of the answer, ``None`` for an answer with no body."""

# The other Library's playlist is skipped (``backend/api/works.py``: the link is
# best-effort, last), and the Work is made and filed in the caller's Library.
_FILED_WITHOUT_PLAYLIST = Writes(200, None, frozenset({
    "prks.works", "prks.manifestations", "prks.roles", "prks.folder_files", "prks.entity_revisions",
    "prks.request_outcomes", "derived.work_search"}))

# What each route answers when one input names Library B's entity. It is the
# answer for an id no Library holds, which the sweep also checks.
EXPECTED: dict[str, dict[str, Outcome]] = {
    "DELETE /api/arguments/{argument_id}": {"path.argument_id": (404, "not_found")},
    "DELETE /api/citation-styles/{style_id}": {"path.style_id": (404, "Citation style not found.")},
    "PATCH /api/player-sites/{site_id}": {"path.site_id": (404, "Player site not found.")},
    "DELETE /api/player-sites/{site_id}": {"path.site_id": (404, "Player site not found.")},
    "DELETE /api/concepts/{concept_id}": {"path.concept_id": (404, "not_found")},
    "DELETE /api/folders/{folder_id}": {"path.folder_id": (409, "Folder not found.")},
    "DELETE /api/folders/{owner_id}/tags/{tag_id}": {
        "path.owner_id": (200, "removed"),
        "path.tag_id": (200, "removed"),
    },
    "DELETE /api/person-groups/{group_id}": {"path.group_id": (400, "Group not found.")},
    "DELETE /api/person-groups/{group_id}/members/{person_id}": {
        "path.group_id": (200, "removed"),
        "path.person_id": (200, "removed"),
    },
    "DELETE /api/persons/{person_id}": {"path.person_id": (404, "Person not found.")},
    "PUT /api/persons/{person_id}/portrait": {"path.person_id": (404, "Person not found")},
    "DELETE /api/persons/{person_id}/portrait": {"path.person_id": (404, "Person not found")},
    "DELETE /api/playlists/{playlist_id}": {"path.playlist_id": (200, "deleted")},
    "DELETE /api/playlists/{playlist_id}/items/{work_id}": {
        "path.playlist_id": (200, "removed"),
        "path.work_id": (200, "removed"),
    },
    "DELETE /api/members/{user_id}": {"path.user_id": (404, "not_found")},
    "DELETE /api/passages/{passage_id}": {"path.passage_id": (404, "not_found")},
    "DELETE /api/positions/{position_id}": {"path.position_id": (404, "not_found")},
    "DELETE /api/processing-items/{item_id}": {"path.item_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE /api/projects/{project_id}": {"path.project_id": (404, "not_found")},
    "DELETE /api/projects/{project_id}/links/{link_id}": {
        "path.link_id": (200, None),
        "path.project_id": (404, "not_found"),
    },
    "DELETE /api/projects/{project_id}/questions/{question_id}": {
        "path.project_id": (404, "not_found"),
        "path.question_id": (404, "question_not_found"),
    },
    "GET /api/passages/{passage_id}": {"path.passage_id": (404, "not_found")},
    "GET /api/projects/references": {"query.id": (200, None)},
    "GET /api/works": {"query.ids": (200, None)},
    "GET /api/dictionaries/word": {"query.work": (200, None)},
    "GET /api/projects/{project_id}": {"path.project_id": (404, "not_found")},
    "PATCH /api/passages/{passage_id}": {"path.passage_id": (404, "not_found")},
    "PATCH /api/projects/{project_id}": {"path.project_id": (404, "not_found")},
    "PATCH /api/projects/{project_id}/links/{link_id}": {
        "path.link_id": (404, "link_not_found"),
        "path.project_id": (404, "not_found"),
    },
    "PATCH /api/projects/{project_id}/questions/{question_id}": {
        "body.parent_question_id": (400, "parent_not_found"),
        "path.project_id": (404, "not_found"),
        "path.question_id": (404, "question_not_found"),
    },
    "POST /api/passages": {
        "body.annotation_id": (404, "annotation_not_found"),
        "body.asset_id": (404, "source_not_found"),
        "body.corrects_passage_id": (404, "corrected_passage_not_found"),
    },
    "POST /api/projects/{project_id}/links": {
        **{f"body.target.id({kind})": (404, "target_not_found") for kind in project_rules.TARGET_TYPES},
        "body.question_id": (404, "question_not_found"),
        "path.project_id": (404, "not_found"),
    },
    "POST /api/projects/{project_id}/questions": {
        "body.parent_question_id": (400, "parent_not_found"),
        "path.project_id": (404, "not_found"),
    },
    "PUT /api/projects/{project_id}/questions/order": {
        "body.base_question_ids": (400, "invalid_order"),
        "body.parent_question_id": (400, "parent_not_found"),
        "body.question_ids": (400, "invalid_order"),
        "path.project_id": (404, "not_found"),
    },
    "DELETE /api/publishers/{publisher_id}": {"path.publisher_id": (200, "deleted")},
    "DELETE /api/publishers/{publisher_id}/aliases": {
        "path.publisher_id": (404, "alias not found"),
        "query.alias": (404, "alias not found"),
    },
    "DELETE /api/note-templates/{template_id}": {"path.template_id": (404, "Template not found.")},
    "PATCH /api/note-templates/{template_id}": {"path.template_id": (404, "Template not found.")},
    "DELETE /api/saved-views/{view_id}": {"path.view_id": (404, "Saved View not found.")},
    "DELETE /api/tags/{tag_id}": {"path.tag_id": (404, "tag not found")},
    "DELETE /api/tags/{tag_id}/aliases": {
        "path.tag_id": (404, "alias not found"),
        "query.alias": (404, "alias not found"),
    },
    "DELETE /api/works/{owner_id}/tags/{tag_id}": {
        "path.owner_id": (200, "removed"),
        "path.tag_id": (200, "removed"),
    },
    "DELETE /api/works/{work_id}": {"path.work_id": (200, "deleted")},
    "DELETE /api/works/{work_id}/roles": {
        "path.work_id": (404, "role link not found"),
        "query.person_id": (404, "role link not found"),
    },
    "GET /api/arguments/{argument_id}": {"path.argument_id": (404, "Argument not found.")},
    "GET /api/arguments/{argument_id}/sync-state": {"path.argument_id": (404, "Argument not found")},
    "GET /api/arguments/{argument_id}/usage": {"path.argument_id": (404, "Argument not found.")},
    "PUT /api/works/{work_id}/files/{asset_id}": {
        "path.work_id": (404, "The Work has no such file."), "path.asset_id": (404, "The Work has no such file.")},
    "DELETE /api/works/{work_id}/files/{asset_id}": {
        "path.work_id": (404, "The Work has no such file."), "path.asset_id": (200, None)},
    "PUT /api/works/{work_id}/main-file": {
        "path.work_id": (404, "The Work has no such file."), "body.asset_id": (404, "The Work has no such file.")},
    "GET /api/assets/{asset_id}/content": {"path.asset_id": (404, "File not found")},
    "GET /api/assets/{asset_id}/pages": {"path.asset_id": (404, "not_found")},
    "PUT /api/assets/{asset_id}/reading-place": {
        "path.asset_id": (404, "File not found"), "body.user_id": (409, "Another account read this page.")},
    "PUT /api/assets/{asset_id}/cover": {
        "path.asset_id": (404, "Recording not found"), "body.picture_id": (400, "The Library has no such picture.")},
    "PUT /api/assets/{asset_id}/recording": {"path.asset_id": (404, "Recording not found")},
    "PUT /api/assets/{asset_id}/marks/{mark_id}": {
        "path.asset_id": (404, "Recording not found"), "path.mark_id": (409, "MARK_CHANGED")},
    "DELETE /api/assets/{asset_id}/marks/{mark_id}": {
        "path.asset_id": (404, "Recording not found"), "path.mark_id": (200, None)},
    "GET /api/assets/{asset_id}/transcripts/{transcript_id}": {
        "path.asset_id": (404, "Transcript not found"), "path.transcript_id": (404, "Transcript not found")},
    "PUT /api/assets/{asset_id}/transcripts/{transcript_id}": {
        "path.asset_id": (404, "Recording not found"), "path.transcript_id": (409, "TRANSCRIPT_CHANGED")},
    "DELETE /api/assets/{asset_id}/transcripts/{transcript_id}": {
        "path.asset_id": (404, "Recording not found"), "path.transcript_id": (200, None)},
    "GET /api/assets/{asset_id}/picture": {"path.asset_id": (404, "Picture not found")},
    "GET /api/assets/{asset_id}/iiif-picture": {"path.asset_id": (404, "Picture not found")},
    "GET /api/assets/{asset_id}/iiif-picture/small": {"path.asset_id": (404, "Picture not found")},
    "GET /api/assets/{asset_id}/iiif-picture/{level}/{column}/{row}": {"path.asset_id": (404, "Picture not found")},
    "PUT /api/assets/{asset_id}/iiif-picture/file": {"path.asset_id": (404, "Picture not found")},
    "GET /api/works/{work_id}/iiif-search": {"path.work_id": (404, "The Library has no such source with a search of its library.")},
    "PUT /api/works/{work_id}/iiif-source": {"path.work_id": (404, "ENTITY_NOT_FOUND")},
    "GET /api/assets/{asset_id}/picture/small": {"path.asset_id": (404, "Picture not found")},
    "GET /api/assets/{asset_id}/picture/copy": {"path.asset_id": (404, "Picture not found")},
    "GET /api/assets/{asset_id}/picture/{level}/{column}/{row}": {"path.asset_id": (404, "Picture not found")},
    "PUT /api/works/{work_id}/tours/{tour_id}": {
        "path.work_id": (404, "The Library has no such source of pictures."), "path.tour_id": (409, "TOUR_CHANGED"),
        "body.steps[].asset_id": (400, "A step shows a page that the source does not have.")},
    "DELETE /api/works/{work_id}/tours/{tour_id}": {
        "path.work_id": (404, "The Library has no such source of pictures."), "path.tour_id": (200, None)},
    "PUT /api/assets/{asset_id}/regions/{region_id}": {
        "path.asset_id": (404, "Picture not found"), "path.region_id": (409, "REGION_CHANGED")},
    "DELETE /api/assets/{asset_id}/regions/{region_id}": {
        "path.asset_id": (404, "Picture not found"), "path.region_id": (200, None)},
    "PUT /api/assets/{asset_id}/regions/{region_id}/links/{kind}/{target_id}": {
        "path.asset_id": (404, "Place not found"), "path.region_id": (404, "Place not found"),
        "path.target_id": (404, "The Library has no such record.")},
    "DELETE /api/assets/{asset_id}/regions/{region_id}/links/{kind}/{target_id}": {
        "path.asset_id": (404, "Place not found"), "path.region_id": (404, "Place not found"),
        "path.target_id": (200, None)},
    "PUT /api/assets/{asset_id}/regions/{region_id}/same": {
        "path.asset_id": (404, "Place not found"), "path.region_id": (404, "Place not found"),
        "body.region_id": (404, "The Library has no such record.")},
    "GET /api/map-places": {"query.id": (200, None)},
    "PUT /api/assets/{asset_id}/transcription": {"path.asset_id": (404, "Picture not found")},
    "GET /api/works/{work_id}/transcriptions": {"path.work_id": (404, "Picture not found"), "query.pages": (200, None)},
    "PUT /api/works/{work_id}/pages": {"path.work_id": (404, "The Library has no such source of pictures."),
                                       "body.base[].asset_id": (400, _OTHER_PAGE), "body.pages[].asset_id": (400, _OTHER_PAGE)},
    "PUT /api/activity": {
        "body.user_id": (409, "Another account did this."),
        **{f"body.opened[].id({kind})": Writes(200, None, frozenset({"prks.recent_records", "prks.recent_activity"}))
           for kind in ("work", "project")}},
    "PUT /api/pins": {
        "body.user_id": (409, "Another account pinned this."),
        "body.changes[].before.id": Writes(200, None, frozenset({"prks.pin_lists"})),
        **{f"body.changes[].id({kind})": Writes(200, None, frozenset({"prks.pin_lists"}))
           for kind in ("work", "project", "person", "playlist", "saved_view", "folder")}},
    "GET /api/backups/download": {"query.token": (404, "Backup is not available.")},
    "GET /api/bibtex/{work_id}": {"path.work_id": (200, None)},
    "GET /api/citation-styles/{style_id}": {"path.style_id": (404, "Citation style not found.")},
    "GET /api/player-sites/{site_id}/frame": {"path.site_id": (404, "Player site not found.")},
    "GET /api/concepts/{concept_id}": {"path.concept_id": (404, "Concept not found.")},
    "GET /api/concepts/{concept_id}/sync-state": {"path.concept_id": (404, "Concept not found")},
    "GET /api/folders/{folder_id}": {"path.folder_id": (404, "Folder not found")},
    "GET /api/folders/{folder_id}/sync-state": {"path.folder_id": (404, "Folder not found")},
    "GET /api/folders/{owner_id}/tag-options": {"path.owner_id": (404, "Folder not found")},
    "GET /api/person-groups/{group_id}": {"path.group_id": (404, "Group not found")},
    "GET /api/person-groups/{group_id}/sync-state": {"path.group_id": (404, "Group not found")},
    "GET /api/persons/{person_id}": {"path.person_id": (404, "Person not found")},
    "GET /api/persons/{person_id}/note-mentions": {"path.person_id": (200, None)},
    "GET /api/persons/{person_id}/group-state": {"path.person_id": (404, "Person not found")},
    "GET /api/persons/{person_id}/profile-image": {"path.person_id": (404, "Person not found")},
    "GET /api/playlists/{playlist_id}": {"path.playlist_id": (404, "Playlist not found")},
    "GET /api/playlists/{playlist_id}/sync-state": {"path.playlist_id": (404, "Playlist not found")},
    "GET /api/notes/{note_id}": {"path.note_id": (404, "Note not found")},
    "GET /api/notes/{note_id}/note-mentions": {"path.note_id": (200, None)},
    "GET /api/positions/{position_id}": {"path.position_id": (404, "Position not found.")},
    "GET /api/positions/{position_id}/sync-state": {"path.position_id": (404, "Position not found")},
    "GET /api/processing-items": {"query.cursor": (200, None)},
    "GET /api/processing-items/{item_id}": {"path.item_id": (404, "ENTITY_NOT_FOUND")},
    "GET /api/processing-items/{item_id}/pdf": {"path.item_id": (404, "ENTITY_NOT_FOUND")},
    "GET /api/processing-items/{item_id}/sound": {"path.item_id": (404, "ENTITY_NOT_FOUND")},
    "GET /api/processing-items/{item_id}/thumbnail": {"path.item_id": (404, "ENTITY_NOT_FOUND")},
    "GET /api/remote-images": {"query.url": (404, "IMAGE_NOT_AVAILABLE")},
    "GET /api/saved-views/{view_id}": {"path.view_id": (404, "Saved View not found.")},
    "GET /api/folders": {"query.tag": (200, None)},
    "GET /api/highlights": {
        "query.folder_id": (200, None),
        "query.project_id": (200, None),
        "query.q": (200, None),
        "query.search": (200, None),
        "query.work_id": (200, None),
    },
    "GET /api/search/notes": {"query.q": (200, None)},
    "GET /api/notes": {"query.q": (200, None)},
    "GET /api/search": {
        "query.author": (200, None),
        "query.copy_place": (200, None),
        "query.publisher": (200, None),
        "query.q": (200, None),
        "query.tag": (200, None),
    },
    "GET /api/works/{owner_id}/tag-options": {"path.owner_id": (404, "Work not found")},
    "GET /api/works/{work_id}": {"path.work_id": (404, "Work not found")},
    "GET /api/annotations/{annotation_id}": {
        "path.annotation_id": (404, "Annotation not found"),
        "query.work_id": (200, None),
    },
    "GET /api/works/{work_id}/annotations": {"path.work_id": (200, None)},
    "GET /api/works/{work_id}/annotations-snapshot": {
        "path.work_id": (404, "Work not found"),
        "query.asset_id": (404, "Work not found"),
    },
    "GET /api/works/{work_id}/passages": {"path.work_id": (404, "not_found")},
    "GET /api/works/{work_id}/note-mentions": {"path.work_id": (200, None)},
    "GET /api/works/{work_id}/passage-ids": {"path.work_id": (404, "not_found")},
    "GET /api/works/{work_id}/annotations-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/folder-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/metadata-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/notes-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/page-labels": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/pdf-copy": {"path.work_id": (404, "Work not found, or it has no stored PDF")},
    "GET /api/works/{work_id}/pdf-details": {"path.work_id": (404, "Work not found, or it has no stored PDF")},
    "GET /api/works/{work_id}/pdf-original": {"path.work_id": (404, "Work not found, or it has no stored PDF")},
    "GET /api/works/{work_id}/pdf-materialization": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/people-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/playlist-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/related_folders": {"path.work_id": (200, None)},
    "GET /api/works/{work_id}/source-state": {"path.work_id": (404, "Work not found")},
    "GET /api/works/{work_id}/thumbnail": {"path.work_id": (404, "Work not found")},
    "HEAD /api/assets/{asset_id}/content": {"path.asset_id": (404, None)},
    "HEAD /api/processing-items/{item_id}/pdf": {"path.item_id": (404, None)},
    "HEAD /api/processing-items/{item_id}/sound": {"path.item_id": (404, None)},
    "PATCH /api/arguments/{argument_id}": {"path.argument_id": (404, "not_found")},
    "PATCH /api/concepts/{concept_id}": {"path.concept_id": (404, "not_found")},
    "PATCH /api/folders/{folder_id}": {
        "body.parent_id": (400, "Parent folder not found."),
        "path.folder_id": (400, "Folder not found."),
    },
    "PATCH /api/person-groups/{group_id}": {
        "body.parent_id": (400, "Parent group not found."),
        "path.group_id": (400, "Group not found."),
    },
    "PATCH /api/persons/{person_id}": {
        "body.group_ids": (400, "Unknown group id: PG-<id>"),
        "path.person_id": (404, "Person not found."),
    },
    "PATCH /api/playlists/{playlist_id}": {"path.playlist_id": (404, "Playlist not found.")},
    "PATCH /api/positions/{position_id}": {"path.position_id": (404, "not_found")},
    "PATCH /api/publishers/{publisher_id}": {"path.publisher_id": (404, "publisher not found")},
    "PATCH /api/processing-items/{item_id}": {
        "body.roles[].person_id": (409, "PERSON_NOT_FOUND"),
        "body.tags[].id": (409, "TAG_NOT_FOUND"),
        "body.tags[].tag_id": (409, "TAG_NOT_FOUND"),
        "body.target_folder_id": (409, "FOLDER_NOT_FOUND"),
        "path.item_id": (404, "ENTITY_NOT_FOUND"),
    },
    "PATCH /api/saved-views/{view_id}": {"path.view_id": (404, "Saved View not found.")},
    "PATCH /api/works/{work_id}": {"body.folder_id": (400, "Folder not found."), "path.work_id": (200, "updated")},
    "PATCH /api/works/{work_id}/roles": {
        "body.person_id": (404, "role link not found"),
        "path.work_id": (404, "role link not found"),
    },
    "POST /api/arguments": {
        "body.sources[].manifestation_id": (404, "argument_source_version_not_found"),
        "body.sources[].passage_id": (404, "argument_source_passage_not_found"),
        "body.sources[].work_id": (404, "work_not_found"),
        "body.targets[].id(argument)": (404, "argument_not_found"),
        "body.targets[].id(position)": (404, "position_not_found"),
    },
    "POST /api/citations": {"body.work_ids": (200, None)},
    "POST /api/works/alike": {"body.processing_item_id": (200, None)},
    "POST /api/works/facts": {"body.work_ids": (200, None)},
    "POST /api/folders": {"body.parent_id": (409, "Parent folder not found.")},
    "POST /api/folders/{folder_id}/works": {
        "body.work_id": (404, "Work not found"),
        "path.folder_id": (404, "Folder not found"),
    },
    "POST /api/folders/{owner_id}/tags": {
        "body.tag_id": (404, "tag not found"),
        "path.owner_id": (404, "folder not found"),
    },
    "POST /api/person-groups": {"body.parent_id": (400, "Parent group not found.")},
    "POST /api/persons/{person_id}/merge-preview": {"path.person_id": (404, "ENTITY_NOT_FOUND"),
                                                    "body.target_person_id": (404, "ENTITY_NOT_FOUND")},
    "POST /api/persons/{person_id}/merge": {"path.person_id": (404, "ENTITY_NOT_FOUND"),
                                            "body.target_person_id": (404, "ENTITY_NOT_FOUND")},
    "POST /api/person-groups/{group_id}/members": {
        "body.person_id": (400, "Person or group not found."),
        "path.group_id": (400, "Person or group not found."),
    },
    "POST /api/playlists/{playlist_id}/items": {
        "body.work_id": (400, "Playlist or work not found."),
        "path.playlist_id": (400, "Playlist or work not found."),
    },
    "POST /api/playlists/{playlist_id}/reorder": {
        "body.work_ids": (200, "reordered"),
        "path.playlist_id": (400, "Playlist not found."),
    },
    "POST /api/processing-items/import": {"body.item_ids": (200, None)},
    "POST /api/processing-items/{item_id}/import": {
        "body.person_ids": (409, "PERSON_NOT_FOUND"),
        "body.tag_ids": (409, "TAG_NOT_FOUND"),
        "body.target_folder_id": (409, "FOLDER_NOT_FOUND"),
        "body.work_id": (409, "WORK_NOT_FOUND"),
        "body.page_items[].id": (404, "ENTITY_NOT_FOUND"),
        "path.item_id": (404, "ENTITY_NOT_FOUND"),
    },
    "POST /api/publishers/{publisher_id}/aliases": {"path.publisher_id": (400, "publisher not found")},
    "POST /api/roles": {"body.person_id": (400, "Person not found."), "body.work_id": (400, "Work not found.")},
    "POST /api/tags/merge": {
        "body.source_tag_id": (400, "tag not found"),
        "body.target_tag_id": (400, "tag not found"),
    },
    "POST /api/tags/{tag_id}/aliases": {"path.tag_id": (400, "tag not found")},
    "POST /api/works": {
        "body.folder_id": (404, "FOLDER_NOT_FOUND"),
        "body.playlist_id": _FILED_WITHOUT_PLAYLIST,
        "body.roles[].person_id": (409, "PERSON_NOT_FOUND"),
    },
    "POST /api/works/import": {"body.folder_id": (400, "IMPORT_FOLDER")},
    "POST /api/works/bulk": {
        "body.folder_id": (404, "Folder not found."),
        "body.tag_ids": (404, "One or more selected tags no longer exist."),
        "body.work_ids": (404, "One or more selected files no longer exist."),
    },
    "POST /api/works/{owner_id}/tags": {
        "body.tag_id": (404, "tag not found"),
        "path.owner_id": (404, "work not found"),
    },
    "POST /api/works/{work_id}/annotations": {"path.work_id": (404, "work_not_found"),
                                              "body.asset_id": (409, "ANNOTATION_DOCUMENT_REPLACED")},
    "POST /api/works/{work_id}/annotations/adopt": {"path.work_id": (404, "work_not_found"),
                                                    "body.asset_id": (409, "ANNOTATION_DOCUMENT_REPLACED")},
    "POST /api/works/{work_id}/pdf": {"path.work_id": (404, "Work not found")},
    "POST /api/works/{work_id}/pdf/repair": {"path.work_id": (404, "Work has no managed PDF")},
    "POST /api/works/{work_id}/opened": {"path.work_id": (404, "Work not found")},
    "POST /api/works/{work_id}/merge-preview": {"path.work_id": (404, "ENTITY_NOT_FOUND"),
                                                "body.target_work_id": (404, "ENTITY_NOT_FOUND")},
    "POST /api/works/{work_id}/merge": {"path.work_id": (404, "ENTITY_NOT_FOUND"),
                                        "body.target_work_id": (404, "ENTITY_NOT_FOUND")},
    "PUT /api/arguments/{argument_id}/sources": {
        "body.sources[].manifestation_id": (404, "argument_source_version_not_found"),
        "body.sources[].passage_id": (404, "argument_source_passage_not_found"),
        "body.sources[].work_id": (404, "work_not_found"),
        "path.argument_id": (404, "not_found"),
    },
    "PUT /api/arguments/{argument_id}/targets": {
        "body.targets[].id(argument)": (404, "argument_not_found"),
        "body.targets[].id(position)": (404, "position_not_found"),
        "path.argument_id": (404, "not_found"),
    },
    "PATCH /api/members/{user_id}": {"path.user_id": (404, "not_found")},
    "POST /api/members/{user_id}/disable": {"path.user_id": (404, "not_found")},
    "POST /api/members/{user_id}/enable": {"path.user_id": (404, "not_found")},
    "POST /api/members/{user_id}/setup-code": {"path.user_id": (404, "not_found")},
    "PUT /api/concepts/{concept_id}/aliases": {"path.concept_id": (404, "not_found")},
    "PUT /api/works/{work_id}/page-labels": {"path.work_id": (404, "Work not found")},
    "PUT /api/concepts/{concept_id}/parents": {
        "body.parent_ids": (404, "parent_not_found"),
        "path.concept_id": (404, "not_found"),
    },
}


# The collection routes (GET, no path parameter), each read with these query strings.
LISTS: dict[str, tuple[str, ...]] = {
    "/healthz": ("",), "/readyz": ("",), "/api/diagnostics/performance": ("",), "/api/diagnostics/jobs": ("",),
    "/api/openapi.json": ("",), "/api/docs": ("",), "/api/deployment-settings": ("",),
    "/api/storage-status": ("",), "/api/storage-space": ("",), "/api/storage-use": ("",), "/api/settings": ("",), "/api/works": ("", "?projection=browse"),
    "/api/recent": ("",), "/api/recently-added": ("",), "/api/tags": ("", "?usage=1"), "/api/folders": ("",),
    "/api/playlists": ("",), "/api/persons": ("",), "/api/person-groups": ("",),
    "/api/publishers": ("", "?used=1"), "/api/concepts": ("",), "/api/argument-verdicts": ("",),
    "/api/arguments": ("", "?kind=argument"), "/api/positions": ("",), "/api/notes": ("", "?q=Xlib"), "/api/note-templates": ("",),
    "/api/research-graph": ("", "?people=1"), "/api/pins": ("",),
    "/api/saved-views": ("",), "/api/activity": ("",), "/api/search": ("?q=Xlib", "?q=Xlib&any=1"), "/api/citation-styles": ("",),
    "/api/player-sites": ("",), "/api/player-sites/test-frame": ("?player=https://media.example.org/embed/1",),
    "/api/dictionaries": ("",), "/api/dictionaries/word": ("?text=Xlib",),
    "/api/processing-items": ("", "?limit=500"), "/api/projects": ("",), "/api/projects/graph": ("",),
    "/api/highlights": ("", "?q=Xlib", "?search=!h%20Xlib"), "/api/search/notes": ("?q=Xlib", "?q=!n%20Xlib"), "/api/members": ("",), "/api/works/copy-places": ("",), "/api/map-places": ("",), "/api/backups": ("",),
}
# This test's servers run no job worker and no readiness probe: those routes answer so.
_UNSERVED = {"/api/diagnostics/jobs": 404, "/readyz": 503}
# Collection routes that need an identifier to answer at all; the sweep sends them B's.
NOT_LISTS = {"/api/remote-images": "query.url",
             "/api/backups/download": "query.token",
             "/api/projects/references": "query.id"}

# The other Library's world for the list check: one of each kind, linked as a user links them.
_WORLD: tuple[tuple[str, str, Any], ...] = (
    ("POST", "/api/works/@pdfwork/tags", {"tag_id": "@tag"}),
    ("POST", "/api/folders/@folder/tags", {"tag_id": "@tag"}),
    ("POST", "/api/roles", {**_ROLE, "work_id": "@pdfwork"}),
    ("PATCH", "/api/works/@pdfwork", {"publisher": "@publisher.name", "folder_id": "@folder"}),
    ("POST", "/api/playlists/@playlist/items", {"work_id": "@pdfwork"}),
    ("POST", "/api/person-groups/@group/members", {"person_id": "@person"}),
    ("POST", "/api/works/@pdfwork/opened", {}),
    ("PUT", "/api/concepts/@concept/parents", {"parent_ids": ["@concept2"]}),
    ("PUT", "/api/arguments/@argument/sources", {"sources": [_SOURCE | {"work_id": "@pdfwork",
                                                                         "manifestation_id": None}]}),
    ("PUT", "/api/arguments/@argument/targets", {"targets": [_POSITION_TARGET]}),
)
# The members' account state that no table with a library_id holds: a refused member command
# MUST NOT enable, disable, set a password, issue or delete a code, forget devices or end sessions.
_ACCOUNTS_SQL = (
    "SELECT 'accounts', count(*), md5(coalesce(string_agg(a.v, ',' ORDER BY a.v), '')) FROM ("
    " SELECT concat_ws('|', u.id, u.disabled_at IS NULL, u.password_hash,"
    "  (SELECT string_agg(encode(c.token_sha256, 'hex'), ',') FROM prks.account_setup_codes c"
    "   WHERE c.user_id = u.id),"
    "  (SELECT count(*) FROM prks.login_device_tokens d WHERE d.user_id = u.id),"
    "  (SELECT string_agg(s.id::text || ':' || (s.revoked_at IS NULL)::text, ',' ORDER BY s.id)"
    "   FROM prks.sessions s WHERE s.user_id = u.id AND s.library_id = %(library)s)) AS v"
    " FROM prks.users u JOIN prks.library_memberships m ON m.user_id = u.id AND m.library_id = %(library)s) a"
)
_FILM = b"\0\0\0\x20ftypisom" + b"\0" * 60
_SOUND = b"ID3\x04" + b"\0" * 60
_SHADES = count(1)
_WORLD_KINDS = ("iiif", "more", "film", "picture", "recording", "sound", "playersite", "video", "portrait", "view", "template", "style", "item", "backup", "work", "link", "passage", "note", "member")


# Kinds one POST makes: the route and the body for a name.
_MADE_BY_POST: dict[str, tuple[str, Callable[[str], dict[str, Any]]]] = {
    "portrait": ("/api/persons", lambda name: {
        "first_name": "Ada", "last_name": name, "image_url": f"https://portraits.invalid/{uuid.uuid4().hex}.jpg"}),
    "tag": ("/api/tags", lambda name: {"name": name}),
    "folder": ("/api/folders", lambda name: {"title": name}),
    "playlist": ("/api/playlists", lambda name: {"title": name}),
    "person": ("/api/persons", lambda name: {"first_name": "Ada", "last_name": name}),
    "group": ("/api/person-groups", lambda name: {"name": name}),
    "publisher": ("/api/publishers", lambda name: {"name": name}),
    "concept": ("/api/concepts", lambda name: {"name": name}),
    "position": ("/api/positions", lambda name: {"name": name}),
    "argument": ("/api/arguments", lambda name: {"name": name, "kind": "argument"}),
    "view": ("/api/saved-views", lambda name: {"name": name, "search": {
        "mode": "all", "q": name, "tag": "", "author": "", "publisher": "", "copy_kind": "", "copy_place": ""}}),
    "template": ("/api/note-templates", lambda name: {"name": name, "body": name}),
    "style": ("/api/citation-styles", lambda name: {"csl": _CSL.format(title=name)}),
    "project": ("/api/projects", lambda name: {"title": name}),
}


class CrossLibraryRouteTests(HttpAuthTestCase):
    raw_upload = ProcessingHttpTestCase.raw_upload

    def setUp(self) -> None:
        super().setUp()
        self.serve()
        self.sides = {A: Side(self.lib, self.port, self.session_cookie())}
        other = self.library("Other")
        self.user("Other", library=other)
        self.sides[B] = Side(other, self.serve_other(other), {})
        with self.on(B):
            self.sides[B].cookies = self.session_cookie("Other")
        self.cookies = self.sides[A].cookies
        # Portraits and remote images come from no network: every fetch answers this picture.
        picture = _picture()
        for target in ("backend.api.persons.fetch_and_prepare", "backend.api.remote_images.fetch_and_prepare"):
            patcher = mock.patch(target, lambda *_args, **_kwargs: picture)
            patcher.start()
            self.addCleanup(patcher.stop)
        # Nor does a library: this one answers from memory.
        iiif = library()
        iiif.__enter__()
        self.addCleanup(iiif.__exit__, None, None, None)
        self._library_tables = [row["t"] for row in self.run_sql(
            "SELECT table_schema || '.' || table_name AS t FROM information_schema.columns"
            " WHERE column_name = 'library_id' AND table_schema IN ('prks', 'derived')"
            " AND (table_schema, table_name) IN (SELECT table_schema, table_name FROM information_schema.tables"
            " WHERE table_type = 'BASE TABLE') ORDER BY 1")]

    def serve_other(self, library_id: str) -> int:
        """A second server, for ``library_id``, on the same database and storage root."""
        from backend.server import bind_storage, make_server

        app = bind_storage(self._storage, library_database=self.db)
        auth = WebAuth(self.db, self.settings(), self.instance_id, library_id, hasher=self.hasher)
        app.bind_host, app.trusted_hosts, app.auth, app.jobs = "127.0.0.1", frozenset(), auth, None
        app.trust_public_origin(auth.settings.public_origin)
        httpd = make_server(("127.0.0.1", 0), app)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return httpd.server_address[1]

    @contextmanager
    def on(self, side: str) -> Iterator[Side]:
        """Requests go to ``side``'s server, as its owner, at its epoch."""
        saved = (self.port, self.lib, getattr(self, "cookies", {}))
        one = self.sides[side]
        self.port, self.lib, self.cookies = one.port, one.library, one.cookies
        try:
            yield one
        finally:
            self.port, self.lib, self.cookies = saved

    def send(self, side: str, method: str, path: str, body: Any = None) -> Response:
        with self.on(side) as one:
            epoch = None if method in ("GET", "HEAD") else self.library_epoch(one.library)
            headers = [("PRKS-Request-Key", str(uuid.uuid4()))] if path == "/api/works/import" else []
            return self.call(method, path, body=body, cookies=one.cookies, epoch=epoch, headers=headers)

    def ok(self, side: str, method: str, path: str, body: Any = None) -> Any:
        res = self.send(side, method, path, body)
        self.assertLess(res.status, 300, (method, path, res.raw[:300]))
        return res.body

    # -- entities --------------------------------------------------------------------

    def make(self, side: str, kind: str) -> dict[str, Any]:
        """A new ``kind`` in ``side``'s Library, through its routes; its id and what else requests name."""
        name = f"Xlib {kind} {uuid.uuid4().hex[:12]}"
        made: dict[str, Any] = {"name": name}
        if kind in _MADE_BY_POST:
            path, body = _MADE_BY_POST[kind]
            made["id"] = self.ok(side, "POST", path, body(name))["id"]
        elif kind in ("work", "pdfwork", "paper"):
            self._make_work(side, kind, made)
        else:
            getattr(self, f"_make_{kind}")(side, made)
        self.sides[side].names.append(name)
        return made

    def _make_work(self, side: str, kind: str, made: dict[str, Any]) -> None:
        name = made["name"]
        body: dict[str, Any] = {"title": name}
        if kind == "work":
            made["id"] = self.ok(side, "POST", "/api/works", body)["id"]
        else:
            with self.on(side):
                made["id"] = self.create_pdf_work(name, name)["id"]
        notes = {"text_content": f"{name} research note", "private_notes": f"{name} private note"}
        self.ok(side, "PATCH", f"/api/works/{made['id']}", notes)
        detail = self.ok(side, "GET", f"/api/works/{made['id']}")
        made["file_path"] = detail["file_path"]
        made["asset"], made["version"] = detail.get("primary_asset_id"), detail["primary_manifestation_id"]
        if kind == "paper":
            made["source"] = self.ok(side, "GET", f"/api/works/{made['id']}/annotations-snapshot")["source_sha256"]
        if kind == "pdfwork":
            made["annotation"] = f"ann-{uuid.uuid4().hex[:8]}"
            annotation = {**_HIGHLIGHT, "id": made["annotation"], "contents": f"{name} comment",
                          "custom": {"prksComment": f"{name} comment"}}
            self.ok(side, "POST", f"/api/works/{made['id']}/annotations", {
                "annotations_json": json.dumps([annotation]), "canonical_annotation_set_revision": 0,
                "asset_id": made["asset"]})
            made["document"] = self.ok(side, "GET", f"/api/works/{made['id']}/page-labels")["document_version"]

    def _make_account(self, side: str, made: dict[str, Any]) -> None:
        """The signed-in account of the side."""
        made["id"] = self.ok(side, "GET", "/api/session")["user"]["id"]

    def _make_member(self, side: str, made: dict[str, Any]) -> None:
        """An account with no password yet, in this Library only."""
        made["name"] = made["name"].replace(" ", "-")
        made["id"] = self.ok(side, "POST", "/api/members", {"login": made["name"], "role": "editor"})["member"]["user_id"]

    def _make_question(self, side: str, made: dict[str, Any]) -> None:
        """A question with a sibling, in a new Research Project."""
        made["project"] = self.make(side, "project")["id"]
        path = f"/api/projects/{made['project']}/questions"
        made["id"] = self.ok(side, "POST", path, {"statement": made["name"]})["id"]
        made["sibling"] = self.ok(side, "POST", path, {"statement": f"{made['name']} sibling"})["id"]

    def _make_link(self, side: str, made: dict[str, Any]) -> None:
        """A Person linked to a new Research Project, with a note."""
        made["project"] = self.make(side, "project")["id"]
        made["person"] = self.make(side, "person")["id"]
        links = self.ok(side, "POST", f"/api/projects/{made['project']}/links", {
            "target": {"type": "person", "id": made["person"]}, "note": f"{made['name']} note"})["links"]
        made["id"] = links[0]["id"]

    def _make_note(self, side: str, made: dict[str, Any]) -> None:
        made["id"] = generate("N")
        self.ok(side, "POST", "/api/sync/operations", {
            "op_id": str(uuid.uuid4()), "device_id": str(uuid.uuid4()), "operation": "CREATE_NOTE",
            "entity_type": "note", "entity_id": made["id"], "base_revision": None, "depends_on": [],
            "occurred_at": "2026-12-28T00:00:00Z", "created_at": "2026-12-28T00:00:00Z",
            "payload": {"title": made["name"], "text": f"{made['name']} text"}})

    def _make_passage(self, side: str, made: dict[str, Any]) -> None:
        """A Passage on the file of a new Work, titled with the name."""
        work = self.make(side, "pdfwork")
        made["work"], made["asset"], made["document"] = work["id"], work["asset"], work["document"]
        made["id"] = self.ok(side, "POST", "/api/passages", {
            **_PASSAGE, "asset_id": work["asset"], "base_document_version": work["document"], "quote": f"{made['name']} quote", "title": made["name"]})["id"]

    def _make_video(self, side: str, made: dict[str, Any]) -> None:
        made["thumb"] = f"https://thumbs.invalid/{uuid.uuid4().hex}.jpg"
        made["id"] = self.ok(side, "POST", "/api/works", {
            "title": made["name"], "source_kind": "video", "source_url": _VIDEO, "provider": "youtube",
            "provider_id": "dQw4w9WgXcQ", "thumb_url": made["thumb"]})["id"]

    def _make_playersite(self, side: str, made: dict[str, Any]) -> None:
        host = made["name"] = f"xlib{uuid.uuid4().hex[:12]}.invalid"
        learned = player_sites.Learned(host, "/w/{id}", f"https://{host}/e/{{id}}", f"https://{host}/e/1")
        with mock.patch.object(player_sites, "learn", return_value=learned):
            sites = self.ok(side, "POST", "/api/player-sites", {"url": f"https://{host}/w/1", "player_host": host})
        made["id"] = next(site["id"] for site in sites["added"] if site["host"] == host)

    def _make_item(self, side: str, made: dict[str, Any]) -> None:
        with self.on(side):
            uploaded = self.raw_upload(pdf_bytes(made["name"]), filename="upload.pdf")
        self.assertEqual(uploaded.status, 201, uploaded.raw[:300])
        made["id"] = uploaded.body["item"]["id"]

    def _make_sound(self, side: str, made: dict[str, Any]) -> None:
        with self.on(side):
            made["id"] = self.upload_pdf(_SOUND + made["name"].encode(), "talk.mp3", "audio/mpeg")["id"]

    def _make_picture(self, side: str, made: dict[str, Any]) -> None:
        """The page of a new Work with a region and a text, and two pictures that wait."""
        ids = []
        exif = Image.Exif()
        exif.get_ifd(0x8825).update({1: "N", 2: (45.0, 19.0, 37.0), 3: "E", 4: (14.0, 26.0, 32.0)})
        for _ in range(3):
            out = io.BytesIO()
            Image.new("RGB", (40, 30), (next(_SHADES), 0, 0)).save(out, format="PNG", exif=exif.tobytes())
            with self.on(side):
                ids.append(self.upload_pdf(out.getvalue(), f"{made['name']}.png", "image/png")["id"])
        made["work"] = self.ok(side, "POST", f"/api/processing-items/{ids[0]}/import", {})["work_id"]
        made["id"] = self.ok(side, "GET", f"/api/works/{made['work']}")["primary_asset_id"]
        made["item"], made["further"] = ids[1:]
        made["region"] = generate("RG")
        self.ok(side, "PUT", f"/api/assets/{made['id']}/regions/{made['region']}",
                {"shape": "rect", "points": [0, 0, 0.5, 0.5], "color": "#ffcd45", "comment": made["name"], "revision": None})
        made["tour"] = generate("PT")
        self.ok(side, "PUT", f"/api/works/{made['work']}/tours/{made['tour']}", {
            "title": made["name"], "revision": None,
            "steps": [{"asset_id": made["id"], "box": [0, 0, 1, 1], "title": made["name"], "note": ""}]})
        made["person"] = self.make(side, "person")["id"]
        for key, at in (("place", 0.6), ("twin", 0.8)):
            made[key] = generate("RG")
            self.ok(side, "PUT", f"/api/assets/{made['id']}/regions/{made[key]}",
                    {"shape": "point", "points": [at, at], "color": "#ffcd45", "name": made["name"], "comment": "", "revision": None})
        self.ok(side, "PUT", f"/api/assets/{made['id']}/regions/{made['twin']}/links/person/{made['person']}", {})
        self.ok(side, "PUT", f"/api/assets/{made['id']}/transcription", {"text": made["name"], "revision": 0})

    def _make_more(self, side: str, made: dict[str, Any]) -> None:
        """The only file of a Work, beside its entry."""
        made["work"] = self.ok(side, "POST", "/api/works", {"title": made["name"]})["id"]
        with self.on(side) as one:
            self.call("POST", "/api/processing-items", body=_SOUND + made["name"].encode(), content_type="audio/mpeg",
                      cookies=one.cookies, epoch=self.library_epoch(one.library), headers=[
                          ("Idempotency-Key", uuid.uuid4().hex), ("PRKS-Filename", "talk.mp3"), ("PRKS-Work-Id", made["work"])])
        shown = self.ok(side, "GET", f"/api/works/{made['work']}")["more_files"]
        made["id"], made["made"], made["changed"] = shown["files"][0]["asset_id"], shown["files"][0]["made"], shown["changed"]

    def _make_film(self, side: str, made: dict[str, Any]) -> None:
        """The video file of a new Work, and a saved picture."""
        made["picture"] = uuid.uuid4().hex
        with self.on(side) as one:
            work = self.create_pdf_work(made["name"], "", "film.mp4", data=_FILM + made["name"].encode(), content_type="video/mp4")["id"]
            self.call("PUT", f"/api/note-images/{made['picture']}", body=portrait_png(), content_type="image/png",
                      cookies=one.cookies, epoch=self.library_epoch(one.library))
        made["id"] = self.ok(side, "GET", f"/api/works/{work}")["primary_asset_id"]

    def _make_iiif(self, side: str, made: dict[str, Any]) -> None:
        """The first page of a Work whose pages stay at a library."""
        made["work"] = self.ok(side, "POST", "/api/works", {"title": made["name"]})["id"]
        self.ok(side, "PUT", f"/api/works/{made['work']}/iiif-source", {"url": IIIF_MANIFEST})
        made["id"] = self.ok(side, "GET", f"/api/works/{made['work']}")["primary_asset_id"]

    def _make_recording(self, side: str, made: dict[str, Any]) -> None:
        """The mark of a new Work's sound file, which also has a transcript."""
        with self.on(side):
            work = self.create_pdf_work(made["name"], "", "talk.mp3", data=_SOUND + made["name"].encode(),
                                        content_type="audio/mpeg")["id"]
        made["asset"] = self.ok(side, "GET", f"/api/works/{work}")["primary_asset_id"]
        made["id"] = generate("MK")
        self.ok(side, "PUT", f"/api/assets/{made['asset']}/marks/{made['id']}",
                {"at_ms": 5, "name": made["name"], "revision": None})
        made["transcript"] = generate("TR")
        self.ok(side, "PUT", f"/api/assets/{made['asset']}/transcripts/{made['transcript']}",
                {"name": "talk.srt", "cues": [{"at_ms": 5, "text": made["name"]}], "revision": None})

    def _make_cursor(self, side: str, made: dict[str, Any]) -> None:
        self.make(side, "item")
        self.make(side, "item")
        made["id"] = self.ok(side, "GET", "/api/processing-items?limit=1")["next_cursor"]
        following = self.ok(side, "GET", f"/api/processing-items?limit=1&cursor={quote(made['id'], safe='')}")
        made["next"] = following["items"][0]["id"]

    def _make_backup(self, side: str, made: dict[str, Any]) -> None:
        run = uuid.uuid4()
        data = made["name"].encode()
        with open(os.path.join(backup_jobs.archive_dir(self._storage.root), f"{run}{BACKUP_EXTENSION}"),
                  "wb") as handle:
            handle.write(data)
        self.run_sql("INSERT INTO prks.backup_runs (id, library_id, state, finished_at, archive_bytes,"
                     " archive_sha256) VALUES (%s, %s, 'published', now(), %s, %s)",
                     (run, self.sides[side].library, len(data), hashlib.sha256(data).hexdigest()))
        made["id"] = run.hex

    # -- the sweep -------------------------------------------------------------------

    @staticmethod
    def exempt(name: str) -> dict[str, str]:
        return {**NOT_LIBRARY_INPUTS["*"], **NOT_LIBRARY_INPUTS.get(name, {})}

    def fingerprint(self) -> dict[tuple[str, str], tuple[int, str]]:
        """Each Library-scoped table's rows, and its members' accounts, per Library.

        Sessions record each request, so only which of them are revoked counts.
        """
        out = {}
        for side in (A, B):
            library = self.sides[side].library
            parts = [f"SELECT '{table}' AS t, count(*) AS n, md5(coalesce(string_agg(x::text, ',' ORDER BY x::text),"
                     f" '')) AS h FROM {table} x WHERE x.library_id = %(library)s"
                     for table in self._library_tables if table != "prks.sessions"]
            parts.append("SELECT 'prks.libraries', count(*), md5(string_agg(x::text, ',')) FROM prks.libraries x"
                         " WHERE x.id = %(library)s")
            parts.append(_ACCOUNTS_SQL)
            for row in self.run_sql(" UNION ALL ".join(parts), {"library": library}):
                out[(library, row["t"])] = (row["n"], row["h"])
        return out

    def changed(self, before: dict[tuple[str, str], tuple[int, str]]) -> set[tuple[str, str]]:
        """``(side, table)`` of each table whose rows of that Library differ from ``before``."""
        after = self.fingerprint()
        names = {one.library: side for side, one in self.sides.items()}
        return {(names[library], table) for (library, table) in set(before) | set(after)
                if before.get((library, table)) != after.get((library, table))}

    def request(self, found: Route, case: Case, built: Built, theirs: Optional[Union[Built, _Unknown]] = None,
                wheres: tuple[tuple[Any, ...], ...] = ()) -> tuple[str, Any]:
        """``case`` filled from ``built``; the ``wheres`` locations from ``theirs``."""

        def fill(where: tuple[Any, ...]) -> Any:
            one = theirs if theirs is not None and where in wheres else built
            template = {"path": case.path, "query": case.query, "body": case.body}
            return one.render(_get(template, where))

        path = found.pattern
        for name in case.path:
            path = path.replace("{" + name + "}", str(fill(("path", name))))
        if case.query:
            path += "?" + "&".join(f"{name}={quote(str(fill(('query', name))), safe='')}" for name in case.query)

        def body(node: Any, where: tuple[Any, ...]) -> Any:
            if isinstance(node, dict):
                return {k: body(v, (*where, k)) for k, v in node.items()}
            if isinstance(node, list):
                return [body(v, (*where, i)) for i, v in enumerate(node)]
            return fill(where) if isinstance(node, str) else node

        return path, body(case.body, ("body",))

    def prepared(self, case: Case) -> tuple[Built, Built]:
        mine, theirs = Built(self, A), Built(self, B)
        for side, built in ((A, mine), (B, theirs)):
            if case.setup is not None:
                case.setup(self, side, built)
        return mine, theirs

    def assert_private(self, res: Response) -> None:
        """No answer to A holds a name or text made in B."""
        for secret in self.sides[B].names:
            self.assertNotIn(secret, res.text)

    def assert_control(self, res: Response, case: Case, mine: Built) -> None:
        self.assertIn(res.status, case.ok, res.raw[:300])
        if case.shows is not None:
            self.assertIn(str(mine.value(case.shows)), res.text)

    def test_another_librarys_id_gets_the_routes_answer_and_changes_neither_library(self) -> None:
        for name, cases in sorted(CASES.items()):
            found = ROUTE_BY_KEY[name]
            declared = route_inputs(found)
            crossed_once: set[str] = set()
            for case in cases:
                for input_name, wheres in sorted(case.bound().items()):
                    if (input_name.partition("(")[0] not in declared or input_name in self.exempt(name)
                            or input_name in crossed_once):
                        continue
                    crossed_once.add(input_name)
                    with self.subTest(route=name, input=input_name):
                        mine, theirs = self.prepared(case)
                        control = self.request(found, case, mine)
                        crossed = self.request(found, case, mine, theirs, tuple(wheres))
                        self.assertNotEqual(control, crossed)
                        expected = EXPECTED[name][input_name]
                        before = self.fingerprint()
                        res = self.send(A, found.method, *crossed)
                        allowed = {(A, table) for table in expected.tables} if isinstance(expected, Writes) else set()
                        self.assertLessEqual(self.changed(before), allowed, "the request changed a Library")
                        got = answer(res)
                        self.assertEqual(got, (expected.status, expected.said) if isinstance(expected, Writes)
                                         else expected, res.raw[:300])
                        self.assert_private(res)
                        if case.shows is not None:
                            self.assertNotIn(str(theirs.value(case.shows)), res.text)
                        # The same answer as for an id no Library holds.
                        nowhere = self.request(found, case, mine, _Unknown(theirs), tuple(wheres))
                        self.assertEqual(whole(self.send(A, found.method, *nowhere)), whole(res))
                        self.assert_control(self.send(A, found.method, *control), case, mine)

    def keyed(self, side: str, method: str, path: str, key: str, body: Any = None) -> Response:
        with self.on(side) as one:
            return self.call(method, path, body=body, cookies=one.cookies, epoch=self.library_epoch(one.library),
                             headers=[("PRKS-Request-Key", key)])

    def test_one_request_key_keeps_each_librarys_own_outcome(self) -> None:
        csl = {"csl": _CSL.format(title=f"Xlib keyed {uuid.uuid4().hex[:12]}")}
        key = str(uuid.uuid4())
        ours = self.keyed(A, "POST", "/api/citation-styles", key, csl)
        theirs = self.keyed(B, "POST", "/api/citation-styles", key, csl)
        self.assertEqual((ours.status, theirs.status), (201, 201), (ours.raw[:300], theirs.raw[:300]))
        self.assertNotEqual(theirs.body["id"], ours.body["id"])
        self.assertEqual(self.ok(B, "POST", f"/api/request-outcomes/{key}/close")["response"], theirs.body)
        self.assertEqual(self.ok(A, "POST", f"/api/request-outcomes/{key}/close")["response"], ours.body)

        kept = str(uuid.uuid4())
        made = self.keyed(A, "POST", "/api/citation-styles", kept, {"csl": _CSL.format(title="Xlib kept")})
        self.assertEqual(made.status, 201, made.raw[:300])
        self.assertEqual(self.ok(B, "POST", f"/api/request-outcomes/{kept}/close"),
                         {"request_key": kept, "outcome": "closed"})
        self.assertEqual(self.ok(A, "POST", f"/api/request-outcomes/{kept}/close")["response"], made.body)
        for side, ids in ((A, {ours.body["id"], made.body["id"]}), (B, {theirs.body["id"]})):
            listed = {style["id"] for style in self.ok(side, "GET", "/api/citation-styles")["styles"]}
            self.assertEqual(listed, ids)

    def test_a_first_pdf_reaches_no_work_of_another_library(self) -> None:
        ours, theirs = self.make(A, "work")["id"], self.make(B, "work")["id"]
        before = self.fingerprint()
        crossed = self.send(A, "POST", f"/api/works/{theirs}/pdf?first=true", pdf_bytes("Xlib first"))
        self.assertEqual(answer(crossed), (404, "Work not found"), crossed.raw[:300])
        self.assertEqual(self.changed(before), set())
        nowhere = self.send(A, "POST", f"/api/works/{unknown(theirs)}/pdf?first=true", pdf_bytes("Xlib first"))
        self.assertEqual(whole(nowhere), whole(crossed))
        self.ok(A, "POST", f"/api/works/{ours}/pdf?first=true", pdf_bytes("Xlib first"))

    def test_browse_publishers_belong_to_the_acting_library(self) -> None:
        worlds = {side: Built(self, side) for side in (A, B)}
        for side, built in worlds.items():
            self.ok(side, "PATCH", built.render_path("/api/works/@work"),
                    {"publisher": built.value("@publisher.name")})
        for side, other in ((A, B), (B, A)):
            with self.subTest(browse_owner=side):
                rows = self.ok(side, "GET", "/api/works?projection=browse")
                publishers = {row["id"]: row["publisher"] for row in rows}
                self.assertEqual(publishers[worlds[side].value("@work")],
                                 worlds[side].value("@publisher.name"))
                self.assertNotIn(worlds[other].value("@work"), publishers)
                self.assertNotIn(worlds[other].value("@publisher.name"), publishers.values())

    def test_lists_omit_the_other_librarys_rows(self) -> None:
        worlds = {}
        places = {A: "Shelf of A", B: "Shelf of B"}
        for side in (A, B):
            built = Built(self, side)
            for method, path, body in _WORLD:
                self.ok(side, method, built.render_path(path), built.render(body))
            self.ok(side, "PATCH", built.render_path("/api/works/@pdfwork"),
                    {"copy_kind": "paper", "copy_place": places[side]})
            for kind in _WORLD_KINDS:
                built.entity(kind)
            worlds[side] = built
        theirs = [str(value) for entity in worlds[B].entities.values() for value in entity.values() if value]
        theirs.append(places[B])
        for path, queries in sorted(LISTS.items()):
            for query in queries:
                with self.subTest(path=path + query):
                    res = self.send(A, "GET", path + query)
                    if path in _UNSERVED:
                        self.assertEqual(res.status, _UNSERVED[path], res.raw[:300])
                    else:
                        self.assertLess(res.status, 300, res.raw[:300])
                    self.assert_private(res)
                    for value in theirs:
                        self.assertNotIn(value, res.text)
        # A's own rows are listed: the reads are real.
        res = self.send(A, "GET", "/api/search?q=Xlib")
        self.assertIn(worlds[A].value("@pdfwork"), res.text)
        self.assertIn(worlds[A].value("@link.project"), self.send(A, "GET", "/api/projects").text)
        self.assertEqual(json.loads(self.send(A, "GET", "/api/works/copy-places").raw), {"places": [places[A]]})


class RegistryTests(unittest.TestCase):
    """Every identifier input of every route has a case, derived from the route table."""

    def test_every_identifier_input_has_a_case(self) -> None:
        for found in ROUTES:
            name = key(found)
            exempt = {**NOT_LIBRARY_INPUTS["*"], **NOT_LIBRARY_INPUTS.get(name, {})}
            declared: set[str] = set()
            for one in route_inputs(found) - set(exempt):
                declared |= {f"{one}({kind})" for kind in _TYPED[one]} if one in _TYPED else {one}
            bound = {label for case in CASES.get(name, ()) for label in case.bound()}
            with self.subTest(route=name):
                self.assertEqual(declared - bound, set(), "add a cross-Library case for each identifier input")
                self.assertEqual(set(EXPECTED.get(name, {})), declared,
                                 "each identifier input needs exactly one expected cross-Library answer")
                self.assertEqual(set(NOT_LIBRARY_INPUTS.get(name, {})) - route_inputs(found), set(),
                                 "an exemption names an input the route no longer has")
        self.assertEqual(set(CASES) - set(ROUTE_BY_KEY), set(), "a case names a route that no longer exists")
        self.assertEqual(set(NOT_LIBRARY_INPUTS) - set(ROUTE_BY_KEY) - {"*"}, set())

    def test_every_collection_route_is_read(self) -> None:
        collections = {one.pattern for one in ROUTES if one.method == "GET"
                       and all(segment.literal is not None for segment in compile_pattern(one.pattern))}
        self.assertEqual(collections - set(LISTS) - set(NOT_LISTS), set(), "add each new collection route to LISTS")
        self.assertEqual((set(LISTS) | set(NOT_LISTS)) - collections, set())
        for path, input_name in NOT_LISTS.items():
            self.assertIn(input_name, set(EXPECTED[f"GET {path}"]))
