"""``CREATE_WORK``, ``DELETE_WORK`` and ``MERGE_WORKS`` on PostgreSQL (L-W-1 #628, #1596).

The family's rules (``backend/domain/works/lifecycle_rules.py``), imported:
construction is a video or a Work without a file, its payload is validated and canonicalized by
``canonical_create_payload``, and its source by ``canonical_new_source``,
the boundary ``add_work`` and ``SET_WORK_SOURCE`` share. A create of an id
that already exists is a convergent acknowledgement (``changed: false``)
that reports where the Work is now, also when a target its payload names is
gone; the id is client-minted, so a retry with a new ``op_id`` cannot make a
second Work. Construction runs SERIALIZABLE (§7.1), so two creates of one
id serialize instead of both inserting.

Filing the new Work (its folder, by default the root "Uncategorized"; its
playlist; its roles) writes Organization and People rows, so it goes
through :class:`~backend.sync.families.WorkFiling`, which those lanes
implement. The checks and the result fields are SQLite's: a missing folder,
playlist or person refuses the create before the Work exists.

Deletion carries no base, removes the Work level by level and converges on
absence, through
:func:`backend.domain.works.commands.delete_work`, the command behind
``delete_work_record``. As on SQLite, the first acknowledgement carries the
managed file's path for the caller's cleanup and the ledger keeps only
``code``, ``work_id`` and ``changed``, never a path.

A merge is :func:`backend.domain.works.merge.merge` on the confirmed plan,
SERIALIZABLE. The sync gate holds both Works ``FOR UPDATE`` in id order
first, and answers ``WORK_MERGED`` when either was merged away. A refusal
of the merge (a changed plan, a missing choice, a blocked plan) is terminal
and ledgered: the client previews again and sends a new operation.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, LiteralString, Optional

from backend.domain.works import lifecycle_rules as rules
from backend.db.database import Isolation
from backend.domain.identity.authorization import AccessRefused, Refusal
from backend.domain.identity.library_scope import LibraryScope
from backend.domain.works import commands
from backend.sync.families import Environment, FamilyHandler, Result

_EXISTS: LiteralString = "SELECT 1 FROM prks.works WHERE library_id = %(library_id)s AND id = %(work_id)s"


def new_work(work_id: str, fields: dict[str, Any], identity: Optional[dict[str, Any]]) -> commands.NewWork:
    """The Work ``CREATE_WORK`` writes, as Work, Manifestation and, for a video, stream Asset."""
    from backend.domain.works import new_work as creation

    created = creation.new_work_fields(**{name: fields[name] for name in (
        "title", "status", "abstract", "author_text", "doc_type", "year", "published_date", "urldate",
        "private_notes", *rules.REFERENCE_FIELDS) if name in fields and name != "source_url"})
    asset = identity and commands.NewAsset(
        source=commands.Stream(url=identity["source_url"], provider=identity["provider"],
                               provider_id=identity["provider_id"]),
        thumb_url=(fields["thumb_url"] or "").strip() or None,
    )
    return creation.record(created, asset=asset, url=fields.get("source_url"), work_id=work_id)


def apply_create(scope: LibraryScope, op: dict[str, Any], received_at: datetime,
                 env: Environment) -> Result:
    from backend.domain.works.rules import canonical_new_source

    del received_at
    work_id = op["entity_id"]
    fields = rules.canonical_create_payload(op["payload"])
    identity: Optional[dict[str, Any]] = None
    if fields["_identity"] is not None:
        kind, url, provider, provider_id = canonical_new_source(
            "video", fields["_identity"]["source_url"], "", "", "")
        identity = {"source_kind": kind, "source_url": url, "provider": provider,
                    "provider_id": provider_id}
    if scope.execute(_EXISTS, {"work_id": work_id}).fetchone() is not None:
        # Before the filing checks: the Folder, Playlist or Person the first create named may be gone.
        return 200, {"code": "ACKNOWLEDGED", "work_id": work_id, "changed": False,
                     **env.filing.filed(scope, work_id)}
    prepared = env.filing.prepare(scope, work_id, fields)
    if isinstance(prepared, tuple):
        return prepared
    if commands.create_work(scope, new_work(work_id, fields, identity), if_absent=True) is None:
        # Ids are unique across Libraries: this one names a Work of a
        # Library the actor cannot see. Refused, and not ledgered.
        raise AccessRefused(Refusal.FORBIDDEN)
    extra = env.filing.file(scope, work_id, fields, prepared)
    return 200, {"code": "ACKNOWLEDGED", "work_id": work_id, "changed": True, **prepared, **extra}


def apply_delete(scope: LibraryScope, op: dict[str, Any], received_at: datetime,
                 env: Environment) -> Result:
    del received_at, env
    work_id = op["entity_id"]
    deleted = commands.delete_work(scope, work_id)
    result: dict[str, Any] = {"code": "ACKNOWLEDGED", "work_id": work_id,
                              "changed": deleted is not None}
    if deleted is not None and deleted.file_path:
        result["file_path"] = deleted.file_path  # for the first post-commit cleanup only
    return 200, result


def ledgered_delete(op: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    del op
    return {"code": result["code"], "work_id": result["work_id"], "changed": result["changed"]}


CREATE_HANDLER = FamilyHandler(rules.validate_create, apply_create, isolation=Isolation.SERIALIZABLE,
                               refusals=frozenset({"FOLDER_NOT_FOUND", "PLAYLIST_NOT_FOUND", "PERSON_NOT_FOUND"}))
DELETE_HANDLER = FamilyHandler(rules.validate_delete, apply_delete, ledger_fn=ledgered_delete)


def apply_merge(scope: LibraryScope, op: dict[str, Any], received_at: datetime,
                env: Environment) -> Result:
    from backend.domain.works import merge

    del received_at, env
    payload = op["payload"]
    try:
        merged = merge.merge(scope, op["entity_id"], payload["target_work_id"], payload["plan_token"],
                             rules.canonical_merge_choices(payload["choices"]))
    except merge.MergeRefused as refused:
        return refused.status, dict(refused.result)
    return 200, {"code": "ACKNOWLEDGED", "changed": True, **merged}


MERGE_HANDLER = FamilyHandler(rules.validate_merge, apply_merge, isolation=Isolation.SERIALIZABLE, refusals=frozenset({
    "ENTITY_NOT_FOUND", "MERGE_BLOCKED", "MERGE_CHOICE_REQUIRED", "MERGE_LINK_NOTE_TOO_LONG", "MERGE_NOTE_TOO_LONG",
    "MERGE_PLAN_CHANGED", "MERGE_SAME_WORK", "MERGE_SUMMARY_TOO_LONG"}))
