"""Outbound requests from the PRKS server: each service's limits and the fixed-provider client.

Two clients send every outbound HTTP request. :func:`fetch` reaches a fixed
provider (DOI and ISBN lookup, the oEmbed answers of video sites, the
outside sources) at a host that PRKS names, :func:`opened` reads the large
answer of one (a dictionary) piece by piece, and :func:`download` streams a file of one.
:func:`visit` reads a page of a site that a Library's Owner named.
``backend/media/person_image.py`` reaches a user-named public image URL at a
checked and pinned address. Both refuse redirects (a download follows its
service's own to a machine of the same domain), bound the answer in size
and in total time, send no credential and no cookie, and take a slot of their
:class:`Service` first. ``docs/threat-model.md`` (Outbound communication)
lists each service with its numbers.

A :class:`Limit` is what a site asks of everybody who calls it: the time
between two requests, the requests at once, and a wait after a 429. It is
counted in the :class:`Ledger`, which the server and the worker share, so it
holds for all processes together.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import http.client
import ipaddress
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from collections.abc import Container, Iterable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
from email.message import Message
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Optional, Protocol, Union, cast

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


class Paused(Busy):
    """The site or its limit asks to wait: nothing more is sent to it for ``seconds``."""

    def __init__(self, name: str, seconds: float) -> None:
        super().__init__(f"{name} asks to wait")
        self.seconds = seconds


@dataclass(frozen=True)
class Limit:
    """What one site permits to PRKS as a whole; the services that call the site share it."""

    name: str
    at_once: int
    seconds_between: float = 0


class Ledger(Protocol):
    """Counts the requests of each limit."""

    def take(self, limit: Limit, seconds: float) -> Union[str, float]:
        """A place for one request of at most ``seconds``, or the seconds to wait before the next try."""
        ...

    def give(self, limit: Limit, place: str) -> None: ...

    def pause(self, limit: Limit, seconds: float) -> None:
        """Give no place for ``seconds``."""
        ...


#: How long a request waits before it looks again for a place that others hold.
BUSY_RETRY_SECONDS = 0.5


class LocalLedger:
    """The limits of one process: for tests and tools that run without a database."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._next: dict[str, float] = {}
        self._held: dict[str, dict[str, float]] = {}
        self._count = 0

    def take(self, limit: Limit, seconds: float) -> Union[str, float]:
        now = time.monotonic()
        with self._lock:
            wait = self._next.get(limit.name, now) - now
            if wait > 0:
                return wait
            held = {place: until for place, until in self._held.get(limit.name, {}).items() if until > now}
            self._held[limit.name] = held
            if len(held) >= limit.at_once:
                return BUSY_RETRY_SECONDS
            self._count += 1
            held[str(self._count)] = now + seconds
            self._next[limit.name] = now + limit.seconds_between
            return str(self._count)

    def give(self, limit: Limit, place: str) -> None:
        with self._lock:
            self._held.get(limit.name, {}).pop(place, None)

    def pause(self, limit: Limit, seconds: float) -> None:
        with self._lock:
            self._next[limit.name] = max(self._next.get(limit.name, 0.0), time.monotonic() + seconds)


_ledger: Ledger = LocalLedger()


def use_ledger(ledger: Ledger) -> None:
    """Count every limit in ``ledger`` from now on. Each PRKS process calls it once at its start."""
    global _ledger
    _ledger = ledger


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
                 max_answer_bytes: int, concurrency: int, accept: str, user_agent: str,
                 limit: Optional[Limit] = None, redirect_to: str = "") -> None:
        self.name = name
        self.hosts = frozenset(hosts)
        self.timeout_seconds = timeout_seconds
        self.max_answer_bytes = max_answer_bytes
        self.concurrency = concurrency
        self.accept = accept
        self.user_agent = user_agent
        self.limit = limit
        #: What the host of a download's redirect ends in; "" when the service sends none.
        self.redirect_to = redirect_to
        self._slots = threading.BoundedSemaphore(concurrency)

    def within(self, limit: Limit) -> "Service":
        """This service with the same slots, whose requests also count in ``limit``."""
        limited = copy.copy(self)
        limited.limit = limit
        return limited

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
                with self._place():
                    yield time.monotonic() + self.timeout_seconds
            finally:
                self._slots.release()
        finally:
            if share is not None:
                share.give()


    @contextmanager
    def _place(self) -> Iterator[None]:
        """Hold a place of the service's :class:`Limit`; :class:`Paused` when none comes in time."""
        if self.limit is None:
            yield
            return
        ledger = _ledger
        last = time.monotonic() + SLOT_WAIT_SECONDS
        # A process that dies keeps its place only until its request would have ended.
        while not isinstance(place := ledger.take(self.limit, self.timeout_seconds + SILENCE_SECONDS), str):
            if time.monotonic() + place > last:
                raise Paused(self.name, place)
            time.sleep(place)
        try:
            yield
        finally:
            ledger.give(self.limit, place)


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


IPAddress = Union[ipaddress.IPv4Address, ipaddress.IPv6Address]
#: Networks of a home or an office: what a person means by "my own network".
_OWN_NETWORKS = tuple(map(ipaddress.ip_network, (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")))


class NotPublic(OSError):
    """The host has an address that is not on the public Internet: nothing was sent."""


def is_public_address(ip: IPAddress) -> bool:
    """Public Internet unicast only. ``is_global`` is necessary but not sufficient."""
    return (
        ip.is_global is True
        and not ip.is_multicast
        and not getattr(ip, "is_site_local", False)
        and not ip.is_loopback
        and not ip.is_link_local
        and not ip.is_unspecified
        and not ip.is_reserved
        and not ip.is_private
    )


def _checked(records: Any, own_network: bool) -> Any:
    """``records``, or :class:`NotPublic` when one address is not public, nor in a private network that is allowed."""
    for *_rest, sockaddr in records:
        ip = ipaddress.ip_address(sockaddr[0])
        if not (is_public_address(ip) or (own_network and any(ip in network for network in _OWN_NETWORKS))):
            raise NotPublic("not a public address")
    return records


def _open_socket(address: tuple[str, int], deadline: float,
                 check: Callable[[Any], Any] = lambda records: records) -> socket.socket:
    """A connected socket to ``address``; every address it resolves to shares the one deadline.

    ``check`` sees the addresses first, and the socket connects to one of those: no second lookup.
    """
    error: OSError = OSError("connection timed out")
    for family, kind, proto, _name, sockaddr in check(resolve(address[0], address[1], deadline)):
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

    def __init__(self, watchdog: SocketDeadlineWatchdog, deadline: float,
                 check: Callable[[Any], Any] = lambda records: records) -> None:
        super().__init__()
        self._watchdog = watchdog
        self._deadline = deadline
        self._check = check

    def https_open(self, req: urllib.request.Request) -> Any:
        watchdog = self._watchdog
        deadline = self._deadline
        check = self._check

        class Connection(http.client.HTTPSConnection):
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                kwargs["context"] = self._tls = kwargs.get("context") or _tls_context()
                super().__init__(*args, **kwargs)
                self._tls_host: Optional[str] = None

                def watched(address: tuple[str, int], timeout: float, *args: Any, **kwargs: Any) -> socket.socket:
                    # `timeout` bounds the connection, then each wait for bytes: a download's deadline is far away.
                    sock = _open_socket(address, min(deadline, time.monotonic() + timeout), check)
                    sock.settimeout(timeout)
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
                self.sock = watchdog.start_tls(self._tls, self.sock, self._tls_host or self.host, self.timeout)

        return self.do_open(Connection, req)


#: The wait after a 429 without a readable ``Retry-After``, and the longest wait PRKS keeps.
PAUSE_SECONDS = 60
MAX_PAUSE_SECONDS = 3600


def _retry_after(text: Optional[str]) -> Optional[float]:
    """The seconds of a ``Retry-After`` header, a number or a date; None when it says nothing PRKS reads."""
    text = (text or "").strip()
    if text.isascii() and text.isdigit():
        seconds = float(text[:9])
    else:
        try:
            when = parsedate_to_datetime(text)
        except (TypeError, ValueError):
            return None
        seconds = (when.replace(tzinfo=when.tzinfo or timezone.utc) - datetime.now(timezone.utc)).total_seconds()
    return min(max(seconds, 1.0), MAX_PAUSE_SECONDS)


def refused(service: Service, status: int, retry_after: Optional[str]) -> OSError:
    """The error for an unwanted status. A site that asks to wait is not asked again before that."""
    wait = _retry_after(retry_after) if status in (429, 503) else None
    if status == 429 and wait is None:
        wait = PAUSE_SECONDS
    if wait is None or service.limit is None:
        return OSError(f"{service.name} answered {status}")
    _ledger.pause(service.limit, wait)
    return Paused(service.name, wait)


_SITE_HOST = re.compile(r"(?=.{3,253}\Z)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+")
_VISIT_HOPS = 3


def site_host(url: str) -> str:
    """The host of an address PRKS may visit or frame: https, port 443, a dotted name, no account; else ``ValueError``."""
    parts = urllib.parse.urlsplit(url)
    try:
        host = (parts.hostname or "").encode("idna").decode("ascii").lower() if parts.hostname else ""
    except UnicodeError:
        host = ""
    if parts.scheme != "https" or parts.port not in (None, 443) or parts.username is not None or not url_fits(url) \
            or not _SITE_HOST.fullmatch(host) or host.rsplit(".", 1)[-1].isdigit():
        raise ValueError("not an address of a site")
    return host


def site_url(url: str) -> str:
    """``url`` in ASCII and without a fragment, on the host :func:`site_host` names."""
    host = site_host(url)
    parts = urllib.parse.urlsplit(url)
    visible = "".join(set(map(chr, range(0x21, 0x7F))) - set('"<>\\^`{|}'))
    address = urllib.parse.urlunsplit(("https", host, urllib.parse.quote(parts.path or "/", safe=visible),
                                       urllib.parse.quote(parts.query, safe=visible), ""))
    if not url_fits(address):
        raise ValueError("not an address of a site")
    return address


@dataclass(frozen=True)
class Visit:
    """An answer of a site: its status, its headers, and at most the first ``max_answer_bytes`` of a body of the wanted type."""

    url: str
    status: int
    headers: Message
    body: bytes


def visit(service: Service, url: str, *, types: Container[str], own_network: str = "") -> Visit:
    """GET an address a person named, on whatever public host it is.

    Every connection goes to an address that was checked as public, past any
    proxy of the environment. Only the host ``own_network`` may be in a private network. The body is read only
    when its content type is one of ``types``, else it is empty. Follows at most three redirects, each checked again. Raises ``ValueError`` for an address that is not one of a site
    (:func:`site_host`), :class:`NotPublic`, :class:`Busy`, or ``OSError`` for no answer.
    """
    url = site_url(url)
    with service.slot() as deadline:
        for _hop_number in range(_VISIT_HOPS + 1):
            private = site_host(url) == own_network
            watchdog = SocketDeadlineWatchdog(deadline)
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({}), _NoRedirect(),
                _DeadlineHTTPSHandler(watchdog, deadline, lambda records, private=private: _checked(records, private)))
            request = urllib.request.Request(url, headers={
                "User-Agent": service.user_agent, "Accept": service.accept, "Accept-Encoding": "identity"})
            try:
                try:
                    answer: Any = opener.open(request, timeout=remaining(deadline) or 0.001)
                except urllib.error.HTTPError as error:
                    answer = error
                with answer:
                    location = answer.headers.get("Location") or ""
                    if answer.status not in (301, 302, 303, 307, 308) or not location:
                        wanted = answer.headers.get_content_type() in types
                        return Visit(url, answer.status, answer.headers, answer.read(service.max_answer_bytes) if wanted else b"")
            except urllib.error.URLError as error:
                if isinstance(error.reason, NotPublic):
                    raise error.reason from None
                raise
            except (http.client.HTTPException, ValueError) as error:
                raise OSError(f"{service.name} answer broken: {type(error).__name__}") from None
            finally:
                watchdog.cancel()
            try:
                url = site_url(urllib.parse.urljoin(url, location))
            except ValueError:
                raise OSError(f"{service.name} sent a redirect elsewhere") from None
    raise OSError(f"{service.name} sent too many redirects")


#: The redirects that one request follows, for a service that declares where they go.
_HOPS = 2


class DownloadBroken(OSError):
    """A download that stopped on the way: the service or the network, not PRKS's own disk."""


class Download:
    """The body of a download, of exactly ``length`` bytes unless it breaks."""

    def __init__(self, answer: Any, length: int, name: str) -> None:
        self._answer = answer
        self._name = name
        self._left = length
        self.length = length

    def read(self, size: int, /) -> bytes:
        try:
            data = cast(bytes, self._answer.read(size))
        except (OSError, http.client.HTTPException, ValueError) as error:
            raise DownloadBroken(f"{self._name} broken: {type(error).__name__}") from None
        self._left -= len(data)
        if not data and size and self._left > 0:
            raise DownloadBroken(f"{self._name} ended early")
        return data


def _hop(service: Service, url: str) -> str:
    """``url`` when the service may send it as a redirect of its own, else ``OSError``."""
    parts = urllib.parse.urlsplit(url)
    host = parts.hostname or ""
    if parts.scheme != "https" or not host.endswith(service.redirect_to) or parts.port not in (None, 443) \
            or parts.username is not None or not url_fits(url):
        raise OSError(f"{service.name} sent a redirect elsewhere")
    return url


@contextmanager
def _answered(service: Service, url: str, method: str = "GET") -> Iterator[tuple[Any, float]]:
    """Ask for ``url`` on one of ``service``'s hosts: the open 200 and the request's deadline; ``None`` for a 404.

    Follows at most :data:`_HOPS` redirects, each to a host that ends in the
    service's ``redirect_to``, and none without one. The slot is held, and the
    whole deadline runs, until the block ends; :data:`SILENCE_SECONDS` bounds
    the connection and each wait. HTTPS only; an ``HTTPS_PROXY`` from the
    environment is used as a tunnel, and TLS still checks the service's host name.

    Raises ``ValueError`` for a URL the service may not send, :class:`Busy`
    when no slot frees in time, and ``OSError`` for anything else: no
    connection, another status or content type.
    """
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or parts.hostname not in service.hosts or parts.port not in (None, 443) \
            or parts.username is not None or not url_fits(url):
        raise ValueError(f"not a {service.name} URL")
    with service.slot() as deadline:
        for hop in range(_HOPS + 1):
            watchdog = SocketDeadlineWatchdog(deadline)
            opener = urllib.request.build_opener(_NoRedirect(), _DeadlineHTTPSHandler(watchdog, deadline))
            request = urllib.request.Request(url, method=method, headers={"User-Agent": service.user_agent, "Accept": service.accept})
            try:
                try:
                    raw = opener.open(request, timeout=min(remaining(deadline) or 0.001, SILENCE_SECONDS))
                except urllib.error.HTTPError as error:
                    location = error.headers.get("Location") or ""
                    error.close()
                    if error.code in (301, 302, 303, 307, 308) and location and service.redirect_to and hop < _HOPS:
                        url = _hop(service, urllib.parse.urljoin(url, location))
                        continue
                    if error.code != 404:
                        raise refused(service, error.code, error.headers.get("Retry-After")) from None
                    raw = None
                except (http.client.HTTPException, ValueError) as error:
                    # A broken answer (a bad status line, a socket shut at the deadline) is no OSError.
                    raise OSError(f"{service.name} answer broken: {type(error).__name__}") from None
                if raw is None:
                    yield None, deadline
                    return
                with raw:
                    if raw.headers.get_content_type() != service.accept:
                        raise OSError(f"{service.name} answered {raw.headers.get_content_type()}")
                    yield raw, deadline
                return
            finally:
                watchdog.cancel()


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
    """The :class:`Answer` of a 200, ``None`` for a 404; it raises what :func:`_answered` raises."""
    with _answered(service, url) as (raw, deadline):
        yield None if raw is None else Answer(service, raw, deadline)


def fetch(service: Service, url: str) -> Optional[bytes]:
    """The whole body of a 200 from :func:`opened`, ``None`` for a 404; it raises what :func:`opened` raises."""
    with opened(service, url) as answer:
        return None if answer is None else answer.read()


def length(service: Service, url: str) -> Optional[int]:
    """The size of a file that :func:`download` would get, from its headers alone: 0 when they do not say it, ``None`` for a 404."""
    with _answered(service, url, "HEAD") as (raw, _deadline):
        if raw is None:
            return None
        said = raw.headers.get("Content-Length") or ""
        return int(said) if said.isascii() and said.isdigit() else 0


@contextmanager
def download(service: Service, url: str) -> Iterator[Download]:
    """A file of ``service`` as a stream of a declared length, which the caller bounds; no file is an ``OSError``."""
    with _answered(service, url) as (raw, _deadline):
        length = "" if raw is None else raw.headers.get("Content-Length") or ""
        if not (length.isascii() and length.isdigit()):
            raise OSError(f"{service.name} answered without a file")
        yield Download(raw, int(length), service.name)
