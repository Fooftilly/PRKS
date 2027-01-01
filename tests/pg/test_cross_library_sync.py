"""Every sync operation's identifier inputs, sent with another Library's id (#1466).

Two Libraries hold the same entity kinds, built by the same builders. For
each registered operation and each identifier input of its envelope, the
sweep sends Library A's envelope with that one input set to Library B's id,
as A's owner, and checks the answer the operation defines for an id it
cannot see (:data:`EXPECTED`). The answer MUST name nothing else of B, and
MUST equal the answer for an id that no Library holds. The whole database is the same afterwards,
except a ledger row of A when the operation ledgers its answer. Then A's
envelope, unchanged, applies: the inputs are real, and the refusal came from
the Library boundary.

The inputs are derived, not listed: every ``entity_id`` and every payload key
named ``id``, ``*_id`` or ``*_ids`` (nested in objects and lists) of the
ledger case's envelope (:mod:`tests.pg.sync_ledger_cases`) and of the
sweep's own envelopes, and every ``*_id`` field of a field family's
vocabulary. A validator refuses a payload with a missing or unknown key, so
a new identifier key reaches these envelopes, and
:meth:`CrossLibrarySyncTests.test_every_identifier_input_has_a_case` fails
until it has a case.
"""

from __future__ import annotations

import copy
import importlib
import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Union

from backend.domain.entity_ids import generate
from backend.domain.identity import sessions
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.request_context import RequestContext
from backend.domain.projects import rules as project_rules
from backend.domain.research import argument_rules
from backend.sync import protocol
from backend.sync.families import FamilyHandler
from tests import acting_context as facade_context
from tests.pg.facade_context import Actor
from tests.pg.sync_ledger_cases import (
    BY_OPERATION,
    Builder,
    Envelope,
    World,
    link_payload,
    position_target,
    question_payload,
    source,
)
from tests.pg.test_sync_ledger import LedgerTestCase

Path = tuple[Union[str, int], ...]

# Inputs that name no row of a Library, by operation ("*" for every one).
_NOT_LIBRARY_IDS: dict[str, frozenset[str]] = {
    # A key of the global seed ``prks.argument_verdicts``.
    "*": frozenset({"payload.targets[].verdict_id"}),
    # The device mints a new annotation's id, keyed under the Work's Asset
    # (``prks.annotations`` PRIMARY KEY (asset_id, id)). ``entity_id`` crosses the Library.
    "CREATE_PDF_ANNOTATION": frozenset({"payload.annotation_id", "payload.annotation.id"}),
}
# What an id names depends on its item's ``type``, from this vocabulary.
_TYPED = {"payload.targets[].id": argument_rules.TARGET_TYPES, "payload.target.id": project_rules.TARGET_TYPES}
# A PDF annotation's ``annotation.id`` MUST equal ``annotation_id``: the second moves with the first.
_FOLLOWS = {"payload.annotation.id": "payload.annotation_id"}


def _is_identifier(key: str) -> bool:
    return key in ("id", "entity_id") or key.endswith("_id") or key.endswith("_ids")


def _walk(value: Any, path: Path = ()) -> Iterator[Path]:
    """The path of each identifier in ``value``; list items by index."""
    if isinstance(value, dict):
        for key, item in value.items():
            if _is_identifier(key) and not isinstance(item, dict):
                yield (*path, key)
            elif isinstance(item, (dict, list)):
                yield from _walk(item, (*path, key))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _walk(item, (*path, index))


def _name(path: Path, payload: dict[str, Any]) -> str:
    """``payload.sources[].work_id``; a field family's value is ``payload.value(<field>)``."""
    if path == ("payload", "value"):
        return f"payload.value({payload['field']})"
    out = ""
    for part in path:
        out += "[]" if isinstance(part, int) else ("." if out else "") + part
    return out


def inputs(data: Envelope) -> dict[str, Path]:
    """Each identifier input of ``data`` by name, with the path of its value."""
    found: dict[str, Path] = {}
    for path in _walk({"entity_id": data["entity_id"], "payload": data["payload"]}):
        name = _name(path, data["payload"])
        if name in _TYPED:
            name += f"({_get(data, path[:-1])['type']})"
        found[name] = path
    payload = data["payload"]
    if set(payload) == {"field", "value"} and payload["field"].endswith("_id"):
        found[_name(("payload", "value"), payload)] = ("payload", "value")
    skipped = _NOT_LIBRARY_IDS["*"] | _NOT_LIBRARY_IDS.get(data["operation"], frozenset())
    return {name: path for name, path in found.items() if name not in skipped}


def vocabulary_ids(operation: str, data: Envelope) -> set[str]:
    """The inputs ``data``'s family accepts beyond those ``data`` names: each field and target type."""
    out = set()
    if set(data["payload"]) == {"field", "value"}:
        out |= field_vocabulary_ids(operation)
    for name in inputs(data):
        base = name.partition("(")[0]
        if base in _TYPED:
            out |= {f"{base}({kind})" for kind in _TYPED[base]}
    return out


def field_vocabulary_ids(operation: str) -> set[str]:
    """``payload.value(<field>)`` for each ``*_id`` field a field family accepts."""
    handler = protocol._HANDLERS[operation]
    assert isinstance(handler, FamilyHandler), operation
    module = importlib.import_module(handler.validate_fn.__module__)
    fields = getattr(module, "FIELDS", None) or getattr(module, "SYNCED_FIELDS", ())
    return {f"payload.value({field})" for field in fields if str(field).endswith("_id")}


def _get(data: Any, path: Path) -> Any:
    for part in path:
        data = data[part]
    return data


def _set(data: Any, path: Path, value: Any) -> None:
    for part in path[:-1]:
        data = data[part]
    data[path[-1]] = value


def _missing(value: Any) -> Any:
    """``value`` with each id's random tail replaced: an id that no Library holds."""
    if isinstance(value, list):
        return [_missing(item) for item in value]
    head, _, tail = value.rpartition("-")
    fresh = uuid.uuid4().hex * 2
    fresh = fresh.upper() if tail.isupper() else fresh
    return f"{head}-{fresh[:len(tail)]}"


def _strings(value: Any) -> set[str]:
    if isinstance(value, dict):
        return set().union(*map(_strings, value.values())) if value else set()
    if isinstance(value, list):
        return set().union(*map(_strings, value)) if value else set()
    return {value} if isinstance(value, str) else set()


def _masked(result: Any, echoes: set[str], op_id: str) -> Any:
    """``result`` with the request's echoed ids and its op_id as placeholders."""
    text = json.dumps(result, sort_keys=True).replace(op_id, "<op>")
    for echo in sorted(echoes, key=len, reverse=True):
        text = text.replace(echo, "<crossed>")
    return json.loads(text)


# -- envelopes that name every relationship ------------------------------------------
#
# A ledger case leaves an optional relationship empty (a Work filed nowhere, a
# root Folder). These name one, so the relationship has an id to cross.

def _create_work_filed(w: World) -> Envelope:
    return w.create_work_op(folder_id=w.folder(), playlist_id=w.playlist(),
                            roles=[{"person_id": w.person(), "role_type": "Author", "credit_name": ""}])


def _create_child_folder(w: World) -> Envelope:
    return w.op("CREATE_FOLDER", generate("F"), {"title": f"Child {uuid.uuid4().hex[:8]}",
                                                 "parent_id": w.folder(), "description": "",
                                                 "private_notes": ""})


def _create_child_group(w: World) -> Envelope:
    return w.op("CREATE_PERSON_GROUP", generate("PG"), {"name": f"Child {uuid.uuid4().hex[:8]}",
                                                         "parent_id": w.group(), "description": ""})


def _move_folder(w: World) -> Envelope:
    return w.op("SET_FOLDER_FIELD", w.folder(), {"field": "parent_id", "value": w.folder()}, 0)


def _move_group(w: World) -> Envelope:
    return w.op("SET_PERSON_GROUP_FIELD", w.group(), {"field": "parent_id", "value": w.group()}, 0)


def _create_argument(w: World) -> Envelope:
    return w.argument_op(sources=[source(w.work())], targets=[position_target(w.position())])


def _quoting(w: World) -> list[dict[str, Any]]:
    work_id, asset_id, document = w.book()
    passage = w.passage_op(asset_id, document)
    w.acked(passage)
    return [{**source(work_id), "passage_id": passage["entity_id"]}]


def _create_quoting(w: World) -> Envelope:
    return w.argument_op(sources=_quoting(w))


def _cite_quoting(w: World) -> Envelope:
    return w.op("SET_ARGUMENT_SOURCES", w.argument(), {"sources": _quoting(w)}, 0)


def _rebuttal(argument_id: str) -> dict[str, Any]:
    return {"type": "argument", "id": argument_id, "verdict_id": "opposes"}


def _create_rebuttal(w: World) -> Envelope:
    return w.argument_op(targets=[_rebuttal(w.argument())])


def _retarget_as_rebuttal(w: World) -> Envelope:
    return w.op("SET_ARGUMENT_TARGETS", w.argument(), {"targets": [_rebuttal(w.argument())]}, 0)


def _correct_from_annotation(w: World) -> Envelope:
    work_id, asset_id, document = w.book()
    annotation_id = "ann-" + uuid.uuid4().hex[:8]
    w.acked(w.annotation_op("CREATE_PDF_ANNOTATION", work_id, annotation_id, None))
    earlier = w.passage_op(asset_id, document)
    w.acked(earlier)
    return w.passage_op(asset_id, document, annotation_id=annotation_id, corrects_passage_id=earlier["entity_id"])


def _create_subquestion(w: World) -> Envelope:
    project_id, parent_id = w.question()
    return w.op("CREATE_PROJECT_QUESTION", generate("RQ"), question_payload(project_id, parent_id))


def _reparent_question(w: World) -> Envelope:
    project_id, question_id = w.question()
    _, parent_id = w.question(project_id)
    return w.op("SET_PROJECT_QUESTION_FIELDS", question_id,
                {"project_id": project_id, "fields": {"parent_question_id": parent_id}}, 0)


def _move_question_after(w: World) -> Envelope:
    project_id, first = w.question()
    w.question(project_id)
    _, third = w.question(project_id)
    return w.op("MOVE_PROJECT_QUESTION", third, {"project_id": project_id, "after_question_id": first,
                                                 "kind": None})


def _link_to(kind: str) -> Builder:
    def build(w: World) -> Envelope:
        project_id, question_id = w.question()
        targets = {"work": w.work, "person": w.person, "concept": w.concept, "position": w.position,
                   "argument": w.argument, "question": lambda: w.question()[1], "passage": w.passage,
                   "note": w.note}
        payload = link_payload(project_id, targets[kind](), question_id)
        payload["target"]["type"] = kind
        return w.op("CREATE_PROJECT_LINK", generate("RL"), payload)

    build.__name__ = "_link_to_" + kind
    return build


# The envelopes the sweep sends for an operation; the ledger case's change by default.
BUILDERS: dict[str, tuple[Builder, ...]] = {
    "CREATE_PASSAGE": (_correct_from_annotation,),
    "CREATE_WORK": (_create_work_filed,),
    "CREATE_FOLDER": (_create_child_folder,),
    "CREATE_PERSON_GROUP": (_create_child_group,),
    "SET_FOLDER_FIELD": (BY_OPERATION["SET_FOLDER_FIELD"].change, _move_folder),
    "SET_PERSON_GROUP_FIELD": (BY_OPERATION["SET_PERSON_GROUP_FIELD"].change, _move_group),
    "CREATE_ARGUMENT": (_create_argument, _create_rebuttal, _create_quoting),
    "SET_ARGUMENT_SOURCES": (BY_OPERATION["SET_ARGUMENT_SOURCES"].change, _cite_quoting),
    "SET_ARGUMENT_TARGETS": (BY_OPERATION["SET_ARGUMENT_TARGETS"].change, _retarget_as_rebuttal),
    "CREATE_PROJECT_QUESTION": (_create_subquestion,),
    "SET_PROJECT_QUESTION_FIELDS": (BY_OPERATION["SET_PROJECT_QUESTION_FIELDS"].change, _reparent_question),
    "MOVE_PROJECT_QUESTION": (_move_question_after,),
    "CREATE_PROJECT_LINK": tuple(_link_to(kind) for kind in project_rules.TARGET_TYPES),
}

FORBIDDEN = "FORBIDDEN"
Outcome = Union[str, tuple[int, str]]
"""``FORBIDDEN`` (refused, nothing ledgered) or the ledgered ``(status, code)``."""

# Acknowledged with ``changed: false``: a delete of an id this Library does not hold.
_UNCHANGED = (200, "ACKNOWLEDGED")

# What the operation answers when one input names Library B's entity. A create
# that reuses B's id is refused unledgered (the id is taken, by a row this
# caller may not see); any other id B holds answers as an id no Library holds.
EXPECTED: dict[str, dict[str, Outcome]] = {
    "MARK_WORK_OPENED": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_WORK_METADATA_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_WORK_SOURCE": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "CREATE_WORK": {"entity_id": FORBIDDEN, "payload.folder_id": (404, "FOLDER_NOT_FOUND"),
                    "payload.playlist_id": (404, "PLAYLIST_NOT_FOUND"),
                    "payload.roles[].person_id": (404, "PERSON_NOT_FOUND")},
    "DELETE_WORK": {"entity_id": _UNCHANGED},
    "MERGE_WORKS": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.target_work_id": (404, "ENTITY_NOT_FOUND")},
    "SET_WORK_RESEARCH_NOTE": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_WORK_PRIVATE_NOTE": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "ADD_WORK_PERSON_ROLE": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.person_id": (404, "PERSON_NOT_FOUND")},
    "REMOVE_WORK_PERSON_ROLE": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                                "payload.person_id": (404, "PERSON_NOT_FOUND")},
    "SET_WORK_PERSON_ROLE_CREDIT": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                                    "payload.person_id": (404, "PERSON_NOT_FOUND")},
    "CREATE_PDF_ANNOTATION": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_PDF_ANNOTATION": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.annotation_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE_PDF_ANNOTATION": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.annotation_id": _UNCHANGED},
    "ADD_WORK_TAG": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.tag_id": (404, "ENTITY_NOT_FOUND")},
    "REMOVE_WORK_TAG": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.tag_id": (404, "ENTITY_NOT_FOUND")},
    "ADD_FOLDER_TAG": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.tag_id": (404, "ENTITY_NOT_FOUND")},
    "REMOVE_FOLDER_TAG": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.tag_id": (404, "ENTITY_NOT_FOUND")},
    "SET_WORK_FOLDER": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.folder_id": (404, "FOLDER_NOT_FOUND")},
    "SET_WORK_PLAYLIST": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.playlist_id": (404, "PLAYLIST_NOT_FOUND")},
    "CREATE_TAG": {"entity_id": FORBIDDEN},
    "SET_TAG_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE_TAG": {"entity_id": _UNCHANGED},
    "MERGE_TAG": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.target_tag_id": (404, "ENTITY_NOT_FOUND")},
    "CREATE_FOLDER": {"entity_id": FORBIDDEN, "payload.parent_id": (404, "PARENT_NOT_FOUND")},
    "SET_FOLDER_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                         "payload.value(parent_id)": (404, "PARENT_NOT_FOUND")},
    "DELETE_FOLDER": {"entity_id": _UNCHANGED},
    "CREATE_PLAYLIST": {"entity_id": FORBIDDEN},
    "SET_PLAYLIST_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "REORDER_PLAYLIST_ITEMS": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.work_ids": _UNCHANGED},
    "DELETE_PLAYLIST": {"entity_id": _UNCHANGED},
    "CREATE_PERSON": {"entity_id": FORBIDDEN},
    "DELETE_PERSON": {"entity_id": _UNCHANGED},
    "SET_PERSON_METADATA_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "CREATE_PERSON_GROUP": {"entity_id": FORBIDDEN, "payload.parent_id": (404, "PARENT_NOT_FOUND")},
    "SET_PERSON_GROUP_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                               "payload.value(parent_id)": (404, "PARENT_NOT_FOUND")},
    "ADD_PERSON_GROUP_MEMBER": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                                "payload.person_id": (404, "PERSON_NOT_FOUND")},
    "REMOVE_PERSON_GROUP_MEMBER": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                                   "payload.person_id": (404, "PERSON_NOT_FOUND")},
    "DELETE_PERSON_GROUP": {"entity_id": _UNCHANGED},
    "CREATE_CONCEPT": {"entity_id": FORBIDDEN},
    "SET_CONCEPT_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_CONCEPT_IDENTITY": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_CONCEPT_PARENTS": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.parent_ids": (404, "PARENT_NOT_FOUND")},
    "DELETE_CONCEPT": {"entity_id": _UNCHANGED},
    "CREATE_PASSAGE": {"entity_id": FORBIDDEN, "payload.asset_id": (404, "SOURCE_NOT_FOUND"),
                       "payload.annotation_id": (404, "ANNOTATION_NOT_FOUND"),
                       "payload.corrects_passage_id": (404, "CORRECTED_PASSAGE_NOT_FOUND")},
    "SET_PASSAGE_FIELDS": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE_PASSAGE": {"entity_id": _UNCHANGED},
    "CREATE_POSITION": {"entity_id": FORBIDDEN},
    "SET_POSITION_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE_POSITION": {"entity_id": _UNCHANGED},
    "CREATE_NOTE": {"entity_id": FORBIDDEN},
    "SET_NOTE_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE_NOTE": {"entity_id": _UNCHANGED},
    "CREATE_ARGUMENT": {"entity_id": FORBIDDEN, "payload.sources[].work_id": (404, "WORK_NOT_FOUND"),
                        "payload.sources[].passage_id": (404, "ARGUMENT_SOURCE_PASSAGE_NOT_FOUND"),
                        "payload.targets[].id(position)": (404, "POSITION_NOT_FOUND"),
                        "payload.targets[].id(argument)": (404, "TARGET_NOT_FOUND")},
    "SET_ARGUMENT_FIELD": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "SET_ARGUMENT_SOURCES": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                             "payload.sources[].work_id": (404, "WORK_NOT_FOUND"),
                             "payload.sources[].passage_id": (404, "ARGUMENT_SOURCE_PASSAGE_NOT_FOUND")},
    "SET_ARGUMENT_TARGETS": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                             "payload.targets[].id(position)": (404, "POSITION_NOT_FOUND"),
                             "payload.targets[].id(argument)": (404, "TARGET_NOT_FOUND")},
    "DELETE_ARGUMENT": {"entity_id": _UNCHANGED},
    "CREATE_PROJECT": {"entity_id": FORBIDDEN},
    "SET_PROJECT_FIELDS": {"entity_id": (404, "ENTITY_NOT_FOUND")},
    "DELETE_PROJECT": {"entity_id": _UNCHANGED},
    "CREATE_PROJECT_QUESTION": {"entity_id": FORBIDDEN, "payload.project_id": (404, "PROJECT_NOT_FOUND"),
                                "payload.parent_question_id": (400, "PARENT_NOT_FOUND")},
    "SET_PROJECT_QUESTION_FIELDS": {"entity_id": (404, "ENTITY_NOT_FOUND"),
                                    "payload.project_id": (404, "ENTITY_NOT_FOUND"),
                                    "payload.fields.parent_question_id": (400, "PARENT_NOT_FOUND")},
    "MOVE_PROJECT_QUESTION": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.project_id": (404, "ENTITY_NOT_FOUND"),
                              "payload.after_question_id": (409, "ORDER_CHANGED")},
    "DELETE_PROJECT_QUESTION": {"entity_id": _UNCHANGED, "payload.project_id": _UNCHANGED},
    "CREATE_PROJECT_LINK": {"entity_id": FORBIDDEN, "payload.project_id": (404, "PROJECT_NOT_FOUND"),
                            "payload.question_id": (404, "QUESTION_NOT_FOUND"),
                            **{f"payload.target.id({kind})": (404, "TARGET_NOT_FOUND")
                               for kind in project_rules.TARGET_TYPES}},
    "SET_PROJECT_LINK_FIELDS": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.project_id": (404, "ENTITY_NOT_FOUND")},
    "MOVE_PROJECT_LINK": {"entity_id": (404, "ENTITY_NOT_FOUND"), "payload.project_id": (404, "ENTITY_NOT_FOUND"),
                          "payload.passage_id": (404, "TARGET_NOT_FOUND")},
    "DELETE_PROJECT_LINK": {"entity_id": _UNCHANGED, "payload.project_id": _UNCHANGED},
}


class CrossLibrarySyncTests(LedgerTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.other: Actor = self.other_actor()

    @contextmanager
    def acting(self, actor: Actor) -> Iterator[None]:
        """Run builders as ``actor``: its context, its device, its Library."""
        saved = (self.actor, self.device)
        self.actor, self.device = actor, str(actor.device_id)
        token = facade_context.bind(actor.context)
        try:
            yield
        finally:
            facade_context.unbind(token)
            self.actor, self.device = saved

    def same_device_elsewhere(self) -> Actor:
        """A's user and device, signed in to a second Library where the user is also an owner."""
        library_id = "LIB-" + uuid.uuid4().hex.upper()
        self.sql("INSERT INTO prks.libraries (id, name) VALUES (%s, 'Second')", (library_id,))
        self.sql("INSERT INTO prks.library_memberships (library_id, user_id, role) VALUES (%s, %s, 'owner')",
                 (library_id, self.actor.user_id))
        new = self.db.command(lambda tx: sessions.create_session(tx, user_id=self.actor.user_id,
                                                                  library_id=library_id))
        valid = sessions.resolve_session(self.db, new.token.reveal())
        assert valid is not None
        ctx = RequestContext.for_session(valid, epoch=1, device_id=self.actor.device_id)
        return Actor(library_id, self.actor.user_id, self.actor.device_id, ctx)

    def builders(self, operation: str) -> tuple[Builder, ...]:
        return BUILDERS.get(operation, (BY_OPERATION[operation].change,))

    def pair(self, operation: str, build: Builder) -> tuple[Envelope, Envelope]:
        """The envelope built in Library B (a create applied there) and the one built in A."""
        with self.acting(self.other):
            theirs = build(World(self))
            if operation.startswith("CREATE_"):
                World(self).acked(theirs)
        return theirs, build(World(self))

    def crossed(self, mine: Envelope, theirs: Envelope, name: str, found: dict[str, Path]) -> Envelope:
        data = copy.deepcopy(mine)
        data["op_id"] = str(uuid.uuid4())
        for each, path in found.items():
            if each == name or _FOLLOWS.get(each) == name:
                _set(data, path, copy.deepcopy(_get(theirs, path)))
        return data

    def nowhere(self, theirs: Envelope, name: str, found: dict[str, Path]) -> Envelope:
        """``theirs`` with the ``name`` input (and what follows it) set to ids that no Library holds."""
        data = copy.deepcopy(theirs)
        value = _missing(_get(theirs, found[name]))
        for each, path in found.items():
            if each == name or _FOLLOWS.get(each) == name:
                _set(data, path, copy.deepcopy(value))
        return data

    def assert_outcome(self, expected: Outcome, mine: Envelope, theirs: Envelope, name: str,
                       found: dict[str, Path]) -> None:
        data = self.crossed(mine, theirs, name, found)
        answer, effect = self.observe(self.send, data)
        self.assertEqual((effect.tables, effect.moved, effect.devices, effect.changed_ledger),
                         (frozenset(), {}, frozenset(), frozenset()), "the call changed a Library")
        if expected == FORBIDDEN:
            self.assertIsInstance(answer, AccessRefused, answer)
            self.assertIs(answer.refusal, Refusal.FORBIDDEN)
            self.assertEqual(effect.new_ledger, frozenset())
            return
        self.assertNotIsInstance(answer, AccessRefused, answer)
        self.assertEqual((answer[0], answer[1]["code"]), expected, answer)
        if expected == _UNCHANGED:
            self.assertIs(answer[1].get("changed"), False, answer)
        self.assert_one_ledger_row(data, answer, effect)
        # The request MAY echo the crossed id. Nothing else of B may come back:
        # the answer MUST equal the answer for an id that no Library holds.
        echoed = _strings(_get(theirs, found[name]))
        foreign = _strings(theirs) - _strings(mine) - echoed
        self.assertEqual({each for each in foreign if each in json.dumps(answer[1])}, set(),
                         "the answer names another Library's data")
        missing = self.nowhere(theirs, name, found)
        unknown = self.crossed(mine, missing, name, found)
        status, result = self.send(unknown)
        self.assertEqual(
            (answer[0], _masked(answer[1], echoed, data["op_id"])),
            (status, _masked(result, _strings(_get(missing, found[name])), unknown["op_id"])),
            "the answer differs from the answer for an id that no Library holds")

    def test_another_librarys_id_gets_the_operations_answer_and_changes_nothing_else(self) -> None:
        for operation in sorted(protocol.supported_operations()):
            for build in self.builders(operation):
                theirs, mine = self.pair(operation, build)
                found = inputs(mine)
                for name, path in found.items():
                    if name in _FOLLOWS:
                        continue
                    with self.subTest(operation=operation, input=name):
                        self.assertNotEqual(_get(theirs, path), _get(mine, path))
                        self.assert_outcome(EXPECTED[operation][name], mine, theirs, name, found)
                with self.subTest(operation=operation, control=build.__name__):
                    status, result = self.send(mine)
                    self.assertEqual((status, result["code"]), (200, "ACKNOWLEDGED"), result)
                    self.assertIs(result.get("changed", True), True, result)

    def test_a_dependency_acknowledged_in_another_library_unlocks_nothing(self) -> None:
        # One user and one device hold both Libraries: only the Library tells the two ledgers apart.
        with self.acting(self.same_device_elsewhere()):
            w = World(self)
            theirs = w.op("MARK_WORK_OPENED", w.work(), {})
            w.acked(theirs)
        w = World(self)
        work = w.work()
        self.assertEqual(theirs["device_id"], self.device)
        answer, effect = self.observe(self.send, w.op("MARK_WORK_OPENED", work, {}, depends_on=[theirs["op_id"]]))
        self.assertEqual(answer, (400, {"code": "UNSATISFIED_DEPENDENCY"}))
        self.assertTrue(effect.empty, effect)
        mine = w.op("MARK_WORK_OPENED", work, {})
        w.acked(mine)
        w.acked(w.op("MARK_WORK_OPENED", work, {}, depends_on=[mine["op_id"]]))

    def test_every_identifier_input_has_a_case(self) -> None:
        for operation in sorted(protocol.supported_operations()):
            case = BY_OPERATION[operation]
            swept: set[str] = set()
            for build in self.builders(operation):
                swept |= set(inputs(build(World(self)))) - set(_FOLLOWS)
            derived = set(swept)
            for build in (case.change, case.unchanged, case.refused):
                if build is not None:
                    data = build(World(self))
                    derived |= set(inputs(data)) - set(_FOLLOWS)
                    derived |= vocabulary_ids(operation, data)
            with self.subTest(operation=operation):
                self.assertEqual(derived - swept, set(), "add a sweep envelope that names each identifier input")
                self.assertEqual(set(EXPECTED.get(operation, {})), swept,
                                 "each identifier input needs exactly one expected cross-Library answer")
        self.assertEqual(set(EXPECTED) - protocol.supported_operations(), set())
