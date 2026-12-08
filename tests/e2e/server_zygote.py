"""Start E2E PRKS servers by forking one process that has already imported them.

``python -m tests.e2e.server_zygote`` imports the server's modules once, then
forks one child per request. Each child is a new process with its own
environment, logs, port, database and storage, and runs ``prks_app.py`` as
``__main__`` exactly as ``python prks_app.py`` would. Only the import work is
shared.

Protocol (JSON lines), keyed by a spawn id the client chooses: the client
writes ``{"id", "argv", "env", "stdout", "stderr", "cwd"}`` and reads
``{"pid", "id"}``. The child then waits at a start gate. The client opens a
pidfd and writes ``{"watch": id}``, which opens the gate. ``{"abandon": id}``
or the loss of the zygote closes the gate, and the child exits without
running the server. So a child runs only while the client holds its pidfd,
and the zygote reaps only watched children. Each reaped child is reported as
``{"exit": id, "code"}``.
"""

from __future__ import annotations

import errno
import io
import json
import os
import select
import selectors
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import IO, Any

REPO = Path(__file__).resolve().parents[2]
PRELOAD = (
    "prks_app",
    "backend.api",
    "backend.web.asgi",
    "backend.jobs.worker",
    "uvicorn",
)


def available() -> bool:
    if not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        return False
    try:
        os.close(os.pidfd_open(os.getpid()))
    except OSError as error:
        if error.errno in (errno.ENOSYS, errno.EPERM):
            return False
        raise
    return True


def _is_open(fd: int) -> bool:
    try:
        os.fstat(fd)
    except OSError:
        return False
    return True


def _run_child(request: dict[str, Any], keep: frozenset[int]) -> None:
    for sig in (signal.SIGCHLD, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, signal.SIG_DFL)
    # A fresh interpreter ignores SIGPIPE; with the default action a client
    # that closes its socket mid-response kills the server.
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    signal.set_wakeup_fd(-1)
    null = os.open(os.devnull, os.O_RDONLY)
    out = os.open(request["stdout"], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    err = os.open(request["stderr"], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.dup2(null, 0)
    os.dup2(out, 1)
    os.dup2(err, 2)
    # The descriptors the preloaded libraries opened stay: they cache them
    # (libffi maps its trampolines from one), and a socket that reused the
    # number would break them.
    low = 3
    for fd in sorted(keep):
        os.closerange(low, fd)
        low = fd + 1
    os.closerange(low, os.sysconf("SC_OPEN_MAX"))
    sys.stdin = io.TextIOWrapper(io.FileIO(0, "r", closefd=False))
    sys.stdout = io.TextIOWrapper(io.FileIO(1, "w", closefd=False), write_through=True)
    sys.stderr = io.TextIOWrapper(io.FileIO(2, "w", closefd=False), write_through=True)
    os.environ.clear()
    os.environ.update(request["env"])
    os.chdir(request["cwd"])
    sys.argv = list(request["argv"])
    sys.path[0] = str(Path(sys.argv[0]).resolve().parent)
    import runpy

    code = 0
    try:
        runpy.run_path(sys.argv[0], run_name="__main__")
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
        if not isinstance(exc.code, int) and exc.code is not None:
            print(exc.code, file=sys.stderr)
    except BaseException:
        import traceback

        traceback.print_exc()
        code = 1
    finally:
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        finally:
            os._exit(code)


def serve() -> None:
    sys.path.insert(0, str(REPO))
    for name in PRELOAD:
        __import__(name)
    if threading.active_count() != 1:
        raise SystemExit("server_zygote: preloading started a thread; forking is unsafe")
    keep = frozenset(fd for fd in map(int, os.listdir("/proc/self/fd")) if fd > 2 and _is_open(fd))
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)
    signal.set_wakeup_fd(wake_w)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    replies = io.TextIOWrapper(io.FileIO(1, "w", closefd=False), write_through=True)
    os.set_blocking(0, False)
    selector = selectors.DefaultSelector()
    selector.register(0, selectors.EVENT_READ, "command")
    selector.register(wake_r, selectors.EVENT_READ, "signal")
    # Keyed by the client's spawn id: a reaped pid can be reused by a later spawn.
    children: dict[int, int] = {}
    gates: dict[int, int] = {}
    watched: dict[int, int] = {}
    pending = ""

    def reply(message: dict[str, Any]) -> None:
        replies.write(json.dumps(message) + "\n")

    def close_gate(spawn_id: int, start: bool) -> None:
        gate = gates.pop(spawn_id, None)
        if gate is not None:
            try:
                if start:
                    os.write(gate, b"s")
            except BrokenPipeError:
                pass  # The child ended before its start; reap() reports it.
            finally:
                os.close(gate)

    def reap() -> None:
        for spawn_id, pid in list(watched.items()):
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                del watched[spawn_id], children[spawn_id]
                reply({"exit": spawn_id, "code": os.waitstatus_to_exitcode(status)})

    try:
        while True:
            for key, _ in selector.select():
                if key.data == "signal":
                    while True:
                        try:
                            if not os.read(wake_r, 512):
                                break
                        except BlockingIOError:
                            break
                    reap()
                    continue
                try:
                    chunk = os.read(0, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    return
                pending += chunk.decode()
                while "\n" in pending:
                    line, pending = pending.split("\n", 1)
                    message = json.loads(line)
                    if "watch" in message:
                        spawn_id = int(message["watch"])
                        watched[spawn_id] = children[spawn_id]
                        close_gate(spawn_id, start=True)
                        reap()
                        continue
                    if "abandon" in message:
                        spawn_id = int(message["abandon"])
                        if spawn_id in children:
                            close_gate(spawn_id, start=False)
                            watched[spawn_id] = children[spawn_id]
                            reap()
                        continue
                    try:
                        gate_r, gate_w = os.pipe()
                    except OSError as error:
                        reply({"failed": message["id"], "error": str(error)})
                        continue
                    try:
                        pid = os.fork()
                    except OSError as error:
                        os.close(gate_r)
                        os.close(gate_w)
                        reply({"failed": message["id"], "error": str(error)})
                        continue
                    if pid == 0:
                        # The child must never unwind into this loop's cleanup,
                        # which signals its siblings.
                        try:
                            for fd in (gate_w, *gates.values()):
                                os.close(fd)
                            if os.read(gate_r, 1) == b"s":
                                os.close(gate_r)
                                _run_child(message, keep)
                        finally:
                            os._exit(127)
                    os.close(gate_r)
                    children[int(message["id"])] = pid
                    gates[int(message["id"])] = gate_w
                    reply({"pid": pid, "id": message["id"]})
    finally:
        for pid in children.values():
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


# A child that ends after its zygote is reaped by init: its status is lost.
LOST_EXIT = 255
REPORT_TIMEOUT = 2.0


class ZygoteProcess:
    """The parts of ``subprocess.Popen`` the harness uses, for a zygote child."""

    def __init__(self, client: "ZygoteClient", pid: int, spawn_id: int):
        self._client = client
        self.pid = pid
        self._spawn_id = spawn_id
        self._code: int | None = None
        # Reentrant: the worker's SIGTERM handler stops servers on the thread
        # it interrupted, possibly inside a call that holds this lock.
        self._lock = threading.RLock()
        self._pidfd = os.pidfd_open(pid)
        try:
            client.send({"watch": spawn_id})
        except BaseException:
            os.close(self._pidfd)
            raise

    def _settled(self, code: int | None) -> int | None:
        with self._lock:
            if self._code is not None:
                return self._code
            if code is not None:
                self._code = code
                if self._pidfd >= 0:
                    os.close(self._pidfd)
                    self._pidfd = -1
        return code

    def _ended_without_report(self, timeout: float | None) -> bool:
        if not self._client.closed:
            return False
        deadline = None if timeout is None else time.monotonic() + timeout
        # Short probes, so a waiter never holds the lock that kill() needs.
        while True:
            if self._exited():
                return True
            left = None if deadline is None else deadline - time.monotonic()
            if left is not None and left <= 0:
                return False
            time.sleep(0.02 if left is None else min(0.02, left))

    def _exited(self) -> bool:
        with self._lock:
            if self._pidfd < 0:
                return True
            poller = select.poll()
            poller.register(self._pidfd, select.POLLIN)
            return bool(poller.poll(0))

    @property
    def returncode(self) -> int | None:
        if self._code is not None:
            return self._code
        # The reader stores every report before it publishes closure.
        ended = self._ended_without_report(0)
        if not ended and self._client.exit_code(self._spawn_id) is None and self._exited():
            # The report is on its way.
            self._client.wait_exit(self._spawn_id, REPORT_TIMEOUT)
        code = self._client.exit_code(self._spawn_id)
        if code is None and ended:
            code = LOST_EXIT
        return self._settled(code)

    def poll(self) -> int | None:
        return self.returncode

    def ended_without_report(self) -> bool:
        """True when the child has exited but its status has not arrived."""
        return self.returncode is None and self._exited()

    def _signal(self, sig: int) -> None:
        if self.returncode is not None:
            return
        with self._lock:
            if self._pidfd < 0:
                return
            try:
                signal.pidfd_send_signal(self._pidfd, sig)
            except ProcessLookupError:
                pass

    def terminate(self) -> None:
        self._signal(signal.SIGTERM)

    def kill(self) -> None:
        self._signal(signal.SIGKILL)

    def wait(self, timeout: float | None = None) -> int:
        if self._code is not None:
            return self._code
        deadline = None if timeout is None else time.monotonic() + timeout
        self._client.wait_exit(self._spawn_id, timeout)
        left = None if deadline is None else max(0.0, deadline - time.monotonic())
        ended = self._ended_without_report(left)
        code = self._client.exit_code(self._spawn_id)
        if code is None and ended:
            code = LOST_EXIT
        code = self._settled(code)
        if code is None:
            raise subprocess.TimeoutExpired(str(self.pid), timeout or 0)
        return code


class ZygoteClient:
    SPAWN_TIMEOUT = 30.0

    def __init__(self, python: str):
        self._proc = subprocess.Popen(
            [python, "-m", "tests.e2e.server_zygote"],
            cwd=str(REPO),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self._changed = threading.Condition()
        self._next_id = 0
        self._spawned: dict[int, int] = {}
        self._abandoned: set[int] = set()
        self._exits: dict[int, int] = {}
        self._failed: dict[int, str] = {}
        self._closed = False
        self._reader = threading.Thread(target=self._read, name="prks-server-zygote", daemon=True)
        self._reader.start()

    def _read(self) -> None:
        stream: IO[str] | None = self._proc.stdout
        assert stream is not None
        try:
            for line in stream:
                message = json.loads(line)
                late = None
                with self._changed:
                    if "pid" in message:
                        spawn_id = int(message["id"])
                        if spawn_id in self._abandoned:
                            late = spawn_id
                        else:
                            self._spawned[spawn_id] = int(message["pid"])
                    elif "failed" in message:
                        self._failed[int(message["failed"])] = str(message["error"])
                    else:
                        self._exits[int(message["exit"])] = int(message["code"])
                    self._changed.notify_all()
                if late is not None:
                    # Sent without the condition: a signal handler on the
                    # sending thread may wait for it.
                    self._release(late)
        finally:
            with self._changed:
                self._closed = True
                self._changed.notify_all()

    @property
    def closed(self) -> bool:
        with self._changed:
            return self._closed

    def alive(self) -> bool:
        return self._proc.poll() is None and not self._closed

    def send(self, message: dict[str, Any]) -> None:
        stream = self._proc.stdin
        assert stream is not None
        with self._send_lock:
            stream.write(json.dumps(message) + "\n")
            stream.flush()

    def spawn(self, argv: list[str], env: dict[str, str], stdout: str, stderr: str, cwd: str) -> ZygoteProcess:
        with self._lock:
            self._next_id += 1
            spawn_id = self._next_id
            self.send({"id": spawn_id, "argv": argv, "env": env, "stdout": stdout, "stderr": stderr, "cwd": cwd})
            with self._changed:
                self._changed.wait_for(
                    lambda: spawn_id in self._spawned or spawn_id in self._failed or self._closed,
                    timeout=self.SPAWN_TIMEOUT,
                )
                if spawn_id in self._failed:
                    raise RuntimeError("the E2E server zygote could not start a server: " + self._failed.pop(spawn_id))
                if spawn_id not in self._spawned:
                    # A late reply kills that child.
                    self._abandoned.add(spawn_id)
                    if self._closed:
                        raise RuntimeError("the E2E server zygote exited")
                    raise RuntimeError("the E2E server zygote did not answer")
                pid = self._spawned.pop(spawn_id)
            try:
                return ZygoteProcess(self, pid, spawn_id)
            except BaseException:
                self._release(spawn_id)
                raise

    def _release(self, spawn_id: int) -> None:
        """Release a child that has no handle. It has not passed its start gate."""
        try:
            self.send({"abandon": spawn_id})
        except OSError:
            pass  # The zygote is gone, which closed the gate.
        except ValueError:
            if not self._stdin_closed():
                raise  # close() closed the stream; the zygote then closes every gate.

    def _stdin_closed(self) -> bool:
        stream = self._proc.stdin
        return stream is None or stream.closed

    def exit_code(self, spawn_id: int) -> int | None:
        with self._changed:
            return self._exits.get(spawn_id)

    def wait_exit(self, spawn_id: int, timeout: float | None) -> int | None:
        with self._changed:
            self._changed.wait_for(lambda: spawn_id in self._exits or self._closed, timeout=timeout)
            return self._exits.get(spawn_id)

    def close(self) -> None:
        if self._proc.stdin is not None:
            try:
                self._proc.stdin.close()
            except OSError:
                pass
        try:
            self._proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self._proc.kill()
            self._proc.wait()


if __name__ == "__main__":
    serve()
