"""The ``StorageBackend`` boundary (storage-architecture §10).

A small, blob-shaped contract: exclusive create, atomic replace, open for
read, stat, idempotent delete, verify, and list for maintenance only. It knows
nothing about Works, Manifestations or Assets (#60 owns those); callers name
objects by :class:`StorageKey`, never by path.

Phase A adds the contract and the local implementation only. **No production
operation is routed through it yet** -- managed PDFs, portraits, import and
backup enumeration move onto it in Phase B. The shared contract suite in
``tests/storage_backend_contract.py`` is what any later backend (for example an
S3-compatible one, Phase F) must also pass.

``LocalFilesystemStorage`` is built from the existing primitives rather than
new ones: ``paths.resolved_child_path`` (containment and drive-qualified
refusal) turns a key into a path, and ``fs_durability`` (content barrier before
publication, best-effort directory sync after) makes writes crash-durable.
"""

from __future__ import annotations

import errno
import hashlib
import heapq
import logging
import os
import re
import shutil
import stat
import sys
import tempfile
import zlib
from contextlib import AbstractContextManager, contextmanager, suppress
from dataclasses import dataclass
from collections.abc import Generator
from typing import BinaryIO, Callable, Iterator, Mapping, Optional, Protocol, runtime_checkable

from backend.storage.fs_durability import fsync_directory, fsync_open_file
from backend.storage import paths
from backend.storage.config import StorageConfig
from backend.storage.file_lock import ExclusiveFileLock, LockBusy, LockUnavailable, is_link_or_reparse_point

LOGGER = logging.getLogger("prks.storage")

NAMESPACE_ASSET_OBJECTS = "asset-objects"
NAMESPACE_PORTRAITS = "portraits"
NAMESPACE_REMOTE_IMAGES = "remote-images"
NAMESPACES = frozenset({NAMESPACE_ASSET_OBJECTS, NAMESPACE_PORTRAITS, NAMESPACE_REMOTE_IMAGES})
# Layout 1 (§4.2): existing directory names are kept; the namespace decouples
# code from them.
LAYOUT_1_NAMESPACE_DIRS: Mapping[str, str] = {
    NAMESPACE_ASSET_OBJECTS: "pdfs",
    NAMESPACE_PORTRAITS: "people",
    NAMESPACE_REMOTE_IMAGES: "remote-images",
}

MAX_KEY_NAME_BYTES = 255
# Temporaries the storage layer and its neighbors create beside objects. A name
# with one of these prefixes is never a key, so it can never collide with an
# in-flight temporary, and maintenance listings skip them.
RESERVED_NAME_PREFIXES = (".prks-", ".linearized_")
# A write's temporary, beside the object it publishes (``fs_durability`` uses the same form).
_WRITE_TEMPORARY_PREFIX = ".prks-write-"
_WRITE_TEMPORARY_SUFFIX = ".tmp"
# A partial write has its bytes in ``.prks-write-part-<id>-data.tmp``, how many of them are durable and whose they are
# in ``-state.tmp``, and its lock in ``-lock.tmp``, which the request that works on it holds.
_PARTIAL_PREFIX = _WRITE_TEMPORARY_PREFIX + "part-"
_PARTIAL_ID_RE = re.compile(r"^[0-9a-f]{64}$")
_PARTIAL_STATE_RE = re.compile(r"([0-9]{1,18}) ([0-9a-f]{32})( published)?")
_PARTIAL_NAME_RE = re.compile(re.escape(_PARTIAL_PREFIX) + r"([0-9a-f]{64})-[a-z]+" + re.escape(_WRITE_TEMPORARY_SUFFIX))
# How long a drop waits for a request that adds a part.
_PARTIAL_DROP_SECONDS = 5.0
SPACE_RESERVE_BYTES = 1024 * 1024 * 1024
IO_CHUNK_SIZE = 64 * 1024
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
# ``os.link`` failures that mean "this filesystem has no hard links" rather
# than "the name is taken" or a real I/O error.
_NO_HARDLINK_ERRNOS = frozenset(
    code
    for code in (
        getattr(errno, "EPERM", None),
        getattr(errno, "ENOTSUP", None),
        getattr(errno, "EOPNOTSUPP", None),
        getattr(errno, "ENOSYS", None),
        getattr(errno, "EMLINK", None),
        getattr(errno, "EXDEV", None),
    )
    if code is not None
)


def _no_follow(path: str, flags: int) -> int:
    return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0), 0o600)


class StorageObjectError(Exception):
    """Base class for storage-backend failures."""


class InvalidStorageKey(StorageObjectError, ValueError):
    """The key is not valid. Raised before storage is touched."""


class ObjectExists(StorageObjectError):
    """``put_new`` found the key already present; nothing was written."""


class ObjectNotFound(StorageObjectError):
    """The operation requires the key to exist and it does not."""


class ObjectIntegrityError(StorageObjectError):
    """The key names something that is not a plain object (a link, a directory)."""


class ExclusivePublishUnsupported(StorageObjectError):
    """The filesystem offers no atomic no-overwrite publication; nothing was written."""


class StorageFull(StorageObjectError):
    """The disk has no room for these bytes; nothing was published."""


class PartialGone(StorageObjectError):
    """No partial write of this name and generation holds exactly this many bytes, or another request works on it."""


_FULL_ERRNOS = frozenset({errno.ENOSPC, errno.EDQUOT})


@contextmanager
def _room() -> Generator[None, None, None]:
    try:
        yield
    except OSError as exc:
        if exc.errno in _FULL_ERRNOS:
            raise StorageFull("no space left") from exc
        raise


_AT_FDCWD = -100
_LINUX_RENAME_NOREPLACE = 0x1
_DARWIN_RENAME_EXCL = 0x4
_NOREPLACE_UNSUPPORTED_ERRNOS = frozenset(
    code
    for code in (
        getattr(errno, "EINVAL", None),
        getattr(errno, "ENOSYS", None),
        getattr(errno, "ENOTSUP", None),
        getattr(errno, "EOPNOTSUPP", None),
    )
    if code is not None
)


def rename_noreplace(src: str, dst: str) -> None:
    """Atomically rename ``src`` to ``dst`` only if ``dst`` does not exist.

    Linux ``renameat2(RENAME_NOREPLACE)`` or macOS ``renamex_np(RENAME_EXCL)``.
    Raises ``FileExistsError`` when ``dst`` exists and
    ``ExclusivePublishUnsupported`` when neither the platform nor the
    filesystem provides the primitive.
    """
    import ctypes

    try:
        libc = ctypes.CDLL(None, use_errno=True)
    except OSError as exc:  # pragma: no cover - no C library handle
        raise ExclusivePublishUnsupported("no-replace rename unavailable") from exc
    src_b, dst_b = os.fsencode(src), os.fsencode(dst)
    if sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        func = libc.renameat2
        func.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        func.restype = ctypes.c_int
        rc = func(_AT_FDCWD, src_b, _AT_FDCWD, dst_b, _LINUX_RENAME_NOREPLACE)
    elif sys.platform == "darwin" and hasattr(libc, "renamex_np"):  # pragma: no cover - macOS
        func = libc.renamex_np
        func.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        func.restype = ctypes.c_int
        rc = func(src_b, dst_b, _DARWIN_RENAME_EXCL)
    else:
        raise ExclusivePublishUnsupported("no-replace rename unavailable on this platform")
    if rc == 0:
        return
    code = ctypes.get_errno()
    if code == errno.EEXIST:
        raise FileExistsError(code, os.strerror(code), dst)
    if code in _NOREPLACE_UNSUPPORTED_ERRNOS:
        raise ExclusivePublishUnsupported("filesystem refuses no-replace rename")
    raise OSError(code, os.strerror(code), dst)


def validate_key_name(name: object) -> str:
    """The backend-neutral name grammar (§10.2).

    The rules ``safe_pdf_path_under_dir`` applies to a decoded managed name,
    plus a byte bound and the reserved temporary prefixes. Names are stored
    names: they are never URL-decoded here. Legacy names those rules accept
    stay valid.
    """
    if not isinstance(name, str):
        raise InvalidStorageKey("key name must be a string")
    if (
        not name
        or name != name.strip()
        or name in (".", "..")
        or "/" in name
        or "\\" in name
        or "\x00" in name
    ):
        raise InvalidStorageKey("key name is not a single plain segment")
    try:
        encoded = name.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise InvalidStorageKey("key name is not valid UTF-8") from exc
    if len(encoded) > MAX_KEY_NAME_BYTES:
        raise InvalidStorageKey("key name is too long")
    if name.startswith(RESERVED_NAME_PREFIXES):
        raise InvalidStorageKey("key name uses a reserved prefix")
    return name


@dataclass(frozen=True)
class StorageKey:
    """``(namespace, name)``: one object within a backend. Text form ``namespace/name``."""

    namespace: str
    name: str

    def __post_init__(self) -> None:
        if self.namespace not in NAMESPACES:
            raise InvalidStorageKey("unknown storage namespace")
        validate_key_name(self.name)

    def __str__(self) -> str:
        return f"{self.namespace}/{self.name}"


@dataclass(frozen=True)
class ObjectInfo:
    key: StorageKey
    size: int
    # Opaque; compare for equality within one request, never store as identity.
    version: str
    # Set only when this call computed it (put_new/replace with hash=True).
    sha256: Optional[str] = None
    # Seconds since the epoch the bytes were last written; set by ``stat``.
    # Maintenance and derived caches only: the orphan sweep's grace period
    # (postgresql-architecture §11.2) and a thumbnail copy's freshness.
    modified_at: Optional[float] = None


class WriteSink(Protocol):
    """The stream a ``Writer`` receives: write-only and not seekable."""

    def write(self, data: bytes, /) -> int: ...

    def flush(self) -> None: ...


# A writer's return value is ignored (``stream.write`` returns a count).
Writer = Callable[[WriteSink], object]


@runtime_checkable
class StorageBackend(Protocol):
    """The whole generic surface (§10.1). Semantics: §10.2."""

    backend_type: str

    def put_new(self, key: StorageKey, write: Writer, *, hash: bool = True) -> ObjectInfo: ...

    def replace(self, key: StorageKey, write: Writer, *, hash: bool = True) -> ObjectInfo: ...

    def open_read(self, key: StorageKey) -> BinaryIO: ...

    def stat(self, key: StorageKey) -> Optional[ObjectInfo]: ...

    def delete(self, key: StorageKey) -> bool:
        """True once the object is durably gone; raises when that is not certain, so a retry can finish it."""
        ...

    def verify(self, key: StorageKey, sha256: str) -> Optional[bool]: ...

    def iter_keys(self, namespace: str) -> Iterator[StorageKey]: ...

    def list_keys(self, namespace: str, *, after: Optional[str] = None, limit: int) -> list[StorageKey]: ...


@runtime_checkable
class StaleTemporaryPruning(Protocol):
    """Maintenance extension: remove write temporaries a killed process left (the stale sweep).

    A write publishes its temporary or removes it, but a process killed
    mid-write does neither, and listings skip temporaries, so nothing else
    ever finds them (storage-architecture "Temporary / staging").
    """

    def stale_temporaries(self, namespace: str, *, older_than: float, limit: int) -> list[str]: ...

    def remove_temporaries(self, namespace: str, names: list[str], *, older_than: float) -> int: ...


@runtime_checkable
class LocalPathCapable(Protocol):
    """Local-only extension (§10.3) for infrastructure that needs a real file.

    Use the path only inside the ``with`` block; never store, log or return it.
    """

    def local_path(self, key: StorageKey) -> AbstractContextManager[str]: ...


@dataclass(frozen=True)
class Space:
    """The room on the disk of the data root, in bytes."""

    free: int
    total: int

    @property
    def reserve(self) -> int:
        """What an upload leaves free: a full disk also stops the database that can be on it."""
        return min(SPACE_RESERVE_BYTES, self.total // 100)


@runtime_checkable
class PartialWrites(Protocol):
    """Local-only extension: an object that arrives in parts, over several requests.

    A partial is a write temporary, so the stale sweep removes one that nobody
    continues. A request that works on it holds its lock, so two never write at
    once. The kernel frees the lock of a killed process, and the durable bytes
    stay. Two files can have one partial name, so the bytes also belong to a
    *generation*, which the writer of the first of them names: nothing is added
    to or published from another generation than the one that the caller knows.
    """

    def space(self) -> Space: ...

    def partial_state(self, partial: str) -> tuple[int, str]: ...

    def partial_sum(self, partial: str) -> tuple[int, str, int]: ...

    def partial_busy(self, partial: str) -> bool: ...

    def append_partial(self, partial: str, offset: int, data: bytes, generation: str, takes: str = "") -> int: ...

    def put_partial(self, key: StorageKey, partial: str, size: int, generation: str,
                    check: Callable[[BinaryIO], None]) -> ObjectInfo: ...

    def drop_partial(self, partial: str, generation: str) -> bool: ...


def mint_name(namespace: str, hint: str, ending: str = ".pdf") -> str:
    """A fresh key name for ``namespace`` (today's ``mint_managed_pdf_filename`` rules).

    Only ``asset-objects`` names are minted here; each cached portrait gets a
    fresh name from ``backend.domain.objects.portraits``.
    """
    if namespace == NAMESPACE_ASSET_OBJECTS:
        from backend.pdf.managed_pdf_names import mint_managed_pdf_filename

        return validate_key_name(mint_managed_pdf_filename(hint, ending))
    if namespace in NAMESPACES:
        raise InvalidStorageKey("names in this namespace are not minted")
    raise InvalidStorageKey("unknown storage namespace")


def tiles_name(key: StorageKey) -> str:
    """The name of the tile file that ``backend.media.picture_cache`` makes of the picture at ``key``."""
    return hashlib.sha256(key.name.encode("utf-8")).hexdigest() + ".tiles"


def _is_key_name(name: str) -> bool:
    try:
        validate_key_name(name)
    except InvalidStorageKey:
        return False
    return True


def _check_key(key: object) -> StorageKey:
    if not isinstance(key, StorageKey):
        raise InvalidStorageKey("expected a StorageKey")
    if key.namespace not in NAMESPACES:
        raise InvalidStorageKey("unknown storage namespace")
    validate_key_name(key.name)
    return key


class _Digest(Protocol):
    def update(self, data: memoryview, /) -> None: ...

    def hexdigest(self) -> str: ...


class _Handle(Protocol):
    # A raw (unbuffered) stream may write nothing and return None.
    def write(self, data: memoryview, /) -> Optional[int]: ...

    def flush(self) -> None: ...


class _HashingWriter:
    """The stream a ``write`` callback receives: counts and (optionally) hashes."""

    def __init__(self, handle: _Handle, digest: Optional[_Digest]) -> None:
        self._handle = handle
        self._digest = digest
        self.size = 0

    def write(self, data: bytes) -> int:
        view = memoryview(data).cast("B")
        written = self._handle.write(view)
        if self._digest is not None:
            self._digest.update(view)
        self.size += len(view)
        return written if written is not None else len(view)

    def flush(self) -> None:
        self._handle.flush()

    def hexdigest(self) -> Optional[str]:
        return self._digest.hexdigest() if self._digest is not None else None

    def writable(self) -> bool:
        return True

    def readable(self) -> bool:
        return False

    def seekable(self) -> bool:
        return False


def _version_token(st: os.stat_result) -> str:
    return f"{st.st_mtime_ns}:{st.st_size}:{st.st_ino}"


class LocalFilesystemStorage:
    """``StorageBackend`` over one data root, layout 1 (§10.3).

    The root is resolved **once**, at construction (bind time), and every key
    is resolved beneath that snapshot. Nothing inside the root is followed
    through a link: a link where a namespace directory or an object should be
    is an ``ObjectIntegrityError``.
    """

    backend_type = "local"

    def __init__(
        self,
        root: str,
        *,
        namespace_dirs: Optional[Mapping[str, str]] = None,
    ) -> None:
        self._root_real = os.path.realpath(root)
        dirs = dict(LAYOUT_1_NAMESPACE_DIRS if namespace_dirs is None else namespace_dirs)
        if set(dirs) != set(NAMESPACES):
            raise ValueError("every namespace needs exactly one directory")
        for rel in dirs.values():
            validate_key_name(rel)
        self._namespace_dirs = dirs

    # Each request binds its own instance, so a cache of objects by store needs
    # two instances over one root and layout to be the same key.
    def __eq__(self, other: object) -> bool:
        if type(other) is not type(self):
            return NotImplemented
        assert isinstance(other, LocalFilesystemStorage)
        return (self._root_real, self._namespace_dirs) == (other._root_real, other._namespace_dirs)

    def __hash__(self) -> int:
        return hash((type(self), self._root_real, tuple(sorted(self._namespace_dirs.items()))))

    @classmethod
    def for_config(cls, config: StorageConfig) -> "LocalFilesystemStorage":
        """The backend for a bound ``StorageConfig`` (layout 1 under ``config.root``)."""
        return cls(config.root)

    # -- key -> path ----------------------------------------------------------------

    def _namespace_dir(self, namespace: str, *, create: bool) -> Optional[str]:
        rel = self._namespace_dirs[namespace]
        if paths.resolved_child_path(self._root_real, rel) is None:
            raise InvalidStorageKey("namespace directory escapes the storage root")
        directory = os.path.join(self._root_real, rel)
        try:
            st = os.lstat(directory)
        except FileNotFoundError:
            if not create:
                return None
            try:
                os.mkdir(directory, 0o700)
            except FileExistsError:
                pass
            if not fsync_directory(self._root_real):
                LOGGER.warning("storage_dir_sync_failed op=mkdir")
            st = os.lstat(directory)
        if is_link_or_reparse_point(st) or not stat.S_ISDIR(st.st_mode):
            raise ObjectIntegrityError("namespace directory is not a plain directory")
        return directory

    def _object_path(self, directory: str, key: StorageKey) -> str:
        lexical = os.path.join(directory, key.name)
        if paths.resolved_child_path(directory, key.name) is None:
            if os.path.islink(lexical):
                raise ObjectIntegrityError("object is a link")
            raise InvalidStorageKey("key name cannot be placed beneath the namespace")
        return lexical

    def _existing(self, key: StorageKey) -> Optional[tuple[str, os.stat_result]]:
        directory = self._namespace_dir(key.namespace, create=False)
        if directory is None:
            return None
        path = self._object_path(directory, key)
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            return None
        if is_link_or_reparse_point(st) or not stat.S_ISREG(st.st_mode):
            raise ObjectIntegrityError("object is not a regular file")
        return path, st

    # -- writes ---------------------------------------------------------------------

    def _write_temporary(
        self, directory: str, write: Writer, *, hash: bool
    ) -> tuple[str, int, Optional[str]]:
        with _room():
            fd, tmp = tempfile.mkstemp(prefix=_WRITE_TEMPORARY_PREFIX, suffix=_WRITE_TEMPORARY_SUFFIX, dir=directory)
        try:
            with _room(), os.fdopen(fd, "wb") as handle:
                sink = _HashingWriter(handle, hashlib.sha256() if hash else None)
                write(sink)
                handle.flush()
                # Content barrier before anything can publish the bytes.
                fsync_open_file(handle.fileno())
                return tmp, sink.size, sink.hexdigest()
        except BaseException:
            _remove_quietly(tmp)
            raise

    def _publish_exclusive(self, tmp: str, final: str, *, keep: bool = False) -> None:
        """Give ``tmp``'s bytes the name ``final`` only if ``final`` does not exist. ``keep``: also under ``tmp``, where
        the filesystem has hard links.

        Every path is one atomic, no-overwrite step, so a reader sees no object
        or the whole object and a crash leaves nothing under the key: POSIX
        ``link`` (then the temporary is dropped), Windows ``rename`` (which
        refuses an existing target), or -- on a filesystem without hard links
        -- the kernel's no-replace rename. Where none exists, publication fails
        closed rather than reserving the key with an empty file.
        """
        if os.name == "nt":  # pragma: no cover - Windows only
            try:
                os.rename(tmp, final)
            except FileExistsError as exc:
                raise ObjectExists("key already exists") from exc
            return
        try:
            os.link(tmp, final)
        except FileExistsError as exc:
            raise ObjectExists("key already exists") from exc
        except OSError as exc:
            if exc.errno not in _NO_HARDLINK_ERRNOS:
                raise
            try:
                rename_noreplace(tmp, final)
            except FileExistsError as exists:
                raise ObjectExists("key already exists") from exists
            return
        if not keep:
            _remove_quietly(tmp)

    def put_new(self, key: StorageKey, write: Writer, *, hash: bool = True) -> ObjectInfo:
        key = _check_key(key)
        with _room():
            directory = self._namespace_dir(key.namespace, create=True)
        assert directory is not None
        final = self._object_path(directory, key)
        if os.path.lexists(final):
            raise ObjectExists("key already exists")
        tmp, size, digest = self._write_temporary(directory, write, hash=hash)
        try:
            with _room():
                self._publish_exclusive(tmp, final)
        finally:
            _remove_quietly(tmp)
        if not fsync_directory(directory):
            # Same rule as the managed-PDF create path: the bytes are durable,
            # only the directory entry is weaker; report, do not discard.
            LOGGER.warning("storage_dir_sync_failed op=put_new")
        st = os.lstat(final)
        return ObjectInfo(key=key, size=size, version=_version_token(st), sha256=digest)

    # -- partial writes ---------------------------------------------------------------

    def space(self) -> Space:
        usage = shutil.disk_usage(self._root_real)
        return Space(usage.free, usage.total)

    def _partial_path(self, partial: str, part: str) -> str:
        if not _PARTIAL_ID_RE.fullmatch(partial):
            raise ValueError("not the id of a partial write")
        directory = self._namespace_dir(NAMESPACE_ASSET_OBJECTS, create=True)
        assert directory is not None
        return os.path.join(directory, f"{_PARTIAL_PREFIX}{partial}-{part}{_WRITE_TEMPORARY_SUFFIX}")

    def partial_state(self, partial: str) -> tuple[int, str]:
        """How many bytes of ``partial`` are durable, and their generation; 0 and "" without one."""
        return self._partial_record(partial)[:2]

    def _partial_record(self, partial: str) -> tuple[int, str, bool]:
        try:
            with open(self._partial_path(partial, "state"), encoding="ascii", errors="replace", opener=_no_follow) as handle:
                state = _PARTIAL_STATE_RE.fullmatch(handle.read(64))
            data = os.lstat(self._partial_path(partial, "data"))
        except OSError as exc:
            if exc.errno not in (errno.ENOENT, errno.ELOOP):
                raise
            return 0, "", False
        if state is None or not stat.S_ISREG(data.st_mode) or data.st_size < int(state[1]):
            return 0, "", False
        return int(state[1]), state[2], state[3] is not None

    def _write_partial_state(self, partial: str, size: int, generation: str, *, published: bool = False) -> None:
        path, new = self._partial_path(partial, "state"), self._partial_path(partial, "next")
        try:
            _remove_quietly(new)
            with open(new, "x", encoding="ascii", opener=_no_follow) as handle:
                handle.write(f"{size} {generation}" + (" published" if published else ""))
                handle.flush()
                fsync_open_file(handle.fileno())
            os.replace(new, path)
        except BaseException:
            _remove_quietly(new)
            raise

    def _forget_partial(self, partial: str) -> None:
        # The bytes can have a second name by now, that of their object, so they are never written again under this one.
        for part in ("state", "data"):
            _remove_quietly(self._partial_path(partial, part))

    def partial_sum(self, partial: str) -> tuple[int, str, int]:
        """:meth:`partial_state` with the CRC-32 of these bytes."""
        size, generation = self.partial_state(partial)
        total = 0
        if size:
            try:
                with open(self._partial_path(partial, "data"), "rb", opener=_no_follow) as handle:
                    left = size
                    while left and (chunk := handle.read(min(IO_CHUNK_SIZE, left))):
                        left, total = left - len(chunk), zlib.crc32(chunk, total)
            except FileNotFoundError:
                raise PartialGone("another request works on it") from None
            if self.partial_state(partial)[1] != generation:
                raise PartialGone("it started again")
        return size, generation, total

    def partial_busy(self, partial: str) -> bool:
        """Whether another request adds to ``partial`` or publishes it now."""
        try:
            ExclusiveFileLock.acquire(self._partial_path(partial, "lock"), create=False).release()
        except LockBusy:
            return True
        except LockUnavailable:
            pass
        return False

    @contextmanager
    def _alone(self, partial: str, *, timeout: float = 0.0) -> Generator[tuple[int, str, bool]]:
        """:meth:`partial_state` and whether an object can have these bytes, while no other request works on ``partial``; ``PartialGone`` when one does."""
        path = self._partial_path(partial, "lock")
        try:
            lock = ExclusiveFileLock.acquire(path, timeout=timeout)
        except LockBusy:
            raise PartialGone("another request works on it") from None
        except LockUnavailable as exc:
            with _room():
                raise exc.__cause__ if isinstance(exc.__cause__, OSError) else PartialGone("its lock changes") from exc
        try:
            yield self._partial_record(partial)
        finally:
            _remove_quietly(path)
            lock.release()

    def append_partial(self, partial: str, offset: int, data: bytes, generation: str, takes: str = "") -> int:
        """Add ``data`` after the first ``offset`` bytes; how many are durable now.

        ``offset`` 0 starts again. The bytes before another one are of ``generation``, or of ``takes``, which the
        caller has compared with its file; all of them are of ``generation`` then.
        """
        path = self._partial_path(partial, "data")
        with self._alone(partial) as (size, held, published):
            if not offset:
                self._forget_partial(partial)
            elif size != offset or published or held not in (generation, takes):
                raise PartialGone("it holds other bytes")
            end = offset + len(data)
            try:
                with _room():
                    with open(path, "r+b" if offset else "xb", opener=_no_follow) as handle:
                        # A killed request can leave bytes that the state does not count.
                        handle.truncate(offset)
                        handle.seek(offset)
                        handle.write(data)
                        handle.flush()
                        fsync_open_file(handle.fileno())
                    self._write_partial_state(partial, end, generation)
            except BaseException:
                if offset:
                    with suppress(OSError):
                        os.truncate(path, offset)
                else:
                    self._forget_partial(partial)
                raise
        if not fsync_directory(os.path.dirname(path)):
            LOGGER.warning("storage_dir_sync_failed op=append_partial")
        return end

    def put_partial(self, key: StorageKey, partial: str, size: int, generation: str,
                    check: Callable[[BinaryIO], None]) -> ObjectInfo:
        """Publish the partial of ``size`` bytes as ``key``, without a second copy of them.

        ``check`` reads the first bytes and raises to refuse the file; a refused partial is gone. Otherwise it stays, so
        that the same call can succeed later, until the caller has named the object and calls :meth:`drop_partial`.
        Nothing is added to it any more. A filesystem without hard links cannot keep it.
        """
        key = _check_key(key)
        path = self._partial_path(partial, "data")
        directory = os.path.dirname(path)
        with self._alone(partial) as held:
            if held[:2] != (size, generation):
                raise PartialGone("it holds other bytes")
            final = self._object_path(directory, key)
            digest = hashlib.sha256()
            with open(path, "rb", opener=_no_follow) as handle:
                try:
                    check(handle)
                except Exception:
                    self._forget_partial(partial)
                    raise
                handle.seek(0)
                while chunk := handle.read(IO_CHUNK_SIZE):
                    digest.update(chunk)
                whole = handle.tell() == size
            if not whole:
                self._forget_partial(partial)
                raise ObjectIntegrityError("the partial write lost bytes")
            with _room():
                self._write_partial_state(partial, size, generation, published=True)
                self._publish_exclusive(path, final, keep=True)
        if not fsync_directory(directory):
            LOGGER.warning("storage_dir_sync_failed op=put_partial")
        st = os.lstat(final)
        return ObjectInfo(key=key, size=size, version=_version_token(st), sha256=digest.hexdigest())

    def drop_partial(self, partial: str, generation: str) -> bool:
        """Forget ``partial`` if its bytes are of ``generation``. False: another request works on it, and it stays."""
        try:
            with self._alone(partial, timeout=_PARTIAL_DROP_SECONDS) as (_size, held, _published):
                if held == generation:
                    self._forget_partial(partial)
        except PartialGone:
            return False
        return True

    def replace(self, key: StorageKey, write: Writer, *, hash: bool = True) -> ObjectInfo:
        key = _check_key(key)
        found = self._existing(key)
        if found is None:
            raise ObjectNotFound("key does not exist")
        final, _ = found
        directory = os.path.dirname(final)
        tmp, size, digest = self._write_temporary(directory, write, hash=hash)
        try:
            if self._existing(key) is None:
                raise ObjectNotFound("key does not exist")
            os.replace(tmp, final)
        except BaseException:
            _remove_quietly(tmp)
            raise
        if not fsync_directory(directory):
            LOGGER.warning("storage_dir_sync_failed op=replace")
        st = os.lstat(final)
        return ObjectInfo(key=key, size=size, version=_version_token(st), sha256=digest)

    # -- reads ----------------------------------------------------------------------

    def open_read(self, key: StorageKey) -> BinaryIO:
        key = _check_key(key)
        found = self._existing(key)
        if found is None:
            raise ObjectNotFound("key does not exist")
        path, st = found
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        try:
            fd = os.open(path, flags)
        except FileNotFoundError as exc:
            raise ObjectNotFound("key does not exist") from exc
        except OSError as exc:
            if exc.errno == getattr(errno, "ELOOP", None):
                raise ObjectIntegrityError("object is a link") from exc
            raise
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or (
            os.name == "posix" and (opened.st_dev, opened.st_ino) != (st.st_dev, st.st_ino)
        ):
            os.close(fd)
            raise ObjectIntegrityError("object changed while it was opened")
        return os.fdopen(fd, "rb")

    def stat(self, key: StorageKey) -> Optional[ObjectInfo]:
        key = _check_key(key)
        found = self._existing(key)
        if found is None:
            return None
        _, st = found
        return ObjectInfo(key=key, size=st.st_size, version=_version_token(st), sha256=None,
                          modified_at=st.st_mtime)

    def delete(self, key: StorageKey) -> bool:
        key = _check_key(key)
        directory = self._namespace_dir(key.namespace, create=False)
        if directory is None:
            return True
        found = self._existing(key)
        if found is not None:
            try:
                os.remove(found[0])
            except FileNotFoundError:
                pass
        # What was derived from the bytes goes with them.
        _remove_quietly(os.path.join(self._root_real, "thumbs", tiles_name(key)))
        # Also for an absent object: an earlier delete may have failed here.
        if not fsync_directory(directory):
            raise OSError("the storage directory could not be synchronized")
        return True

    def verify(self, key: StorageKey, sha256: str) -> Optional[bool]:
        key = _check_key(key)
        expected = str(sha256 or "").lower()
        if not _SHA256_RE.fullmatch(expected):
            raise ValueError("sha256 must be 64 hex characters")
        try:
            handle = self.open_read(key)
        except (ObjectNotFound, ObjectIntegrityError, OSError):
            return None
        digest = hashlib.sha256()
        try:
            with handle:
                for chunk in iter(lambda: handle.read(IO_CHUNK_SIZE), b""):
                    digest.update(chunk)
        except OSError:
            return None
        return digest.hexdigest() == expected

    def iter_keys(self, namespace: str) -> Iterator[StorageKey]:
        """Maintenance only (audit, orphan sweep, backup, relocation). Never on a request path."""
        if namespace not in NAMESPACES:
            raise InvalidStorageKey("unknown storage namespace")
        directory = self._namespace_dir(namespace, create=False)
        if directory is None:
            return
        with os.scandir(directory) as it:
            names = sorted(entry.name for entry in it if entry.is_file(follow_symlinks=False))
        for name in names:
            try:
                yield StorageKey(namespace, name)
            except InvalidStorageKey:
                continue  # temporaries, reserved and unrepresentable names

    def list_keys(self, namespace: str, *, after: Optional[str] = None, limit: int) -> list[StorageKey]:
        """Maintenance only: at most ``limit`` keys named after ``after``, in name order.

        One streaming pass over the namespace directory that holds at most
        ``limit`` names at a time (a bounded heap), so a caller pages through
        a namespace of any size in bounded memory by passing the last name
        of the previous page as ``after``. Nothing is ``stat``-ed.
        """
        if namespace not in NAMESPACES:
            raise InvalidStorageKey("unknown storage namespace")
        if limit < 1:
            raise ValueError("limit must be at least 1")
        if after is not None:
            validate_key_name(after)
        directory = self._namespace_dir(namespace, create=False)
        if directory is None:
            return []
        with os.scandir(directory) as it:
            names = heapq.nsmallest(limit, (
                entry.name for entry in it
                if (after is None or entry.name > after)
                and entry.is_file(follow_symlinks=False) and _is_key_name(entry.name)
            ))
        return [StorageKey(namespace, name) for name in names]

    @staticmethod
    def _is_temporary_name(name: str) -> bool:
        return (name.startswith(_WRITE_TEMPORARY_PREFIX) and name.endswith(_WRITE_TEMPORARY_SUFFIX)
                and os.sep not in name and (os.altsep is None or os.altsep not in name))

    def stale_temporaries(self, namespace: str, *, older_than: float, limit: int) -> list[str]:
        """Maintenance only: up to ``limit`` names of write temporaries modified before ``older_than``.

        Only plain files named ``.prks-write-*.tmp`` directly in the namespace
        directory, never a link or any other name. Reads only: the caller
        removes them with :meth:`remove_temporaries`, which checks each again,
        so the scan can run outside the fenced transaction that removes them.
        A write in progress keeps its temporary's modification time current,
        so a cutoff older than any write's pause never names one in use.
        """
        if namespace not in NAMESPACES:
            raise InvalidStorageKey("unknown storage namespace")
        if limit < 1:
            raise ValueError("limit must be at least 1")
        directory = self._namespace_dir(namespace, create=False)
        if directory is None:
            return []
        found: list[str] = []
        with os.scandir(directory) as it:
            for entry in it:
                if len(found) >= limit:
                    break
                if not self._is_temporary_name(entry.name):
                    continue
                try:
                    if entry.is_file(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_mtime < older_than:
                        found.append(entry.name)
                except FileNotFoundError:
                    continue  # its writer finished meanwhile
        return found

    def remove_temporaries(self, namespace: str, names: list[str], *, older_than: float) -> int:
        """Maintenance only: delete those of ``names`` that are still stale write temporaries; how many.

        Each name is checked again (the temporary name, a plain file, modified
        before ``older_than``), so a name listed earlier that a writer has
        touched or that is no temporary is left alone. A temporary that cannot
        be removed is skipped (it stays for the next sweep); the directory is
        synced once something was removed, so a crash cannot bring the names back.
        """
        if namespace not in NAMESPACES:
            raise InvalidStorageKey("unknown storage namespace")
        directory = self._namespace_dir(namespace, create=False)
        if directory is None:
            return 0
        removed = 0
        for name in names:
            if not self._is_temporary_name(name):
                continue
            path, partial = os.path.join(directory, name), _PARTIAL_NAME_RE.fullmatch(name)
            try:
                if not self._is_stale(path, older_than):
                    continue
                if partial is None:
                    os.remove(path)
                else:
                    # A lock that a killed process left keeps its old time while a new request holds it.
                    with self._alone(partial[1]):
                        # It removes the lock itself. A second time, that could be the lock of a new request.
                        if path != self._partial_path(partial[1], "lock") and self._is_stale(path, older_than):
                            os.remove(path)
            except (FileNotFoundError, PartialGone):
                continue  # its writer finished meanwhile, or works on it
            except OSError as exc:
                LOGGER.warning("storage_stale_temporary_remove_failed namespace=%s error=%s",
                               namespace, type(exc).__name__)
                continue
            removed += 1
        if removed and not fsync_directory(directory):
            LOGGER.warning("storage_dir_sync_failed op=remove_temporaries")
        return removed

    @staticmethod
    def _is_stale(path: str, older_than: float) -> bool:
        info = os.lstat(path)
        return stat.S_ISREG(info.st_mode) and info.st_mtime < older_than

    def remove_stale_temporaries(self, namespace: str, *, older_than: float, limit: int) -> int:
        """:meth:`stale_temporaries` then :meth:`remove_temporaries`, for a caller with no transaction to fence."""
        names = self.stale_temporaries(namespace, older_than=older_than, limit=limit)
        return self.remove_temporaries(namespace, names, older_than=older_than) if names else 0

    # -- local-only extension (§10.3) -------------------------------------------------

    @contextmanager
    def local_path(self, key: StorageKey) -> Generator[str, None, None]:
        key = _check_key(key)
        found = self._existing(key)
        if found is None:
            raise ObjectNotFound("key does not exist")
        yield found[0]


@contextmanager
def readable_path(storage: StorageBackend, key: StorageKey, *, suffix: str = ".pdf") -> Generator[str, None, None]:
    """A local file holding the object, for a reader that needs a path (a PDF engine, qpdf).

    The stored file itself when the backend is :class:`LocalPathCapable`,
    else a temporary copy read through ``open_read``. Use the path only
    inside the ``with`` block.
    """
    if isinstance(storage, LocalPathCapable):
        with storage.local_path(key) as path:
            yield path
        return
    with tempfile.NamedTemporaryFile(suffix=suffix) as copy, storage.open_read(key) as source:
        shutil.copyfileobj(source, copy)
        copy.flush()
        yield copy.name


def root_holds_objects(root: str) -> bool:
    """Whether any layout-1 object namespace under ``root`` holds anything.

    The PostgreSQL root claim (postgresql-architecture §11.1) refuses a root
    that already holds stored files, so this fails closed and deliberately
    does not use :meth:`LocalFilesystemStorage.iter_keys`, which skips names
    it cannot represent as keys. **Every** entry of an existing namespace
    directory counts -- a file, a link, a subdirectory, a reserved or
    temporary name -- and so does a namespace path that is a link or not a
    directory, or that cannot be listed. Only a missing or empty namespace
    directory counts as empty.
    """
    root_real = os.path.realpath(root)
    for rel in sorted(LAYOUT_1_NAMESPACE_DIRS.values()):
        directory = os.path.join(root_real, rel)
        try:
            st = os.lstat(directory)
        except FileNotFoundError:
            continue
        except OSError:
            return True
        if is_link_or_reparse_point(st) or not stat.S_ISDIR(st.st_mode):
            return True
        try:
            with os.scandir(directory) as it:
                if next(it, None) is not None:
                    return True
        except OSError:
            return True
    return False


def _remove_quietly(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass
