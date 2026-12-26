"""Restricted child processes for untrusted documents and images (#1785).

A parser of an untrusted file (MuPDF, Pillow) runs in a fresh child process,
one per job. The parent (:func:`run`) gives the child a minimal environment,
a new session and a fresh scratch directory, kills the whole process group at
the deadline, and reads one bounded JSON result from the scratch. The child
imports what it needs, then calls :func:`confine` before it opens the
untrusted file. From then on the kernel holds it to:

- Landlock: read the named input files and the Python code directories
  (standard library, installed packages) only; read and write inside the
  scratch only; no other file, directory, device or ``/proc`` entry. Where the
  kernel supports it, no TCP and no signal or abstract socket outside itself.
- seccomp: no sockets, no new programs or processes (threads are allowed), no
  tracing, no namespaces, mounts, BPF, keyrings, ``io_uring`` or signals to
  other processes.
- Resource limits: address space, CPU time, file size, open files, no core.

Confinement fails closed: a host without Landlock or libseccomp gets
:class:`ConfinementUnavailable` in the child, and the parent reports
``unconfined``. Nothing parses the file without the boundary.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import errno
import glob
import json
import os
import platform
import signal
import stat
import subprocess  # nosec B404 - runs this package's own modules, no shell
import sys
import sysconfig
import tempfile
import threading
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

_PACKAGE_ROOT = str(Path(__file__).resolve().parents[2])
RESULT_NAME = "result.json"
OUTPUT_NAME = "output"
SPEC_NAME = "spec.json"
# Native programs a child may become; nothing else is executed confined.
PROGRAMS = frozenset({"qpdf"})
# Each child may hold Limits.memory_bytes; a burst of requests waits here instead of exhausting memory.
_SLOTS = threading.BoundedSemaphore(max(2, os.cpu_count() or 2))
MEMORY_BUDGET_SETTING = "PRKS_DOCUMENT_MEMORY_BYTES"
MIN_MEMORY_BUDGET = 256 * 1024 * 1024

# Landlock ABI (include/uapi/linux/landlock.h).
_SYS_LANDLOCK_CREATE_RULESET = 444
_SYS_LANDLOCK_ADD_RULE = 445
_SYS_LANDLOCK_RESTRICT_SELF = 446
_LANDLOCK_CREATE_RULESET_VERSION = 1
_LANDLOCK_RULE_PATH_BENEATH = 1
_FS_EXECUTE = 1 << 0
_FS_WRITE_FILE = 1 << 1
_FS_READ_FILE = 1 << 2
_FS_READ_DIR = 1 << 3
_FS_REMOVE_DIR = 1 << 4
_FS_REMOVE_FILE = 1 << 5
_FS_MAKE_DIR = 1 << 7
_FS_MAKE_REG = 1 << 8
_FS_REFER = 1 << 13
_FS_TRUNCATE = 1 << 14
_FS_IOCTL_DEV = 1 << 15
_NET_BIND_TCP = 1 << 0
_NET_CONNECT_TCP = 1 << 1
_SCOPE_ABSTRACT_UNIX_SOCKET = 1 << 0
_SCOPE_SIGNAL = 1 << 1
_PR_SET_NO_NEW_PRIVS = 38

# libseccomp (seccomp.h).
_SCMP_ACT_ALLOW = 0x7FFF0000
_SCMP_ACT_ERRNO = 0x00050000
_SCMP_CMP_NE = 1
_SCMP_CMP_MASKED_EQ = 7
_CLONE_THREAD = 0x00010000

# A name this architecture lacks (fork on aarch64) is skipped. memfd files sit
# outside every Landlock hierarchy, so they could hold a program to execute.
# Landlock does not check owner, mode, times or extended attributes, so those
# changes are refused for every file.
_DENIED_SYSCALLS = (
    "memfd_create", "memfd_secret",
    "socket", "socketpair", "connect", "bind", "listen", "accept", "accept4",
    "execve", "execveat", "fork", "vfork",
    "ptrace", "process_vm_readv", "process_vm_writev", "pidfd_open", "pidfd_getfd",
    "pidfd_send_signal", "tkill", "rt_sigqueueinfo", "rt_tgsigqueueinfo",
    "mount", "umount2", "pivot_root", "chroot", "unshare", "setns",
    "open_tree", "move_mount", "fsopen", "fsconfig", "fsmount", "fspick", "mount_setattr",
    "bpf", "perf_event_open", "keyctl", "add_key", "request_key", "userfaultfd",
    "io_uring_setup", "io_uring_enter", "io_uring_register",
    "init_module", "finit_module", "delete_module", "kexec_load", "kexec_file_load",
    "name_to_handle_at", "open_by_handle_at", "personality", "quotactl", "syslog",
    "setpriority", "ioprio_set", "migrate_pages", "move_pages",
    "chmod", "fchmod", "fchmodat", "fchmodat2", "chown", "fchown", "lchown", "fchownat",
    "utime", "utimes", "futimesat", "utimensat",
    "setxattr", "lsetxattr", "fsetxattr", "setxattrat", "removexattr", "lremovexattr", "fremovexattr",
    "removexattrat",
)
_OWN_PROCESS_SYSCALLS = (
    "prlimit64", "sched_setaffinity", "sched_setscheduler", "sched_setparam", "sched_setattr",
)


class ConfinementUnavailable(Exception):
    """The kernel or the system libraries cannot confine this child."""


class ProcessingUnavailable(Exception):
    """This host cannot read documents: it cannot confine a child, or the parser is missing."""


class ChildBusy(Exception):
    """No memory budget or child slot was free in time, so no child ran.

    Says nothing about the document: the caller MUST retry later and MUST NOT
    record a verdict about the file.
    """


@dataclass(frozen=True)
class Limits:
    """Per-child bounds. ``seconds`` is wall time; CPU time is held a little above it."""

    seconds: float
    memory_bytes: int = 2 * 1024 * 1024 * 1024
    output_bytes: int = 256 * 1024 * 1024
    open_files: int = 64
    result_bytes: int = 32 * 1024 * 1024
    scratch_entries: int = 16

    @property
    def scratch_bytes(self) -> int:
        """Disk space the child may add to its scratch: room for its output and its result."""
        return self.output_bytes + self.result_bytes

    @classmethod
    def rewrite(cls, seconds: float, source: str) -> "Limits":
        """Bounds for a child that writes a whole new copy of ``source``: they grow with its size."""
        size = os.path.getsize(source)
        return cls(seconds=seconds, memory_bytes=2 * 1024 * 1024 * 1024 + 2 * size,
                   output_bytes=2 * size + 64 * 1024 * 1024)


class MemoryBudget:
    """Address space the restricted children of this process may hold together.

    A child reserves its memory limit before it starts and waits at most its
    own time limit for the reservation. A limit above the whole budget is
    lowered to the budget, so a large document fails within the budget
    instead of waiting forever.
    """

    def __init__(self, total: int):
        self.total = total
        self._used = 0
        self._changed = threading.Condition()

    def reserve(self, wanted: int, wait_seconds: float) -> Optional[int]:
        """The bytes reserved, at most ``wanted``; None when they were not free in time."""
        amount = min(wanted, self.total)
        deadline = time.monotonic() + wait_seconds
        with self._changed:
            while self._used + amount > self.total:
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                self._changed.wait(left)
            self._used += amount
        return amount

    def release(self, amount: int) -> None:
        with self._changed:
            self._used -= amount
            self._changed.notify_all()


def memory_limit_of_this_host(cgroup_root: str = "/sys/fs/cgroup", self_cgroup: str = "/proc/self/cgroup") -> int:
    """The memory this process may use: the lowest ``memory.max`` on its cgroup v2 path, else the machine's memory."""
    limits = [limit for limit in (_memory_max(directory) for directory in _cgroup_dirs(cgroup_root, self_cgroup))
              if limit is not None]
    if limits:
        return min(limits)
    return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")


def _cgroup_dirs(cgroup_root: str, self_cgroup: str) -> list[str]:
    """This process's cgroup v2 directory and every ancestor up to the mount root."""
    relative = ""
    try:
        with open(self_cgroup, encoding="ascii") as handle:
            for line in handle:
                if line.startswith("0::"):
                    relative = line[3:].strip().strip("/")
    except OSError:
        pass
    parts = [part for part in relative.split("/") if part and part not in (".", "..")]
    return [os.path.join(cgroup_root, *parts[:depth]) for depth in range(len(parts), -1, -1)]


def _memory_max(directory: str) -> Optional[int]:
    try:
        with open(os.path.join(directory, "memory.max"), encoding="ascii") as handle:
            text = handle.read().strip()
        return None if text == "max" else int(text)
    except (OSError, ValueError):
        return None


# Compose runs web and worker on one host, often with no memory limit: a quarter
# each leaves half for the two parents, PostgreSQL and the system.
DEFAULT_BUDGET_SHARE = 4


def budget_from_env(environ: Optional[dict[str, str]] = None) -> int:
    """``PRKS_DOCUMENT_MEMORY_BYTES``, else a quarter of :func:`memory_limit_of_this_host`."""
    raw = ((os.environ if environ is None else environ).get(MEMORY_BUDGET_SETTING) or "").strip()
    if raw:
        return int(raw, 10)
    return max(MIN_MEMORY_BUDGET, memory_limit_of_this_host() // DEFAULT_BUDGET_SHARE)


_budget: Optional[MemoryBudget] = None
_budget_lock = threading.Lock()


def _memory_budget() -> MemoryBudget:
    global _budget
    with _budget_lock:
        if _budget is None:
            _budget = MemoryBudget(budget_from_env())
        return _budget


@dataclass
class Outcome:
    """``status`` is ``ok``, ``timeout``, ``crashed``, ``scratch_exceeded`` or ``unconfined``.

    ``output`` is where the child's output file was moved, when the call asked
    for one and the child wrote it.
    """

    status: str
    result: dict[str, Any] = field(default_factory=dict)
    output: Optional[str] = None
    returncode: Optional[int] = None


def child_environment() -> dict[str, str]:
    """The whole environment of a restricted child: no secret, no PRKS setting."""
    env = {"PYTHONPATH": _PACKAGE_ROOT, "LC_ALL": "C.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"}
    if os.environ.get("PATH"):
        env["PATH"] = os.environ["PATH"]
    return env


def _set_limits(limits: Limits) -> None:
    import resource

    cpu = int(limits.seconds) + 5
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
    resource.setrlimit(resource.RLIMIT_AS, (limits.memory_bytes, limits.memory_bytes))
    resource.setrlimit(resource.RLIMIT_FSIZE, (limits.output_bytes, limits.output_bytes))
    resource.setrlimit(resource.RLIMIT_NOFILE, (limits.open_files, limits.open_files))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


class _RulesetAttr(ctypes.Structure):
    _fields_ = [("handled_access_fs", ctypes.c_uint64), ("handled_access_net", ctypes.c_uint64),
                ("scoped", ctypes.c_uint64)]


class _PathBeneathAttr(ctypes.Structure):
    _layout_ = "ms"
    _pack_ = 1
    _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]


def _fs_rights(abi: int) -> int:
    rights = (1 << 13) - 1
    if abi >= 2:
        rights |= 1 << 13  # REFER
    if abi >= 3:
        rights |= _FS_TRUNCATE
    if abi >= 5:
        rights |= _FS_IOCTL_DEV
    return rights


def _code_dirs() -> list[str]:
    """The Python standard library and installed packages: code only, read for lazy imports."""
    paths = sysconfig.get_paths()
    found = {os.path.realpath(paths[name]) for name in ("stdlib", "platstdlib", "purelib", "platlib")
             if paths.get(name) and os.path.isdir(paths[name])}
    return sorted(found)


def _program_dirs() -> list[str]:
    """System directories a native program loads its shared libraries from: read only."""
    found = {os.path.realpath(p) for p in ("/usr", "/lib", "/lib64", "/etc/ld.so.cache") if os.path.exists(p)}
    return sorted(found)


def _dynamic_loaders() -> list[str]:
    """The ELF interpreters the kernel opens, with execute access, to start a dynamic program."""
    return sorted({os.path.realpath(p) for pattern in ("/lib64/ld-linux*.so*", "/lib/ld-linux*.so*",
                                                        "/lib/ld-musl-*.so*")
                   for p in glob.glob(pattern)})


def _landlock(reads: Sequence[str], scratch: str, program: Optional[str]) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    syscall = libc.syscall
    syscall.restype = ctypes.c_long
    abi = syscall(_SYS_LANDLOCK_CREATE_RULESET, None, ctypes.c_size_t(0),
                  ctypes.c_uint32(_LANDLOCK_CREATE_RULESET_VERSION))
    # Before ABI 3 Landlock cannot refuse truncation, so a read-only input could be emptied.
    if abi < 3:
        raise ConfinementUnavailable("landlock")
    fs = _fs_rights(abi)
    attr = _RulesetAttr(fs, (_NET_BIND_TCP | _NET_CONNECT_TCP) if abi >= 4 else 0,
                        (_SCOPE_ABSTRACT_UNIX_SOCKET | _SCOPE_SIGNAL) if abi >= 6 else 0)
    size = 24 if abi >= 6 else 16 if abi >= 4 else 8
    ruleset = syscall(_SYS_LANDLOCK_CREATE_RULESET, ctypes.byref(attr), ctypes.c_size_t(size),
                      ctypes.c_uint32(0))
    if ruleset < 0:
        raise ConfinementUnavailable("landlock")
    try:
        # No symlink, device, FIFO or socket: the parent opens what the child leaves here.
        # No folder and no removal either: one flat listing of names then measures every
        # byte, since a removed file that is still open would hold disk the listing cannot see.
        scratch_rights = fs & (_FS_READ_FILE | _FS_WRITE_FILE | _FS_READ_DIR | _FS_MAKE_REG | _FS_REFER
                               | _FS_TRUNCATE)
        code = [(p, _FS_READ_FILE | _FS_READ_DIR) for p in _code_dirs()]
        if program is not None:
            code += [(p, _FS_READ_FILE | (_FS_READ_DIR if os.path.isdir(p) else 0)) for p in _program_dirs()]
            code += [(p, _FS_READ_FILE | _FS_EXECUTE) for p in [program, *_dynamic_loaders()]]
        for path, allowed in [(p, _FS_READ_FILE) for p in reads] + code + [(scratch, scratch_rights)]:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = _PathBeneathAttr(allowed, fd)
                if syscall(_SYS_LANDLOCK_ADD_RULE, ctypes.c_int(ruleset),
                           ctypes.c_int(_LANDLOCK_RULE_PATH_BENEATH), ctypes.byref(rule),
                           ctypes.c_uint32(0)) != 0:
                    raise ConfinementUnavailable("landlock")
            finally:
                os.close(fd)
        if libc.prctl(_PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
            raise ConfinementUnavailable("no_new_privs")
        if syscall(_SYS_LANDLOCK_RESTRICT_SELF, ctypes.c_int(ruleset), ctypes.c_uint32(0)) != 0:
            raise ConfinementUnavailable("landlock")
    finally:
        os.close(ruleset)


class _ArgCmp(ctypes.Structure):
    _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_int),
                ("datum_a", ctypes.c_uint64), ("datum_b", ctypes.c_uint64)]


def _seccomp_filter(may_exec: bool) -> Callable[[], None]:
    """The seccomp filter, built now; the returned call loads it.

    Building loads libseccomp, which needs files Landlock will hide.
    """
    name = ctypes.util.find_library("seccomp")
    if not name:
        raise ConfinementUnavailable("seccomp")
    try:
        lib = ctypes.CDLL(name, use_errno=True)
    except OSError:
        raise ConfinementUnavailable("seccomp") from None
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add_array.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                                           ctypes.c_uint, ctypes.POINTER(_ArgCmp)]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    ctx = lib.seccomp_init(_SCMP_ACT_ALLOW)
    if not ctx:
        raise ConfinementUnavailable("seccomp")
    deny = _SCMP_ACT_ERRNO | errno.EPERM

    def rule(syscall: str, action: int, *cmps: _ArgCmp) -> None:
        number = lib.seccomp_syscall_resolve_name(syscall.encode())
        if number < 0:
            return
        array = (_ArgCmp * len(cmps))(*cmps) if cmps else None
        if lib.seccomp_rule_add_array(ctx, action, number, len(cmps), array) != 0:
            raise ConfinementUnavailable("seccomp")

    def load() -> None:
        try:
            if lib.seccomp_load(ctx) != 0:
                raise ConfinementUnavailable("seccomp")
        finally:
            lib.seccomp_release(ctx)

    try:
        for syscall in _DENIED_SYSCALLS:
            # Landlock lets only the named program run.
            if not (may_exec and syscall in ("execve", "execveat")):
                rule(syscall, deny)
        rule("clone", deny, _ArgCmp(0, _SCMP_CMP_MASKED_EQ, _CLONE_THREAD, 0))
        # clone3 passes its flags in memory a filter cannot read; glibc falls back to clone.
        rule("clone3", _SCMP_ACT_ERRNO | errno.ENOSYS)
        # An O_TMPFILE file has no name, so the parent's listing of the scratch cannot measure it.
        tmpfile = os.O_TMPFILE & ~os.O_DIRECTORY
        rule("open", deny, _ArgCmp(1, _SCMP_CMP_MASKED_EQ, tmpfile, tmpfile))
        rule("openat", deny, _ArgCmp(2, _SCMP_CMP_MASKED_EQ, tmpfile, tmpfile))
        # openat2 passes its flags in memory a filter cannot read; libc falls back to openat.
        rule("openat2", _SCMP_ACT_ERRNO | errno.ENOSYS)
        own = os.getpid()
        rule("kill", deny, _ArgCmp(0, _SCMP_CMP_NE, own, 0))
        rule("tgkill", deny, _ArgCmp(0, _SCMP_CMP_NE, own, 0))
        # A same-UID process may change another's limits and scheduling. Pid 0 is the caller,
        # which is what libc passes; a rule may compare an argument only once.
        for syscall in _OWN_PROCESS_SYSCALLS:
            rule(syscall, deny, _ArgCmp(0, _SCMP_CMP_NE, 0, 0))
    except BaseException:
        lib.seccomp_release(ctx)
        raise
    return load


def confine(reads: Sequence[str], limits: Limits, program: Optional[str] = None) -> None:
    """Hold this process to ``reads`` (read only) and its working directory (the scratch).

    Call after every import the child needs and before it opens an untrusted
    file. With ``program``, that one native program may be executed (with
    read access to the system library directories). Raises
    :class:`ConfinementUnavailable` when the host cannot do it.
    """
    if platform.system() != "Linux":
        raise ConfinementUnavailable("platform")
    load_seccomp = _seccomp_filter(program is not None)
    _set_limits(limits)
    _landlock([os.path.abspath(p) for p in reads], os.getcwd(), program)
    load_seccomp()


def run(module: str, args: Sequence[str], *, reads: Sequence[str], limits: Limits,
        files: Optional[dict[str, bytes]] = None, output_to: Optional[str] = None) -> Outcome:
    """Run ``python -m module *args`` as a restricted child.

    ``reads`` are the only files the child may read besides its scratch;
    ``files`` are written into the scratch first. The child finds its limits
    and reads through :func:`child_spec`. With ``output_to`` the child's
    ``OUTPUT_NAME`` file is moved to that path, named in :attr:`Outcome.output`.
    Only the parent publishes anything. At most one child per CPU (at least
    two) runs at a time in this process. A call waits at most its time limit
    for memory and a slot, then raises :class:`ChildBusy`. Off Linux it ends
    ``unconfined``.
    """
    return _spawn(["-m", module, *args], reads, limits, files, output_to, OUTPUT_NAME, program=None, args=())


def run_program(program: str, args: Sequence[str], *, reads: Sequence[str], limits: Limits,
                output_to: Optional[str] = None, output_name: str = OUTPUT_NAME) -> Outcome:
    """Run the native ``program`` (one of :data:`PROGRAMS`) with ``args`` under the same confinement.

    The child confines itself, then executes ``program``, the only file it
    may execute. ``output_name`` in ``args`` names the scratch output. The
    status is ``ok`` whatever the exit code, which is in
    :attr:`Outcome.returncode`.
    """
    program = os.path.realpath(program)
    if os.path.basename(program) not in PROGRAMS:
        raise ValueError(f"not a confined program: {os.path.basename(program)}")
    return _spawn(["-m", __name__, "exec"], reads, limits, None, output_to, output_name, program=program,
                  args=args)


def _spawn(argv: Sequence[str], reads: Sequence[str], limits: Limits, files: Optional[dict[str, bytes]],
           output_to: Optional[str], output_name: str, program: Optional[str],
           args: Sequence[str]) -> Outcome:
    if platform.system() != "Linux":
        return Outcome("unconfined")
    deadline = time.monotonic() + limits.seconds
    budget = _memory_budget()
    reserved = budget.reserve(limits.memory_bytes, limits.seconds)
    if reserved is None:
        raise ChildBusy()
    try:
        if not _SLOTS.acquire(timeout=max(0.0, deadline - time.monotonic())):
            raise ChildBusy()
        try:
            return _run_reserved(argv, reads, replace(limits, memory_bytes=reserved), files,
                                 output_to, output_name, program, args)
        finally:
            _SLOTS.release()
    finally:
        budget.release(reserved)


def _run_reserved(argv: Sequence[str], reads: Sequence[str], limits: Limits, files: Optional[dict[str, bytes]],
                  output_to: Optional[str], output_name: str, program: Optional[str],
                  args: Sequence[str]) -> Outcome:
    with tempfile.TemporaryDirectory(prefix="prks-restricted-") as scratch:
        for name, data in (files or {}).items():
            with open(os.path.join(scratch, name), "wb") as handle:
                handle.write(data)
        with open(os.path.join(scratch, SPEC_NAME), "w", encoding="utf-8") as handle:
            json.dump({"reads": [os.path.abspath(p) for p in reads], "seconds": limits.seconds,
                       "memory": limits.memory_bytes, "output": limits.output_bytes,
                       "files": limits.open_files, "program": program, "args": list(args)}, handle)
        env = child_environment()
        env["TMPDIR"] = scratch
        allowed = _ScratchBudget(_scratch_usage(scratch)[0] + limits.scratch_bytes,
                                 len(os.listdir(scratch)) + limits.scratch_entries)
        proc = subprocess.Popen(  # nosec B603 - fixed argv, no shell
            [sys.executable, *argv],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            cwd=scratch, env=env, start_new_session=True,
        )
        try:
            ended = _watch(proc, scratch, limits.seconds, allowed)
        except BaseException:
            _kill_group(proc)
            raise
        if ended != "exited":
            _kill_group(proc)
            return Outcome(ended, returncode=proc.returncode)
        if not allowed.holds(scratch):
            return Outcome("scratch_exceeded", returncode=proc.returncode)
        result = _read_result(scratch, limits.result_bytes)
        if result is not None and result.get("unconfined"):
            return Outcome("unconfined")
        if program is None and result is None:
            return Outcome("crashed", returncode=proc.returncode)
        output = None
        if output_to is not None and _copy_child_file(os.path.join(scratch, output_name), output_to,
                                                      limits.output_bytes):
            output = output_to
        return Outcome("ok", result or {}, output, proc.returncode)


_SCRATCH_POLL_SECONDS = 0.05


@dataclass(frozen=True)
class _ScratchBudget:
    """Bytes on disk and entries the whole scratch may hold, the parent's own files included.

    ``RLIMIT_FSIZE`` bounds one file. The parent checks the sum while the child
    runs, so a child can pass the budget by at most what it writes in one poll
    interval before it is killed.
    """

    disk: int
    entries: int

    def holds(self, scratch: str) -> bool:
        used, entries = _scratch_usage(scratch, self.entries)
        return used <= self.disk and entries <= self.entries


def _scratch_usage(scratch: str, stop_after: Optional[int] = None) -> tuple[int, int]:
    used = entries = 0
    with os.scandir(scratch) as listing:
        for entry in listing:
            entries += 1
            if stop_after is not None and entries > stop_after:
                break
            try:
                used += entry.stat(follow_symlinks=False).st_blocks * 512
            except FileNotFoundError:
                continue
    return used, entries


def _watch(proc: "subprocess.Popen[bytes]", scratch: str, seconds: float, allowed: _ScratchBudget) -> str:
    """``exited``, or ``timeout`` / ``scratch_exceeded`` for a child the caller must kill."""
    deadline = time.monotonic() + seconds
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            return "timeout"
        try:
            proc.wait(timeout=min(_SCRATCH_POLL_SECONDS, left))
            return "exited"
        except subprocess.TimeoutExpired:
            if not allowed.holds(scratch):
                return "scratch_exceeded"


def _kill_group(proc: "subprocess.Popen[bytes]") -> None:
    # The group is killed while its leader is unreaped, so its id cannot name another group.
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()


def _open_child_file(path: str, limit: int) -> Optional[int]:
    """A descriptor of the regular file the child left at ``path``, at most ``limit`` bytes; else None.

    A compromised child may leave a symlink or a hard link to a file only the
    parent can read, so the parent never follows a link it finds here.
    """
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return None
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
        os.close(fd)
        return None
    return fd


def _copy_child_file(path: str, target: str, limit: int) -> bool:
    fd = _open_child_file(path, limit)
    if fd is None:
        return False
    with os.fdopen(fd, "rb") as source, open(target, "wb") as sink:
        copied = 0
        while chunk := source.read(1 << 20):
            copied += len(chunk)
            if copied > limit:
                break
            sink.write(chunk)
    if copied > limit:
        os.unlink(target)
        return False
    return True


def _read_result(scratch: str, limit: int) -> Optional[dict[str, Any]]:
    fd = _open_child_file(os.path.join(scratch, RESULT_NAME), limit)
    if fd is None:
        return None
    try:
        with os.fdopen(fd, encoding="utf-8") as handle:
            result = json.loads(handle.read(limit + 1))
    except (OSError, ValueError, RecursionError):
        return None
    return result if isinstance(result, dict) else None


def _read_spec() -> dict[str, Any]:
    with open(SPEC_NAME, encoding="utf-8") as handle:
        return json.load(handle)


def child_spec() -> tuple[list[str], Limits]:
    """In the child: the reads and limits its parent set."""
    spec = _read_spec()
    return list(spec["reads"]), Limits(seconds=float(spec["seconds"]), memory_bytes=int(spec["memory"]),
                                       output_bytes=int(spec["output"]), open_files=int(spec["files"]))


def write_result(result: dict[str, Any]) -> None:
    """In the child: the one JSON result the parent reads after exit."""
    with open(RESULT_NAME, "w", encoding="utf-8") as handle:
        json.dump(result, handle)


def confine_child() -> bool:
    """In the child: confine with the parent's spec; False (and an ``unconfined`` result) when impossible."""
    reads, limits = child_spec()
    try:
        confine(reads, limits)
    except ConfinementUnavailable:
        write_result({"unconfined": True})
        return False
    return True


def _exec_main() -> None:
    """``python -m backend.runtime.restricted_process exec``: confine, then become the spec's program."""
    reads, limits = child_spec()
    spec = _read_spec()
    program = str(spec["program"])
    try:
        confine(reads, limits, program=program)
    except ConfinementUnavailable:
        write_result({"unconfined": True})
        return
    # The parent wrote the spec into its own 0700 scratch after run_program checked PROGRAMS.
    os.execv(program, [program, *map(str, spec["args"])])  # nosec B606  # NOSONAR pythonsecurity:S2076,pythonsecurity:S6350


if __name__ == "__main__" and sys.argv[1:2] == ["exec"]:
    _exec_main()
