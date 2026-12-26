"""A restricted child that tries what confinement must refuse (``tests/test_restricted_process.py``).

``python -m tests.restricted_probe_child MODE``. Each probe reports
``allowed`` or the exception name; the parent asserts on the result.
"""

import os
import resource
import socket
import sys
import threading
import time

from backend.runtime import restricted_process


def _try(action) -> str:
    try:
        action()
    except BaseException as exc:  # noqa: BLE001 - the probe reports every refusal
        return type(exc).__name__
    return "allowed"


def _probes(inputs: list[str]) -> dict[str, str]:
    neighbour = os.path.join(os.path.dirname(inputs[0]), "neighbour.txt")
    probes = {
        "read_input": lambda: open(inputs[0], "rb").read(),
        "read_neighbour": lambda: open(neighbour, "rb").read(),
        "list_input_dir": lambda: os.listdir(os.path.dirname(inputs[0])),
        "read_etc": lambda: open("/etc/hostname", "rb").read(),
        "read_parent_environ": lambda: open(f"/proc/{os.getppid()}/environ", "rb").read(),
        "write_scratch": lambda: open("note.txt", "w").write("x"),
        "write_outside": lambda: open(os.path.join(os.path.dirname(inputs[0]), "escape.txt"), "w").write("x"),
        "tcp_socket": lambda: socket.socket(socket.AF_INET, socket.SOCK_STREAM).close(),
        "unix_socket": lambda: socket.socket(socket.AF_UNIX).close(),
        "fork": lambda: os.fork() == 0 and os._exit(0),
        "exec": lambda: os.execv("/bin/true", ["true"]),
        "signal_parent": lambda: os.kill(os.getppid(), 0),
        "parent_limits": lambda: resource.prlimit(os.getppid(), resource.RLIMIT_CORE),
        "parent_affinity": lambda: os.sched_setaffinity(os.getppid(), os.sched_getaffinity(os.getppid())),
        "parent_priority": lambda: os.setpriority(os.PRIO_PROCESS, os.getppid(),
                                                  os.getpriority(os.PRIO_PROCESS, os.getppid())),
        "own_limits": lambda: resource.setrlimit(resource.RLIMIT_CORE, resource.getrlimit(resource.RLIMIT_CORE)),
        "memfd": lambda: os.close(os.memfd_create("probe")),
        "symlink": lambda: os.symlink("/etc/hostname", "link"),
        "fifo": lambda: os.mkfifo("fifo"),
        "directory": lambda: os.mkdir("folder"),
        "chmod_input": lambda: os.chmod(inputs[0], 0o600),
        "touch_input": lambda: os.utime(inputs[0]),
        "xattr_input": lambda: os.setxattr(inputs[0], "user.prks", b"x"),
        "remove": lambda: (open("gone.txt", "w").close(), os.unlink("gone.txt")),
        "unnamed_file": lambda: os.close(os.open(".", os.O_TMPFILE | os.O_WRONLY)),
        "thread": lambda: (lambda t: (t.start(), t.join()))(threading.Thread(target=lambda: None)),
    }
    return {name: _try(action) for name, action in probes.items()}


def main(mode: str) -> int:
    if mode == "unconfined":
        restricted_process.write_result({"unconfined": True})
        return 0
    if not restricted_process.confine_child():
        return 0
    reads, limits = restricted_process.child_spec()
    if mode == "probe":
        result: dict[str, object] = dict(_probes(reads))
        result["secret_in_env"] = "PRKS_DATABASE_URL" in os.environ
        restricted_process.write_result(result)
    elif mode == "memory":
        restricted_process.write_result({"allocate": _try(lambda: bytearray(limits.memory_bytes))})
    elif mode == "output":
        def write() -> None:
            with open(restricted_process.OUTPUT_NAME, "wb") as handle:
                handle.write(b"x" * (limits.output_bytes + 1))
        restricted_process.write_result({"write": _try(write)})
    elif mode == "fill":
        for index in range(64):
            with open(f"fill-{index}", "wb") as handle:
                handle.write(b"x" * limits.output_bytes)
        time.sleep(3600)
    elif mode == "entries":
        for index in range(1000):
            open(f"empty-{index}", "wb").close()
        restricted_process.write_result({})
    elif mode == "hang":
        time.sleep(3600)
    elif mode == "big":
        restricted_process.write_result({"pad": "x" * (limits.result_bytes + 1)})
    elif mode == "nested":
        with open(restricted_process.RESULT_NAME, "w", encoding="utf-8") as handle:
            handle.write("[" * 200_000 + "]" * 200_000)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
