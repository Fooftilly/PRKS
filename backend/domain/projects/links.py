"""A Project's references to research records (#315).

A link names exactly one Work, Person, Concept, Position, Argument,
question, Passage or Note by id, never a copy of it; the detail read joins the
record's current label. A Passage link reads the quote, the Work and the
captured page labels from the Passage (docs/passages.md). A link without ``question_id`` is a Project-level
association (role ``related``); a question's link is ``related``,
``supports`` or ``contrary`` evidence, or ``answer``. ``note`` is the
researcher's reading of the record and ``locator`` the pages or section of a
Work. A Passage is its own place in the Work and takes no ``locator``.

**Identity.** One Project holds one link per (question, role, record,
locator); adding it again answers the stored link, so an add is idempotent.
An add that matches a stored link but carries another note is refused.

**Revision.** A link's ``revision`` advances on every change: an edit, and a
merge that re-points it or joins a note into it. An edit names the revision
it opened on; any other is ``revision_conflict`` (409).

**Concurrency.** An add holds the Project (``projects.lock``) and runs
SERIALIZABLE: a Work or Person merge reads the links of the record it
merges away as a set (``works/merge.py`` ``PEER_WRITERS``).

**Merges.** :func:`move_work` and :func:`move_person` re-point the links of
a record merged away onto the record kept, inside the merge's transaction.
A link that becomes equal to one the kept record already has collapses into
it, keeping both notes. :func:`long_note` refuses a merge before it starts
when the joined notes would pass the note limit.
"""

from __future__ import annotations

from typing import Any, LiteralString, Optional

from backend.domain.identity.library_scope import LibraryScope
from backend.domain.projects import projects, questions, rules
from backend.domain.projects.rules import ProjectError

NOT_FOUND = ("link_not_found", "Link not found.", 404)
TARGET_NOT_FOUND = ("target_not_found", "The linked record does not exist.", 404)
TOO_MANY = ("too_many_links", "This Research Project has the maximum number of links.", 409)
PROJECT_ROLE = ("invalid_role", "A link of the Research Project itself is always related.", 400)
LOCATOR_NOT_WORK = ("invalid_locator", "Only a link to a Work has a locator.", 400)
SELF_LINK = ("invalid_target", "A question cannot link to itself.", 400)
DUPLICATE = ("duplicate_link", "This Research Project already has that link.", 409)
NOT_PASSAGE = ("invalid_target", "Only a link to a Passage moves to a correction.", 400)
NOT_A_CORRECTION = ("not_a_correction", "A link moves only to a Passage that corrects its Passage.", 400)
CHANGED_ELSEWHERE = ("revision_conflict",
                     "This link changed in another tab, on another device or by a merge after you started editing.",
                     409)
NOTE_SEPARATOR = "\n\n---\n\n"

_TARGET_SELECT: LiteralString = """
CASE WHEN l.work_id IS NOT NULL THEN 'work'
     WHEN l.person_id IS NOT NULL THEN 'person'
     WHEN l.concept_id IS NOT NULL THEN 'concept'
     WHEN l.position_id IS NOT NULL THEN 'position'
     WHEN l.argument_id IS NOT NULL THEN 'argument'
     WHEN l.passage_id IS NOT NULL THEN 'passage'
     WHEN l.note_id IS NOT NULL THEN 'note'
     ELSE 'question' END AS target_type,
COALESCE(l.work_id, l.person_id, l.concept_id, l.position_id, l.argument_id, l.linked_question_id,
         l.passage_id, l.note_id) AS target_id,
COALESCE(w.title, NULLIF(btrim(pe.first_name || ' ' || pe.last_name), ''), c.name, po.name, a.name,
         tq.statement, NULLIF(ps.title, ''), left(ps.quote, %(passage_label_chars)s), n.title, '') AS target_label,
COALESCE(a.kind, tq.kind) AS target_kind,
tq.project_id AS target_project_id,
tp.title AS target_project_title,
ps.title AS passage_title, ps.quote AS passage_quote, ps.work_id AS passage_work_id, pw.title AS passage_work_title,
ps.asset_id AS passage_asset_id, ps.page_index_start, ps.page_index_end, ps.page_label_start, ps.page_label_end,
CASE WHEN ps.capture_method = 'reader_text' THEN ps.capture_detail->>'chapter' END AS passage_chapter,
pa.state AS passage_asset_state, COALESCE(pm.primary_asset_id = ps.asset_id, false) AS passage_asset_primary,
ps.source_sha256 AS passage_source_sha256,
CASE WHEN ps.source_sha256 IS NOT DISTINCT FROM pa.document_sha256 THEN 'current' ELSE 'replaced' END
  AS passage_source_state
"""
_TARGET_JOINS: LiteralString = """
LEFT JOIN prks.works w ON w.library_id = l.library_id AND w.id = l.work_id
LEFT JOIN prks.persons pe ON pe.library_id = l.library_id AND pe.id = l.person_id
LEFT JOIN prks.concepts c ON c.library_id = l.library_id AND c.id = l.concept_id
LEFT JOIN prks.positions po ON po.library_id = l.library_id AND po.id = l.position_id
LEFT JOIN prks.arguments a ON a.library_id = l.library_id AND a.id = l.argument_id
LEFT JOIN prks.research_questions tq ON tq.library_id = l.library_id AND tq.id = l.linked_question_id
LEFT JOIN prks.research_projects tp ON tp.library_id = tq.library_id AND tp.id = tq.project_id
LEFT JOIN prks.passages ps ON ps.library_id = l.library_id AND ps.id = l.passage_id
LEFT JOIN prks.works pw ON pw.library_id = ps.library_id AND pw.id = ps.work_id
LEFT JOIN prks.assets pa ON pa.library_id = ps.library_id AND pa.id = ps.asset_id
LEFT JOIN prks.manifestations pm ON pm.library_id = pw.library_id AND pm.id = pw.primary_manifestation_id
LEFT JOIN prks.notes n ON n.library_id = l.library_id AND n.id = l.note_id
"""
_COLUMNS: LiteralString = """
l.id, l.question_id, l.role, l.locator, l.note, l.revision,
to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
to_char(l.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS updated_at,
""" + _TARGET_SELECT
_OF_PROJECT_SQL: LiteralString = (
    "SELECT " + _COLUMNS + " FROM prks.research_project_links l" + _TARGET_JOINS
    + " WHERE l.library_id = %(library_id)s AND l.project_id = %(project_id)s"
    " ORDER BY l.created_at, l.id COLLATE \"C\""
)
_ONE_SQL: LiteralString = """
SELECT id, question_id, role, work_id, person_id, concept_id, position_id, argument_id, linked_question_id,
       passage_id, note_id, locator, note, revision
FROM prks.research_project_links
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(link_id)s
FOR UPDATE
"""
_COUNT_SQL: LiteralString = """
SELECT count(*) AS n FROM prks.research_project_links
WHERE library_id = %(library_id)s AND project_id = %(project_id)s
"""
_EXISTS_SQL: dict[str, LiteralString] = {
    "work": "SELECT 1 AS found FROM prks.works WHERE library_id = %(library_id)s AND id = %(target_id)s FOR KEY SHARE",
    "person": "SELECT 1 AS found FROM prks.persons WHERE library_id = %(library_id)s AND id = %(target_id)s"
              " FOR KEY SHARE",
    "concept": "SELECT 1 AS found FROM prks.concepts WHERE library_id = %(library_id)s AND id = %(target_id)s"
               " FOR KEY SHARE",
    "position": "SELECT 1 AS found FROM prks.positions WHERE library_id = %(library_id)s AND id = %(target_id)s"
                " FOR KEY SHARE",
    "argument": "SELECT 1 AS found FROM prks.arguments WHERE library_id = %(library_id)s AND id = %(target_id)s"
                " FOR KEY SHARE",
    "question": "SELECT 1 AS found FROM prks.research_questions WHERE library_id = %(library_id)s"
                " AND id = %(target_id)s FOR KEY SHARE",
    "passage": "SELECT 1 AS found FROM prks.passages WHERE library_id = %(library_id)s AND id = %(target_id)s"
               " FOR KEY SHARE",
    "note": "SELECT 1 AS found FROM prks.notes WHERE library_id = %(library_id)s AND id = %(target_id)s"
            " FOR KEY SHARE",
}
_INSERT_SQL: LiteralString = """
INSERT INTO prks.research_project_links
  (library_id, id, project_id, question_id, role, work_id, person_id, concept_id, position_id, argument_id,
   linked_question_id, passage_id, note_id, locator, note)
VALUES (%(library_id)s, %(link_id)s, %(project_id)s, %(question_id)s, %(role)s, %(work_id)s, %(person_id)s,
        %(concept_id)s, %(position_id)s, %(argument_id)s, %(linked_question_id)s, %(passage_id)s, %(note_id)s,
        %(locator)s, %(note)s)
ON CONFLICT DO NOTHING
RETURNING id
"""
_HELD_SQL: LiteralString = """
SELECT 1 AS found FROM prks.research_project_links
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(link_id)s
"""
_FIND_SQL: LiteralString = """
SELECT id, note FROM prks.research_project_links
WHERE library_id = %(library_id)s AND project_id = %(project_id)s
  AND question_id IS NOT DISTINCT FROM %(question_id)s AND role = %(role)s
  AND work_id IS NOT DISTINCT FROM %(work_id)s AND person_id IS NOT DISTINCT FROM %(person_id)s
  AND concept_id IS NOT DISTINCT FROM %(concept_id)s AND position_id IS NOT DISTINCT FROM %(position_id)s
  AND argument_id IS NOT DISTINCT FROM %(argument_id)s
  AND linked_question_id IS NOT DISTINCT FROM %(linked_question_id)s
  AND passage_id IS NOT DISTINCT FROM %(passage_id)s AND note_id IS NOT DISTINCT FROM %(note_id)s
  AND locator = %(locator)s
"""
_UPDATE_SQL: LiteralString = """
UPDATE prks.research_project_links
SET role = %(role)s, locator = %(locator)s, note = %(note)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(link_id)s
"""
_CORRECTS_SQL: LiteralString = """
SELECT corrects_passage_id FROM prks.passages WHERE library_id = %(library_id)s AND id = %(target_id)s
FOR KEY SHARE
"""
_MOVE_SQL: LiteralString = """
UPDATE prks.research_project_links SET passage_id = %(passage_id)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(link_id)s
"""
_DELETE_SQL: LiteralString = """
DELETE FROM prks.research_project_links
WHERE library_id = %(library_id)s AND project_id = %(project_id)s AND id = %(link_id)s
"""
_REFERENCES_SQL: dict[str, LiteralString] = {
    column: """
SELECT l.id AS link_id, l.role, l.question_id, q.statement AS question_statement, q.kind AS question_kind,
       p.id AS project_id, p.title AS project_title, p.state AS project_state
FROM prks.research_project_links l
JOIN prks.research_projects p ON p.library_id = l.library_id AND p.id = l.project_id
LEFT JOIN prks.research_questions q ON q.library_id = l.library_id AND q.id = l.question_id
WHERE l.library_id = %(library_id)s AND l.""" + column + """ = %(target_id)s
ORDER BY p.title COLLATE prks.name_order,
         p.id COLLATE "C", q.order_index NULLS FIRST, l.created_at, l.id COLLATE "C"
"""
    for column in (
        "work_id", "person_id", "concept_id", "position_id", "argument_id", "linked_question_id", "passage_id",
        "note_id")
}


def _wire(row: dict[str, Any]) -> dict[str, Any]:
    target = {"type": row["target_type"], "id": row["target_id"], "label": row["target_label"]}
    if row["target_kind"] is not None:
        target["kind"] = row["target_kind"]
    if row["target_project_id"] is not None:
        target["project_id"] = row["target_project_id"]
        target["project_title"] = row["target_project_title"]
    if row["target_type"] == "passage":
        target["passage"] = {
            "title": row["passage_title"], "quote": row["passage_quote"], "work_id": row["passage_work_id"],
            "work_title": row["passage_work_title"], "asset_id": row["passage_asset_id"],
            "asset_state": row["passage_asset_state"], "asset_primary": row["passage_asset_primary"],
            "source_sha256": row["passage_source_sha256"],
            "source_state": row["passage_source_state"],
            "page_index_start": row["page_index_start"], "page_index_end": row["page_index_end"],
            "page_label_start": row["page_label_start"], "page_label_end": row["page_label_end"],
            "chapter": row["passage_chapter"]}
    return {"id": row["id"], "question_id": row["question_id"], "role": row["role"], "target": target,
            "locator": row["locator"], "note": row["note"], "revision": row["revision"],
            "created_at": row["created_at"], "updated_at": row["updated_at"]}


def of_project(scope: LibraryScope, project_id: str) -> list[dict[str, Any]]:
    return [_wire(dict(row)) for row in scope.execute(
        _OF_PROJECT_SQL, {"project_id": project_id, "passage_label_chars": rules.PASSAGE_LABEL_CHARS})]


def _target_columns(target_type: str, target_id: str) -> dict[str, Optional[str]]:
    columns: dict[str, Optional[str]] = {column: None for column in rules.TARGET_COLUMNS.values()}
    columns[rules.TARGET_COLUMNS[target_type]] = target_id
    return columns


def parse(body: dict[str, Any]) -> dict[str, Any]:
    """The link ``body`` describes, canonical; refuses what no stored state can allow."""
    target_type, target_id = rules.link_target(body.get("target"))
    question_id = body.get("question_id")
    if question_id is not None and (not isinstance(question_id, str) or not question_id.strip()):
        raise ProjectError("invalid_question", "question_id must be a question id.")
    question_id = question_id.strip() if isinstance(question_id, str) else None
    role = rules.choice(body.get("role", "related"), field="role", allowed=rules.LINK_ROLES)
    locator = rules.locator(body.get("locator"))
    note = rules.link_note(body.get("note"))
    if question_id is None and role != "related":
        raise projects.refuse(PROJECT_ROLE)
    if locator and target_type != "work":
        raise projects.refuse(LOCATOR_NOT_WORK)
    if target_type == "question" and target_id == question_id:
        raise projects.refuse(SELF_LINK)
    return {"question_id": question_id, "role": role, "locator": locator, "note": note,
            "target_type": target_type, "target_id": target_id}


def store(scope: LibraryScope, project_id: str, link_id: str, new: dict[str, Any]) -> tuple[bool, str]:
    """Store the parsed link ``new``; ``(created, the stored link's id)``. The caller holds the Project.

    The same link again (question, role, record and locator) creates nothing
    and answers the stored link's id, and so does an id the Project already
    holds. Raises :class:`~backend.domain.projects.projects.ForeignId` for
    an id held elsewhere.
    """
    if projects.usable(link_id) and scope.execute(
            _HELD_SQL, {"project_id": project_id, "link_id": link_id}).fetchone() is not None:
        return False, link_id
    question_id, target_type, target_id = new["question_id"], new["target_type"], new["target_id"]
    if question_id is not None and questions.one(scope, project_id, question_id) is None:
        raise projects.refuse(questions.NOT_FOUND)
    if not projects.usable(target_id) or scope.execute(
            _EXISTS_SQL[target_type], {"target_id": target_id}).fetchone() is None:
        raise projects.refuse(TARGET_NOT_FOUND)
    count = scope.execute(_COUNT_SQL, {"project_id": project_id}).fetchone()
    assert count is not None
    values = {"project_id": project_id, "question_id": question_id, "role": new["role"], "locator": new["locator"],
              **_target_columns(target_type, target_id)}
    stored = scope.execute(_FIND_SQL, values).fetchone()
    if stored is not None:
        if new["note"] and new["note"] != stored["note"]:
            raise projects.refuse(DUPLICATE)
        return False, str(stored["id"])
    if int(count["n"]) >= rules.LINKS_MAX:
        raise projects.refuse(TOO_MANY)
    if scope.execute(_INSERT_SQL, {**values, "link_id": link_id, "note": new["note"]}).fetchone() is None:
        raise projects.ForeignId(link_id)
    return True, link_id


def add(scope: LibraryScope, project_id: str, link_id: str, body: dict[str, Any]) -> tuple[bool, dict[str, Any]]:
    """Add the link ``body`` describes; ``(created, the Project's detail)``.

    The same link again (question, role, record and locator) creates nothing.
    """
    new = parse(body)
    projects.lock(scope, project_id)
    created, _ = store(scope, project_id, link_id, new)
    return created, projects.detail_or_refuse(scope, project_id)


def changes_of(body: dict[str, Any]) -> dict[str, str]:
    """The canonical role, locator and note ``body`` names; refuses none."""
    changes: dict[str, str] = {}
    if "role" in body:
        changes["role"] = rules.choice(body["role"], field="role", allowed=rules.LINK_ROLES)
    if "locator" in body:
        changes["locator"] = rules.locator(body["locator"])
    if "note" in body:
        changes["note"] = rules.link_note(body["note"])
    if not changes:
        raise ProjectError("nothing_to_update", "Nothing to update.")
    return changes


def held(scope: LibraryScope, project_id: str, link_id: str) -> Optional[dict[str, Any]]:
    """The link, held ``FOR UPDATE``; None when the Project has none."""
    if not projects.usable(link_id):
        return None
    found = scope.execute(_ONE_SQL, {"project_id": project_id, "link_id": link_id}).fetchone()
    return None if found is None else dict(found)


def write(scope: LibraryScope, project_id: str, current: dict[str, Any], changes: dict[str, str]) -> bool:
    """Apply ``changes`` to the link held as ``current``; True when it changed. The caller holds the Project."""
    before = {"role": current["role"], "locator": current["locator"], "note": current["note"]}
    after = {**before, **changes}
    if after == before:
        return False
    if current["question_id"] is None and after["role"] != "related":
        raise projects.refuse(PROJECT_ROLE)
    if after["locator"] and current["work_id"] is None:
        raise projects.refuse(LOCATOR_NOT_WORK)
    if (after["role"], after["locator"]) != (current["role"], current["locator"]):
        # A Work or Person merge holds its records FOR UPDATE while it repoints links onto the target key.
        for target_type, column in rules.TARGET_COLUMNS.items():
            if current[column] is not None:
                scope.execute(_EXISTS_SQL[target_type], {"target_id": current[column]})
        twin = scope.execute(_FIND_SQL, {
            "project_id": project_id, "question_id": current["question_id"], "role": after["role"],
            "locator": after["locator"],
            **{column: current[column] for column in rules.TARGET_COLUMNS.values()}}).fetchone()
        if twin is not None:
            raise projects.refuse(DUPLICATE)
    scope.execute(_UPDATE_SQL, {"project_id": project_id, "link_id": current["id"], **after})
    return True


def move_to_correction(scope: LibraryScope, project_id: str, current: dict[str, Any], passage_id: str) -> bool:
    """Point the Passage link held as ``current`` at ``passage_id``, a Passage that corrects its Passage.

    True when it changed. The role, the question and the note stay. The
    caller holds the Project.
    """
    if current["passage_id"] is None:
        raise projects.refuse(NOT_PASSAGE)
    if current["passage_id"] == passage_id:
        return False
    found = scope.execute(_CORRECTS_SQL, {"target_id": passage_id}).fetchone() if projects.usable(
        passage_id) else None
    if found is None:
        raise projects.refuse(TARGET_NOT_FOUND)
    if found["corrects_passage_id"] != current["passage_id"]:
        raise projects.refuse(NOT_A_CORRECTION)
    twin = scope.execute(_FIND_SQL, {
        "project_id": project_id, "question_id": current["question_id"], "role": current["role"],
        "locator": current["locator"],
        **{column: None for column in rules.TARGET_COLUMNS.values()}, "passage_id": passage_id}).fetchone()
    if twin is not None:
        raise projects.refuse(DUPLICATE)
    scope.execute(_MOVE_SQL, {"project_id": project_id, "link_id": current["id"], "passage_id": passage_id})
    return True


def update(scope: LibraryScope, project_id: str, link_id: str, base_revision: Any,
           body: dict[str, Any]) -> dict[str, Any]:
    """Change the role, locator or note sent, on the revision the editor opened; the Project's detail."""
    base = rules.base_revision(base_revision)
    changes = changes_of(body)
    projects.lock(scope, project_id)
    current = held(scope, project_id, link_id)
    if current is None:
        raise projects.refuse(NOT_FOUND)
    if base != int(current["revision"]):
        raise projects.refuse(CHANGED_ELSEWHERE)
    write(scope, project_id, current, changes)
    return projects.detail_or_refuse(scope, project_id)


def remove(scope: LibraryScope, project_id: str, link_id: str) -> bool:
    """Remove the link (never its record); False when it is gone. The caller holds the Project."""
    if not projects.usable(link_id):
        return False
    return scope.execute(_DELETE_SQL, {"project_id": project_id, "link_id": link_id}).rowcount > 0


def delete(scope: LibraryScope, project_id: str, link_id: str) -> dict[str, Any]:
    """Remove the link (never its record); the Project's detail. A missing link is already removed."""
    projects.lock(scope, project_id)
    remove(scope, project_id, link_id)
    return projects.detail_or_refuse(scope, project_id)


def references(scope: LibraryScope, target_type: str, target_id: str) -> list[dict[str, Any]]:
    """Every link to one record, with its Project and question: the record's "In Research Projects"."""
    if target_type not in rules.TARGET_COLUMNS or not projects.usable(target_id):
        return []
    sql = _REFERENCES_SQL[rules.TARGET_COLUMNS[target_type]]
    return [dict(row) for row in scope.execute(sql, {"target_id": target_id})]


# -- merges -------------------------------------------------------------------------

_SOURCE_LINKS_SQL: dict[str, LiteralString] = {
    column: """
SELECT s.id, s.revision, t.id AS twin_id, t.revision AS twin_revision
FROM prks.research_project_links s
LEFT JOIN prks.research_project_links t
  ON t.library_id = s.library_id AND t.project_id = s.project_id
 AND t.question_id IS NOT DISTINCT FROM s.question_id AND t.role = s.role AND t.locator = s.locator
 AND t.""" + column + """ = %(target)s
WHERE s.library_id = %(library_id)s AND s.""" + column + """ = %(source)s
ORDER BY s.id COLLATE "C"
"""
    for column in ("work_id", "person_id")
}
_TWINS_SQL: dict[str, LiteralString] = {
    column: """
SELECT s.project_id, s.id AS source_link, t.id AS target_link, s.note AS source_note, t.note AS target_note
FROM prks.research_project_links s
JOIN prks.research_project_links t
  ON t.library_id = s.library_id AND t.project_id = s.project_id
 AND t.question_id IS NOT DISTINCT FROM s.question_id AND t.role = s.role AND t.locator = s.locator
 AND t.""" + column + """ = %(target)s
WHERE s.library_id = %(library_id)s AND s.""" + column + """ = %(source)s
"""
    for column in ("work_id", "person_id")
}
_MERGE_NOTE_SQL: LiteralString = """
UPDATE prks.research_project_links SET note = %(note)s, revision = revision + 1, updated_at = now()
WHERE library_id = %(library_id)s AND id = %(link_id)s
"""
_DROP_SQL: LiteralString = """
DELETE FROM prks.research_project_links WHERE library_id = %(library_id)s AND id = ANY(%(ids)s)
"""
_REPOINT_SQL: dict[str, LiteralString] = {
    column: "UPDATE prks.research_project_links SET " + column + " = %(target)s, revision = revision + 1,"
            " updated_at = now()"
            " WHERE library_id = %(library_id)s AND " + column + " = %(source)s"
    for column in ("work_id", "person_id")
}


SourceLink = tuple[str, int, Optional[str], Optional[int]]


def source_links(scope: LibraryScope, column: str, source_id: str, target_id: str) -> tuple[SourceLink, ...]:
    """The links a merge will move, part of the merge plan.

    Each is ``(link id, revision, twin id, twin revision)``. The twin is the
    target's equal link, which the source link collapses into. The revisions
    make the plan's token change when an edit changes what the merge does.
    """
    rows = scope.execute(_SOURCE_LINKS_SQL[column], {"source": source_id, "target": target_id})
    return tuple((str(r["id"]), int(r["revision"]), r["twin_id"],
                  None if r["twin_revision"] is None else int(r["twin_revision"])) for r in rows)


def _joined(twin: Any) -> Optional[str]:
    """The note a collapsed link keeps, or None when the kept link's note stays."""
    source_note, target_note = str(twin["source_note"]), str(twin["target_note"])
    if not source_note or source_note == target_note:
        return None
    return source_note if not target_note else target_note + NOTE_SEPARATOR + source_note


def long_note(scope: LibraryScope, column: str, source_id: str, target_id: str) -> Optional[dict[str, Any]]:
    """The first Project and link pair whose notes a merge would join past the note limit, or None."""
    for twin in scope.execute(_TWINS_SQL[column], {"source": source_id, "target": target_id}):
        if len(_joined(twin) or "") > rules.LINK_NOTE_MAX:
            return {"project_id": twin["project_id"], "link_ids": [twin["source_link"], twin["target_link"]]}
    return None


def _move(scope: LibraryScope, column: str, source_id: str, target_id: str) -> None:
    pair = {"source": source_id, "target": target_id}
    dropped: list[str] = []
    for twin in scope.execute(_TWINS_SQL[column], pair).fetchall():
        note = _joined(twin)
        if note is not None:
            scope.execute(_MERGE_NOTE_SQL, {"link_id": twin["target_link"], "note": note})
        dropped.append(str(twin["source_link"]))
    if dropped:
        scope.execute(_DROP_SQL, {"ids": dropped})
    scope.execute(_REPOINT_SQL[column], pair)


def move_work(scope: LibraryScope, source_id: str, target_id: str) -> None:
    """A Work merge: the links of ``source_id`` become links of ``target_id``."""
    _move(scope, "work_id", source_id, target_id)


def move_person(scope: LibraryScope, source_id: str, target_id: str) -> None:
    """A Person merge: the links of ``source_id`` become links of ``target_id``."""
    _move(scope, "person_id", source_id, target_id)
