"""The places a member pinned to the sidebar (#2388): ``prks.pin_lists``.

The list belongs to one member, like :mod:`recent`, but a backup holds it. A
change names one record at a time, so a device that was offline does not undo
what another one pinned.
"""

from __future__ import annotations

from typing import Any, LiteralString

from psycopg.types.json import Jsonb

from backend.db.database import Database
from backend.domain.identity.authorization import AccessRefused, Capability, Refusal
from backend.domain.identity.library_scope import LibraryScope, library_command, library_query
from backend.domain.identity.request_context import RequestContext
from backend.domain.people import lifecycle as people
from backend.domain.works import lifecycle as works

TYPES = ("folder", "project", "saved_view", "person", "playlist", "work")
PINS_MAX = 100
# A device sends at most PINS_MAX changes at once: the keys of its last requests stay known.
_KEYS_KEPT = 5 * PINS_MAX

# (type, id), in the order of the sidebar.
Pin = tuple[str, str]

_LISTED_SQL: LiteralString = """
SELECT p.pin->>'type' AS type, p.pin->>'id' AS id,
       COALESCE(f.title, r.title, v.name, l.title, w.title, btrim(concat_ws(' ', n.first_name, n.last_name))) AS title,
       COALESCE(f.color, r.color, '') AS color, COALESCE(f.symbol, r.symbol, '') AS symbol
  FROM prks.pin_lists held
 CROSS JOIN LATERAL jsonb_array_elements(held.pins) WITH ORDINALITY AS p (pin, place)
  LEFT JOIN prks.folders f
    ON p.pin->>'type' = 'folder' AND f.library_id = %(library_id)s AND f.id = p.pin->>'id'
  LEFT JOIN prks.research_projects r
    ON p.pin->>'type' = 'project' AND r.library_id = %(library_id)s AND r.id = p.pin->>'id'
  LEFT JOIN prks.saved_views v
    ON p.pin->>'type' = 'saved_view' AND v.library_id = %(library_id)s AND v.id = p.pin->>'id'
  LEFT JOIN prks.persons n
    ON p.pin->>'type' = 'person' AND n.library_id = %(library_id)s AND n.id = p.pin->>'id'
  LEFT JOIN prks.playlists l
    ON p.pin->>'type' = 'playlist' AND l.library_id = %(library_id)s AND l.id = p.pin->>'id'
  LEFT JOIN prks.works w
    ON p.pin->>'type' = 'work' AND w.library_id = %(library_id)s AND w.id = p.pin->>'id'
 WHERE held.library_id = %(library_id)s AND held.user_id = %(user_id)s
   AND COALESCE(f.id, r.id, v.id, n.id, l.id, w.id) IS NOT NULL
 ORDER BY p.place
"""
_CHANGED_SQL: LiteralString = (
    "SELECT to_char(changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS changed_at"
    " FROM prks.pin_lists WHERE library_id = %(library_id)s AND user_id = %(user_id)s")
_LOCK_SQL: dict[str, LiteralString] = {
    "work": "SELECT id FROM prks.works WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])"
            ' ORDER BY id COLLATE "C" FOR KEY SHARE',
    "person": "SELECT id FROM prks.persons WHERE library_id = %(library_id)s AND id = ANY(%(ids)s::text[])"
              ' ORDER BY id COLLATE "C" FOR KEY SHARE',
}
# Before the list is read: the row lock orders the member's changes.
_HOLD_SQL: LiteralString = """
INSERT INTO prks.pin_lists AS held (library_id, user_id, changed_at)
VALUES (%(library_id)s, %(user_id)s, clock_timestamp())
ON CONFLICT (library_id, user_id) DO UPDATE
   SET changed_at = GREATEST(clock_timestamp(), held.changed_at + interval '1 microsecond')
"""
_APPLIED_SQL: LiteralString = (
    "SELECT applied, refused FROM prks.pin_lists WHERE library_id = %(library_id)s AND user_id = %(user_id)s")
_SAVE_SQL: LiteralString = (
    "UPDATE prks.pin_lists SET pins = %(pins)s, applied = %(applied)s, refused = %(refused)s"
    " WHERE library_id = %(library_id)s AND user_id = %(user_id)s")
_FOLLOW_SQL: LiteralString = """
UPDATE prks.pin_lists held
   SET changed_at = GREATEST(clock_timestamp(), held.changed_at + interval '1 microsecond'),
       pins = (SELECT jsonb_agg(once.pin ORDER BY once.place)
                 FROM (SELECT now.pin, min(now.place) AS place
                         FROM (SELECT CASE WHEN p.pin = %(source)s THEN %(target)s ELSE p.pin END AS pin, p.place
                                 FROM jsonb_array_elements(held.pins) WITH ORDINALITY AS p (pin, place)) now
                        GROUP BY now.pin) once)
 WHERE held.library_id = %(library_id)s AND held.pins @> jsonb_build_array(%(source)s)
"""


class PinRefused(ValueError):
    """The request holds a value the server cannot keep."""


class OtherMember(Exception):
    """The pins belong to another account than the acting one."""


def _pin(value: Any, name: str) -> Pin:
    if not isinstance(value, dict):
        raise PinRefused(f"{name} must name a record.")
    kind, record_id = value.get("type"), value.get("id")
    if kind not in TYPES:
        raise PinRefused(f"type must be one of {', '.join(TYPES)}.")
    if not isinstance(record_id, str) or not record_id or len(record_id) > 100 or "\x00" in record_id:
        raise PinRefused("id must name a record.")
    return kind, record_id


def _key(change: dict[str, Any]) -> str:
    key = change.get("key")
    if not isinstance(key, str) or not key or len(key) > 100 or "\x00" in key:
        raise PinRefused("key must name the change.")
    return key


def _applied(pins: list[Pin], change: Any) -> list[Pin]:
    """``pins`` after one change; the ``before`` that it names can be gone."""
    pin = _pin(change, "changes")
    pinned = change.get("pinned")
    if not isinstance(pinned, bool):
        raise PinRefused("pinned must be true or false.")
    others = [other for other in pins if other != pin]
    if not pinned:
        return others
    if "before" not in change:
        return pins if pin in pins else [*pins, pin]
    before = None if change["before"] is None else _pin(change["before"], "before")
    place = others.index(before) if before in others else len(others)
    return [*others[:place], pin, *others[place:]]


def _merged_into(scope: LibraryScope, pin: Pin) -> Pin:
    kind, record_id = pin
    target = None
    if kind == "work":
        target = works.resolve(scope, record_id).get("target_work_id")
    elif kind == "person":
        target = people.merged_into(scope, record_id)
    return kind, target or record_id


def _now(scope: LibraryScope, changes: list[dict[str, Any]]) -> dict[Pin, Pin]:
    """Each place that ``changes`` names, as the record that stays after its merges.

    The records stay locked, before the list of the member as in a merge: a
    merge that runs now is over first, or finds the pins of this change.
    """
    named = {_pin(place, "changes") for change in changes for place in (change, change.get("before")) if place}
    held: set[Pin] = set()
    now: dict[Pin, Pin] = {}
    while not named <= held:
        held |= named
        for kind, lock in _LOCK_SQL.items():
            scope.execute(lock, {"ids": sorted(record_id for of, record_id in held if of == kind)})
        now = {pin: _merged_into(scope, pin) for pin in held}
        named = set(now.values())
    return now


def _followed(change: dict[str, Any], now: dict[Pin, Pin]) -> dict[str, Any]:
    def place(value: dict[str, Any]) -> dict[str, Any]:
        return {**value, "id": now[_pin(value, "changes")][1]}

    return {**place(change), **({"before": place(change["before"])} if change.get("before") else {})}


def _stored(pins: list[Pin]) -> Jsonb:
    return Jsonb([{"type": kind, "id": record_id} for kind, record_id in pins])


def _listed(scope: LibraryScope) -> dict[str, Any]:
    if scope.actor is None:
        raise AccessRefused(Refusal.FORBIDDEN)
    mine = {"user_id": scope.actor}
    changed = scope.execute(_CHANGED_SQL, mine).fetchone()
    return {"user_id": scope.actor, "pins": [dict(row) for row in scope.execute(_LISTED_SQL, mine).fetchall()],
            "changed_at": changed["changed_at"] if changed else ""}


def listed(db: Database, ctx: RequestContext) -> dict[str, Any]:
    """The pins of the acting member, in their order, with the names their records have now."""
    return library_query(db, ctx, _listed)


def update(db: Database, ctx: RequestContext, user_id: Any, changes: Any) -> dict[str, Any]:
    """Apply the ``changes`` that are new, in their order; the list as it is then.

    A record that is gone is left out. ``full`` names the places that a full list did not take,
    also for a change that comes again because its answer was lost.
    """
    if not isinstance(changes, list) or len(changes) > PINS_MAX:
        raise PinRefused(f"changes must be a list of at most {PINS_MAX} entries.")
    for change in changes:
        _applied([], change)
        _key(change)

    def run(scope: LibraryScope) -> dict[str, Any]:
        if scope.actor is None:
            raise AccessRefused(Refusal.FORBIDDEN)
        if user_id != scope.actor:
            raise OtherMember
        mine = {"user_id": scope.actor}
        stays = _now(scope, changes)
        scope.execute(_HOLD_SQL, mine)
        held = scope.execute(_APPLIED_SQL, mine).fetchone()
        done: list[str] = held["applied"] if held else []
        refused: list[str] = held["refused"] if held else []
        before: list[Pin] = [(row["type"], row["id"]) for row in _listed(scope)["pins"]]
        pins = before
        added: list[Pin] = []
        again: list[Pin] = []
        by_key: dict[str, Pin] = {}
        for change in changes:
            key = _key(change)
            change = _followed(change, stays)
            if key in done:
                if key in refused:
                    again.append(_pin(change, "changes"))
                continue
            done.append(key)
            by_key[key] = _pin(change, "changes")
            pins = _applied(pins, change)
            added = [pin for pin in [*added, _pin(change, "changes")] if pin in pins and pin not in before]

        def save() -> dict[str, Any]:
            scope.execute(_SAVE_SQL, {**mine, "pins": _stored(pins), "applied": Jsonb(done[-_KEYS_KEPT:]),
                                      "refused": Jsonb([key for key in done[-_KEYS_KEPT:] if key in refused])})
            return _listed(scope)

        now = save()
        kept: list[Pin] = [(row["type"], row["id"]) for row in now["pins"]]
        # The last ones to come are the ones without a place.
        new = [pin for pin in dict.fromkeys(added) if pin in kept]
        full = new[len(new) - max(len(kept) - PINS_MAX, 0):]
        if kept != pins or full:
            pins = [pin for pin in kept if pin not in full]
            refused = [*refused, *(key for key, pin in by_key.items() if pin in full)]
            now = save()
        listed_now = {(row["type"], row["id"]) for row in now["pins"]}
        full = list(dict.fromkeys([*full, *(pin for pin in again if pin not in listed_now)]))
        return {**now, "full": [{"type": kind, "id": record_id} for kind, record_id in full]}

    return library_command(db, ctx, Capability.KEEP_OWN_STATE, run)


def follow_merge(scope: LibraryScope, kind: str, source_id: str, target_id: str) -> None:
    """The pins of every member that name ``source_id`` name ``target_id``, once."""
    scope.execute(_FOLLOW_SQL, {"source": Jsonb({"type": kind, "id": source_id}),
                                "target": Jsonb({"type": kind, "id": target_id})})
