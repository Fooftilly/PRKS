"""Outbound requests from the PRKS server: each service's limits and the fixed-provider client.

Two clients send every outbound HTTP request. :func:`fetch` reaches a fixed
provider (DOI and ISBN lookup, YouTube oEmbed) at a host that PRKS names.
``backend/media/person_image.py`` reaches a user-named public image URL at a
checked and pinned address. Both refuse redirects, bound the answer in size
and in total time, send no credential and no cookie, and take a slot of their
:class:`Service` first. ``docs/threat-model.md`` (Outbound communication)
lists each service with its numbers.
"""

from __future__ import annotations

import http.client
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from typing import Any, Optional

from backend.runtime.socket_deadline import SocketDeadlineWatchdog, client_tls_context, remaining

#: The longest URL PRKS sends, in UTF-8 bytes. Common servers and proxies
#: accept a request line of 8 KiB; this stays well under it.
MAX_URL_BYTES = 2048


class Busy(OSError):
    """Every slot of a service stayed taken until the request's deadline: nothing was sent."""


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
    def slot(self, deadline: float) -> Iterator[None]:
        """Hold one of the service's slots; wait for a free one only until ``deadline``."""
        left = remaining(deadline)
        if left is None or not self._slots.acquire(timeout=left):
            raise Busy(f"{self.name} has no free slot")
        try:
            yield
        finally:
            self._slots.release()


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

    def __init__(self, watchdog: SocketDeadlineWatchdog) -> None:
        super().__init__()
        self._watchdog = watchdog

    def https_open(self, req: urllib.request.Request) -> Any:
        watchdog = self._watchdog

        class Connection(http.client.HTTPSConnection):
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                kwargs["context"] = self._tls = kwargs.get("context") or _tls_context()
                super().__init__(*args, **kwargs)
                self._tls_host: Optional[str] = None
                create = self._create_connection

                def watched(*args: Any, **kwargs: Any) -> socket.socket:
                    sock = create(*args, **kwargs)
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
                self.sock = watchdog.start_tls(self._tls, self.sock, self._tls_host or self.host)

        return self.do_open(Connection, req)


def fetch(service: Service, url: str) -> Optional[bytes]:
    """GET ``url`` on one of ``service``'s hosts: the body of a 200, ``None`` for a 404.

    Raises ``ValueError`` for a URL the service may not send, :class:`Busy`
    when no slot frees in time, and ``OSError`` for anything else (no
    connection, a redirect or another status, a broken, late or too large
    answer). HTTPS only; an ``HTTPS_PROXY`` from the environment is used as a
    tunnel, and TLS still checks the service's host name.
    """
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or parts.hostname not in service.hosts or parts.port not in (None, 443) \
            or parts.username is not None or not url_fits(url):
        raise ValueError(f"not a {service.name} URL")
    deadline = time.monotonic() + service.timeout_seconds
    with service.slot(deadline):
        watchdog = SocketDeadlineWatchdog(deadline)
        opener = urllib.request.build_opener(_NoRedirect(), _DeadlineHTTPSHandler(watchdog))
        request = urllib.request.Request(url, headers={"User-Agent": service.user_agent, "Accept": service.accept})
        try:
            with opener.open(request, timeout=remaining(deadline) or 0.001) as answer:
                body = answer.read(service.max_answer_bytes + 1)
        except urllib.error.HTTPError as error:
            error.close()
            if error.code == 404:
                return None
            raise OSError(f"{service.name} answered {error.code}") from None
        except (http.client.HTTPException, ValueError) as error:
            # A broken answer (a cut-off body, a bad status line, a socket shut at the deadline) is no OSError.
            raise OSError(f"{service.name} answer broken: {type(error).__name__}") from None
        finally:
            watchdog.cancel()
    if remaining(deadline) is None:
        # The watchdog may have cut the answer short: a close-delimited body then just ends.
        raise OSError(f"{service.name} timed out")
    if len(body) > service.max_answer_bytes:
        raise OSError(f"{service.name} answer too large")
    return body
