"""Capability boundaries and allowlists the code-invariant rules enforce.

INV-DURABILITY-*, INV-BACKUP-001, INV-STORAGE-*, INV-ADAPTER-*,
INV-IMPORT-001 and INV-RLS-001 name the reviewed homes of each low-level primitive here;
``code_rules`` reports any use outside them. INV-ALLOWLIST-001 reports an
entry that names no live code.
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
_PATH_REMOVAL_METHODS = ("move", "move_into", "rename", "replace", "unlink")
# Path methods that may also overwrite their destination, by the keyword that
# names it. ``move_into`` writes ``target_dir / name``.
_PATH_MOVE_TARGETS = {
    "move": "target",
    "move_into": "target_dir",
    "rename": "target",
    "replace": "target",
}
_PATH_MOVE_METHODS = frozenset(_PATH_MOVE_TARGETS)
_PATH_UNBOUND_UNLINK = frozenset(
    f"{cls}.{method}" for cls in PATHLIB_PATH_CLASSES for method in _PATH_REMOVAL_METHODS
)
# Path methods returning the same location as a string.
_PATH_STRING_METHODS = frozenset({"__fspath__", "__str__", "as_posix", "as_uri"})
# Path methods yielding Paths under the receiver (``for p in d.glob("*")``).
_PATH_ITERATOR_METHODS = frozenset({"glob", "iterdir", "rglob", "walk"})
# Stdlib calls whose string result is built from their arguments; managed-object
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

# --- Managed-object path boundary (INV-STORAGE-002/005) --------------------
#
# Managed objects (Asset PDFs, cached portraits) belong to
# ``backend.storage.objects.StorageBackend``. Code outside ``backend/storage/``
# names an object by ``StorageKey`` and reads it through ``open_read``. A PDF
# engine that needs a path gets one from ``readable_path`` and only hands it on.
#
# A value is a *managed-object path* when it is built from:
#   * a name or attribute spelled ``pdfs_dir`` or ``people_dir`` (the
#     StorageConfig fields that name the ``asset-objects`` and ``portraits``
#     namespace directories), or
#   * the target of ``with <x>.local_path(...) as p`` or
#     ``with readable_path(...) as p``.
# Provenance is tracked per lexical binding with the same flow-sensitive,
# alias-aware machinery as INV-BACKUP-001.
#
# Limits. The rules do not see a managed-object path that is:
#   * passed to another function or returned from one. The analysis is
#     intraprocedural: a helper that receives the path under another parameter
#     name and stats or opens it is not reported. ``readable_path`` callers
#     rely on this to hand the path to a PDF engine;
#   * built without one of the sources above, for example from ``config.root``
#     and a literal ``"pdfs"``, from ``LAYOUT_1_NAMESPACE_DIRS`` or from a
#     ``storage_locator`` column;
#   * yielded by a context manager that is stored before ``with`` enters it,
#     entered through ``ExitStack.enter_context`` or ``__enter__``, or given by
#     a method not named ``local_path``;
#   * kept in a container other than a literal list / tuple / set / dict, in an
#     attribute deeper than ``obj.attr``, or in a module global read from
#     another module.
# A callee is recognised through import aliases, local aliases, a constant
# ``getattr`` and ``functools.partial``. A computed ``getattr`` name,
# ``importlib``, ``ctypes`` and third-party openers (``pymupdf.open``) are not
# filesystem calls for these rules. Neither are the member methods of an open
# archive (``ZipFile.write`` / ``TarFile.add`` of a managed path); opening or
# building the archive itself on one is.
MANAGED_OBJECT_DIR_NAMES = frozenset({"pdfs_dir", "people_dir"})
# Context managers whose ``as`` target is a managed-object path.
MANAGED_PATH_CONTEXT_FUNCS = frozenset({"backend.storage.objects.readable_path"})
MANAGED_PATH_CONTEXT_METHODS = frozenset({"local_path"})
# The reviewed home of the managed-object layout (INV-STORAGE-005).
STORAGE_PACKAGE = "backend/storage/"


def is_storage_module(relpath: str) -> bool:
    """Whether ``relpath`` is in the storage package (INV-STORAGE-005)."""
    return relpath.startswith(STORAGE_PACKAGE)


# INV-STORAGE-005: a filesystem call on a managed-object path outside
# ``backend/storage/`` depends on the local layout and skips the backend.
# Every argument is checked, and a bound Path method's receiver too
# (``Path(scratch).hardlink_to(managed)``). A removal is reported once, as
# INV-STORAGE-002 (RAW_REMOVE_CALLS); ``shutil.copy*`` once, as
# INV-STORAGE-001; a write from the HTTP adapter once, as INV-ADAPTER-001.
MANAGED_PATH_FS_CALLS = frozenset(
    {
        "builtins.open",
        "io.open",
        "os.access",
        "os.chdir",
        "os.chmod",
        "os.chown",
        "os.fwalk",
        "os.lchown",
        "os.link",
        "os.listdir",
        "os.lstat",
        "os.makedirs",
        "os.mkdir",
        "os.mkfifo",
        "os.mknod",
        "os.open",
        "os.readlink",
        "os.removedirs",
        "os.rmdir",
        "os.scandir",
        "os.stat",
        "os.statvfs",
        "os.symlink",
        "os.truncate",
        "os.utime",
        "os.walk",
        "os.path.exists",
        "os.path.getatime",
        "os.path.getctime",
        "os.path.getmtime",
        "os.path.getsize",
        "os.path.isdir",
        "os.path.isfile",
        "os.path.isjunction",
        "os.path.islink",
        "os.path.ismount",
        "os.path.lexists",
        "os.path.realpath",
        "os.path.samefile",
        "shutil.chown",
        "shutil.copymode",
        "shutil.copystat",
        "shutil.copytree",
        "shutil.disk_usage",
        "shutil.make_archive",
        "shutil.unpack_archive",
        "tarfile.TarFile",
        "tarfile.is_tarfile",
        "tarfile.open",
        "tempfile.NamedTemporaryFile",
        "tempfile.SpooledTemporaryFile",
        "tempfile.TemporaryDirectory",
        "tempfile.TemporaryFile",
        "tempfile.mkdtemp",
        "tempfile.mkstemp",
        "zipfile.PyZipFile",
        "zipfile.ZipFile",
        "zipfile.is_zipfile",
    }
)
# pathlib Path methods that touch the filesystem. ``move`` / ``move_into`` /
# ``rename`` / ``replace`` / ``unlink`` are removals (INV-STORAGE-002).
MANAGED_PATH_FS_METHODS = frozenset(
    {
        "chmod",
        "copy",
        "copy_into",
        "exists",
        "glob",
        "group",
        "hardlink_to",
        "is_dir",
        "is_file",
        "is_junction",
        "is_mount",
        "is_symlink",
        "iterdir",
        "lchmod",
        "lstat",
        "mkdir",
        "open",
        "owner",
        "read_bytes",
        "read_text",
        "readlink",
        "resolve",
        "rglob",
        "rmdir",
        "samefile",
        "stat",
        "symlink_to",
        "touch",
        "walk",
        "write_bytes",
        "write_text",
    }
)
MANAGED_PATH_UNBOUND_FS = frozenset(
    f"{cls}.{method}" for cls in PATHLIB_PATH_CLASSES for method in MANAGED_PATH_FS_METHODS
)

# INV-STORAGE-002: a raw removal or move of a managed-object path takes bytes
# away from every row that names them. ``shutil.rmtree`` of a managed
# directory drops every object at once. ``os.rename`` / ``shutil.move`` of a
# managed source takes its bytes away just as an unlink does.
# Primitives that also overwrite their destination (POSIX rename semantics).
# Replacing onto a managed name is a publish only StorageBackend.replace may
# make, so INV-DURABILITY-001's allowlist does not exempt it.
_OVERWRITING_MOVE_CALLS = frozenset({"os.rename", "os.renames", "os.replace", "shutil.move"})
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
# authority itself: claiming a filename exclusively, writing managed-object
# bytes, or spawning qpdf (or any other process) belongs behind the focused
# helpers it already calls. Only the adapter module is scoped; the same
# primitives stay legal inside those focused modules. Detection reuses the
# import/alias/partial resolution and managed-object provenance above; the
# durability primitives (shutil.copy*, os.replace, Path.replace, os.fsync)
# and raw managed-object removal are already INV-STORAGE-001/002 and
# INV-DURABILITY-001/002, which have no server.py exemption.
HTTP_ADAPTER_MODULE = "backend/server.py"
# The adapter is ``backend/server.py`` plus the HTTP layer (``backend/web``)
# and the route families (``backend/api``, #1424).
HTTP_ADAPTER_PACKAGES = ("backend/web/", "backend/api/")


def is_http_adapter_module(relpath: str) -> bool:
    """Whether ``relpath`` is part of the HTTP adapter (INV-ADAPTER-001/002)."""
    return relpath == HTTP_ADAPTER_MODULE or relpath.startswith(HTTP_ADAPTER_PACKAGES)


# --- Dynamic imports (INV-IMPORT-001) ---------------------------------------
#
# Files that MAY pass a computed module name to a dynamic import. A literal
# that names a backend module stays forbidden here too.
DYNAMIC_IMPORT_ALLOWLIST = {
    # ``module_available`` probes whether the installers (pip, ensurepip)
    # exist; it never names a backend module.
    "backend/runtime/dependency_check.py",
}
# Builtins whose identity survives a local alias (``o = open``,
# ``load = __import__`` for INV-IMPORT-001).
_ALIASED_BUILTINS = frozenset({"__import__", "open"})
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


# INV-RLS-001: the Library isolation settings (``prks.scope``, and setting
# ``prks.library_id``) appear in production Python only in the module that
# owns them (``docs/postgresql-architecture.md`` §9.4). Everything else enters a
# scope through its helpers, whose callers tests/pg/test_library_isolation.py
# lists.
LIBRARY_ISOLATION_SETTING_HOMES = frozenset({"backend/db/library_isolation.py"})

# INV-OWNER-001: state with one mutation owner (``docs/postgresql-architecture.md``
# §5.6). SQL that writes it appears in production Python only in its owners.
# Each entry: (table, columns, owners, message). ``columns`` None means any
# INSERT, UPDATE, DELETE, MERGE or TRUNCATE; a set means an UPDATE (or an
# upsert's DO UPDATE) that assigns one of them. ``scripts/invariants/sql_writes.py``
# reads the statements.
OWNED_SQL_WRITES = (
    (
        "prks.library_settings",
        None,
        frozenset({"backend/domain/settings/app_settings.py"}),
        "Library settings belong to backend/domain/settings/app_settings.py",
    ),
    (
        "prks.works",
        frozenset({"updated_at"}),
        frozenset({
            "backend/domain/works/revisions.py",
            "backend/domain/works/metadata.py",
        }),
        "a Work's updated_at moves through backend.domain.works.revisions.touch_works",
    ),
    *(
        (table, None, frozenset({"backend/domain/research/concepts.py"}),
         "Concepts change through backend.domain.research.concepts")
        for table in ("prks.concepts", "prks.concept_aliases", "prks.concept_keys", "prks.concept_parents")
    ),
    (
        "prks.positions",
        None,
        frozenset({"backend/domain/research/positions.py"}),
        "Positions change through backend.domain.research.positions",
    ),
    (
        "prks.notes",
        None,
        frozenset({"backend/domain/notes/notes.py"}),
        "Notes change through backend.domain.notes.notes",
    ),
    *(
        (table, None, frozenset({"backend/domain/research/arguments.py"}),
         "Arguments and their sources and targets change through backend.domain.research.arguments")
        for table in ("prks.arguments", "prks.argument_sources", "prks.argument_target_positions",
                      "prks.argument_target_arguments")
    ),
    *(
        (table, None, frozenset({"backend/domain/processing/items.py"}),
         "a processing draft's Tags and roles change through backend.domain.processing.items")
        for table in ("prks.processing_item_tags", "prks.processing_item_roles")
    ),
    (
        "prks.processing_item_drafts",
        None,
        frozenset({"backend/domain/processing/facts.py", "backend/domain/processing/items.py",
                   "backend/domain/processing/uploads.py"}),
        "processing drafts change through backend.domain.processing",
    ),
    (
        "prks.processing_items",
        None,
        frozenset({
            "backend/domain/processing/facts.py",
            "backend/domain/processing/items.py",
            "backend/domain/processing/uploads.py",
            "backend/domain/processing/imports.py",
        }),
        "processing items change through backend.domain.processing",
    ),
    *(
        (table, None, frozenset({"backend/domain/projects/%s.py" % module}),
         "Research Projects, their questions and links change through backend.domain.projects")
        for table, module in (("prks.research_projects", "projects"), ("prks.research_questions", "questions"),
                              ("prks.research_project_links", "links"))
    ),
    (
        "prks.passages",
        None,
        frozenset({"backend/domain/passages/passages.py"}),
        "Passages change through backend.domain.passages; a Work merge moves them by cascade",
    ),
    (
        "prks.jobs",
        None,
        frozenset({"backend/jobs/queue.py", "backend/jobs/prune.py", "backend/domain/maintenance/restore.py"}),
        "jobs change through backend.jobs.queue (retention: backend.jobs.prune)",
    ),
)
# Modules that MAY write a table whose name Python composes. A Library
# restore stages the archive in a private schema, then replaces every Library
# row with its archived value, owned state included. bring_back adds the
# archived rows of missing entries from the same staged tables.
COMPOSED_SQL_WRITERS = frozenset({
    "backend/domain/maintenance/bring_back.py",
    "backend/domain/maintenance/restore.py",
    "backend/domain/maintenance/staging.py",
})
