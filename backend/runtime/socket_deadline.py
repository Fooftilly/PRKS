"""A total deadline for one outbound socket.

A per-operation socket timeout restarts with every read, so a server that
sends a byte at a time keeps a request alive for as long as it likes. The
watchdog shuts the socket down at an absolute ``time.monotonic()`` deadline,
which ends any read or write blocked on it.
"""

from __future__ import annotations

import socket
import ssl
import threading
import time
from typing import Optional


def client_tls_context(cafile: str | None = None) -> ssl.SSLContext:
    """A verifying client context that accepts nothing older than TLS 1.2."""
    context = ssl.create_default_context(cafile=cafile)
    system_minimum = context.minimum_version
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    # A floor, not a pin: a system policy of TLS 1.3 stays.
    if system_minimum == ssl.TLSVersion.TLSv1_3:
        context.minimum_version = ssl.TLSVersion.TLSv1_3
    return context


def certificate_refused(exc: BaseException) -> bool:
    """Whether ``exc`` is a peer certificate that failed verification, also inside a urllib error."""
    return isinstance(exc, ssl.SSLCertVerificationError) or isinstance(
        getattr(exc, "reason", None), ssl.SSLCertVerificationError)


def remaining(deadline: float) -> float | None:
    """Seconds left before ``deadline``, or None once it has passed."""
    left = deadline - time.monotonic()
    if left <= 0:
        return None
    return left


def close_socket(sock) -> None:
    if sock is None:
        return
    try:
        sock.close()
    except OSError:
        pass


def interrupt_socket(sock) -> None:
    if sock is None:
        return
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    close_socket(sock)


class SocketDeadlineWatchdog:
    """Interrupt one socket at an absolute monotonic deadline."""

    def __init__(self, deadline: float):
        self._deadline = deadline
        self._lock = threading.Lock()
        self._sock = None
        self._timer = None
        self._cancelled = False
        self._fired = False

    def arm(self, sock) -> bool:
        left = remaining(self._deadline)
        if left is None:
            interrupt_socket(sock)
            return False
        with self._lock:
            self._cancelled = False
            self._sock = sock
            timer = threading.Timer(left, self._fire)
            timer.daemon = True
            self._timer = timer
        timer.start()
        return True

    def retarget(self, sock) -> bool:
        """Watch ``sock`` instead; False, with ``sock`` shut, when the deadline has already fired."""
        with self._lock:
            fired = self._fired
            if not fired:
                self._sock = sock
        if fired:
            interrupt_socket(sock)
        return not fired

    def start_tls(self, context: ssl.SSLContext, sock: socket.socket, server_hostname: str,
                  silence: float | None = None) -> ssl.SSLSocket:
        """``sock`` in TLS, the handshake inside the deadline; raises ``TimeoutError`` past it.

        The handshake and each later read wait at most ``silence`` seconds, when it is given.

        Wrapping detaches ``sock``, so the watchdog must watch the TLS socket
        before the handshake starts.
        """
        try:
            wrapped = context.wrap_socket(sock, server_hostname=server_hostname, do_handshake_on_connect=False)
        except BaseException:
            close_socket(sock)
            raise
        if not self.retarget(wrapped):
            raise TimeoutError("deadline passed before the TLS handshake")
        left = remaining(self._deadline)
        if left is None:
            interrupt_socket(wrapped)
            raise TimeoutError("deadline passed before the TLS handshake")
        try:
            wrapped.settimeout(left if silence is None else min(left, silence))
            wrapped.do_handshake()
        except BaseException:
            close_socket(wrapped)
            raise
        return wrapped

    def cancel(self) -> None:
        with self._lock:
            self._cancelled = True
            timer = self._timer
            self._timer = None
            self._sock = None
        if timer is not None:
            timer.cancel()

    def _fire(self) -> None:
        with self._lock:
            if self._cancelled:
                return
            self._fired = True
            sock = self._sock
            self._sock = None
        interrupt_socket(sock)
