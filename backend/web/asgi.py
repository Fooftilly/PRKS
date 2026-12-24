"""Serve PRKS under Uvicorn: the route table over plain ASGI (#1329, #1424).

Uvicorn owns the sockets, HTTP parsing, keep-alive and slow clients on its
event loop. Each request runs on a reused daemon thread, bounded by
``PRKS_HTTP_THREADS``, where the scope becomes a :class:`Request`,
:func:`backend.web.dispatch.dispatch` answers it (admission, the route
table, static files) and the :class:`Response` is sent:

- ``Request.body`` pulls the ASGI request body chunk by chunk. A read waits
  at most the timeout the route set (``settimeout``, which ``TimedBody`` sets
  for uploads) or :data:`DEFAULT_BODY_IDLE_SECONDS`, then raises
  ``TimeoutError``.
- The response head goes out with the first body chunk; a streamed body is
  sent as it is written. ``Server`` is never sent (#1306); Uvicorn adds
  ``Date``.
- A client that is gone surfaces as ``BrokenPipeError``. Uvicorn's ``send``
  returns silently after a disconnect, so a :class:`_Receiver` (the only
  caller of ``receive``) watches for ``http.disconnect`` and the sender
  refuses to send once it has come. A response-only stream (backup
  progress) therefore ends on its next write.
- Uvicorn's TRACE logging (connection lines and the ASGI message logger,
  which prints paths and query strings) is kept off whatever
  ``PRKS_LOG_LEVEL`` is, because lowering the level must never unlock raw
  data.

Signals stay with PRKS (``backend.jobs.embedded.SignalStop``): Uvicorn's own
handlers are not installed. ``proxy_headers`` is off, because PRKS applies its
own ``PRKS_TRUSTED_PROXIES`` rules to the peer address.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import queue
import socket
import ssl
import threading
import uuid
from types import TracebackType
from typing import Any, Awaitable, Callable, Iterator, Optional

import h11
import uvicorn
from uvicorn.protocols.http.h11_impl import STATUS_PHRASES, H11Protocol

from backend.web.app import App
from backend.web.dispatch import HSTS_VALUE, api_route, begin, dispatch, finalize, finish, security_headers
from backend.web.http import Headers, Request, Response, error_response
from backend.runtime import outbound
from backend.runtime.credential_expiry import SERVED_CERTIFICATE
from backend.web.session_share import SessionShares, session_cookie_name, session_key
from backend.web.settings import served_tls_context
from backend.runtime.log_safety import safe_error_type, safe_log_id

LOGGER = logging.getLogger(__name__)

Scope = dict[str, Any]
Message = dict[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]

#: How long one body read waits for the client when the route set no timeout.
DEFAULT_BODY_IDLE_SECONDS = 60.0
#: How long a stop waits for requests in flight before cancelling them.
GRACEFUL_SHUTDOWN_SECONDS = 30
#: Seconds an idle keep-alive connection stays open.
KEEP_ALIVE_SECONDS = 5
#: Seconds a client has to send a whole request head: from the connection's
#: start (after the TLS handshake) and from the end of each response. Uvicorn
#: has no such limit, so a client could hold a connection forever with a
#: half-sent head, or with no bytes at all (see :class:`_HeadTimeoutH11`).
REQUEST_HEAD_SECONDS = 15
#: Request limits: header count and line length.
MAX_HEADERS = 100
MAX_LINE_BYTES = 65536
#: The largest request head (request line, headers and their line breaks,
#: measured as ``name: value``) PRKS accepts; a larger one is answered 431.
#: The adapter enforces it on the parsed head, so the answer does not depend on
#: how the bytes arrived.
MAX_REQUEST_HEAD_BYTES = 65536
#: h11's buffer for a head still arriving. It is twice the limit above: h11
#: checks only incomplete data, so a head just over the limit must still parse
#: (whether sent at once or in pieces) for the adapter to answer 431. Past this,
#: h11 answers 400 itself, again for either sending pattern, since Uvicorn
#: reads at most 64 KiB at a time. h11's default (16 KiB) refused fragmented
#: heads that passed when sent at once.
H11_HEAD_BUFFER_BYTES = 2 * MAX_REQUEST_HEAD_BYTES
#: Requests that may wait for a PRKS thread, per thread. Past that the
#: server answers 503 at once, so a flood cannot grow the wait list without
#: bound (``limit_concurrency`` stays unset: it also counts idle keep-alive
#: connections, ``docs/http-server.md``).
QUEUE_PER_THREAD = 8
#: Request body a request waiting for a thread may have buffered while the
#: receiver keeps watching for a disconnect (see :class:`_Receiver`).
QUEUED_BODY_BYTES = 65536
_BUSY_BODY = b'{"error":"server_busy"}'
_SESSION_BUSY_BODY = b'{"error":"too_many_requests"}'
_FAILED_BODY = b'{"error":"internal_error"}'
_JSON = b"application/json; charset=utf-8"

_DROPPED_RESPONSE_HEADERS = frozenset({b"server", b"date"})
#: Uvicorn loggers that log request data at TRACE (below DEBUG).
_UVICORN_TRACE_LOGGERS = ("uvicorn.error", "uvicorn.asgi")


def _keep_uvicorn_trace_off() -> None:
    """Hold Uvicorn's loggers at DEBUG or above, so TRACE never logs."""
    for name in _UVICORN_TRACE_LOGGERS:
        logger = logging.getLogger(name)
        logger.setLevel(max(logger.getEffectiveLevel(), logging.DEBUG))


class _Bridge:
    """Run a coroutine on the server's event loop from a request thread."""

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def call(self, make: Callable[[], Awaitable[Any]], timeout: Optional[float] = None) -> Any:
        async def run() -> Any:
            return await make()

        try:
            future = asyncio.run_coroutine_threadsafe(run(), self._loop)
        except RuntimeError as exc:  # the loop has closed
            raise BrokenPipeError("server stopped") from exc
        try:
            return future.result(timeout)
        except TimeoutError:
            future.cancel()
            raise


class _Receiver:
    """The one consumer of ASGI ``receive`` for a request, on the event loop.

    Body messages pass through a one-slot queue, so Uvicorn's flow control
    still pauses a client the route is not reading. After the body it keeps
    waiting, and ``gone`` is set once the client disconnects (or the request
    task ends, as on a forced shutdown).

    While the request still waits for a thread, body messages that arrive
    behind a full queue are merged into the queued one, up to
    :data:`QUEUED_BODY_BYTES`, so the receiver keeps reading and sees a client
    that leaves (Uvicorn reports that only through a later ``receive()``).
    Past that bound it waits as above; such a request then ends at its first
    body read once it runs.

    Once the response starts, body the route left unread is dropped rather
    than queued (:meth:`discard_body`). Otherwise a full queue would stop the
    receiver from ever seeing ``http.disconnect``: a GET carrying a body that
    its route never reads would keep streaming to a client that has gone.
    """

    def __init__(self, receive: Receive) -> None:
        self._receive = receive
        self.messages: asyncio.Queue[Message] = asyncio.Queue(maxsize=1)
        self.gone = threading.Event()
        #: Set on ``http.disconnect`` only (not when the task merely ends), for
        #: code on the loop: a request still waiting for a thread is dropped.
        self.disconnected = asyncio.Event()
        self._discard = asyncio.Event()
        self._serving = False

    def start_serving(self) -> None:
        """The request has a thread: hand body over one message at a time."""
        self._serving = True

    async def run(self) -> None:
        try:
            while True:
                message = await self._receive()
                if message.get("type") != "http.request":
                    self.gone.set()
                    self.disconnected.set()
                    if not self._discard.is_set():
                        await self._put(message)
                    return
                if not self._discard.is_set():
                    await self._put(message)
        finally:
            self.gone.set()

    async def _put(self, message: Message) -> None:
        """Queue ``message``, or drop it if :meth:`discard_body` runs first."""
        if not self._serving and self._merged(message):
            return
        put = asyncio.ensure_future(self.messages.put(message))
        discard = asyncio.ensure_future(self._discard.wait())
        try:
            await asyncio.wait({put, discard}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            put.cancel()
            discard.cancel()

    def _merged(self, message: Message) -> bool:
        """Append ``message``'s body to the queued one, within the bound."""
        if not self.messages.full() or message.get("type") != "http.request":
            return False
        held = self.messages.get_nowait()
        body = held.get("body", b"") + message.get("body", b"")
        if held.get("type") != "http.request" or len(body) > QUEUED_BODY_BYTES:
            self.messages.put_nowait(held)
            return False
        self.messages.put_nowait(
            {"type": "http.request", "body": body, "more_body": message.get("more_body", False)}
        )
        return True

    async def discard_body(self) -> None:
        """The response has started: drop request body the route did not read."""
        self._discard.set()


class _Body:
    """The request body (``Request.body``), pulled from the receiver chunk by chunk.

    A read waits at most the set timeout (``settimeout``, which an upload
    route sets) or :data:`DEFAULT_BODY_IDLE_SECONDS`, then raises
    ``TimeoutError``. A client that has gone ends the body early.
    """

    def __init__(self, bridge: _Bridge, receiver: _Receiver, declared_length: Optional[int]) -> None:
        self._bridge = bridge
        self._receiver = receiver
        self._declared = declared_length
        self._buffer = bytearray()
        self._eof = False
        self._taken = 0
        self._timeout: Optional[float] = None

    def settimeout(self, value: Optional[float]) -> None:
        self._timeout = value

    def gettimeout(self) -> Optional[float]:
        return self._timeout

    @property
    def consumed(self) -> bool:
        if self._buffer:
            return False
        return self._eof or (self._declared is not None and self._taken >= self._declared)

    def _fill(self) -> bool:
        """Append one ASGI body message; False once the body has ended."""
        if self._eof:
            return False
        timeout = DEFAULT_BODY_IDLE_SECONDS if self._timeout is None else self._timeout
        message = self._bridge.call(self._receiver.messages.get, timeout)
        if message.get("type") != "http.request":
            self._eof = True  # http.disconnect: the client is gone
            return False
        self._buffer += message.get("body", b"")
        if not message.get("more_body", False):
            self._eof = True
        return True

    def _take(self, size: int) -> bytes:
        chunk = bytes(self._buffer[:size])
        del self._buffer[:size]
        self._taken += len(chunk)
        return chunk

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            while self._fill():
                pass
            return self._take(len(self._buffer))
        while len(self._buffer) < size and self._fill():
            pass
        return self._take(size)

    def read1(self, size: int = -1) -> bytes:
        while not self._buffer and self._fill():
            pass
        return self._take(len(self._buffer) if size is None or size < 0 else size)


class _Sender:
    """Sends a :class:`Response` as ASGI messages from the request thread.

    The head goes out with the first body chunk, so a bytes answer costs one
    crossing to the event loop (``docs/http-server.md``). A stream's chunks
    are sent as they are written; once the client is gone a write raises
    ``BrokenPipeError`` (Uvicorn's ``send`` would drop it silently).
    """

    def __init__(self, bridge: _Bridge, send: Send, receiver: _Receiver) -> None:
        self._bridge = bridge
        self._send_message = send
        self._receiver = receiver
        self._start: Optional[Message] = None

    def respond(self, response: Response, *, head_only: bool) -> None:
        headers = [
            (name.lower().encode("latin-1"), str(value).encode("latin-1"))
            for name, value in response.headers
            if name.lower().encode("latin-1") not in _DROPPED_RESPONSE_HEADERS
        ]
        self._start = {"type": "http.response.start", "status": int(response.status), "headers": headers}
        if head_only or response.stream is None:
            body = b"" if head_only else response.body
            self._deliver({"type": "http.response.body", "body": body, "more_body": False})
            return
        response.stream(self._write)
        self._deliver({"type": "http.response.body", "body": b"", "more_body": False})

    def _write(self, data: bytes) -> None:
        if data:
            self._deliver({"type": "http.response.body", "body": bytes(data), "more_body": True})

    def _deliver(self, message: Message) -> None:
        if self._receiver.gone.is_set():  # Uvicorn would drop the bytes without an error
            raise BrokenPipeError("client disconnected")
        start, self._start = self._start, None

        async def deliver() -> None:
            if start is not None:
                await self._receiver.discard_body()
                await self._send_message(start)
            await self._send_message(message)

        try:
            self._bridge.call(deliver)
        except OSError as exc:  # uvicorn's ClientDisconnected is an OSError
            raise BrokenPipeError("client disconnected") from exc


def _declared_length(headers: Headers) -> Optional[int]:
    values = headers.get_all("Content-Length")
    if len(values) != 1 or not values[0].strip().isdigit():
        return None
    return int(values[0].strip())


def _request(scope: Scope, app: App, bridge: _Bridge, receiver: _Receiver) -> Request:
    headers = Headers(
        (name.decode("latin-1"), value.decode("latin-1")) for name, value in scope.get("headers", [])
    )
    client = scope.get("client") or ("", 0)
    return Request(
        method=_method(scope),
        path=_path(scope),
        query_string=scope.get("query_string", b"").decode("latin-1"),
        headers=headers,
        app=app,
        request_id=uuid.uuid4().hex[:12],
        # "https" when Uvicorn served this request over TLS (#1339).
        scheme="https" if scope.get("scheme") == "https" else "http",
        peer=(str(client[0]), int(client[1])),
        body=_Body(bridge, receiver, _declared_length(headers)),
    )


def _method(scope: Scope) -> str:
    return str(scope.get("method", "GET")).upper()


def _path(scope: Scope) -> str:
    raw = scope.get("raw_path") or scope.get("path", "/").encode("utf-8")
    return raw.decode("latin-1")


def _head_refusal(request: Request, http_version: str) -> Optional[Response]:
    """431/414 for a request head past PRKS's limits (h11 parses up to twice them)."""
    request_line = len(f"{request.method} {request.target} HTTP/{http_version}".encode("latin-1", "replace")) + 2
    fields = request.headers.items()
    head_bytes = request_line + 2 + sum(len(name) + len(value) + 4 for name, value in fields)
    # The request line first: it counts toward the head too, so a long target
    # with short fields would otherwise be answered 431.
    if request_line > MAX_LINE_BYTES:
        return error_response(414, "Request-URI Too Long")
    if len(fields) > MAX_HEADERS or head_bytes > MAX_REQUEST_HEAD_BYTES or any(
        len(name) + len(value) + 4 > MAX_LINE_BYTES for name, value in fields
    ):
        return error_response(431, "Request header fields too large")
    return None

class _Workers:
    """Reused daemon threads that run PRKS request work.

    Starting a thread per request cost about a third of a millisecond of
    every request (``docs/http-server.md``, baseline). The threads are daemons,
    like the per-request threads were, so a request stuck past the stop grace
    never holds the process open. The ``PRKS_HTTP_THREADS`` slots bound the
    work; a new thread starts only when no thread is idle, which after the
    first requests happens only if a request's task was cancelled while its
    work still runs. :meth:`close` (when serving ends) retires the idle
    threads at once and each busy one when its request returns, so servers
    started and stopped in one process leave no threads behind.
    """

    def __init__(self) -> None:
        self._jobs: "queue.SimpleQueue[Optional[Callable[[], None]]]" = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._idle = 0
        self._closed = False

    def submit(self, job: Callable[[], None]) -> None:
        with self._lock:
            start = self._closed or self._idle == 0
            if not start:
                self._idle -= 1  # that idle thread takes this job
        if start:
            # A job after close() (none is expected) still runs, on a thread
            # that then ends.
            threading.Thread(target=self._loop, args=(job,), name="prks-http", daemon=True).start()
        else:
            self._jobs.put(job)

    def close(self) -> None:
        """Retire every thread: idle ones now, busy ones after their request."""
        with self._lock:
            self._closed = True
            idle, self._idle = self._idle, 0
        for _ in range(idle):
            self._jobs.put(None)

    def _loop(self, job: Optional[Callable[[], None]]) -> None:
        while job is not None:
            try:
                job()
            except Exception as exc:  # noqa: BLE001 - _run reports its own errors; keep the thread
                # Metadata only, like _run: no traceback or message in the log.
                LOGGER.error("http_worker_job_failed error_type=%s", safe_error_type(exc))
            with self._lock:
                if self._closed:
                    return
                self._idle += 1
            job = self._jobs.get()


class PrksAsgiApp:
    """The ASGI application: request work on bounded, reused threads."""

    def __init__(self, server: "UvicornServing", threads: int) -> None:
        self._server = server
        self._threads = threads
        self._share = outbound.share_workers(threads)
        # Requests running or waiting for a thread. Counted synchronously
        # before any await, so a burst cannot slip past the bound while slot
        # acquisitions are still pending.
        self._max_admitted = threads + threads * QUEUE_PER_THREAD
        self._admitted = 0
        # One session's costly requests hold at most half of the server.
        self._sessions = SessionShares(self._max_admitted // 2)
        self._slots: Optional[asyncio.Semaphore] = None
        self._workers = _Workers()

    def close(self) -> None:
        """Serving has ended: retire the request threads."""
        self._workers.close()

    @property
    def admitted(self) -> int:
        """Requests running or waiting for a thread."""
        return self._admitted

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope.get("type") != "http":
            return  # lifespan is off; no WebSocket routes
        if self._slots is None:
            self._slots = asyncio.Semaphore(self._threads)
        slots = self._slots
        if self._admitted >= self._max_admitted:
            await _send_busy(send, https=scope.get("scheme") == "https")
            return
        started = False
        failed = False

        async def tracked(message: Message) -> None:
            nonlocal started
            if failed:  # a request thread that outlived its task must not start a second answer
                raise BrokenPipeError("the request already failed")
            started = True
            await send(message)

        async def answer_failure() -> None:
            # Uvicorn's own 500 for a request that ends before its answer is bare.
            nonlocal failed
            if not started:
                failed = True
                await _send_own_answer(send, 500, _FAILED_BODY, https=scope.get("scheme") == "https")

        found = api_route(self._server.prks_app.routes, _method(scope), _path(scope))
        cost = found.cost if found is not None else None
        key = session_key(scope.get("headers") or [], self._session_cookie(scope)) if cost is not None else ""
        lane = self._sessions.enter(key, cost) if cost is not None else None
        if cost is not None and lane is None:
            await _send_session_busy(send, https=scope.get("scheme") == "https")
            return
        # A fetching request waits for its outbound place before it holds a
        # thread, so a burst of fetches waits instead of failing.
        share = self._share if found is not None and found.fetches else None
        self._admitted += 1
        # The receiver starts before the waits for a place, so a client that
        # leaves while queued is seen (Uvicorn reports it only via receive())
        # and its request is dropped instead of run for nobody. Body messages
        # wait in the receiver's queue meanwhile; none is lost.
        receiver = _Receiver(receive)
        watch = asyncio.ensure_future(receiver.run())
        laned = shared = acquired = False
        try:
            try:
                if lane is not None:
                    laned = await self._take_unless_disconnected(receiver, lane.take, lane.give)
                    if not laned:
                        return
                if share is not None:
                    shared = await self._take_unless_disconnected(receiver, share.take, share.give)
                    if not shared:
                        return  # the client left while queued: nobody to answer
                acquired = await self._take_unless_disconnected(receiver, slots.acquire, slots.release)
                if not acquired:
                    return
                receiver.start_serving()
                await self._serve(scope, receiver, tracked, shared)
            except BaseException:  # a stop past its grace, queued or running, or a thread that cannot start
                await answer_failure()
                raise
            finally:
                if acquired:
                    slots.release()
                if shared:
                    assert share is not None
                    share.give()
                if laned:
                    assert lane is not None
                    lane.give()
            await answer_failure()
        finally:
            self._admitted -= 1
            if lane is not None:
                assert cost is not None
                self._sessions.leave(key, cost, lane)
            watch.cancel()
            receiver.gone.set()

    def _session_cookie(self, scope: Scope) -> bytes:
        auth = self._server.prks_app.auth
        secure = bool(auth is not None and auth.settings.secure_cookies) or scope.get("scheme") == "https"
        return session_cookie_name(secure)

    @staticmethod
    async def _take_unless_disconnected(receiver: _Receiver, take: Callable[[], Awaitable[Any]],
                                        give: Callable[[], None]) -> bool:
        """Take a place with ``take``; False (holding none) if the client leaves first.

        ``take`` hands back a place it was given when its wait is cancelled,
        like ``asyncio.Semaphore.acquire``.
        """
        acquire = asyncio.ensure_future(take())
        left = asyncio.ensure_future(receiver.disconnected.wait())
        acquired = False
        try:
            await asyncio.wait({acquire, left}, return_when=asyncio.FIRST_COMPLETED)
            if not acquire.done():
                acquire.cancel()
            # Settle the acquisition without awaiting its result, so a
            # cancellation of this task itself is never caught here.
            await asyncio.wait({acquire})
            acquired = not acquire.cancelled() and acquire.exception() is None
        finally:
            left.cancel()
            if not acquire.done():
                acquire.cancel()
            elif acquired and receiver.disconnected.is_set():
                give()  # taken as the client left: run nothing
                acquired = False
            elif not acquired and not acquire.cancelled() and acquire.exception() is None:
                give()  # this task was cancelled after the place was taken
        return acquired

    async def _serve(self, scope: Scope, receiver: _Receiver, send: Send, shared: bool) -> None:
        loop = asyncio.get_running_loop()
        done: asyncio.Future[None] = loop.create_future()
        self._workers.submit(lambda: self._run(loop, done, scope, receiver, send, shared))
        await done

    def _run(
        self,
        loop: asyncio.AbstractEventLoop,
        done: "asyncio.Future[None]",
        scope: Scope,
        receiver: _Receiver,
        send: Send,
        shared: bool,
    ) -> None:
        bridge = _Bridge(loop)
        request: Optional[Request] = None
        response: Optional[Response] = None
        try:
            with outbound.holding_share() if shared else contextlib.nullcontext():
                try:
                    request = _request(scope, self._server.prks_app, bridge, receiver)
                    begin(request)
                    try:
                        response = _head_refusal(request, str(scope.get("http_version", "1.1"))) or dispatch(request)
                        finalize(request, response)
                        _Sender(bridge, send, receiver).respond(response, head_only=request.method == "HEAD")
                    finally:
                        if response is not None and response.cleanup is not None:
                            response.cleanup()
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except Exception as exc:  # logged metadata-only, still in the request's scope; the connection closes
                    LOGGER.error(
                        "http_request_failed error_type=%s request_id=%s",
                        safe_error_type(exc),
                        safe_log_id(request.request_id if request is not None else ""),
                    )
                finally:
                    if request is not None:
                        finish(request)
        finally:
            with contextlib.suppress(RuntimeError):  # the loop has closed
                loop.call_soon_threadsafe(_resolve, done)


def _own_answer_headers(content_type: bytes, body: bytes, *, https: bool) -> list[tuple[bytes, bytes]]:
    """Headers of an answer the server writes without ``finalize``.

    It carries the security headers, and HSTS over PRKS's own TLS, like every
    other answer, and closes the connection.
    """
    headers = [
        (b"content-type", content_type),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"cache-control", b"no-store"),
        *(
            (name.lower().encode("ascii"), value.encode("ascii"))
            for name, value in security_headers(sandbox=True)
        ),
        (b"connection", b"close"),
    ]
    if https:
        headers.append((b"strict-transport-security", HSTS_VALUE.encode("ascii")))
    return headers


async def _send_own_answer(send: Send, status: int, body: bytes, *, https: bool, retry: bool = False) -> None:
    headers = _own_answer_headers(_JSON, body, https=https)
    if retry:
        headers.append((b"retry-after", b"1"))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body, "more_body": False})


async def _send_session_busy(send: Send, *, https: bool) -> None:
    """429 for a costly request over its session's bound, without starting a thread."""
    LOGGER.info("request_rejected reason=too_many_requests")
    await _send_own_answer(send, 429, _SESSION_BUSY_BODY, https=https, retry=True)


async def _send_busy(send: Send, *, https: bool) -> None:
    """503 for a request over the wait-list bound, without starting a thread."""
    LOGGER.info("request_rejected reason=server_busy")
    await _send_own_answer(send, 503, _BUSY_BODY, https=https, retry=True)


def _resolve(done: "asyncio.Future[None]") -> None:
    if not done.done():
        done.set_result(None)


class _HeadTimeoutH11(H11Protocol):
    """Uvicorn's h11 protocol, closing a connection whose request head is late.

    The deadline (:data:`REQUEST_HEAD_SECONDS`) starts when the connection is
    made and again when each response completes, and ends when a whole head
    has arrived. Bytes that arrive in between do not extend it, so trickling a
    head byte by byte does not help. Keep-alive is unchanged: an idle
    connection still closes after :data:`KEEP_ALIVE_SECONDS`.
    """

    _head_deadline: Optional[asyncio.TimerHandle] = None

    def connection_made(self, transport: asyncio.Transport) -> None:  # type: ignore[override]
        super().connection_made(transport)
        # asyncio sets TCP_NODELAY only on sockets whose ``proto`` is
        # IPPROTO_TCP, and an accepted socket reports 0. Without it, the
        # response head and body leave as two segments, and on a keep-alive
        # connection the second waits for the client's delayed ACK: about
        # 40 ms per request (docs/http-server.md, baseline).
        sock = transport.get_extra_info("socket")
        if sock is not None and sock.family in (socket.AF_INET, socket.AF_INET6):
            with contextlib.suppress(OSError):
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._arm_head_deadline()

    def connection_lost(self, exc: Optional[Exception]) -> None:
        self._cancel_head_deadline()
        super().connection_lost(exc)

    def handle_events(self) -> None:
        cycle = self.cycle
        super().handle_events()
        if self.cycle is not cycle:  # a whole head arrived: a new request
            self._cancel_head_deadline()

    def on_response_complete(self) -> None:
        # Armed first: a pipelined head already buffered is handled inside
        # super(), and its handle_events cancels the deadline again.
        if not self.transport.is_closing():
            self._arm_head_deadline()
        super().on_response_complete()

    def send_400_response(self, msg: str) -> None:
        """Uvicorn's answer to a request h11 cannot parse, with PRKS's headers."""
        body = msg.encode("ascii")
        headers = _own_answer_headers(b"text/plain; charset=utf-8", body, https=self.scheme == "https")
        for event in (
            h11.Response(status_code=400, headers=headers, reason=STATUS_PHRASES[400]),
            h11.Data(data=body),
            h11.EndOfMessage(),
        ):
            self.transport.write(self.conn.send(event))
        self.transport.close()

    def _arm_head_deadline(self) -> None:
        self._cancel_head_deadline()
        self._head_deadline = self.loop.call_later(REQUEST_HEAD_SECONDS, self._head_late)

    def _cancel_head_deadline(self) -> None:
        if self._head_deadline is not None:
            self._head_deadline.cancel()
            self._head_deadline = None

    def _head_late(self) -> None:
        self._head_deadline = None
        if not self.transport.is_closing():
            self.transport.close()  # connection_lost records it with h11


class _Server(uvicorn.Server):
    @contextlib.contextmanager
    def capture_signals(self) -> Iterator[None]:
        # PRKS's SignalStop owns SIGTERM/SIGINT and calls shutdown().
        yield


class UvicornServing:
    """``backend.jobs.embedded.Serving`` over Uvicorn, serving one :class:`App`.

    The listening socket is bound here, so a bind failure surfaces before
    serving, and ``server_address`` is known at once. ``prks_app`` is what
    the routes serve; the composition root may finish it (identity, jobs,
    readiness) before :meth:`serve_forever`.
    """

    def __init__(
        self,
        address: tuple[str, int],
        prks_app: App,
        *,
        threads: int,
        tls_cert_file: Optional[str] = None,
        tls_key_file: Optional[str] = None,
    ) -> None:
        self.prks_app = prks_app
        # Built before the bind, so a certificate that fails its checks refuses here, in the caller's thread.
        self._tls: Optional[ssl.SSLContext] = None
        if tls_cert_file and tls_key_file:
            self._tls, chain = served_tls_context(tls_cert_file, tls_key_file)
            SERVED_CERTIFICATE.loaded(chain)
        self._socket = socket.create_server(address, family=socket.AF_INET, backlog=128)
        self.server_address: tuple[str, int] = self._socket.getsockname()[:2]
        self._threads = threads
        self._server: Optional[_Server] = None
        self.app: Optional[PrksAsgiApp] = None
        self._lock = threading.Lock()
        self._stop_requested = False
        self._stopped = threading.Event()
        self._closed = False

    def _config(self) -> uvicorn.Config:
        self.app = PrksAsgiApp(self, self._threads)
        return uvicorn.Config(
            self.app,
            http=_HeadTimeoutH11,
            loop="asyncio",
            ws="none",
            lifespan="off",
            interface="asgi3",
            log_config=None,
            access_log=False,
            proxy_headers=False,
            server_header=False,
            date_header=True,
            timeout_keep_alive=KEEP_ALIVE_SECONDS,
            h11_max_incomplete_event_size=H11_HEAD_BUFFER_BYTES,
            timeout_graceful_shutdown=GRACEFUL_SHUTDOWN_SECONDS,
            ssl_context_factory=self._tls_context if self._tls is not None else None,
        )

    def _tls_context(self, _config: uvicorn.Config, _default: Callable[[], ssl.SSLContext]) -> ssl.SSLContext:
        assert self._tls is not None
        return self._tls

    def serve_forever(self, poll_interval: float = 0.5) -> None:  # noqa: ARG002 - Serving protocol
        with self._lock:
            if self._stop_requested:
                self._stopped.set()
                return
            _keep_uvicorn_trace_off()
            self._server = _Server(self._config())
        try:
            self._server.run(sockets=[self._socket])
        finally:
            if self.app is not None:
                self.app.close()
            self._stopped.set()

    def shutdown(self) -> None:
        """Stop serving and wait until :meth:`serve_forever` has returned."""
        with self._lock:
            self._stop_requested = True
            server = self._server
        if server is None:
            return
        server.should_exit = True
        self._stopped.wait()

    def server_close(self) -> None:
        if not self._closed:
            self._closed = True
            with contextlib.suppress(OSError):
                self._socket.close()

    def __enter__(self) -> "UvicornServing":
        return self

    def __exit__(
        self,
        exc_type: Optional[type[BaseException]],
        exc: Optional[BaseException],
        tb: Optional[TracebackType],
    ) -> None:
        self.server_close()
