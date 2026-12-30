"""One ledger case per registered sync operation, for ``tests/pg/test_sync_ledger.py``.

A case builds envelopes against fresh entities: one that applies a change
and, where the family has them, one that applies with no change and one
that ends in a terminal domain refusal. It declares the tables an applied
change MAY write besides the ledger, and the revision scope types that
change advances.
"""

from __future__ import annotations

import itertools
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable, Optional

import pymupdf

from backend.domain.entity_ids import generate
from backend.domain.page_labels import commands as page_labels
from backend.domain.works import commands, lifecycle
from backend.sync import envelope as rules
from tests import works_fixtures

if TYPE_CHECKING:
    from tests.pg.test_sync_ledger import LedgerTestCase

Envelope = dict[str, Any]
Builder = Callable[["World"], Envelope]

_VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
_OTHER_VIDEO = "https://www.youtube.com/watch?v=9bZkp7q19f0"
_PDF = b"%PDF-1.4\n"
_HIGHLIGHT: dict[str, Any] = {
    "type": 9, "pageIndex": 3, "contents": "A comment", "color": "#FFCD45", "strokeColor": "#FFCD45",
    "opacity": 0.5, "blendMode": "Multiply",
    "segmentRects": [{"origin": {"x": 72, "y": 700.25}, "size": {"width": 160, "height": 14}}],
    "rect": {"origin": {"x": 72, "y": 700.25}, "size": {"width": 160, "height": 14}},
    "custom": {"prksComment": "A comment"},
}
_names = itertools.count(1)


def unique(prefix: str) -> str:
    return f"{prefix} {next(_names)}"


class World:
    """Entities for one envelope, made through the protocol where it can."""

    def __init__(self, t: LedgerTestCase) -> None:
        self.t = t

    def op(self, operation: str, entity_id: str, payload: dict[str, Any],
           base: Optional[int] = None, **changes: Any) -> Envelope:
        return self.t.envelope(operation, entity_id, payload, base,
                               entity_type=rules._ENTITY_TYPES[operation], **changes)

    def acked(self, data: Envelope) -> dict[str, Any]:
        status, result = self.t.send(data)
        self.t.assertEqual((status, result.get("code")), (200, "ACKNOWLEDGED"), (data, result))
        return result

    # -- Works -----------------------------------------------------------------

    def work(self, title: str = "Work", **fields: Any) -> str:
        return works_fixtures.add_work(self.t.db, self.t.ctx, self.t.storage, unique(title), **fields)

    def video_work(self) -> str:
        return self.work(source_kind="video", source_url=_VIDEO, provider="youtube",
                         provider_id="dQw4w9WgXcQ")

    def pdf_work(self) -> str:
        name = uuid.uuid4().hex + ".pdf"
        return self.work("Paper", file_path=self.t.store_pdf(name, _PDF + name.encode()))

    def merged_work(self) -> str:
        """A Work merged away into another."""
        source, target = self.work("Merged"), self.work("Target")

        def merge_away(scope: Any) -> None:
            commands.delete_work(scope, source)
            lifecycle.mark_merged(scope, source, target)

        self.t.run_command(merge_away)
        return source

    def create_work_op(self, work_id: Optional[str] = None, **changes: Any) -> Envelope:
        payload: dict[str, Any] = {
            "title": unique("Talk"), "status": "", "doc_type": "", "abstract": "", "author_text": "",
            "year": "", "published_date": "", "urldate": "", "private_notes": "", "thumb_url": "",
            "source": {"kind": "video", "url": _VIDEO}, "folder_id": "", "playlist_id": "", "roles": [],
        }
        payload.update(changes)
        return self.op("CREATE_WORK", work_id or generate("W"), payload)

    def field_op(self, work_id: str, field: str, value: str, base: int, **changes: Any) -> Envelope:
        return self.op("SET_WORK_METADATA_FIELD", work_id, {"field": field, "value": value}, base, **changes)

    def annotation(self, annotation_id: str, **changes: Any) -> dict[str, Any]:
        return {**_HIGHLIGHT, "id": annotation_id, **changes}

    def annotation_op(self, operation: str, work_id: str, annotation_id: str, base: Optional[int],
                      **changes: Any) -> Envelope:
        payload: dict[str, Any] = {"annotation_id": annotation_id}
        if operation != "DELETE_PDF_ANNOTATION":
            payload["annotation"] = self.annotation(annotation_id, **changes)
        return self.op(operation, work_id, payload, base)

    def annotated_work(self) -> tuple[str, str]:
        work_id, annotation_id = self.pdf_work(), "ann-" + uuid.uuid4().hex[:8]
        self.acked(self.annotation_op("CREATE_PDF_ANNOTATION", work_id, annotation_id, None))
        return work_id, annotation_id

    # -- Passages ----------------------------------------------------------------

    def book(self) -> tuple[str, str, str]:
        """``(work_id, asset_id, document_version)`` of a readable five-page PDF."""
        doc = pymupdf.open()
        for number in range(5):
            doc.new_page().insert_text((40, 60), f"{uuid.uuid4().hex} {number}")
        data = doc.tobytes()
        doc.close()
        work_id = works_fixtures.add_work_with_pdf(self.t.db, self.t.ctx, self.t.storage, uuid.uuid4().hex + ".pdf",
                                                   lambda sink: sink.write(data), title=unique("Book"))
        seen = page_labels.read(self.t.db, self.t.ctx, works_fixtures.objects(self.t.storage), work_id)
        return work_id, seen["asset_id"], seen["document_version"]

    def passage_op(self, asset_id: str, document: str, passage_id: Optional[str] = None,
                   **changes: Any) -> Envelope:
        return self.op("CREATE_PASSAGE", passage_id or generate("PS"), {
            "asset_id": asset_id, "base_document_version": document, "page_index_start": 1, "page_index_end": 1,
            "quote": "A quote", "prefix": "", "suffix": "", "title": "",
            "geometry": [{"page_index": 1, "rects": [[40, 45, 120, 65]]}], "capture_method": "pdf_text",
            "capture_detail": {}, "annotation_id": None, "corrects_passage_id": None, **changes})

    def passage(self) -> str:
        _work_id, asset_id, document = self.book()
        data = self.passage_op(asset_id, document)
        self.acked(data)
        return data["entity_id"]

    # -- Research Projects -------------------------------------------------------

    def project(self) -> str:
        project_id = generate("RP")
        self.acked(self.op("CREATE_PROJECT", project_id, project_payload()))
        return project_id

    def question(self, project_id: Optional[str] = None, parent_id: Optional[str] = None) -> tuple[str, str]:
        project_id, question_id = project_id or self.project(), generate("RQ")
        self.acked(self.op("CREATE_PROJECT_QUESTION", question_id, question_payload(project_id, parent_id)))
        return project_id, question_id

    def link(self) -> tuple[str, str]:
        project_id, link_id = self.project(), generate("RL")
        self.acked(self.op("CREATE_PROJECT_LINK", link_id, link_payload(project_id, self.work())))
        return project_id, link_id

    # -- Organization ------------------------------------------------------------

    def tag(self) -> str:
        tag_id = generate("T")
        self.acked(self.op("CREATE_TAG", tag_id, {"name": unique("Tag"), "color": "#6d6cf7"}))
        return tag_id

    def folder(self, title: Optional[str] = None, parent_id: str = "") -> str:
        folder_id = generate("F")
        self.acked(self.op("CREATE_FOLDER", folder_id, {"title": title or unique("Folder"),
                                                        "parent_id": parent_id, "description": "",
                                                        "private_notes": ""}))
        return folder_id

    def playlist(self) -> str:
        playlist_id = generate("PL")
        self.acked(self.op("CREATE_PLAYLIST", playlist_id, {"title": unique("Playlist"), "description": "",
                                                            "original_url": ""}))
        return playlist_id

    def listed(self, playlist_id: str, count: int) -> list[str]:
        works = [self.work() for _ in range(count)]
        for work_id in works:
            self.acked(self.op("SET_WORK_PLAYLIST", work_id, {"playlist_id": playlist_id}, 0))
        return works

    def tagged(self, link: str, owner: str) -> str:
        tag_id = self.tag()
        self.acked(self.op(link, owner, {"tag_id": tag_id}, 0))
        return tag_id

    # -- People ------------------------------------------------------------------

    def person(self) -> str:
        person_id = generate("P")
        self.acked(self.op("CREATE_PERSON", person_id, person_payload()))
        return person_id

    def group(self, name: Optional[str] = None) -> str:
        group_id = generate("PG")
        self.acked(self.op("CREATE_PERSON_GROUP", group_id, {"name": name or unique("Group"),
                                                              "parent_id": "", "description": ""}))
        return group_id

    def role_op(self, operation: str, work_id: str, person_id: str, base: int,
                credit: Optional[str] = "") -> Envelope:
        payload: dict[str, Any] = {"person_id": person_id, "role_type": "Author"}
        if credit is not None:
            payload["credit_name"] = credit
        return self.op(operation, work_id, payload, base)

    def credited(self) -> tuple[str, str]:
        work_id, person_id = self.work(), self.person()
        self.acked(self.role_op("ADD_WORK_PERSON_ROLE", work_id, person_id, 0))
        return work_id, person_id

    def member(self) -> tuple[str, str]:
        group_id, person_id = self.group(), self.person()
        self.acked(self.op("ADD_PERSON_GROUP_MEMBER", group_id, {"person_id": person_id}, 0))
        return group_id, person_id

    # -- Research ----------------------------------------------------------------

    def concept(self, name: Optional[str] = None) -> str:
        concept_id = generate("C")
        self.acked(self.op("CREATE_CONCEPT", concept_id, {"name": name or unique("Concept"),
                                                          "description": ""}))
        return concept_id

    def position(self, name: Optional[str] = None) -> str:
        position_id = generate("P")
        self.acked(self.op("CREATE_POSITION", position_id, {"name": name or unique("Position"),
                                                            "description": ""}))
        return position_id

    def note(self) -> str:
        note_id = generate("N")
        self.acked(self.op("CREATE_NOTE", note_id, _note_payload()))
        return note_id

    def argument_op(self, argument_id: Optional[str] = None, *, sources: Optional[list[Any]] = None,
                    targets: Optional[list[Any]] = None, name: Optional[str] = None) -> Envelope:
        return self.op("CREATE_ARGUMENT", argument_id or generate("A"), {
            "name": name or unique("Argument"), "kind": "argument", "main_text": "",
            "sources": sources or [], "targets": targets or []})

    def argument(self) -> str:
        data = self.argument_op()
        self.acked(data)
        return data["entity_id"]


def person_payload(**changes: Any) -> dict[str, Any]:
    payload = {"first_name": "Ed", "last_name": unique("Smith"), "aliases": "", "about": "", "birth_date": "",
               "death_date": "", "image_url": "", "link_iep": "", "link_stanford_encyclopedia": "",
               "link_wikipedia": "", "links_other": ""}
    payload.update(changes)
    return payload


def source(work_id: str, pages: str = "") -> dict[str, Any]:
    return {"work_id": work_id, "pages": pages}


def position_target(position_id: str) -> dict[str, Any]:
    return {"type": "position", "id": position_id, "verdict_id": "supports"}


@dataclass(frozen=True)
class Case:
    """How one operation applies a change, applies none and is refused.

    ``unchanged`` or ``refused`` is None when the family has no such answer.
    """

    operation: str
    change: Builder
    unchanged: Optional[Builder]
    refused: Optional[Builder]
    writes: frozenset[str]
    scopes: frozenset[str] = frozenset()


def _tables(*names: str) -> frozenset[str]:
    return frozenset(names)


# -- builders, one block per family ------------------------------------------------


def _opened(w: World) -> Envelope:
    return w.op("MARK_WORK_OPENED", w.work(), {}, occurred_at="2026-09-11T10:00:00Z")


def _opened_earlier(w: World) -> Envelope:
    work_id = w.work()
    w.acked(w.op("MARK_WORK_OPENED", work_id, {}, occurred_at="2026-09-12T10:00:00Z"))
    return w.op("MARK_WORK_OPENED", work_id, {}, occurred_at="2026-09-11T10:00:00Z")


def _merged(operation: str, payload: dict[str, Any], base: Optional[int]) -> Builder:
    return lambda w: w.op(operation, w.merged_work(), payload, base)


def _title(w: World) -> Envelope:
    return w.field_op(w.work(), "title", unique("Title"), 0)


def _same_title(w: World) -> Envelope:
    title = unique("Title")
    work_id = w.work(title)
    w.acked(w.field_op(work_id, "title", title, 0))
    return w.field_op(work_id, "title", title, 1)


def _stale_title(w: World) -> Envelope:
    work_id = w.work()
    w.acked(w.field_op(work_id, "title", unique("Title"), 0))
    return w.field_op(work_id, "title", unique("Title"), 0)


def _set_source(url: str, prime: bool = False, base: int = 0) -> Builder:
    def build(w: World) -> Envelope:
        work_id = w.video_work()
        if prime:
            w.acked(w.op("SET_WORK_SOURCE", work_id, {"source": {"kind": "video", "url": _OTHER_VIDEO}}, 0))
        return w.op("SET_WORK_SOURCE", work_id, {"source": {"kind": "video", "url": url}}, base)

    return build


def _create_work(w: World) -> Envelope:
    return w.create_work_op()


def _create_work_again(w: World) -> Envelope:
    data = w.create_work_op()
    w.acked(data)
    return dict(data, op_id=str(uuid.uuid4()))


def _create_work_in_missing_folder(w: World) -> Envelope:
    return w.create_work_op(folder_id=generate("F"))


def _delete_work(w: World) -> Envelope:
    return w.op("DELETE_WORK", w.work(), {})


def _delete_missing_work(w: World) -> Envelope:
    return w.op("DELETE_WORK", generate("W"), {})


def _note(operation: str, text: str, prime: Optional[str] = None, base: int = 0) -> Builder:
    def build(w: World) -> Envelope:
        work_id = w.work()
        if prime is not None:
            w.acked(w.op(operation, work_id, {"text": prime}, 0))
        return w.op(operation, work_id, {"text": text}, base)

    return build


def _notes(operation: str) -> tuple[Builder, Builder, Builder]:
    return (_note(operation, "Mine"), _note(operation, "Mine", prime="Mine", base=1),
            _note(operation, "Late", prime="First", base=0))


def _add_role(w: World) -> Envelope:
    return w.role_op("ADD_WORK_PERSON_ROLE", w.work(), w.person(), 0)


def _add_role_again(w: World) -> Envelope:
    work_id, person_id = w.credited()
    return w.role_op("ADD_WORK_PERSON_ROLE", work_id, person_id, 1)


def _add_role_of_missing_person(w: World) -> Envelope:
    return w.role_op("ADD_WORK_PERSON_ROLE", w.work(), generate("P"), 0)


def _remove_role(w: World) -> Envelope:
    work_id, person_id = w.credited()
    return w.role_op("REMOVE_WORK_PERSON_ROLE", work_id, person_id, 1, credit=None)


def _remove_absent_role(w: World) -> Envelope:
    return w.role_op("REMOVE_WORK_PERSON_ROLE", w.work(), w.person(), 0, credit=None)


def _remove_role_stale(w: World) -> Envelope:
    work_id, person_id = w.credited()
    return w.role_op("REMOVE_WORK_PERSON_ROLE", work_id, person_id, 0, credit=None)


def _credit(value: str, base: int = 1) -> Builder:
    def build(w: World) -> Envelope:
        work_id, person_id = w.credited()
        return w.role_op("SET_WORK_PERSON_ROLE_CREDIT", work_id, person_id, base, credit=value)

    return build


def _create_annotation(w: World) -> Envelope:
    return w.annotation_op("CREATE_PDF_ANNOTATION", w.pdf_work(), "ann-new", None)


def _create_annotation_again(w: World) -> Envelope:
    work_id, annotation_id = w.annotated_work()
    return w.annotation_op("CREATE_PDF_ANNOTATION", work_id, annotation_id, None)


def _create_annotation_without_pdf(w: World) -> Envelope:
    return w.annotation_op("CREATE_PDF_ANNOTATION", w.work(), "ann-new", None)


def _edited_annotation(w: World) -> tuple[str, str]:
    """An annotation edited once: its scope is at revision 1."""
    work_id, annotation_id = w.annotated_work()
    w.acked(w.annotation_op("SET_PDF_ANNOTATION", work_id, annotation_id, 0, contents="First"))
    return work_id, annotation_id


def _set_annotation(contents: str, *, stale: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        if stale:
            work_id, annotation_id = _edited_annotation(w)
        else:
            work_id, annotation_id = w.annotated_work()
        return w.annotation_op("SET_PDF_ANNOTATION", work_id, annotation_id, 0, contents=contents)

    return build


def _delete_annotation(*, stale: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        work_id, annotation_id = _edited_annotation(w) if stale else w.annotated_work()
        return w.annotation_op("DELETE_PDF_ANNOTATION", work_id, annotation_id, 0)

    return build


def _delete_absent_annotation(w: World) -> Envelope:
    return w.annotation_op("DELETE_PDF_ANNOTATION", w.pdf_work(), "ann-absent", 0)


def _capture(w: World) -> Envelope:
    _work_id, asset_id, document = w.book()
    return w.passage_op(asset_id, document)


def _capture_again(w: World) -> Envelope:
    data = _capture(w)
    w.acked(data)
    return dict(data, op_id=str(uuid.uuid4()))


def _capture_on_no_file(w: World) -> Envelope:
    return w.passage_op(generate("AS"), "0" * 16)


def _passage_title(title: str, *, primed: Optional[str] = None) -> Builder:
    def build(w: World) -> Envelope:
        passage_id = w.passage()
        if primed is not None:
            w.acked(w.op("SET_PASSAGE_FIELDS", passage_id, {"fields": {"title": primed}}, 0))
        return w.op("SET_PASSAGE_FIELDS", passage_id, {"fields": {"title": title}}, 0)

    return build


def _link(operation: str, owner: Callable[[World], str], *, linked: bool, base: int,
          missing_tag: bool = False) -> Builder:
    kind = "WORK" if "WORK" in operation else "FOLDER"

    def build(w: World) -> Envelope:
        owner_id = owner(w)
        if missing_tag:
            tag_id = generate("T")
        elif linked:
            tag_id = w.tagged(f"ADD_{kind}_TAG", owner_id)
        else:
            tag_id = w.tag()
        return w.op(operation, owner_id, {"tag_id": tag_id}, base)

    return build


def _work_folder(w: World) -> Envelope:
    return w.op("SET_WORK_FOLDER", w.work(), {"folder_id": w.folder()}, 0)


def _work_folder_missing(w: World) -> Envelope:
    return w.op("SET_WORK_FOLDER", w.work(), {"folder_id": generate("F")}, 0)


def _work_folder_same(w: World) -> Envelope:
    work_id, folder_id = w.work(), w.folder()
    w.acked(w.op("SET_WORK_FOLDER", work_id, {"folder_id": folder_id}, 0))
    return w.op("SET_WORK_FOLDER", work_id, {"folder_id": folder_id}, 1)


def _work_playlist(w: World) -> Envelope:
    return w.op("SET_WORK_PLAYLIST", w.work(), {"playlist_id": w.playlist()}, 0)


def _work_playlist_same(w: World) -> Envelope:
    work_id, playlist_id = w.work(), w.playlist()
    w.acked(w.op("SET_WORK_PLAYLIST", work_id, {"playlist_id": playlist_id}, 0))
    return w.op("SET_WORK_PLAYLIST", work_id, {"playlist_id": playlist_id}, 1)


def _work_playlist_missing(w: World) -> Envelope:
    return w.op("SET_WORK_PLAYLIST", w.work(), {"playlist_id": generate("PL")}, 0)


def _create(operation: str, prefix: str, payload: Callable[[], dict[str, Any]]) -> Builder:
    return lambda w: w.op(operation, generate(prefix), payload())


def _create_again(operation: str, prefix: str, payload: Callable[[], dict[str, Any]]) -> Builder:
    def build(w: World) -> Envelope:
        data = w.op(operation, generate(prefix), payload())
        w.acked(data)
        return dict(data, op_id=str(uuid.uuid4()))

    return build


def _create_taken(operation: str, prefix: str, payload: Callable[[str], dict[str, Any]]) -> Builder:
    def build(w: World) -> Envelope:
        name = unique("Taken")
        w.acked(w.op(operation, generate(prefix), payload(name)))
        return w.op(operation, generate(prefix), payload(name))

    return build


def _tag_payload(name: Optional[str] = None) -> dict[str, Any]:
    return {"name": name or unique("Tag"), "color": "#6d6cf7"}


def _folder_payload(title: Optional[str] = None) -> dict[str, Any]:
    return {"title": title or unique("Folder"), "parent_id": "", "description": "", "private_notes": ""}


def _playlist_payload() -> dict[str, Any]:
    return {"title": unique("Playlist"), "description": "", "original_url": ""}


def _group_payload(name: Optional[str] = None) -> dict[str, Any]:
    return {"name": name or unique("Group"), "parent_id": "", "description": ""}


def _concept_payload(name: Optional[str] = None) -> dict[str, Any]:
    return {"name": name or unique("Concept"), "description": ""}


def _position_payload() -> dict[str, Any]:
    return {"name": unique("Position"), "description": ""}


def _note_payload() -> dict[str, Any]:
    return {"title": unique("Note"), "text": "Text."}


def _field(operation: str, entity: Callable[[World], str], field: str, *, kind: str) -> Builder:
    """A field edit: ``change``, ``same`` (resends the stored value) or ``stale`` (a base already passed)."""

    def build(w: World) -> Envelope:
        entity_id = entity(w)
        stored = unique("Text")
        if kind != "change":
            w.acked(w.op(operation, entity_id, {"field": field, "value": stored}, 0))
        value = stored if kind == "same" else unique("Text")
        return w.op(operation, entity_id, {"field": field, "value": value}, 1 if kind == "same" else 0)

    return build


def _fields(operation: str, entity: Callable[[World], str], field: str) -> tuple[Builder, Builder, Builder]:
    return (_field(operation, entity, field, kind="change"), _field(operation, entity, field, kind="same"),
            _field(operation, entity, field, kind="stale"))


def _delete(operation: str, entity: Callable[[World], str]) -> Builder:
    return lambda w: w.op(operation, entity(w), {})


def _delete_missing(operation: str, prefix: str) -> Builder:
    return lambda w: w.op(operation, generate(prefix), {})


def _delete_tag_merged(w: World) -> Envelope:
    source_tag, target = w.tag(), w.tag()
    w.acked(w.op("MERGE_TAG", source_tag, {"target_tag_id": target}))
    return w.op("DELETE_TAG", source_tag, {})


def _merge_tag(w: World) -> Envelope:
    return w.op("MERGE_TAG", w.tag(), {"target_tag_id": w.tag()})


def _merge_tag_into_missing(w: World) -> Envelope:
    return w.op("MERGE_TAG", w.tag(), {"target_tag_id": generate("T")})


def _merge_works(w: World, plan_token: Optional[str] = None) -> Envelope:
    from backend.domain.works import work_commands

    source, target = w.work("Source"), w.work("Target")
    preview = work_commands.merge_preview(w.t.db, w.t.ctx, source, target)
    return w.op("MERGE_WORKS", source, {"target_work_id": target,
                                        "plan_token": plan_token or preview["plan_token"],
                                        "choices": {name: "target" for name in preview["choices"]}})


def _merge_works_on_a_stale_plan(w: World) -> Envelope:
    return _merge_works(w, plan_token="0" * 64)


def _delete_folder_with_child(w: World) -> Envelope:
    parent = w.folder()
    w.folder(parent_id=parent)
    return w.op("DELETE_FOLDER", parent, {})


def _rename_folder_taken(w: World) -> Envelope:
    taken = unique("Taken")
    w.folder(taken)
    return w.op("SET_FOLDER_FIELD", w.folder(), {"field": "title", "value": taken}, 0)


def _reorder(*, same: bool = False, base: int = 2) -> Builder:
    def build(w: World) -> Envelope:
        playlist_id = w.playlist()
        works = w.listed(playlist_id, 2)
        return w.op("REORDER_PLAYLIST_ITEMS", playlist_id, {"work_ids": works if same else works[::-1]}, base)

    return build


def _delete_linked_person(w: World) -> Envelope:
    _, person_id = w.credited()
    return w.op("DELETE_PERSON", person_id, {})


def _member(*, present: bool, add: bool, base: int, missing: bool = False) -> Builder:
    operation = "ADD_PERSON_GROUP_MEMBER" if add else "REMOVE_PERSON_GROUP_MEMBER"

    def build(w: World) -> Envelope:
        if present:
            group_id, person_id = w.member()
        else:
            group_id, person_id = w.group(), generate("P") if missing else w.person()
        return w.op(operation, group_id, {"person_id": person_id}, base)

    return build


def _rename_group_taken(w: World) -> Envelope:
    taken = unique("Taken")
    w.group(taken)
    return w.op("SET_PERSON_GROUP_FIELD", w.group(), {"field": "name", "value": taken}, 0)


def _identity(*, taken: bool = False, same: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        name = unique("Concept")
        if taken:
            w.concept(name)
        concept_id = w.concept(name if same else None)
        return w.op("SET_CONCEPT_IDENTITY", concept_id,
                    {"name": name if (taken or same) else unique("Concept"), "aliases": []}, 0)

    return build


def _parents(*, kind: str) -> Builder:
    def build(w: World) -> Envelope:
        concept_id = w.concept()
        parents = {"change": lambda: [w.concept()], "same": lambda: [], "cycle": lambda: [concept_id]}[kind]()
        return w.op("SET_CONCEPT_PARENTS", concept_id, {"parent_ids": parents}, 0)

    return build


def _noted(w: World, markup: str) -> None:
    w.acked(w.op("SET_WORK_RESEARCH_NOTE", w.work(), {"text": markup}, 0))


def _delete_concept_in_use(w: World) -> Envelope:
    name = unique("Concept")
    concept_id = w.concept(name)
    _noted(w, f"On [[concept:{name}]].")
    return w.op("DELETE_CONCEPT", concept_id, {})


def _delete_position_in_use(w: World) -> Envelope:
    position_id = w.position()
    w.acked(w.argument_op(targets=[position_target(position_id)]))
    return w.op("DELETE_POSITION", position_id, {})


def _delete_argument_in_use(w: World) -> Envelope:
    argument_id = w.argument()
    _noted(w, f"Against [[argument:{argument_id}|A]].")
    return w.op("DELETE_ARGUMENT", argument_id, {})


def project_payload() -> dict[str, Any]:
    return {"title": unique("Project"), "purpose": "", "description": "", "scope": "", "state": "active"}


def question_payload(project_id: str, parent_id: Optional[str] = None) -> dict[str, Any]:
    return {"project_id": project_id, "statement": unique("Question"), "notes": "", "state": "open",
            "resolution": "", "kind": "question", "parent_question_id": parent_id}


def link_payload(project_id: str, work_id: str, question_id: Optional[str] = None) -> dict[str, Any]:
    return {"project_id": project_id, "question_id": question_id, "role": "related",
            "target": {"type": "work", "id": work_id}, "locator": "", "note": ""}


def _aggregate(operation: str, entity: Callable[[World], tuple[Optional[str], str]],
               field: str) -> tuple[Builder, Builder, Builder]:
    """A change on the base read, the stored value again on a stale base, another value on a stale base."""
    def build(kind: str) -> Builder:
        def builder(w: World) -> Envelope:
            project_id, entity_id = entity(w)

            def op(value: str, base: int) -> Envelope:
                payload: dict[str, Any] = {"fields": {field: value}}
                if project_id is not None:
                    payload["project_id"] = project_id
                return w.op(operation, entity_id, payload, base)

            if kind == "change":
                return op("Mine", 0)
            w.acked(op("First", 0))
            return op("First" if kind == "same" else "Late", 0)

        return builder

    return build("change"), build("same"), build("stale")


def _project_fields() -> tuple[Builder, Builder, Builder]:
    return _aggregate("SET_PROJECT_FIELDS", lambda w: (None, w.project()), "purpose")


def _question_fields() -> tuple[Builder, Builder, Builder]:
    return _aggregate("SET_PROJECT_QUESTION_FIELDS", World.question, "notes")


def _link_fields() -> tuple[Builder, Builder, Builder]:
    return _aggregate("SET_PROJECT_LINK_FIELDS", World.link, "note")


def _create_question(again: bool = False, missing: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        data = w.op("CREATE_PROJECT_QUESTION", generate("RQ"),
                    question_payload(generate("RP") if missing else w.project()))
        if again:
            w.acked(data)
            return dict(data, op_id=str(uuid.uuid4()))
        return data

    return build


def _move_question(kind: str) -> Builder:
    def build(w: World) -> Envelope:
        project_id, first = w.question()
        _, second = w.question(project_id)
        _, child = w.question(project_id, first)
        after = {"first": None, "same": first, "elsewhere": child}[kind]
        return w.op("MOVE_PROJECT_QUESTION", second, {"project_id": project_id, "after_question_id": after,
                                                      "kind": None})

    return build


def _delete_question(missing: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        project_id, question_id = w.question()
        return w.op("DELETE_PROJECT_QUESTION", generate("RQ") if missing else question_id,
                    {"project_id": project_id})

    return build


def _add_link(again: bool = False, missing: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        data = w.op("CREATE_PROJECT_LINK", generate("RL"),
                    link_payload(w.project(), generate("W") if missing else w.work()))
        if again:
            w.acked(data)
            return dict(data, op_id=str(uuid.uuid4()))
        return data

    return build


def _move_link(kind: str) -> Builder:
    def build(w: World) -> Envelope:
        _work_id, asset_id, document = w.book()
        first = w.passage_op(asset_id, document)
        w.acked(first)
        correction = w.passage_op(asset_id, document, corrects_passage_id=first["entity_id"])
        w.acked(correction)
        other = w.passage_op(asset_id, document)
        w.acked(other)
        project_id, link_id = w.project(), generate("RL")
        named = correction if kind == "same" else first
        w.acked(w.op("CREATE_PROJECT_LINK", link_id, dict(link_payload(project_id, ""),
                                                           target={"type": "passage", "id": named["entity_id"]})))
        to = other if kind == "other" else correction
        return w.op("MOVE_PROJECT_LINK", link_id, {"project_id": project_id, "passage_id": to["entity_id"]})

    return build


def _remove_link(missing: bool = False) -> Builder:
    def build(w: World) -> Envelope:
        project_id, link_id = w.link()
        return w.op("DELETE_PROJECT_LINK", generate("RL") if missing else link_id, {"project_id": project_id})

    return build


def _create_argument(w: World) -> Envelope:
    return w.argument_op(sources=[source(w.work())], targets=[position_target(w.position())])


def _create_argument_again(w: World) -> Envelope:
    data = _create_argument(w)
    w.acked(data)
    return dict(data, op_id=str(uuid.uuid4()))


def _create_argument_citing_missing(w: World) -> Envelope:
    return w.argument_op(sources=[source(generate("W"))])


def _argument_list(operation: str, *, kind: str) -> Builder:
    key = "sources" if operation == "SET_ARGUMENT_SOURCES" else "targets"

    def build(w: World) -> Envelope:
        argument_id = w.argument()
        if kind == "same":
            items: list[Any] = []
        elif kind == "missing":
            items = [source(generate("W"))] if key == "sources" else [position_target(generate("P"))]
        else:
            items = [source(w.work())] if key == "sources" else [position_target(w.position())]
        return w.op(operation, argument_id, {key: items}, 0)

    return build


def _argument_lists(operation: str) -> tuple[Builder, Builder, Builder]:
    return (_argument_list(operation, kind="change"), _argument_list(operation, kind="same"),
            _argument_list(operation, kind="missing"))


_SEARCH = "derived.work_search"
_MARK_WORDS = "derived.annotation_search"
_PASSAGE_WORDS = "derived.passage_search"
_NOTES = "derived.free_notes"
# Everything a Work owns goes with it.
_WORK_ROWS = _tables("works", "manifestations", "assets", "work_notes", "folder_files", "playlist_items",
                     "roles", "work_tags", "annotations", "argument_sources", "jobs", _SEARCH,
                     "derived.asset_text", _MARK_WORDS, "derived.work_note_state", "derived.argument_mentions",
                     "derived.concept_mentions")
_TAG_ROWS = _tables("tags", "tag_aliases", "tag_keys", "sync_tag_lifecycle", "work_tags", "folder_tags")

CASES: tuple[Case, ...] = (
    Case("MARK_WORK_OPENED", _opened, _opened_earlier, _merged("MARK_WORK_OPENED", {}, None), _tables("works")),
    Case("SET_WORK_METADATA_FIELD", _title, _same_title, _stale_title, _tables("works", _SEARCH),
         frozenset({"work-field"})),
    Case("SET_WORK_SOURCE", _set_source(_OTHER_VIDEO), _set_source(_OTHER_VIDEO, prime=True, base=1),
         _set_source(_VIDEO, prime=True, base=0), _tables("works", "manifestations", "assets"),
         frozenset({"work-source"})),
    Case("CREATE_WORK", _create_work, _create_work_again, _create_work_in_missing_folder,
         _tables("works", "manifestations", "assets", "work_notes", "folders", "folder_files", _SEARCH)),
    Case("DELETE_WORK", _delete_work, _delete_missing_work, _merged("DELETE_WORK", {}, None), _WORK_ROWS,
         frozenset({"work-field", "work-folder", "work-playlist", "work-private-note", "work-research-note",
                    "work-source"})),
    # A second send of one merge is WORK_MERGED: no merge applies without a change.
    Case("MERGE_WORKS", _merge_works, None, _merge_works_on_a_stale_plan,
         _WORK_ROWS | _tables("sync_work_lifecycle", "request_outcomes"),
         frozenset({"work-field", "work-folder", "work-playlist", "work-private-note", "work-research-note",
                    "work-source", "manifestation-field"})),
    Case("SET_WORK_RESEARCH_NOTE", *_notes("SET_WORK_RESEARCH_NOTE"),
         _tables("works", "work_notes", "jobs", _SEARCH), frozenset({"work-research-note"})),
    Case("SET_WORK_PRIVATE_NOTE", *_notes("SET_WORK_PRIVATE_NOTE"),
         _tables("works", "work_notes"), frozenset({"work-private-note"})),
    Case("ADD_WORK_PERSON_ROLE", _add_role, _add_role_again, _add_role_of_missing_person,
         _tables("roles", "works", _SEARCH), frozenset({"work-person-role"})),
    Case("REMOVE_WORK_PERSON_ROLE", _remove_role, _remove_absent_role, _remove_role_stale,
         _tables("roles", "works", _SEARCH), frozenset({"work-person-role"})),
    # A credit is also stored as an alias of the Person.
    Case("SET_WORK_PERSON_ROLE_CREDIT", _credit("A. Lee"), _credit(""), _credit("Late", base=0),
         _tables("roles", "works", "persons", "person_aliases", _SEARCH),
         frozenset({"work-person-role", "person-field"})),
    Case("CREATE_PDF_ANNOTATION", _create_annotation, _create_annotation_again, _create_annotation_without_pdf,
         _tables("annotations", "assets", "works", "jobs", _MARK_WORDS)),
    Case("SET_PDF_ANNOTATION", _set_annotation("Edited"), _set_annotation(_HIGHLIGHT["contents"]),
         _set_annotation("Late", stale=True), _tables("annotations", "assets", "works", "jobs", _MARK_WORDS),
         frozenset({"asset-annotation"})),
    Case("DELETE_PDF_ANNOTATION", _delete_annotation(), _delete_absent_annotation, _delete_annotation(stale=True),
         _tables("annotations", "assets", "works", _MARK_WORDS), frozenset({"asset-annotation"})),
    Case("CREATE_PASSAGE", _capture, _capture_again, _capture_on_no_file, _tables("passages", _PASSAGE_WORDS)),
    Case("SET_PASSAGE_FIELDS", _passage_title("Named"), _passage_title("Named", primed="Named"),
         _passage_title("Late", primed="First"), _tables("passages", _PASSAGE_WORDS)),
    Case("DELETE_PASSAGE", _delete("DELETE_PASSAGE", World.passage), _delete_missing("DELETE_PASSAGE", "PS"), None,
         _tables("passages", _PASSAGE_WORDS)),
    Case("ADD_WORK_TAG", _link("ADD_WORK_TAG", World.work, linked=False, base=0),
         _link("ADD_WORK_TAG", World.work, linked=True, base=1),
         _link("ADD_WORK_TAG", World.work, linked=False, base=0, missing_tag=True),
         _tables("work_tags", "works", _SEARCH), frozenset({"work-tag"})),
    Case("REMOVE_WORK_TAG", _link("REMOVE_WORK_TAG", World.work, linked=True, base=1),
         _link("REMOVE_WORK_TAG", World.work, linked=False, base=0),
         _link("REMOVE_WORK_TAG", World.work, linked=False, base=0, missing_tag=True),
         _tables("work_tags", "works", _SEARCH), frozenset({"work-tag"})),
    Case("ADD_FOLDER_TAG", _link("ADD_FOLDER_TAG", World.folder, linked=False, base=0),
         _link("ADD_FOLDER_TAG", World.folder, linked=True, base=1),
         _link("ADD_FOLDER_TAG", World.folder, linked=False, base=0, missing_tag=True),
         _tables("folder_tags", "folders"), frozenset({"folder-tag"})),
    Case("REMOVE_FOLDER_TAG", _link("REMOVE_FOLDER_TAG", World.folder, linked=True, base=1),
         _link("REMOVE_FOLDER_TAG", World.folder, linked=False, base=0),
         _link("REMOVE_FOLDER_TAG", World.folder, linked=False, base=0, missing_tag=True),
         _tables("folder_tags", "folders"), frozenset({"folder-tag"})),
    Case("SET_WORK_FOLDER", _work_folder, _work_folder_same, _work_folder_missing,
         _tables("folder_files", "works"), frozenset({"work-folder"})),
    Case("SET_WORK_PLAYLIST", _work_playlist, _work_playlist_same, _work_playlist_missing,
         _tables("playlist_items", "playlists"), frozenset({"work-playlist", "playlist-order"})),
    Case("CREATE_TAG", _create("CREATE_TAG", "T", _tag_payload), _create_again("CREATE_TAG", "T", _tag_payload),
         _create_taken("CREATE_TAG", "T", _tag_payload), _tables("tags", "tag_keys", "sync_tag_lifecycle")),
    Case("SET_TAG_FIELD", *_fields("SET_TAG_FIELD", World.tag, "name"), _tables("tags", "tag_keys"),
         frozenset({"tag-field"})),
    Case("DELETE_TAG", _delete("DELETE_TAG", World.tag), _delete_missing("DELETE_TAG", "T"), _delete_tag_merged,
         _TAG_ROWS),
    # A second merge of the same Tag is TAG_MERGED: no merge applies without a change.
    Case("MERGE_TAG", _merge_tag, None, _merge_tag_into_missing, _TAG_ROWS),
    Case("CREATE_FOLDER", _create("CREATE_FOLDER", "F", _folder_payload),
         _create_again("CREATE_FOLDER", "F", _folder_payload),
         _create_taken("CREATE_FOLDER", "F", _folder_payload), _tables("folders")),
    Case("SET_FOLDER_FIELD", *_fields("SET_FOLDER_FIELD", World.folder, "description")[:2], _rename_folder_taken,
         _tables("folders"), frozenset({"folder-field"})),
    Case("DELETE_FOLDER", _delete("DELETE_FOLDER", World.folder), _delete_missing("DELETE_FOLDER", "F"),
         _delete_folder_with_child, _tables("folders", "folder_tags", "folder_files"),
         frozenset({"folder-field"})),
    Case("CREATE_PLAYLIST", _create("CREATE_PLAYLIST", "PL", _playlist_payload),
         _create_again("CREATE_PLAYLIST", "PL", _playlist_payload), None, _tables("playlists")),
    Case("SET_PLAYLIST_FIELD", *_fields("SET_PLAYLIST_FIELD", World.playlist, "description"),
         _tables("playlists"), frozenset({"playlist-field"})),
    Case("REORDER_PLAYLIST_ITEMS", _reorder(), _reorder(same=True), _reorder(base=0),
         _tables("playlist_items", "playlists"), frozenset({"playlist-order"})),
    Case("DELETE_PLAYLIST", _delete("DELETE_PLAYLIST", World.playlist), _delete_missing("DELETE_PLAYLIST", "PL"),
         None, _tables("playlists", "playlist_items"), frozenset({"playlist-field", "playlist-order"})),
    Case("CREATE_PERSON", _create("CREATE_PERSON", "P", person_payload),
         _create_again("CREATE_PERSON", "P", person_payload), None, _tables("persons", "person_aliases")),
    Case("DELETE_PERSON", _delete("DELETE_PERSON", World.person), _delete_missing("DELETE_PERSON", "P"),
         _delete_linked_person, _tables("persons", "person_aliases", "person_group_members", "person_groups"),
         frozenset({"person-field"})),
    Case("SET_PERSON_METADATA_FIELD", *_fields("SET_PERSON_METADATA_FIELD", World.person, "about"),
         _tables("persons"), frozenset({"person-field"})),
    Case("CREATE_PERSON_GROUP", _create("CREATE_PERSON_GROUP", "PG", _group_payload),
         _create_again("CREATE_PERSON_GROUP", "PG", _group_payload),
         _create_taken("CREATE_PERSON_GROUP", "PG", _group_payload), _tables("person_groups")),
    Case("SET_PERSON_GROUP_FIELD", *_fields("SET_PERSON_GROUP_FIELD", World.group, "description")[:2],
         _rename_group_taken, _tables("person_groups"), frozenset({"person-group-field"})),
    Case("ADD_PERSON_GROUP_MEMBER", _member(present=False, add=True, base=0),
         _member(present=True, add=True, base=1), _member(present=False, add=True, base=0, missing=True),
         _tables("person_group_members", "person_groups", "persons"), frozenset({"person-group-member"})),
    Case("REMOVE_PERSON_GROUP_MEMBER", _member(present=True, add=False, base=1),
         _member(present=False, add=False, base=0), _member(present=True, add=False, base=0),
         _tables("person_group_members", "person_groups", "persons"), frozenset({"person-group-member"})),
    Case("DELETE_PERSON_GROUP", _delete("DELETE_PERSON_GROUP", World.group),
         _delete_missing("DELETE_PERSON_GROUP", "PG"), None,
         _tables("person_groups", "person_group_members", "persons"),
         frozenset({"person-group-field"})),
    Case("CREATE_CONCEPT", _create("CREATE_CONCEPT", "C", _concept_payload),
         _create_again("CREATE_CONCEPT", "C", _concept_payload),
         _create_taken("CREATE_CONCEPT", "C", _concept_payload), _tables("concepts", "concept_keys")),
    Case("SET_CONCEPT_FIELD", *_fields("SET_CONCEPT_FIELD", World.concept, "description"), _tables("concepts"),
         frozenset({"concept-field"})),
    Case("SET_CONCEPT_IDENTITY", _identity(), _identity(same=True), _identity(taken=True),
         _tables("concepts", "concept_keys", "concept_aliases"), frozenset({"concept-identity"})),
    Case("SET_CONCEPT_PARENTS", _parents(kind="change"), _parents(kind="same"), _parents(kind="cycle"),
         _tables("concept_parents"), frozenset({"concept-parents"})),
    Case("DELETE_CONCEPT", _delete("DELETE_CONCEPT", World.concept), _delete_missing("DELETE_CONCEPT", "C"),
         _delete_concept_in_use, _tables("concepts", "concept_keys", "concept_aliases", "concept_parents"),
         frozenset({"concept-field", "concept-identity", "concept-parents"})),
    Case("CREATE_POSITION", _create("CREATE_POSITION", "P", _position_payload),
         _create_again("CREATE_POSITION", "P", _position_payload), None, _tables("positions")),
    Case("SET_POSITION_FIELD", *_fields("SET_POSITION_FIELD", World.position, "description"),
         _tables("positions"), frozenset({"position-field"})),
    Case("DELETE_POSITION", _delete("DELETE_POSITION", World.position), _delete_missing("DELETE_POSITION", "P"),
         _delete_position_in_use, _tables("positions"), frozenset({"position-field"})),
    Case("CREATE_NOTE", _create("CREATE_NOTE", "N", _note_payload), _create_again("CREATE_NOTE", "N", _note_payload),
         None, _tables("notes", _NOTES)),
    Case("SET_NOTE_FIELD", *_fields("SET_NOTE_FIELD", World.note, "text"), _tables("notes", _NOTES),
         frozenset({"note-field"})),
    Case("DELETE_NOTE", _delete("DELETE_NOTE", World.note), _delete_missing("DELETE_NOTE", "N"), None,
         _tables("notes", _NOTES), frozenset({"note-field"})),
    Case("CREATE_ARGUMENT", _create_argument, _create_argument_again, _create_argument_citing_missing,
         _tables("arguments", "argument_sources", "argument_target_positions", "argument_target_arguments")),
    Case("SET_ARGUMENT_FIELD", *_fields("SET_ARGUMENT_FIELD", World.argument, "main_text"),
         _tables("arguments"), frozenset({"argument-field"})),
    Case("SET_ARGUMENT_SOURCES", *_argument_lists("SET_ARGUMENT_SOURCES"),
         _tables("argument_sources", "arguments"), frozenset({"argument-sources"})),
    Case("SET_ARGUMENT_TARGETS", *_argument_lists("SET_ARGUMENT_TARGETS"),
         _tables("argument_target_positions", "argument_target_arguments", "arguments"),
         frozenset({"argument-targets"})),
    Case("DELETE_ARGUMENT", _delete("DELETE_ARGUMENT", World.argument), _delete_missing("DELETE_ARGUMENT", "A"),
         _delete_argument_in_use,
         _tables("arguments", "argument_sources", "argument_target_positions", "argument_target_arguments"),
         frozenset({"argument-field", "argument-sources", "argument-targets"})),
    Case("CREATE_PROJECT", _create("CREATE_PROJECT", "RP", project_payload),
         _create_again("CREATE_PROJECT", "RP", project_payload), None, _tables("research_projects")),
    Case("SET_PROJECT_FIELDS", *_project_fields(), _tables("research_projects")),
    Case("DELETE_PROJECT", _delete("DELETE_PROJECT", World.project), _delete_missing("DELETE_PROJECT", "RP"), None,
         _tables("research_projects", "research_questions", "research_project_links")),
    Case("CREATE_PROJECT_QUESTION", _create_question(), _create_question(again=True),
         _create_question(missing=True), _tables("research_questions")),
    Case("SET_PROJECT_QUESTION_FIELDS", *_question_fields(), _tables("research_questions")),
    Case("MOVE_PROJECT_QUESTION", _move_question("first"), _move_question("same"), _move_question("elsewhere"),
         _tables("research_questions")),
    Case("DELETE_PROJECT_QUESTION", _delete_question(), _delete_question(missing=True), None,
         _tables("research_questions", "research_project_links")),
    Case("CREATE_PROJECT_LINK", _add_link(), _add_link(again=True), _add_link(missing=True),
         _tables("research_project_links")),
    Case("SET_PROJECT_LINK_FIELDS", *_link_fields(), _tables("research_project_links")),
    Case("MOVE_PROJECT_LINK", _move_link("change"), _move_link("same"), _move_link("other"),
         _tables("research_project_links")),
    Case("DELETE_PROJECT_LINK", _remove_link(), _remove_link(missing=True), None,
         _tables("research_project_links")),
)

BY_OPERATION = {case.operation: case for case in CASES}

# What each ``refused`` envelope answers.
REFUSALS: dict[str, tuple[int, str]] = {
    "MARK_WORK_OPENED": (409, "WORK_MERGED"),
    "SET_WORK_METADATA_FIELD": (409, "REVISION_CONFLICT"),
    "SET_WORK_SOURCE": (409, "SOURCE_REVISION_CONFLICT"),
    "CREATE_WORK": (404, "FOLDER_NOT_FOUND"),
    "DELETE_WORK": (409, "WORK_MERGED"),
    "MERGE_WORKS": (409, "MERGE_PLAN_CHANGED"),
    "SET_WORK_RESEARCH_NOTE": (409, "REVISION_CONFLICT"),
    "SET_WORK_PRIVATE_NOTE": (409, "REVISION_CONFLICT"),
    "ADD_WORK_PERSON_ROLE": (404, "PERSON_NOT_FOUND"),
    "REMOVE_WORK_PERSON_ROLE": (409, "REVISION_CONFLICT"),
    "SET_WORK_PERSON_ROLE_CREDIT": (409, "REVISION_CONFLICT"),
    "CREATE_PDF_ANNOTATION": (404, "ENTITY_NOT_FOUND"),
    "SET_PDF_ANNOTATION": (409, "REVISION_CONFLICT"),
    "DELETE_PDF_ANNOTATION": (409, "REVISION_CONFLICT"),
    "CREATE_PASSAGE": (404, "SOURCE_NOT_FOUND"),
    "SET_PASSAGE_FIELDS": (409, "REVISION_CONFLICT"),
    "ADD_WORK_TAG": (404, "ENTITY_NOT_FOUND"),
    "REMOVE_WORK_TAG": (404, "ENTITY_NOT_FOUND"),
    "ADD_FOLDER_TAG": (404, "ENTITY_NOT_FOUND"),
    "REMOVE_FOLDER_TAG": (404, "ENTITY_NOT_FOUND"),
    "SET_WORK_FOLDER": (404, "FOLDER_NOT_FOUND"),
    "SET_WORK_PLAYLIST": (404, "PLAYLIST_NOT_FOUND"),
    "CREATE_TAG": (409, "NAME_TAKEN"),
    "SET_TAG_FIELD": (409, "REVISION_CONFLICT"),
    "DELETE_TAG": (409, "TAG_MERGED"),
    "MERGE_TAG": (404, "ENTITY_NOT_FOUND"),
    "CREATE_FOLDER": (409, "TITLE_TAKEN"),
    "SET_FOLDER_FIELD": (409, "TITLE_TAKEN"),
    "DELETE_FOLDER": (409, "FOLDER_HAS_SUBFOLDERS"),
    "SET_PLAYLIST_FIELD": (409, "REVISION_CONFLICT"),
    "REORDER_PLAYLIST_ITEMS": (409, "REVISION_CONFLICT"),
    "DELETE_PERSON": (409, "PERSON_HAS_LINKS"),
    "SET_PERSON_METADATA_FIELD": (409, "REVISION_CONFLICT"),
    "CREATE_PERSON_GROUP": (409, "NAME_TAKEN"),
    "SET_PERSON_GROUP_FIELD": (409, "NAME_TAKEN"),
    "ADD_PERSON_GROUP_MEMBER": (404, "PERSON_NOT_FOUND"),
    "REMOVE_PERSON_GROUP_MEMBER": (409, "REVISION_CONFLICT"),
    "CREATE_CONCEPT": (409, "CONCEPT_EXISTS"),
    "SET_CONCEPT_FIELD": (409, "REVISION_CONFLICT"),
    "SET_CONCEPT_IDENTITY": (409, "CONCEPT_EXISTS"),
    "SET_CONCEPT_PARENTS": (409, "CONCEPT_CYCLE"),
    "DELETE_CONCEPT": (409, "CONCEPT_IN_USE"),
    "SET_POSITION_FIELD": (409, "REVISION_CONFLICT"),
    "DELETE_POSITION": (409, "POSITION_IN_USE"),
    "SET_NOTE_FIELD": (409, "REVISION_CONFLICT"),
    "CREATE_ARGUMENT": (404, "WORK_NOT_FOUND"),
    "SET_ARGUMENT_FIELD": (409, "REVISION_CONFLICT"),
    "SET_ARGUMENT_SOURCES": (404, "WORK_NOT_FOUND"),
    "SET_ARGUMENT_TARGETS": (404, "POSITION_NOT_FOUND"),
    "DELETE_ARGUMENT": (409, "ARGUMENT_IN_USE"),
    "SET_PROJECT_FIELDS": (409, "REVISION_CONFLICT"),
    "CREATE_PROJECT_QUESTION": (404, "PROJECT_NOT_FOUND"),
    "SET_PROJECT_QUESTION_FIELDS": (409, "REVISION_CONFLICT"),
    "MOVE_PROJECT_QUESTION": (409, "ORDER_CHANGED"),
    "CREATE_PROJECT_LINK": (404, "TARGET_NOT_FOUND"),
    "SET_PROJECT_LINK_FIELDS": (409, "REVISION_CONFLICT"),
    "MOVE_PROJECT_LINK": (400, "NOT_A_CORRECTION"),
}
