"""Work card thumbnails: ``GET /api/works/:id/thumbnail?page=N`` (#1424).

A page of the Work's managed PDF, or the cover of its e-book (`backend.media.epub`). The page (``page``, else the Work's ``thumb_page``,
else 1), rendered card-sized and encoded as lossy WebP (JPEG, then PNG when
WebP encoding is unavailable; ``PRKS_THUMB_LOSSLESS=1`` keeps lossless
WebP/PNG for debugging). The PDF is read through the Library's
``StorageBackend`` (#1427) and rendered in a restricted child
(``backend.media.pdf_thumbnail``), never in the web process. Renders are cached under the root's thumbs
directory, keyed by Work, rendered page, primary Asset and PDF name; a copy older
than the stored object is a miss. A cache write is best effort: a read-only volume
still serves the rendered image.
"""

from __future__ import annotations

import logging
import os
import threading
from collections import OrderedDict
from typing import Any, Callable, Optional

from backend.api_contract.operation import ATTACHMENT, BINARY, Header, Operation, Param, Reply, ok, plain
from backend.media.derived_cache_publish import publish_derived_cache_bytes
from backend.media.derived_caches import (
    prks_delete_pdf_thumbnails_for_work_id,
    prks_prune_thumbnail_page,
    prks_thumb_cache_stem,
)
from backend.media import epub, pdf_thumbnail, picture_cache, picture_tiles
from backend.runtime.log_safety import safe_error_type, safe_log_id
from backend.runtime.performance import record_counter, record_span
from backend.runtime.switches import read_switch
from backend.storage.objects import (
    NAMESPACE_ASSET_OBJECTS,
    InvalidStorageKey,
    StorageKey,
    StorageObjectError,
    readable_path,
)
from backend.web.http import Request, Response, attachment, bytes_response, error_response
from backend.web.routing import Cost, route

LOGGER = logging.getLogger("prks.server")


class _PageCounts:
    """Page counts of the PDFs this process rendered, by thumbs directory, object name and mtime.

    A page past the end is cached as the page it shows, so a lookup needs the
    count. A process that does not have it renders once more.
    """

    MAX_ENTRIES = 4096

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counts: OrderedDict[tuple[str, str, float], int] = OrderedDict()

    def get(self, document: tuple[str, str, float]) -> Optional[int]:
        with self._lock:
            return self._counts.get(document)

    def put(self, document: tuple[str, str, float], page_count: int) -> None:
        with self._lock:
            self._counts[document] = page_count
            self._counts.move_to_end(document)
            while len(self._counts) > self.MAX_ENTRIES:
                self._counts.popitem(last=False)


_PAGE_COUNTS = _PageCounts()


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
    return bool(read_switch(os.environ.get("PRKS_THUMB_LOSSLESS")))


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
    if thumb.get("source_kind") == "pictures":
        return _cover(req, w_id)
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
    pdf_mtime = float(info.modified_at or 0.0)
    thumbs_root = req.app.thumbs_dir
    document = (thumbs_root, key.name, pdf_mtime)
    book = thumb.get("source_kind") == "ebook"
    page = 1 if book else _page(req, thumb)
    page_count = _PAGE_COUNTS.get(document)
    if page_count is not None:
        page = pdf_thumbnail.shown_page(page, page_count)
    cache_base = prks_thumb_cache_stem(w_id, page, thumb.get("primary_asset_id"), source=pdf_filename)
    path_webp = os.path.join(thumbs_root, cache_base + ".webp")

    image = _cached(path_webp, pdf_mtime)
    if image is not None:
        _count("thumbnail_cache_hits")
        return image_answer(image, "image/webp")
    _count("thumbnail_cache_misses")
    if os.path.exists(path_webp):
        try:
            os.remove(path_webp)
        except OSError:
            pass
    try:
        with readable_path(store, key) as pdf_path:
            found = _render(pdf_path, page, book)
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
    _PAGE_COUNTS.put(document, found.page_count)
    page = pdf_thumbnail.shown_page(page, found.page_count)
    cache_base = prks_thumb_cache_stem(w_id, page, thumb.get("primary_asset_id"), source=pdf_filename)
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
    return image_answer(image, f"image/{subtype}")


def _cover(req: Request, work_id: str) -> Response:
    """The small copy of the first page of a source of pictures (#2371)."""
    from backend.domain.works import pictures

    asset_id, name, turn = pictures.cover(*req.actor, work_id) or ("", "", 0)
    if name is None:
        from backend.api import iiif

        found = iiif.cover(req, asset_id, turn)
    else:
        found = small_picture(req, StorageKey(NAMESPACE_ASSET_OBJECTS, name), turn) if name else None
    return found or error_response(404, "Thumbnail unavailable")


def small_picture(req: Request, key: StorageKey, turn: int = 0) -> Optional[Response]:
    from backend.api.common import objects

    tiles = picture_cache.open_tiles(objects(req), key, req.app.thumbs_dir)
    if tiles is None:
        return None
    with tiles:
        return image_answer(picture_tiles.small(tiles, turn), "image/jpeg")


def _render(path: str, page: int, book: bool) -> pdf_thumbnail.Thumbnail:
    return epub.cover_bounded(path) if book else pdf_thumbnail.render_bounded(path, page, _lossless())


def first_page(req: Request, owner_id: str, key: StorageKey, still_there: Callable[[], bool], *,
               book: bool = False) -> Optional[Response]:
    """A card-sized render of page 1 of the PDF, or of the cover of the e-book, at ``key``, cached under ``owner_id``; None when it cannot be made.

    ``still_there`` reads the owner again after a render: a copy published
    after its delete cleared the thumbnails is removed here.
    """
    from backend.api.common import objects

    thumbs_root = req.app.thumbs_dir
    stem = prks_thumb_cache_stem(owner_id, 1, None, source=key.name)
    # The key's bytes never change, so a copy never goes stale.
    image = _cached(os.path.join(thumbs_root, stem + ".webp"), 0.0)
    if image is not None:
        _count("thumbnail_cache_hits")
        return image_answer(image, "image/webp")
    _count("thumbnail_cache_misses")
    try:
        with readable_path(objects(req), key) as pdf_path:
            found = _render(pdf_path, 1, book)
    except (StorageObjectError, OSError):
        found = pdf_thumbnail.Thumbnail("failed")
    if found.status != "ok" or not found.image:
        LOGGER.warning("processing_thumbnail_failed request_id=%s reason=%s", safe_log_id(req.request_id), found.status)
        return None
    try:
        publish_derived_cache_bytes(thumbs_root, f"{stem}.{found.subtype}", found.image)
    except Exception as exc:
        LOGGER.warning("processing_thumbnail_cache_failed error_type=%s", safe_error_type(exc))
    if not still_there():
        prks_delete_pdf_thumbnails_for_work_id(owner_id, thumbs_root)
        return None
    return image_answer(found.image, f"image/{found.subtype}")


def image_answer(body: bytes, mime: str, name: str = "thumbnail") -> Response:
    return bytes_response(200, body, mime, [attachment(f"{name}." + mime.removeprefix("image/"))])


ROUTES = (
    route("GET", "/api/works/{work_id}/thumbnail", thumbnail, cost=Cost.RENDER, contract=Operation(
        "getWorkThumbnail", "A card-sized render of a page of the Work's PDF or pictures, or the cover of an e-book", "works",
        {200: ok(BINARY, "The page as WebP (JPEG or PNG when WebP encoding is unavailable).",
                 media_type=("image/webp", "image/jpeg", "image/png"), headers=ATTACHMENT),
         307: Reply("The cover is a page that stays at a library, and has no small copy yet: the address that fetches it.",
                    headers={"Location": Header("`/api/assets/{asset_id}/iiif-picture/small?turn=…`", required=True)}),
         404: plain("No such Work, no stored PDF or pictures, or the page cannot be rendered.")},
        params=(Param("page", schema={"type": "string"},
                      description="1-based page; else the Work's thumbnail page, else 1. "
                                  "Not a number: the default. Past the last page: page 1."),))),
)
