"""Pass the admin lines and the capacity lines of ``prks-security.log`` to stdout.

An admin command writes its events to the terminal that ran it, and the
capacity line of any process is written to the file only, so the file is the
one source of both.

Run as ``python -m backend.runtime.security_log_follow PATH``. The
``admin-events`` Compose service runs it on a read-only mount, so it opens
nothing for writing. It reads under a shared lock on the writer's lock file:
a writer holds that lock exclusively while it rotates, appends, or cuts a
line that a crash or a failed write left unfinished. The offset moves only
past a newline, so a part of a line is read again from disk until it is
complete or cut. Each lock hold reads about 1 MiB at most; parsing and output
happen after the unlock, because a writer gives up after two seconds.
"""

from __future__ import annotations

import fcntl
import json
import os
import sys
import time
from typing import BinaryIO, Optional

POLL_SECONDS = 0.5
_CHUNK = 1 << 16
_LOCKED_READ = 1 << 20
_READ_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)


def _open(path: str) -> Optional[int]:
    try:
        return os.open(path, _READ_FLAGS)
    except FileNotFoundError:
        return None


def _forwarded(line: bytes) -> bool:
    try:
        event = json.loads(line)
    except ValueError:
        return False
    return isinstance(event, dict) and (event.get("process") == "admin" or event.get("event") == "log.capacity")


class Follower:
    """Follows one log path across rotations, from the start of the file it finds first."""

    def __init__(self, path: str, out: BinaryIO) -> None:
        self.path = path
        self.out = out
        self._fd: Optional[int] = None
        self._offset = 0

    def close(self) -> None:
        if self._fd is not None:
            os.close(self._fd)
            self._fd = None

    def poll(self) -> None:
        """Pass on every forwarded line that is complete now."""
        while True:
            lines, more = self._take()
            # Parsed and written after the unlock: writers wait at most one bounded read.
            kept = [line + b"\n" for line in lines.split(b"\n")[:-1] if _forwarded(line)]
            if kept:
                self.out.write(b"".join(kept))
                self.out.flush()
            if not more:
                return

    def _take(self) -> tuple[bytes, bool]:
        """Read up to ``_LOCKED_READ`` bytes of complete lines under the shared lock; say if more may follow."""
        lock = _open(self.path + ".lock")
        if lock is None:
            return b"", False
        try:
            fcntl.flock(lock, fcntl.LOCK_SH)
            if self._fd is None:
                self._fd = _open(self.path)
                self._offset = 0
            if self._fd is None:
                return b"", False
            lines, at_end = self._read(self._fd)
            if not at_end:
                return lines, True
            try:
                current = os.stat(self.path, follow_symlinks=False)
            except FileNotFoundError:
                return lines, False
            held = os.fstat(self._fd)
            if (current.st_dev, current.st_ino) == (held.st_dev, held.st_ino):
                return lines, False
            # The writer cut the unfinished line before it renamed the file, so the old file is read to its end.
            self.close()
            return lines, True
        finally:
            os.close(lock)

    def _read(self, fd: int) -> tuple[bytes, bool]:
        size = os.fstat(fd).st_size
        if size < self._offset:
            self._offset = 0
        pending = b""
        while self._offset + len(pending) < size:
            chunk = os.pread(fd, min(_CHUNK, size - self._offset - len(pending)), self._offset + len(pending))
            if not chunk:
                break
            pending += chunk
            end = pending.rfind(b"\n") + 1
            if end and len(pending) >= _LOCKED_READ:
                self._offset += end
                return pending[:end], False
        end = pending.rfind(b"\n") + 1
        self._offset += end
        return pending[:end], True


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print("usage: python -m backend.runtime.security_log_follow PATH", file=sys.stderr)
        return 2
    follower = Follower(argv[0], sys.stdout.buffer)
    while True:
        follower.poll()
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
