"""The frontend's static files (#1424).

``GET``/``HEAD`` of any path outside ``/api/`` that no route takes is a file
of the frontend directory, or the application shell (``index.html``) for
``/`` and unknown paths (the SPA's own routes). During a first run's setup
the setup page stands in for the shell. Every path is resolved (symlinks
included) and must stay beneath the frontend directory; only regular files
of the types in :data:`STATIC_CONTENT_TYPES` are served, never a directory
listing. An unknown path whose last segment has an extension is 404, not
the shell, so no cache can keep the shell under a file's name.

Text files and the PDF engine are sent gzipped to a client that accepts it.
:class:`StaticVersions` compresses each version of a file once per process.
``If-None-Match``, or ``If-Modified-Since`` without it, answers 304 for an
unchanged file.
"""

from __future__ import annotations

import datetime
import email.utils
import gzip
import hashlib
import os
import posixpath
import threading
from dataclasses import dataclass
from typing import BinaryIO, Optional
from urllib.parse import unquote

from backend.web.http import Request, Response, Write, accepts_gzip, error_response, not_modified

#: The page a first run serves while it waits for setup (#612).
SETUP_PAGE = "setup.html"
SHELL_PAGE = "index.html"
STATIC_CHUNK_BYTES = 65536

#: The file types the frontend ships, by lowercase extension. No other file
#: is served (a checkout's notes and licence files stay unserved).
STATIC_CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/vnd.microsoft.icon",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
    ".csl": "application/vnd.citationstyles.style+xml; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
}
_LONG_CACHE_EXTS = frozenset({".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".woff2"})
#: The served types that are already compressed; gzip gives nothing for them.
_COMPRESSED_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".ico", ".woff2"})


@dataclass(frozen=True)
class StaticVersion:
    """One version of a frontend file: its content hash and its gzip form, if that is smaller."""

    digest: str
    gzipped: Optional[bytes]


class StaticVersions:
    """The current version of each frontend file that was requested.

    Holds at most one entry per file, also where a file system that ignores
    case gives it many paths, so it is bounded by the gzip size of the
    frontend (about 8 MB). An entry counts only for the file's identity, time
    and size it was read at: an edited file in a checkout is read again.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[tuple[int, ...], StaticVersion]] = {}

    def of(self, file_path: str, f: BinaryIO) -> StaticVersion:
        """The version of the open file ``f``; leaves ``f`` at its start."""
        status = os.fstat(f.fileno())
        identity = (status.st_dev, status.st_ino, status.st_mtime_ns, status.st_size)
        # The lock covers the compression: parallel first visits do it once.
        with self._lock:
            entry = self._entries.get(file_path)
            if entry is None:
                entry = next((known for known in self._entries.values() if known[0] == identity), None)
            if entry is not None and entry[0] == identity:
                return entry[1]
            content = f.read()
            f.seek(0)
            gzipped = None
            if posixpath.splitext(file_path)[1].lower() not in _COMPRESSED_EXTS:
                candidate = gzip.compress(content, compresslevel=6)
                gzipped = candidate if len(candidate) < len(content) else None
            version = StaticVersion(hashlib.sha256(content).hexdigest()[:32], gzipped)
            self._entries[file_path] = (identity, version)
            return version


def static_content_type(path: str) -> Optional[str]:
    """The ``Content-Type`` for a static file at ``path``, or ``None`` for a type never served."""
    return STATIC_CONTENT_TYPES.get(posixpath.splitext(path)[1].lower())


def cache_headers(path: str, *, setup: bool) -> list[tuple[str, str]]:
    """``Cache-Control`` (and the setup marker) for an answer at URL ``path``.

    Browsers and embedded viewers may revalidate small assets often when
    ``Cache-Control`` is missing, so every static answer names one.
    """
    leaf = path.rstrip("/").split("/")[-1].lower()
    if path in ("/", "/" + SHELL_PAGE, "/" + SETUP_PAGE):
        # The SPA shell is never cached by intermediary proxies or CDNs.
        headers = [("Cache-Control", "no-store, max-age=0")]
        if setup:
            # The setup page stands in for the shell (#612): the service
            # worker must not keep it as the offline shell.
            headers.append(("X-PRKS-Shell", "setup"))
        return headers
    if leaf == "sw.js":
        return [("Cache-Control", "no-cache")]
    if leaf == "manifest.webmanifest":
        # Browsers re-check the manifest often; no-cache caused a 304 storm in logs.
        return [("Cache-Control", "public, max-age=3600")]
    ext = os.path.splitext(path)[1].lower()
    if ext in _LONG_CACHE_EXTS:
        return [("Cache-Control", "public, max-age=604800, immutable")]
    # Stable paths without a content hash: revalidate, so no stale app version runs.
    return [("Cache-Control", "public, max-age=0, must-revalidate")]


def serve_frontend(request: Request) -> Response:
    """A file of the frontend, the shell for ``/`` and unknown paths, else 404."""
    app = request.app
    setup = app.setup is not None
    frontend_root = os.path.realpath(app.frontend_dir)

    def inside(path: str) -> bool:
        return path.startswith(frontend_root + os.sep)

    requested = unquote(request.path or "/")
    candidate = os.path.realpath(os.path.join(frontend_root, requested.lstrip("/")))
    if candidate != frontend_root and not inside(candidate):
        return error_response(404, "Not Found")
    shell = SHELL_PAGE
    if setup:
        # The setup phase of a first run (#612): the setup page stands in
        # for the application shell, which has no Library to show yet.
        shell = SETUP_PAGE
        if candidate == os.path.join(frontend_root, SHELL_PAGE):
            candidate = frontend_root
    if candidate == frontend_root or not os.path.exists(candidate):
        if posixpath.splitext(posixpath.basename(requested.rstrip("/")))[1] and candidate != frontend_root:
            return error_response(404, "Not Found")
        candidate = os.path.realpath(os.path.join(frontend_root, shell))
        served = "/" + shell
    else:
        # The policy goes by the file served, not by an encoded or dotted alias of its path.
        served = "/" + os.path.relpath(candidate, frontend_root).replace(os.sep, "/")
    if not inside(candidate) or not os.path.isfile(candidate):
        return error_response(404, "Not Found")
    response = static_file(request, candidate)
    if response.status in (200, 304):
        response.headers.extend(cache_headers(served, setup=setup))
        response.public = True
    return response


def static_file(request: Request, file_path: str) -> Response:
    """The regular file at ``file_path`` (resolved and typed by the caller), else 404."""
    content_type = static_content_type(file_path)
    if content_type is None or not os.path.isfile(file_path):
        return error_response(404, "File not found")
    try:
        f: BinaryIO = open(file_path, "rb")
    except OSError:
        return error_response(404, "File not found")
    try:
        version = request.app.static_versions.of(file_path, f)
        fs = os.fstat(f.fileno())
        zipped = version.gzipped
        if not accepts_gzip(",".join(request.headers.get_all("Accept-Encoding"))):
            zipped = None
        # Each encoding is its own representation, so each has its own strong tag.
        etag = f'"{version.digest}{"-gzip" if zipped is not None else ""}"'
        vary = version.gzipped is not None
        if request.if_none_match(etag) or _not_modified_since(request, fs.st_mtime):
            f.close()
            return not_modified(etag, vary=vary)
        headers = [
            ("Content-Type", content_type),
            ("ETag", etag),
            ("Last-Modified", email.utils.formatdate(fs.st_mtime, usegmt=True)),
        ]
        if vary:
            headers.append(("Vary", "Accept-Encoding"))
        if zipped is not None:
            f.close()
            headers += [("Content-Encoding", "gzip"), ("Content-Length", str(len(zipped)))]
            return Response(200, headers, zipped)
        headers.append(("Content-Length", str(fs.st_size)))
        if fs.st_size <= STATIC_CHUNK_BYTES:
            body = f.read()
            f.close()
            return Response(200, headers, body)
    except BaseException:
        f.close()
        raise

    def stream(write: Write) -> None:
        while True:
            chunk = f.read(STATIC_CHUNK_BYTES)
            if not chunk:
                return
            write(chunk)

    return Response(200, headers, stream=stream, cleanup=f.close)


def _not_modified_since(request: Request, mtime: float) -> bool:
    headers = request.headers
    since: Optional[str] = headers.get("If-Modified-Since")
    if since is None or "If-None-Match" in headers:
        return False
    try:
        ims = email.utils.parsedate_to_datetime(since)
    except (TypeError, IndexError, OverflowError, ValueError):
        return False  # an ill-formed value is ignored
    if ims.tzinfo is None:  # obsolete format without a zone: RFC 7231 §7.1.1.1
        ims = ims.replace(tzinfo=datetime.timezone.utc)
    if ims.tzinfo is not datetime.timezone.utc:
        return False
    last_modified = datetime.datetime.fromtimestamp(mtime, datetime.timezone.utc).replace(microsecond=0)
    return last_modified <= ims
