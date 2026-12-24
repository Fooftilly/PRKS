"""Places for costly requests, per session (ASVS 2.4.1, 15.2.2; threat T-API-4).

A route with a :class:`~backend.web.routing.Cost` (search, a thumbnail
render, an outbound fetch, a lookup) runs at most :func:`running` requests
at a time for one session and cost. The others wait here, before the server
gives them a thread, so one session's burst holds a bounded number of
threads per cost. A
session also has at most ``waiting`` costly requests in the server at a
time (:func:`session_bound`); one more gets 429 ``too_many_requests`` at once.

The key is a digest of the session cookie that authentication reads, read
without the database: a request with a forged cookie gets its own lane and
then fails its session check. The bounds are per web process.

Everything here runs on the server's event loop, so it takes no lock.
"""

from __future__ import annotations

import asyncio
import hashlib
from collections import deque
from typing import Optional

from backend.domain.identity.secret_tokens import HOST_PREFIX, SESSION_COOKIE
from backend.web.http import cookie_values
from backend.web.routing import Cost

RUNNING = 2
# The connections a browser opens to one host over HTTP/1.1.
BROWSER_CONNECTIONS = 6


def running(cost: Cost, threads: int) -> int:
    """Requests of ``cost`` that one session runs at a time on a server with ``threads``.

    A page loads its remote images and thumbnails in parallel. Most
    thumbnails are cached reads, and the restricted render slots bound the
    renders, so two slow renders must not hold the page's other thumbnails.
    Half the threads keep a place in the outbound share (three quarters of
    the threads) for a lookup.
    """
    if cost is Cost.FETCH or cost is Cost.RENDER:
        return min(BROWSER_CONNECTIONS, max(RUNNING, threads // 2))
    return RUNNING

# Places a session's costly requests leave for other sessions: a quarter of the server, at least this many.
RESERVED = 2


def session_bound(places: int) -> int:
    """How many of the server's ``places`` (threads plus waiting) one session's costly requests may hold.

    Every place but a reserve, so a browser's parallel thumbnail loads (six
    HTTP/1.1 connections) fit even on a one-thread server.
    """
    return max(RUNNING, places - max(RESERVED, places // 4))


def session_cookie_name(secure: bool) -> bytes:
    """The session cookie name that authentication reads (``backend.api.session.cookie_name``)."""
    return ((HOST_PREFIX if secure else "") + SESSION_COOKIE).encode("ascii")


def session_key(headers: list[tuple[bytes, bytes]], cookie_name: bytes) -> str:
    """A digest of every value of cookie ``cookie_name`` in the request; ``""`` without one.

    Only the name that authentication reads counts, and each value is read
    as authentication reads it, so another cookie or another spelling of the
    same session cannot move a request to a new lane.
    """
    lines = (value.decode("latin-1") for name, value in headers if name.lower() == b"cookie")
    values = cookie_values(lines, cookie_name.decode("latin-1"))
    if not values:
        return ""
    return hashlib.sha256("\0".join(sorted(values)).encode("utf-8")).hexdigest()


class Lane:
    """The costly requests of one session and cost: ``places`` hold a place, the rest wait in order."""

    def __init__(self, places: int = RUNNING) -> None:
        self.members = 0
        self._free = places
        self._waiting: deque[asyncio.Future[None]] = deque()

    async def take(self) -> None:
        """Wait for a place, first come first served; a cancelled wait holds none."""
        if self._free:
            self._free -= 1
            return
        place: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._waiting.append(place)
        try:
            await place
        except asyncio.CancelledError:
            if place in self._waiting:
                self._waiting.remove(place)
            elif place.done() and not place.cancelled():
                self.give()  # handed over as the wait was cancelled
            raise

    def give(self) -> None:
        """Return a place: to the first waiting request, else to the free places."""
        while self._waiting:
            place = self._waiting.popleft()
            if not place.done():
                place.set_result(None)
                return
        self._free += 1


class SessionShares:
    """The lanes of every session with a costly request in the server."""

    def __init__(self, waiting: int, threads: int) -> None:
        self._waiting = max(RUNNING, waiting)
        self._threads = threads
        self._lanes: dict[tuple[str, Cost], Lane] = {}
        self._held: dict[str, int] = {}

    def enter(self, key: str, cost: Cost) -> Optional[Lane]:
        """The request's lane, or ``None`` when its session already has ``waiting`` costly requests in."""
        held = self._held.get(key, 0)
        if held >= self._waiting:
            return None
        self._held[key] = held + 1
        lane = self._lanes.get((key, cost))
        if lane is None:
            lane = self._lanes[(key, cost)] = Lane(running(cost, self._threads))
        lane.members += 1
        return lane

    def leave(self, key: str, cost: Cost, lane: Lane) -> None:
        """The request has left the server; its session's empty lanes go."""
        lane.members -= 1
        if not lane.members:
            del self._lanes[(key, cost)]
        held = self._held[key] - 1
        if held:
            self._held[key] = held
        else:
            del self._held[key]

    @property
    def lanes(self) -> int:
        return len(self._lanes)
