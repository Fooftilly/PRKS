"""The limits of the outside sources, counted in the database for every process of the server."""

from __future__ import annotations

import logging
from typing import LiteralString, Union

from backend.db.database import Database, Transaction
from backend.db.errors import DatabaseError
from backend.runtime import outbound
from backend.runtime.log_safety import safe_error_type

LOGGER = logging.getLogger("prks.sources")

_KNOW: LiteralString = "INSERT INTO prks.outbound_limits (name, next_at) VALUES (%(name)s, now()) ON CONFLICT DO NOTHING"
# clock_timestamp(): a transaction that waited for this lock has an old now().
_LOCK: LiteralString = "SELECT next_at FROM prks.outbound_limits WHERE name = %(name)s FOR UPDATE"
_WAIT: LiteralString = """
SELECT EXTRACT(EPOCH FROM next_at - clock_timestamp())::float8 AS seconds
FROM prks.outbound_limits WHERE name = %(name)s
"""
_DROP_DEAD: LiteralString = "DELETE FROM prks.outbound_places WHERE name = %(name)s AND held_until <= clock_timestamp()"
_HOLD: LiteralString = """
INSERT INTO prks.outbound_places (name, held_until)
SELECT %(name)s, clock_timestamp() + make_interval(secs => %(seconds)s)
WHERE (SELECT count(*) FROM prks.outbound_places WHERE name = %(name)s) < %(at_once)s
RETURNING id
"""
_NEXT: LiteralString = """
UPDATE prks.outbound_limits SET next_at = greatest(next_at, clock_timestamp() + make_interval(secs => %(seconds)s))
WHERE name = %(name)s
"""


class DatabaseLedger:
    def __init__(self, db: Database) -> None:
        self._db = db

    def take(self, limit: outbound.Limit, seconds: float) -> Union[str, float]:
        def run(tx: Transaction) -> Union[str, float]:
            name = {"name": limit.name}
            tx.execute(_KNOW, name)
            tx.execute(_LOCK, name)
            waiting = tx.execute(_WAIT, name).fetchone()
            if waiting is not None and waiting["seconds"] > 0:
                return float(waiting["seconds"])
            tx.execute(_DROP_DEAD, name)
            place = tx.execute(_HOLD, {**name, "seconds": seconds, "at_once": limit.at_once}).fetchone()
            if place is None:
                return outbound.BUSY_RETRY_SECONDS
            tx.execute(_NEXT, {**name, "seconds": limit.seconds_between})
            return str(place["id"])

        try:
            return self._db.command(run)
        except DatabaseError as exc:
            # Uncounted requests could break the site's limit, so none is sent.
            raise outbound.Busy(f"the limit of {limit.name} cannot be counted: {exc.code}") from None

    def give(self, limit: outbound.Limit, place: str) -> None:
        try:
            self._db.command(lambda tx: tx.execute("DELETE FROM prks.outbound_places WHERE id = %s", (place,)))
        except DatabaseError as exc:
            LOGGER.warning("outbound_place_kept error_type=%s", safe_error_type(exc))

    def pause(self, limit: outbound.Limit, seconds: float) -> None:
        def run(tx: Transaction) -> None:
            tx.execute(_KNOW, {"name": limit.name})
            tx.execute(_NEXT, {"name": limit.name, "seconds": seconds})

        try:
            self._db.command(run)
        except DatabaseError as exc:
            LOGGER.warning("outbound_pause_lost error_type=%s", safe_error_type(exc))
