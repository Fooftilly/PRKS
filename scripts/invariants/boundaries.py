"""Capability boundaries and allowlists the code-invariant rules enforce.

INV-DURABILITY-*, INV-BACKUP-001, INV-STORAGE-* and INV-ADAPTER-* name
the reviewed homes of each low-level primitive here; ``code_rules`` reports
any use outside them. INV-ALLOWLIST-001 reports an entry that names no live
code.
"""
from __future__ import annotations


# Calls that must not appear anywhere under backend/. New managed-file copies
# must go through the durable storage capability instead of ad-hoc copy calls.
BANNED_SHUTIL_COPY_CALLS = {"copy", "copy2", "copyfile"}

# Durable filesystem primitives are deliberately concentrated. Expanding these
# sets requires an explicit review of the durability/recovery contract.
#
# INV-DURABILITY-001 covers ``os.replace`` and ``pathlib.Path.replace``: they
# are the same atomic rename, so one invariant with one boundary. A
# ``.replace`` receiver is classified only when it is provably a pathlib Path
# (a Path constructor, a Path-returning Path method or ``/`` join, a name bound
# to one, or a parameter / variable annotated as one). ``str.replace`` and
# every other unrelated ``.replace`` method are never matched.
OS_REPLACE_ALLOWLIST = {
    # Disposable thumb / Person-image cache publication only — not canonical
    # library state. Keep ``backend/server.py`` non-exempt so new raw replaces
    # in the HTTP adapter fail INV-DURABILITY-001 by default.
    "backend/media/derived_cache_publish.py",
    "backend/storage/fs_durability.py",
    # put_new/replace follow fs_durability's fsync-before/sync-after contract.
    "backend/storage/objects.py",
    # The V6 capability probe must exercise os.replace itself; it renames only
    # its own probe files inside .prks-maintenance/preflight/.
    "backend/storage/preflight.py",
}
# Bare os.fsync belongs only in fs_durability. Managed-file code must use
# fsync_open_file / fsync_directory.
OS_FSYNC_ALLOWLIST = {
    "backend/storage/fs_durability.py",
}

# INV-BACKUP-001: ZipFile.extractall() trusts member names/types and is never
# acceptable on backup input. There is intentionally no production allowlist.
# A receiver is classified only when it provably originates from one of these
# zipfile classes (constructor call, a name or ``obj.attr`` bound to one, a
# parameter/variable/class attribute annotated with one, or an instance
# attribute such as ``self.archive`` assigned one in any method of the class
# or a same-module base class); unrelated ``.extractall()`` methods are not
# matched. Containers and values returned from helper functions are not tracked.
ZIPFILE_ARCHIVE_CLASSES = frozenset({"ZipFile", "PyZipFile"})
BANNED_ZIPFILE_METHOD = "extractall"

# pathlib classes whose instances expose the filesystem ``replace``/``unlink``.
# (PurePath has neither.)
PATHLIB_PATH_CLASSES = frozenset({"pathlib.Path", "pathlib.PosixPath", "pathlib.WindowsPath"})
# Pure paths name the same file (``os.PathLike``) but cannot touch the
# filesystem themselves: they carry provenance without being a Path value.
_PURE_PATH_CLASSES = frozenset(
    {"pathlib.PurePath", "pathlib.PurePosixPath", "pathlib.PureWindowsPath"}
)
_PATH_CLASS_FACTORIES = frozenset({"cwd", "home"})
_PATH_RETURNING_METHODS = frozenset(
    {
        "absolute",
        "expanduser",
        "joinpath",
        "readlink",
        "relative_to",
        "resolve",
        "with_name",
        "with_stem",
        "with_suffix",
    }
)
_PATH_RETURNING_ATTRS = frozenset({"parent"})
# Path attributes naming (part of) the same file as a string.
_PATH_STRING_ATTRS = frozenset({"name", "stem"})
# Path methods that take the file away from its managed name.
_PATH_REMOVAL_METHODS = ("rename", "replace", "unlink")
_PATH_UNBOUND_UNLINK = frozenset(
    f"{cls}.{method}" for cls in PATHLIB_PATH_CLASSES for method in _PATH_REMOVAL_METHODS
)
# Path methods returning the same location as a string.
_PATH_STRING_METHODS = frozenset({"__fspath__", "__str__", "as_posix", "as_uri"})
# Path methods yielding Paths under the receiver (``for p in d.glob("*")``).
_PATH_ITERATOR_METHODS = frozenset({"glob", "iterdir", "rglob", "walk"})
# Stdlib calls whose string result is built from their arguments; managed-PDF
# provenance survives them (a Path value does not).
_PATH_STRING_FUNCS = frozenset(
    {
        "os.fsdecode",
        "os.fsencode",
        "os.fspath",
        "os.path.abspath",
        "os.path.basename",
        "os.path.join",
        "os.path.normcase",
        "os.path.normpath",
        "os.path.realpath",
        "os.path.relpath",
    }
)
# os functions yielding entries under their directory argument.
_DIR_ITERATOR_FUNCS = frozenset({"os.fwalk", "os.scandir", "os.walk"})
# DirEntry attributes naming the entry.
_DIR_ENTRY_ATTRS = frozenset({"name", "path"})
# Mapping lookups returning one of the mapping's values (or the default).
_MAPPING_LOOKUP_METHODS = frozenset({"get", "pop", "setdefault"})
_STR_TRANSFORM_METHODS = frozenset(
    {
        "capitalize",
        "casefold",
        "decode",
        "encode",
        "format",
        "join",
        "lower",
        "lstrip",
        "removeprefix",
        "removesuffix",
        "replace",
        "rstrip",
        "strip",
        "swapcase",
        "title",
        "upper",
    }
)

# --- Managed-PDF removal boundary (INV-STORAGE-002) -------------------------
#
# Provenance is tracked per lexical binding with the same flow-sensitive,
# alias-aware machinery as INV-BACKUP-001. Everything is intraprocedural:
# values returned from arbitrary helpers and container contents (other than
# literal lists/tuples/sets) are not tracked, and neither are paths passed
# across function boundaries.
#
# A value is a *managed-PDF filesystem path* when it is built from a name or
# attribute spelled ``pdfs_dir`` (the StorageConfig field).
MANAGED_PDF_DIR_NAMES = frozenset({"pdfs_dir"})

# A raw removal of a managed-PDF path takes bytes away from every Work that
# references them. ``shutil.rmtree`` of the managed directory drops every
# PDF at once. ``os.rename`` / ``shutil.move`` of a managed source takes its
# bytes away just as an unlink does.
# Primitives that also overwrite their destination (POSIX rename semantics).
# ``os.replace`` is excluded: replacing onto a canonical name is the reviewed
# durable publish, governed by INV-DURABILITY-001's allowlist.
_OVERWRITING_MOVE_CALLS = frozenset({"os.rename", "os.renames", "shutil.move"})
RAW_REMOVE_CALLS = frozenset(
    {
        "os.remove",
        "os.rename",
        "os.renames",
        "os.replace",
        "os.unlink",
        "shutil.move",
        "shutil.rmtree",
    }
)

# --- HTTP adapter boundary (INV-ADAPTER-001/002) ---------------------------
#
# ``backend/server.py`` parses and validates requests, dispatches, maps
# responses, and serves static files. It must not become storage or process
# authority itself: claiming a filename exclusively, writing managed-PDF
# bytes, or spawning qpdf (or any other process) belongs behind the focused
# helpers it already calls. Only the adapter module is scoped; the same
# primitives stay legal inside those focused modules. Detection reuses the
# import/alias/partial resolution and managed-PDF provenance above; the
# durability primitives (shutil.copy*, os.replace, Path.replace, os.fsync)
# and raw managed-PDF removal are already INV-STORAGE-001/002 and
# INV-DURABILITY-001/002, which have no server.py exemption.
HTTP_ADAPTER_MODULE = "backend/server.py"
# The adapter is ``backend/server.py`` plus the HTTP layer (``backend/web``)
# and the route families (``backend/api``, #1424).
HTTP_ADAPTER_PACKAGES = ("backend/web/", "backend/api/")


def is_http_adapter_module(relpath: str) -> bool:
    """Whether ``relpath`` is part of the HTTP adapter (INV-ADAPTER-001/002)."""
    return relpath == HTTP_ADAPTER_MODULE or relpath.startswith(HTTP_ADAPTER_PACKAGES)
# Builtins whose identity survives a local alias (``o = open``).
_ALIASED_BUILTINS = frozenset({"open"})
_OPEN_CALLS = frozenset({"builtins.open", "io.open"})
# pathlib methods that create or write the receiver's file. ``open`` /
# ``touch`` are judged at the call (their mode / ``exist_ok`` decides);
# ``write_bytes`` / ``write_text`` at the method reference, so a saved bound
# method is covered too.
_PATH_OPEN_METHODS = frozenset({"open", "touch"})
_PATH_WRITE_METHODS = frozenset({"write_bytes", "write_text"})
_PATH_UNBOUND_CREATE = frozenset(
    f"{cls}.{method}"
    for cls in PATHLIB_PATH_CLASSES
    for method in (*_PATH_OPEN_METHODS, *_PATH_WRITE_METHODS)
)
_OS_OPEN_WRITE_FLAGS = frozenset(
    {"os.O_APPEND", "os.O_CREAT", "os.O_RDWR", "os.O_TRUNC", "os.O_WRONLY"}
)
# tempfile creators -> positional index of ``dir``: staging next to managed
# PDFs is the same exclusive create a helper already owns.
_TEMPFILE_DIR_ARG = {
    "tempfile.NamedTemporaryFile": 6,
    "tempfile.mkdtemp": 2,
    "tempfile.mkstemp": 2,
}
# Process creation. ``subprocess`` is banned as a module (import); its
# launchers are listed explicitly so constants such as ``subprocess.PIPE``
# passed as arguments are not mistaken for process callables. Only the
# reviewed ``multiprocessing`` launchers are listed: importing the module
# itself is not process creation.
_PROCESS_MODULES = frozenset({"asyncio.subprocess", "subprocess"})
_PROCESS_CALL_PREFIXES = ("os.exec", "os.posix_spawn", "os.spawn")
_PROCESS_CALLS = frozenset(
    {
        "asyncio.create_subprocess_exec",
        "asyncio.create_subprocess_shell",
        "asyncio.subprocess.create_subprocess_exec",
        "asyncio.subprocess.create_subprocess_shell",
        "multiprocessing.Pool",
        "multiprocessing.Process",
        "multiprocessing.pool.Pool",
        "os.fork",
        "os.forkpty",
        "os.popen",
        "os.startfile",
        "os.system",
        "pty.spawn",
        "subprocess.Popen",
        "subprocess.call",
        "subprocess.check_call",
        "subprocess.check_output",
        "subprocess.getoutput",
        "subprocess.getstatusoutput",
        "subprocess.run",
    }
)
# asyncio event-loop process launchers. The receiver's type is not tracked:
# these method names are specific to process creation, and the rule only
# covers backend/server.py, so the leaf name alone is reported.
_LOOP_PROCESS_METHODS = frozenset({"subprocess_exec", "subprocess_shell"})
# Nested stored partials resolved per call (``p2 = partial(p1, ...)``).
_MAX_PARTIAL_DEPTH = 4
