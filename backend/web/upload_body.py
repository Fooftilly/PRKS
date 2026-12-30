"""A request body read with an idle timeout and an overall deadline.

JSON bodies, PDF uploads (Processing queue, a Work's PDF) and the backup stage
read through :class:`TimedBody`, so a stalled or trickling client cannot hold
a request thread indefinitely: each read waits at most
``UPLOAD_IDLE_SECONDS``, and the whole body must arrive by a deadline set
from its declared length.
"""

from __future__ import annotations

import time
from collections.abc import Collection
from typing import TYPE_CHECKING, Optional

from backend.runtime import security_events
from backend.web.http import Request, RequestBody

if TYPE_CHECKING:
    from backend.domain.identity.sessions import ValidSession

# How long one read of an upload's body may wait for a byte.
UPLOAD_IDLE_SECONDS = 30.0
# The whole body must arrive within the grace plus its length at this rate,
# so a trickle cannot hold a request thread forever.
UPLOAD_GRACE_SECONDS = 60.0
UPLOAD_MIN_BYTES_PER_SECOND = 256 * 1024
# The largest file one upload may carry.
MAX_PDF_BYTES = 2 * 1024 * 1024 * 1024


class UploadTimedOut(Exception):
    """The body stalled for ``UPLOAD_IDLE_SECONDS`` or missed its deadline."""


class TimedBody:
    """The request body, read with an idle timeout and an overall deadline.

    Each ``read`` makes at most one body read (``read1``), so a client that
    sends a byte at a time cannot stretch one read past the deadline.
    """

    def __init__(self, body: RequestBody, content_length: int) -> None:
        self._body = body
        self._deadline = (time.monotonic() + UPLOAD_GRACE_SECONDS
                          + content_length / UPLOAD_MIN_BYTES_PER_SECOND)

    def read(self, size: int) -> bytes:
        left = self._deadline - time.monotonic()
        if left <= 0:
            raise UploadTimedOut()
        self._body.settimeout(min(UPLOAD_IDLE_SECONDS, left))
        try:
            return self._body.read1(size)
        except TimeoutError as exc:
            raise UploadTimedOut() from exc


def single_header(req: Request, name: str) -> Optional[str]:
    values = req.headers.get_all(name)
    return values[0] if len(values) == 1 else None


class UploadHeadRefused(Exception):
    """The head of an upload is refused: ``length_required``, ``invalid_length`` or the media type's reason."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class PdfHeadRefused(UploadHeadRefused):
    """``reason`` is ``length_required``, ``invalid_length`` or ``not_pdf_media``."""


def body_refused(request: Request, reason: str, session: Optional[ValidSession] = None) -> None:
    """A body no PRKS client sends (wrong media type or length, not JSON): a ``request.refused`` event.

    ``session``: the one an identity route resolved itself, before admission set ``request.context``.
    """
    who = request.context or session
    security_events.record(security_events.Event.REQUEST_REFUSED, security_events.Outcome.REFUSED, reason=reason,
                           actor=None if who is None else who.user_id, library=None if who is None else who.library_id)


_HEAD_EVENTS = {"length_required": "length_required", "invalid_length": "invalid_content_length",
                "not_pdf_media": "unsupported_media_type", "not_image_media": "unsupported_media_type"}
IMAGE_MEDIA_TYPES = ("image/jpeg", "image/png", "image/webp", "image/gif")


def pdf_content_length(req: Request) -> int:
    """The declared length of a PDF body sent as ``application/pdf`` with ``Content-Length``."""
    return file_head(req, ("application/pdf",))[0]


def file_head(req: Request, accepted: Collection[str]) -> tuple[int, str]:
    """The declared length and media type of a file body sent as one of ``accepted`` with ``Content-Length``."""
    try:
        return _content_head(req, accepted, "not_pdf_media")
    except UploadHeadRefused as refused:
        body_refused(req, _HEAD_EVENTS[refused.reason])
        raise PdfHeadRefused(refused.reason) from None


def image_content_length(req: Request) -> int:
    """The declared length of a picture sent as one of ``IMAGE_MEDIA_TYPES`` with ``Content-Length``."""
    try:
        return _content_head(req, IMAGE_MEDIA_TYPES, "not_image_media")[0]
    except UploadHeadRefused as refused:
        body_refused(req, _HEAD_EVENTS[refused.reason])
        raise


def _content_head(req: Request, accepted: Collection[str], wrong_media: str) -> tuple[int, str]:
    from email.message import Message

    if req.headers.get_all("Transfer-Encoding"):
        raise UploadHeadRefused("length_required")
    raw_length = single_header(req, "Content-Length")
    if raw_length is None:
        raise UploadHeadRefused("length_required")
    if not raw_length.isdigit() or len(raw_length) > 19:
        raise UploadHeadRefused("invalid_length")
    content_type = single_header(req, "Content-Type")
    parsed = Message()
    parsed["content-type"] = content_type or ""
    if content_type is None or parsed.get_content_type() not in accepted:
        raise UploadHeadRefused(wrong_media)
    return int(raw_length), parsed.get_content_type()
