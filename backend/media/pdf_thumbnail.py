"""A card-sized render of one PDF page, in a restricted child (#1424, #1785).

:func:`render_bounded` runs ``python -m backend.media.pdf_thumbnail`` through
``backend.runtime.restricted_process``: MuPDF and Pillow never parse a Work's
PDF in the web process. The child reads the one PDF, writes the encoded image
to its scratch and reports the subtype, its render and encode times and the
page count.
"""

from __future__ import annotations

import os
import sys
import tempfile
import time
from dataclasses import dataclass
from typing import Optional

from backend.runtime import restricted_process

#: Wall-time bound for one page; an ordinary page renders in well under a second.
TIMEOUT_SECONDS = 20.0
_MAX_IMAGE_BYTES = 16 * 1024 * 1024
SUBTYPES = frozenset({"webp", "jpeg", "png"})


@dataclass(frozen=True)
class Thumbnail:
    """``status`` is ``ok`` (``image`` and ``subtype`` set), ``failed``, ``unavailable`` or ``unconfined``."""

    status: str
    image: bytes = b""
    subtype: str = ""
    render_ns: int = 0
    encode_ns: int = 0
    page_count: int = 0


def shown_page(page: int, page_count: int) -> int:
    """The 1-based page rendered for ``page``: page 1 when it is past the end."""
    return page if 1 <= page <= page_count else 1


#: Card width the page is scaled to, and the scale bounds.
TARGET_WIDTH = 560.0
MAX_SCALE = 2.25
MIN_SCALE = 0.6


def _prks_pixmap_to_pil(pix):
    """PyMuPDF pixmap → Pillow Image (RGB/RGBA). None if Pillow missing or conversion fails."""
    try:
        from PIL import Image
    except Exception:
        return None
    try:
        n = int(getattr(pix, "n", 3))
        w, h = int(pix.width), int(pix.height)
        samples = pix.samples
        mode = "RGB" if n == 3 else "RGBA"
        stride = int(getattr(pix, "stride", w * n))
        row_bytes = w * n
        if stride == row_bytes:
            return Image.frombytes(mode, (w, h), samples)
        return Image.frombytes(mode, (w, h), samples, "raw", mode, stride, 1)
    except Exception:
        return None


def _prks_pil_to_card_webp_bytes(img) -> bytes | None:
    """Lossy WebP from a Pillow image (quality 82, method 4)."""
    from io import BytesIO

    try:
        from PIL import Image
    except Exception:
        return None
    try:
        if img.mode == "RGBA":
            bg = Image.new("RGB", img.size, (255, 255, 255))
            bg.paste(img, mask=img.split()[3])
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")
        buf = BytesIO()
        img.save(buf, format="WEBP", quality=82, method=4)
        out = buf.getvalue()
        return out if out else None
    except Exception:
        return None


def _prks_pixmap_to_card_webp_bytes(pix) -> bytes | None:
    """Lossy WebP for library card thumbnails (quality 82, method 4)."""
    img = _prks_pixmap_to_pil(pix)
    if img is None:
        return None
    return _prks_pil_to_card_webp_bytes(img)


def _prks_pixmap_to_jpeg_bytes(pix, quality: int = 82) -> bytes | None:
    """JPEG fallback when WebP encode is unavailable."""
    from io import BytesIO

    img = _prks_pixmap_to_pil(pix)
    if img is None:
        return None
    try:
        from PIL import Image

        if img.mode == "RGBA":
            bg = Image.new("RGB", img.size, (255, 255, 255))
            bg.paste(img, mask=img.split()[3])
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=True)
        out = buf.getvalue()
        return out if out else None
    except Exception:
        return None


def _prks_pixmap_to_lossless_webp_bytes(pix) -> bytes | None:
    """
    Lossless WebP from a PyMuPDF pixmap. Usually smaller than PNG for page renders.
    Returns None if Pillow/WebP encode is unavailable.
    """
    from io import BytesIO

    img = _prks_pixmap_to_pil(pix)
    if img is None:
        return None
    try:
        buf = BytesIO()
        # method=6: slowest preset, best lossless compression in libwebp
        img.save(buf, format="WEBP", lossless=True, method=6)
        out = buf.getvalue()
        return out if out else None
    except Exception:
        return None


def _prks_pixmap_to_lossless_png_bytes(pix) -> bytes | None:
    """
    Lossless PNG with maximum DEFLATE (Pillow). Smaller than raw PyMuPDF PNG tobytes().
    """
    from io import BytesIO

    img = _prks_pixmap_to_pil(pix)
    if img is None:
        return None
    try:
        buf = BytesIO()
        img.save(buf, format="PNG", optimize=True, compress_level=9)
        out = buf.getvalue()
        return out if out else None
    except Exception:
        return None


def _prks_thumbnail_bytes_from_pixmap(pix, lossless: bool) -> tuple[bytes, str]:
    """
    Encode extracted raster for caching/serving.
    Default: lossy WebP (card-sized), then JPEG, then PNG last resort.
    ``lossless`` (PRKS_THUMB_LOSSLESS=1) keeps the lossless WebP → PNG chain for debugging.
    Returns (bytes, mime_subtype) for Content-Type image/<subtype>.
    """
    if lossless:
        webp = _prks_pixmap_to_lossless_webp_bytes(pix)
        if webp is not None:
            return webp, "webp"
        png = _prks_pixmap_to_lossless_png_bytes(pix)
        if png is not None:
            return png, "png"
        return pix.tobytes("png"), "png"
    webp = _prks_pixmap_to_card_webp_bytes(pix)
    if webp is not None:
        return webp, "webp"
    jpeg = _prks_pixmap_to_jpeg_bytes(pix)
    if jpeg is not None:
        return jpeg, "jpeg"
    png = _prks_pixmap_to_lossless_png_bytes(pix)
    if png is not None:
        return png, "png"
    return pix.tobytes("png"), "png"


def render(pdf_path: str, page: int, lossless: bool) -> tuple[bytes, str, int, int, int]:
    """:func:`shown_page` encoded: ``(bytes, subtype, render_ns, encode_ns, page_count)``."""
    import pymupdf as fitz  # PyMuPDF

    started = time.perf_counter_ns()
    with fitz.open(pdf_path) as doc:
        page_count = doc.page_count
        pg = doc.load_page(shown_page(page, page_count) - 1)
        rect = pg.rect
        width = float(rect.width) if rect and rect.width else 612.0
        scale = TARGET_WIDTH / width if width > 0 else 1.0
        scale = min(max(scale, MIN_SCALE), MAX_SCALE)
        pix = pg.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
        rendered = time.perf_counter_ns()
        image, subtype = _prks_thumbnail_bytes_from_pixmap(pix, lossless)
    return image, subtype, rendered - started, time.perf_counter_ns() - rendered, page_count


def render_bounded(pdf_path: str, page: int, lossless: bool = False,
                   timeout: float = TIMEOUT_SECONDS) -> Thumbnail:
    """:func:`render` in a restricted child that may read only ``pdf_path``."""
    path = os.path.abspath(pdf_path)
    with tempfile.TemporaryDirectory(prefix="prks-thumbnail-") as scratch:
        target = os.path.join(scratch, "image")
        outcome = restricted_process.run(
            "backend.media.pdf_thumbnail", [path, str(int(page)), "1" if lossless else "0"],
            reads=[path], output_to=target,
            limits=restricted_process.Limits(seconds=timeout, output_bytes=_MAX_IMAGE_BYTES))
        if outcome.status == "unconfined":
            return Thumbnail("unconfined")
        result = outcome.result
        if outcome.status != "ok" or outcome.output is None:
            return Thumbnail("unavailable" if result.get("unavailable") else "failed")
        subtype = result.get("subtype")
        numbers = [value for value in map(result.get, ("render_ns", "encode_ns", "page_count"))
                   if type(value) is int and value >= 0]
        if not isinstance(subtype, str) or subtype not in SUBTYPES \
                or len(numbers) != 3 \
                or os.path.getsize(target) > _MAX_IMAGE_BYTES:
            return Thumbnail("failed")
        with open(target, "rb") as handle:
            image = handle.read()
    return Thumbnail("ok" if image else "failed", image, subtype, *numbers)


def _child_main(argv: list[str]) -> None:
    """``python -m backend.media.pdf_thumbnail PDF PAGE LOSSLESS``; the image goes to ``OUTPUT_NAME``."""
    try:
        import pymupdf  # noqa: F401
        from PIL import Image

        Image.init()
    except Exception:
        restricted_process.write_result({"unavailable": True})
        return
    if not restricted_process.confine_child():
        return
    try:
        image, subtype, render_ns, encode_ns, page_count = render(argv[0], int(argv[1]), argv[2] == "1")
        with open(restricted_process.OUTPUT_NAME, "wb") as handle:
            handle.write(image)
        result = {"subtype": subtype, "render_ns": render_ns, "encode_ns": encode_ns,
                  "page_count": page_count}
    except Exception:
        result = {"failed": True}
    restricted_process.write_result(result)


if __name__ == "__main__":
    _child_main(sys.argv[1:])
