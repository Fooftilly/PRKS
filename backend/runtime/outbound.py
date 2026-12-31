"""Outbound requests from the PRKS server: each service's limits and the fixed-provider client.

Two clients send every outbound HTTP request. :func:`fetch` reaches a fixed
provider (DOI and ISBN lookup, the oEmbed answers of video sites) at a host that PRKS
names, and :func:`opened` reads the large answer of one (a dictionary) piece by piece.
``backend/media/person_image.py`` reaches a user-named public image URL at a
checked and pinned address. Both refuse redirects, bound the answer in size
and in total time, send no credential and no cookie, and take a slot of their
:class:`Service` first. ``docs/threat-model.md`` (Outbound communication)
lists each service with its numbers.
"""

from __future__ import annotations

import asyncio
import contextlib
import http.client
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Callable, Optional

from backend.runtime.socket_deadline import SocketDeadlineWatchdog, client_tls_context, remaining

#: The longest URL PRKS sends, in UTF-8 bytes. Common servers and proxies
#: accept a request line of 8 KiB; this stays well under it.
MAX_URL_BYTES = 2048
#: The longest wait for a service's slot. Only requests inside the share
#: (:class:`Share`) wait, so the share, not this bound, caps the threads that wait.
SLOT_WAIT_SECONDS = 30
#: Name lookups that may run at once; a lookup past its request's deadline keeps its place until it returns.
RESOLVING = 8

_resolving = threading.BoundedSemaphore(RESOLVING)


#: The longest wait for the other side, also when the deadline is far away.
SILENCE_SECONDS = 30


class Busy(OSError):
    """No slot was free for the request: nothing was sent."""


class Share:
    """The HTTP threads that outbound requests may hold, sending or waiting.

    A request thread takes a place at once or not at all
    (:meth:`take_now`), so waiting never holds a thread. The server awaits a
    place for a fetching route's request before it gives that request a
    thread (:meth:`take`); the place then covers every outbound request the
    request sends (:func:`holding_share`).
    """

    def __init__(self, size: int) -> None:
        self._lock = threading.Lock()
        self._free = size
        self._waiting: deque[tuple[asyncio.AbstractEventLoop, asyncio.Future[None]]] = deque()

    def take_now(self) -> bool:
        with self._lock:
            if not self._free:
                return False
            self._free -= 1
            return True

    async def take(self) -> None:
        """Wait for a place, first come first served; a cancelled wait holds none."""
        loop = asyncio.get_running_loop()
        with self._lock:
            if self._free:
                self._free -= 1
                return
            place: asyncio.Future[None] = loop.create_future()
            self._waiting.append((loop, place))
        try:
            await place
        except asyncio.CancelledError:
            with self._lock, contextlib.suppress(ValueError):
                self._waiting.remove((loop, place))
            if place.done() and not place.cancelled():
                self.give()  # handed over as the wait was cancelled
            raise

    def give(self) -> None:
        """Return a place: to the first waiting request, else to the free places. Any thread may call it."""
        with self._lock:
            if not self._waiting:
                self._free += 1
                return
            loop, place = self._waiting.popleft()
        try:
            loop.call_soon_threadsafe(self._hand, place)
        except RuntimeError:  # that request's loop has closed
            self.give()

    def _hand(self, place: "asyncio.Future[None]") -> None:
        if place.done():  # cancelled before the place reached it
            self.give()
        else:
            place.set_result(None)


_holding = ContextVar("prks_outbound_holding_share", default=False)
_share: Share


def share_workers(http_threads: int) -> Share:
    """Let outbound requests, sending or waiting, hold at most three in four of the ``http_threads``.

    Called once at server start; the rest of the threads stay free for
    requests that send nothing outbound.
    """
    global _share
    _share = Share(max(1, http_threads * 3 // 4))
    return _share


# The default PRKS_HTTP_THREADS, until a server shares its own.
share_workers(16)


@contextmanager
def holding_share() -> Iterator[None]:
    """The current request holds a place of the share already, so its outbound requests take none."""
    token = _holding.set(True)
    try:
        yield
    finally:
        _holding.reset(token)


class Service:
    """One outbound service: where it may connect and the limits of each request."""

    def __init__(self, name: str, *, hosts: Iterable[str] = (), timeout_seconds: float,
                 max_answer_bytes: int, concurrency: int, accept: str, user_agent: str) -> None:
        self.name = name
        self.hosts = frozenset(hosts)
        self.timeout_seconds = timeout_seconds
        self.max_answer_bytes = max_answer_bytes
        self.concurrency = concurrency
        self.accept = accept
        self.user_agent = user_agent
        self._slots = threading.BoundedSemaphore(concurrency)

    @contextmanager
    def slot(self) -> Iterator[float]:
        """Hold one of the service's slots, waiting at most :data:`SLOT_WAIT_SECONDS`; yield the request's deadline.

        The deadline (``timeout_seconds``) starts once the slot is held, so a
        request that waited behind slow hosts still gets its whole time. A
        request that holds no place of the share (:class:`Share`) takes one
        first and never waits for it, so waiting requests cannot hold every
        thread.
        """
        share = None if _holding.get() else _share
        if share is not None and not share.take_now():
            raise Busy("outbound requests hold their share of the HTTP threads")
        try:
            if not self._slots.acquire(timeout=SLOT_WAIT_SECONDS):
                raise Busy(f"{self.name} has no free slot")
            try:
                yield time.monotonic() + self.timeout_seconds
            finally:
                self._slots.release()
        finally:
            if share is not None:
                share.give()


def resolve(host: str, port: int, deadline: float, getaddrinfo: Callable[..., Any] = socket.getaddrinfo) -> Any:
    """``getaddrinfo(host, port, type=SOCK_STREAM)``, or ``OSError`` when it does not answer before ``deadline``."""
    left = remaining(deadline)
    if left is None or not _resolving.acquire(timeout=left):
        raise OSError("name lookup timed out")
    answer: list[Any] = []

    def run() -> None:
        try:
            answer.append(getaddrinfo(host, port, type=socket.SOCK_STREAM))
        except OSError as error:
            answer.append(error)
        finally:
            _resolving.release()

    lookup = threading.Thread(target=run, name="prks-resolve", daemon=True)
    try:
        lookup.start()
    except RuntimeError:
        _resolving.release()
        raise OSError("name lookup could not start") from None
    lookup.join(remaining(deadline) or 0)
    if not answer:
        raise OSError("name lookup timed out")
    if isinstance(answer[0], OSError):
        raise answer[0]
    return answer[0]


def _open_socket(address: tuple[str, int], deadline: float) -> socket.socket:
    """A connected socket to ``address``; every address it resolves to shares the one deadline."""
    error: OSError = OSError("connection timed out")
    for family, kind, proto, _name, sockaddr in resolve(address[0], address[1], deadline):
        left = remaining(deadline)
        if left is None:
            break
        try:
            sock = socket.socket(family, kind, proto)
        except OSError as failed:
            error = failed
            continue
        try:
            sock.settimeout(min(left, SILENCE_SECONDS))
            sock.connect(sockaddr)
            return sock
        except OSError as failed:
            error = failed
            sock.close()
    raise error


def url_fits(url: str) -> bool:
    """Whether ``url`` is valid UTF-8 text of at most :data:`MAX_URL_BYTES` bytes."""
    try:
        return len(url.encode("utf-8")) <= MAX_URL_BYTES
    except UnicodeEncodeError:
        return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def _tls_context() -> ssl.SSLContext:
    context = client_tls_context()
    context.set_alpn_protocols(["http/1.1"])
    return context


class _DeadlineHTTPSHandler(urllib.request.HTTPSHandler):
    """HTTPS whose socket ``watchdog`` shuts down at its deadline, however slowly the answer arrives."""

    def __init__(self, watchdog: SocketDeadlineWatchdog, deadline: float) -> None:
        super().__init__()
        self._watchdog = watchdog
        self._deadline = deadline

    def https_open(self, req: urllib.request.Request) -> Any:
        watchdog = self._watchdog
        deadline = self._deadline

        class Connection(http.client.HTTPSConnection):
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                kwargs["context"] = self._tls = kwargs.get("context") or _tls_context()
                super().__init__(*args, **kwargs)
                self._tls_host: Optional[str] = None

                def watched(address: tuple[str, int], *args: Any, **kwargs: Any) -> socket.socket:
                    sock = _open_socket(address, deadline)
                    if not watchdog.arm(sock):
                        raise OSError("request timed out")
                    return sock

                self._create_connection = watched

            def set_tunnel(self, host: str, port: Optional[int] = None,
                           headers: Optional[Mapping[str, str]] = None) -> None:
                super().set_tunnel(host, port, headers)
                self._tls_host = urllib.parse.urlsplit("//" + host).hostname

            def connect(self) -> None:
                http.client.HTTPConnection.connect(self)
                self.sock = watchdog.start_tls(self._tls, self.sock, self._tls_host or self.host, SILENCE_SECONDS)

        return self.do_open(Connection, req)


class Answer:
    """The body of a 200, read piece by piece inside the request's deadline and size bound."""

    def __init__(self, service: Service, raw: Any, deadline: float) -> None:
        self._service = service
        self._raw = raw
        self._deadline = deadline
        #: Bytes read so far.
        self.position = 0
        length = str(raw.headers.get("Content-Length", ""))
        #: The size the server names, when it names one.
        self.length = int(length) if length.isascii() and length.isdecimal() else None
        self.modified = raw.headers.get("Last-Modified")

    def readable(self) -> bool:
        return True

    def read(self, size: int = -1) -> bytes:
        """Up to ``size`` bytes, all of them for -1; empty at the end. Raises ``OSError`` for a broken, late or too large body."""
        service = self._service
        allowed = service.max_answer_bytes + 1 - self.position
        try:
            piece: bytes = self._raw.read(allowed if size < 0 else min(size, allowed))
        except (http.client.HTTPException, ValueError) as error:
            raise OSError(f"{service.name} answer broken: {type(error).__name__}") from None
        if remaining(self._deadline) is None:
            # The watchdog may have cut the answer short: a close-delimited body then just ends.
            raise OSError(f"{service.name} timed out")
        self.position += len(piece)
        if self.position > service.max_answer_bytes:
            raise OSError(f"{service.name} answer too large")
        if (size < 0 or (size and not piece)) and self.length is not None and self.position < self.length:
            raise OSError(f"{service.name} answer cut off")
        return piece


@contextmanager
def opened(service: Service, url: str) -> Iterator[Optional[Answer]]:
    """GET ``url`` on one of ``service``'s hosts: the :class:`Answer` of a 200, ``None`` for a 404.

    Raises ``ValueError`` for a URL the service may not send, :class:`Busy`
    when no slot frees in time, and ``OSError`` for anything else (no
    connection, a redirect or another status, another content type than
    ``service.accept``, a broken, late or too large answer). Name lookup,
    every connection attempt and the reading share the one deadline, and each
    wait for the other side ends after ``SILENCE_SECONDS``. HTTPS
    only; an ``HTTPS_PROXY`` from the environment is used as a
    tunnel, and TLS still checks the service's host name.
    """
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or parts.hostname not in service.hosts or parts.port not in (None, 443) \
            or parts.username is not None or not url_fits(url):
        raise ValueError(f"not a {service.name} URL")
    with service.slot() as deadline:
        watchdog = SocketDeadlineWatchdog(deadline)
        opener = urllib.request.build_opener(_NoRedirect(), _DeadlineHTTPSHandler(watchdog, deadline))
        request = urllib.request.Request(url, headers={"User-Agent": service.user_agent, "Accept": service.accept})
        try:
            try:
                raw = opener.open(request, timeout=remaining(deadline) or 0.001)
            except urllib.error.HTTPError as error:
                error.close()
                if error.code != 404:
                    raise OSError(f"{service.name} answered {error.code}") from None
                raw = None
            except (http.client.HTTPException, ValueError) as error:
                # A broken answer (a bad status line, a socket shut at the deadline) is no OSError.
                raise OSError(f"{service.name} answer broken: {type(error).__name__}") from None
            if raw is None:
                yield None
                return
            with raw:
                if raw.headers.get_content_type() != service.accept:
                    raise OSError(f"{service.name} answered {raw.headers.get_content_type()}")
                yield Answer(service, raw, deadline)
        finally:
            watchdog.cancel()


def fetch(service: Service, url: str) -> Optional[bytes]:
    """The whole body of a 200 from :func:`opened`, ``None`` for a 404; it raises what :func:`opened` raises."""
    with opened(service, url) as answer:
        return None if answer is None else answer.read()
