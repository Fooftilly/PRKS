"""Work card thumbnails: ``GET /api/works/:id/thumbnail?page=N`` (#1424).

A page of the Work's managed PDF (``page``, else the Work's ``thumb_page``,
else 1), rendered card-sized and encoded as lossy WebP (JPEG, then PNG when
WebP encoding is unavailable; ``PRKS_THUMB_LOSSLESS=1`` keeps lossless
WebP/PNG for debugging). The PDF is read through the Library's
``StorageBackend`` (#1427) and rendered in a restricted child
(``backend.media.pdf_thumbnail``), never in the web process. Renders are cached under the root's thumbs
directory, keyed by Work, page, primary Asset and PDF name; a copy older
than the stored object is a miss. A cache write is best effort: a read-only volume
still serves the rendered image.
"""

from __future__ import annotations

import logging
import os
from typing import Any, Optional

from backend.api_contract.operation import BINARY, Header, Operation, Param, ok, plain
from backend.media.derived_cache_publish import publish_derived_cache_bytes
from backend.media.derived_caches import (
    prks_delete_pdf_thumbnails_for_work_id,
    prks_prune_thumbnail_page,
    prks_thumb_cache_stem,
)
from backend.media import pdf_thumbnail
from backend.runtime.log_safety import safe_log_id
from backend.runtime.performance import record_counter, record_span
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    InvalidStorageKey,
    StorageKey,
    StorageObjectError,
    readable_path,
)
from backend.web.http import Request, Response, bytes_response, error_response
from backend.web.routing import route

LOGGER = logging.getLogger("prks.server")


def _page(req: Request, thumb: dict[str, Any]) -> int:
    """The 1-based page: ``?page=``, else the Work's ``thumb_page``, else 1."""
    raw = req.query_value("page").strip()
    page: Optional[int] = None
    if raw:
        try:
            page = int(raw)
        except ValueError:
            page = None
    if page is None:
        try:
            page = int(thumb.get("thumb_page") or 1)
        except (TypeError, ValueError):
            page = 1
    return max(page, 1)


def _cached(path_webp: str, pdf_mtime: float) -> Optional[bytes]:
    """A cached copy no older than the PDF. Read now: a prune may remove the
    file before it is sent, and a vanished file is then simply a miss."""
    try:
        if os.path.getmtime(path_webp) >= pdf_mtime:
            with open(path_webp, "rb") as cached:
                return cached.read() or None
    except OSError:
        return None
    return None


def _lossless() -> bool:
    return (os.environ.get("PRKS_THUMB_LOSSLESS") or "").strip().lower() in ("1", "true", "yes", "on")


def _record_ns(name: str, elapsed: int) -> None:
    try:
        record_span(name, elapsed)
    except Exception:
        pass


def _count(name: str) -> None:
    try:
        record_counter(name)
    except Exception:
        pass


def thumbnail(req: Request) -> Response:
    from backend.api import works as works_api
    from backend.api.common import objects

    w_id = req.params["work_id"]
    thumb = works_api.thumbnail_fields(req, w_id)
    if not thumb:
        return error_response(404, "Work not found")
    # The primary Asset's storage key, read in the same snapshot as the Work.
    pdf_filename = thumb.get("storage_locator")
    try:
        key = StorageKey(NAMESPACE_ASSET_OBJECTS, pdf_filename) if pdf_filename else None
    except InvalidStorageKey:
        key = None
    if key is None:
        return error_response(404, "PDF not found")
    store = objects(req)
    try:
        info = store.stat(key)
    except (StorageObjectError, OSError):
        info = None
    if info is None:
        return error_response(404, "PDF not found")
    page = _page(req, thumb)
    pdf_mtime = float(info.modified_at or 0.0)
    cache_base = prks_thumb_cache_stem(w_id, page, thumb.get("primary_asset_id"), source=pdf_filename)
    thumbs_root = req.app.thumbs_dir
    path_webp = os.path.join(thumbs_root, cache_base + ".webp")

    image = _cached(path_webp, pdf_mtime)
    if image is not None:
        _count("thumbnail_cache_hits")
        return _image(image, "image/webp")
    _count("thumbnail_cache_misses")
    if os.path.exists(path_webp):
        try:
            os.remove(path_webp)
        except OSError:
            pass
    try:
        with readable_path(store, key) as pdf_path:
            found = pdf_thumbnail.render_bounded(pdf_path, page, _lossless())
    except (StorageObjectError, OSError):
        found = pdf_thumbnail.Thumbnail("failed")
    if found.status != "ok":
        # A PDF that cannot be rendered never takes down the request path.
        LOGGER.warning(
            "thumbnail_render_failed work_id=%s page=%s request_id=%s reason=%s",
            safe_log_id(w_id), page, safe_log_id(req.request_id), found.status,
        )
        return error_response(404, "Thumbnail unavailable")
    _record_ns("thumbnail_render", found.render_ns)
    _record_ns("thumbnail_encode", found.encode_ns)
    image, subtype = found.image, found.subtype
    # v2 cache: WebP only (lossy default); fallbacks use matching ext.
    name = f"{cache_base}.{subtype}"
    try:
        publish_derived_cache_bytes(thumbs_root, name, image)
        # Only copies older than the PDF just rendered go: a late render of
        # replaced bytes never evicts a newer PDF's copy, whatever order the
        # two finish in.
        prks_prune_thumbnail_page(thumbs_root, w_id, page, name, older_than=pdf_mtime)
    except Exception:
        try:
            tmp_path = os.path.join(thumbs_root, name + ".tmp")
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except Exception:
            pass
    if not works_api.thumbnail_fields(req, w_id):
        # The Work was deleted while this render ran. Its delete clears the
        # thumbnails once, after its commit; reading the Work again after
        # publishing means a copy published after that cleanup is removed
        # here instead.
        prks_delete_pdf_thumbnails_for_work_id(w_id, thumbs_root)
        return error_response(404, "Work not found")
    if not image:
        return error_response(404, "Thumbnail unavailable")
    return _image(image, f"image/{subtype}")


def _image(body: bytes, mime: str) -> Response:
    return bytes_response(200, body, mime, [("Cache-Control", "public, max-age=86400")])


ROUTES = (
    route("GET", "/api/works/{work_id}/thumbnail", thumbnail, contract=Operation(
        "getWorkThumbnail", "A card-sized render of a page of the Work's PDF", "works",
        {200: ok(BINARY, "The page as WebP (JPEG or PNG when WebP encoding is unavailable).",
                 media_type=("image/webp", "image/jpeg", "image/png"),
                 headers={"Cache-Control": Header("public, max-age=86400")}),
         404: plain("No such Work, no managed PDF, or the page cannot be rendered.")},
        params=(Param("page", schema={"type": "string"},
                      description="1-based page; else the Work's thumbnail page, else 1. "
                                  "Not a number: the default. Past the last page: page 1."),))),
)
