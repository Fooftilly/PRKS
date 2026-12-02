"""A total deadline for one outbound socket.

A per-operation socket timeout restarts with every read, so a server that
sends a byte at a time keeps a request alive for as long as it likes. The
watchdog shuts the socket down at an absolute ``time.monotonic()`` deadline,
which ends any read or write blocked on it.
"""

from __future__ import annotations

import socket
import threading
import time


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

    def retarget(self, sock) -> None:
        with self._lock:
            self._sock = sock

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
            sock = self._sock
            self._sock = None
        interrupt_socket(sock)
