"""What a video is called: its site's oEmbed answer (#2366).

One request from the server to the fixed host of the site
(:data:`backend.domain.works.video_sites.SITES`), built from the identifier and
never from the address a person gave. Redirects are refused and the answer is
bounded in size and time. Only text, a length and the address of a picture are
read from it: the HTML a site sends for its player is dropped here.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Optional
from urllib.parse import urlsplit

from backend.domain.works import internet_archive
from backend.domain.works.lifecycle_rules import MAX_THUMB_URL_BYTES
from backend.domain.works.video_sites import SITES, oembed_url, read_video
from backend.runtime import outbound, security_events
from backend.runtime.security_events import Event, Outcome
from backend.runtime.socket_deadline import certificate_refused

SERVICES = {
    provider: outbound.Service(f"{site.name} oEmbed", hosts=(str(urlsplit(site.oembed).hostname),), timeout_seconds=6,
                               max_answer_bytes=64 * 1024, concurrency=4, accept="application/json",
                               user_agent="PRKS/1.0 (oEmbed metadata fetch)")
    for provider, site in SITES.items() if site.oembed
}


@dataclass(frozen=True)
class VideoDetails:
    title: str = ""
    author: str = ""
    #: An https address of a picture, or "".
    picture_url: str = ""
    seconds: Optional[int] = None


def _text(value: object) -> str:
    return value.strip() if isinstance(value, str) and "\x00" not in value else ""


def _picture(value: object) -> str:
    text = _text(value)
    fits = text.startswith("https://") and len(text.encode("utf-8", "replace")) <= MAX_THUMB_URL_BYTES
    return text if fits else ""


def _archive_details(video_id: str) -> Optional[VideoDetails]:
    identifier = video_id.split("/", 1)[0]
    try:
        found = internet_archive.item(identifier)
    except internet_archive.Unavailable:
        return None
    if found is None:
        return None
    one = next((file for file in found.recordings
                if internet_archive.recording_id(identifier, file.name) == video_id), None)
    title = (one.title if one else "") or found.fields.get("title", "")
    return VideoDetails(title, found.fields.get("author_text", ""), internet_archive.picture_url(identifier),
                        one.seconds if one else None)


def video_details(url: str) -> Optional[VideoDetails]:
    """What the site of ``url`` says about its video, or None: no known video, no answer, or no video there."""
    video = read_video(url)
    if video is None:
        return None
    provider, video_id = video
    if provider == "archive":
        return _archive_details(video_id)
    try:
        body = outbound.fetch(SERVICES[provider], oembed_url(provider, video_id))
        data = json.loads(body.decode("utf-8", errors="replace")) if body is not None else None
    except (OSError, ValueError, RecursionError) as exc:
        if certificate_refused(exc):
            security_events.record(Event.CONTROL_REFUSED, Outcome.REFUSED, reason="oembed_tls")
        return None
    return from_oembed(data)


def from_oembed(data: object) -> Optional[VideoDetails]:
    """The text, the length and the picture of an oEmbed answer; its HTML is dropped."""
    if not isinstance(data, dict):
        return None
    seconds = data.get("duration")
    return VideoDetails(
        _text(data.get("title")), _text(data.get("author_name")), _picture(data.get("thumbnail_url")),
        seconds if type(seconds) is int and 0 < seconds < 10**7 else None)
