"""Persons HTTP controller (PG-C3 #642).

``/api/persons`` (GET the catalog with an ETag, POST create),
``/api/persons/:id`` (GET with its Works and groups; PATCH profile fields
and, with ``group_ids``, the exact group set in the same transaction;
DELETE one no role names), ``GET /api/persons/:id/profile-image`` (the portrait),
``PUT``/``DELETE /api/persons/:id/portrait`` (a picture of the user's own), and
the Person merge (``POST /api/persons/:id/merge-preview``,
``POST /api/persons/:id/merge``).
An ``image_url`` that is not a public https URL of at most 2048 bytes is ``400 Invalid
image_url``; a domain refusal (``ValueError``) on PATCH is ``400``, on
DELETE ``404`` (not found), ``409`` (linked Works) or ``400``.
``GET /api/persons/:id/group-state`` belongs to ``backend/api/person_groups.py``.

The calls go to ``backend/domain/people/person_commands`` for the admitted
request's context on the served Library's database. The commands open the
transactions, so authorization stays in ``library_query`` and
``library_command``, and a write's maintenance and epoch fence in
``library_command``.
The commands are imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

import logging
import re
from typing import Any, Optional
from urllib.parse import unquote

from backend.api.common import objects, revalidated, typed_body
from backend.api_contract.operation import ATTACHMENT, BINARY, Operation, Param, body, error, ok, plain
from backend.api_contract.operation import revalidated as revalidated_read
from backend.api_contract.organization import Created, Done
from backend.api_contract.research import NoteMentions
from backend.api_contract.people import (
    PersonCard,
    PersonCreateRequest,
    PersonDetail,
    PersonMerged,
    PersonMergePreview,
    PersonMergePreviewRequest,
    PersonMergeRefusal,
    PersonMergeRequest,
    PersonPatch,
    PersonPortraitStored,
    PersonProfile,
)
from backend.runtime.log_safety import safe_error_type, safe_log_id
from backend.media.person_image import (
    PersonImageUrlError,
    fetch_and_prepare,
    PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES,
    PortraitImage,
    identify_cached_portrait_subtype,
    normalize_person_image_url,
    transcode_bounded,
)
from backend.web.http import Request, Response, attachment, bytes_response, error_response, json_response
from backend.web.routing import Body, Cost, Outcome, route
from backend.web.upload_body import (
    IMAGE_MEDIA_TYPES,
    TimedBody,
    UploadHeadRefused,
    UploadTimedOut,
    body_refused,
    image_content_length,
)

LOGGER = logging.getLogger("prks.server")

_REVISION = re.compile(r"[0-9]{1,15}")


def image_response(body: bytes, subtype: str, *, etag: Optional[str] = None) -> Response:
    """A cached image (a portrait or a saved remote image), typed by its bytes."""
    actual = identify_cached_portrait_subtype(body) or subtype
    ext = "webp" if actual == "webp" else "jpg"
    mime = "image/webp" if actual == "webp" else "image/jpeg"
    headers = [attachment("image." + ext)]
    if etag:
        headers.append(("ETag", etag))
    return bytes_response(200, body, mime, headers)


def catalog(req: Request) -> Response:
    from backend.domain.people import person_commands

    return revalidated(req, "persons", person_commands.catalog(*req.actor))


def detail(req: Request) -> Response:
    from backend.domain.people import person_commands

    data = person_commands.detail(*req.actor, unquote(req.params["person_id"]))
    if data:
        return json_response(req, 200, data)
    return error_response(404, "Person not found")


def note_mentions(req: Request) -> Response:
    from backend.domain.research import note_links

    person_id = unquote(req.params["person_id"])
    return revalidated(req, "note-mentions", note_links.note_mentions(*req.actor, "person", person_id))


def profile_image(req: Request) -> Response:
    """Serve the Person's portrait from the Library's ``portraits`` objects.

    A cached portrait is the immutable object the Person row names
    (``portrait_locator``), so it is backed up, restored and cleaned up with
    the Library. On a miss an editor fetches ``image_url`` and makes it the
    cached portrait in one command, at the epoch admission read
    (``backend.api.session``: an ``<img>`` sends none). A miss fetches only
    for a request from the PRKS page or the user (``Sec-Fetch-Site:
    same-origin`` or ``none``); any other miss is a 404. Only a same-origin
    request fills the cache. A reader never writes (§9.4): its miss serves the
    fetched bytes uncached, as do the user's own request and a fill a restore
    fenced. Nothing is read from or written to ``people_dir``.
    """
    from backend.domain.identity.authorization import AccessRefused, Refusal, record_refusal
    from backend.domain.people import person_commands

    person_id = unquote(req.params["person_id"])
    database, ctx = req.actor
    store = objects(req)
    # Only the PRKS page or the user may make PRKS fetch, even uncached.
    may_fetch = req.page_or_user_fetch()
    # Fetch only the URL read with the miss: one cleared since an earlier read has no portrait to stand for.
    url = ""
    try:
        source, cached = person_commands.portrait(database, ctx, store, person_id)
        if cached is not None:
            return image_response(cached["body"], cached["subtype"])
        url = source.strip()
        if not may_fetch or not url:
            return error_response(404, "Profile image not available")
        if req.same_origin_fetch():
            # ``fetch_and_prepare`` is looked up when called, so the module's
            # binding is the one used.
            fresh = person_commands.cache_portrait(database, ctx, store, person_id,
                                                   lambda address: fetch_and_prepare(address))
        else:
            fresh = _uncached(url)
    except LookupError:
        return error_response(404, "Person not found")
    except AccessRefused as exc:
        # A reader may not fill the cache, and a restore since admission
        # fences the fill: either way the image is served uncached.
        if exc.refusal not in (Refusal.FORBIDDEN, Refusal.LIBRARY_EPOCH_CHANGED):
            raise
        record_refusal(exc.refusal, ctx.user_id, ctx.library_id)
        if not url:  # no source was read with a miss
            return error_response(404, "Profile image not available")
        fresh = _uncached(url)
    if fresh is None:
        LOGGER.info("portrait_fetch_failed request_id=%s", safe_log_id(req.request_id))
        return error_response(404, "Profile image not available")
    return image_response(fresh["body"], fresh["subtype"])


def _uncached(url: str) -> Optional[dict[str, Any]]:
    prepared = fetch_and_prepare(url)
    return None if prepared is None else {"body": prepared.body, "subtype": prepared.subtype}


_PORTRAIT_REFUSALS = {
    "length_required": (411, "PORTRAIT_LENGTH_REQUIRED", "Send the picture with Content-Length."),
    "invalid_base": (400, "invalid_request", "Name the image_url revision as base_revision."),
    "invalid_length": (400, "invalid_request", "Invalid Content-Length."),
    "not_image_media": (415, "unsupported_media_type", "Send a JPEG, PNG, WebP or GIF picture."),
    "too_large": (413, "PORTRAIT_TOO_LARGE", "The picture is larger than 8 MB."),
    "incomplete": (400, "PORTRAIT_INCOMPLETE", "The picture ended before Content-Length bytes."),
    "changed": (409, "REVISION_CONFLICT", "The portrait changed since that revision."),
    "timeout": (408, "PORTRAIT_UPLOAD_TIMEOUT", "The picture stalled or was too slow. Send it again."),
    "unreadable": (422, "PORTRAIT_UNREADABLE",
                   "PRKS cannot use this picture. Use a JPEG, PNG, WebP or GIF without animation, of at most "
                   "25 megapixels and 12,000 pixels on a side."),
}


class _PortraitRefused(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _portrait_refusal(req: Request, reason: str) -> Response:
    status, code, message = _PORTRAIT_REFUSALS[reason]
    return json_response(req, status, {"error": message, "code": code})


def _read_picture(req: Request, length: int) -> bytes:
    timed = TimedBody(req.body, length)
    parts: list[bytes] = []
    left = length
    while left:
        part = timed.read(min(left, 64 * 1024))
        if not part:
            raise _PortraitRefused("incomplete")
        parts.append(part)
        left -= len(part)
    return b"".join(parts)


def _portrait_base(req: Request) -> Optional[int]:
    """The ``base_revision`` query value, or None when it is missing or malformed."""
    raw = req.query.get("base_revision", [])
    return int(raw[0]) if len(raw) == 1 and _REVISION.fullmatch(raw[0]) else None


def upload_portrait(req: Request) -> Response:
    """``PUT /api/persons/{id}/portrait``: the body is the picture. Only its re-encoded copy is kept."""
    from backend.domain.people import person_commands
    from backend.domain.people.errors import PortraitChangedError

    base = _portrait_base(req)
    if base is None:
        return _portrait_refusal(req, "invalid_base")
    try:
        length = image_content_length(req)
    except UploadHeadRefused as refused:
        return _portrait_refusal(req, refused.reason)
    if length > PRKS_PORTRAIT_MAX_DOWNLOAD_BYTES:
        body_refused(req, "request_too_large")
        return _portrait_refusal(req, "too_large")

    def prepare() -> Optional[PortraitImage]:
        done = transcode_bounded(_read_picture(req, length))
        return None if done is None else PortraitImage(*done)

    previous_timeout = req.body.gettimeout()
    try:
        person = person_commands.upload_portrait(*req.actor, objects(req), unquote(req.params["person_id"]), base, prepare)
    except UploadTimedOut:
        return _portrait_refusal(req, "timeout")
    except _PortraitRefused as refused:
        return _portrait_refusal(req, refused.reason)
    except PortraitChangedError:
        return _portrait_refusal(req, "changed")
    except LookupError:
        return json_response(req, 404, {"error": "Person not found"})
    finally:
        req.body.settimeout(previous_timeout)
    return _portrait_refusal(req, "unreadable") if person is None else json_response(req, 200, person)


def remove_portrait(req: Request) -> Response:
    from backend.domain.people import person_commands
    from backend.domain.people.errors import PortraitChangedError

    base = _portrait_base(req)
    if base is None:
        return _portrait_refusal(req, "invalid_base")
    try:
        return json_response(req, 200, person_commands.remove_uploaded_portrait(
            *req.actor, unquote(req.params["person_id"]), base))
    except PortraitChangedError:
        return _portrait_refusal(req, "changed")
    except LookupError:
        return json_response(req, 404, {"error": "Person not found"})


def update(req: Request) -> Response:
    from backend.domain.people import person_commands
    from backend.domain.people.errors import PersonNotFoundError

    p_id = unquote(req.params["person_id"])
    data, refused = typed_body(req, PersonPatch)
    if refused is not None:
        return refused
    group_ids = data.pop("group_ids", None)
    if "image_url" in data:
        try:
            data["image_url"] = normalize_person_image_url(data.get("image_url"))
        except PersonImageUrlError:
            return json_response(req, 400, {"error": "Invalid image_url"})
    # Metadata and memberships commit or roll back together, so an unknown
    # group id cannot leave the profile half-updated. A failed request must
    # not have changed canonical state -- that is what makes "failed
    # mutation keeps its cache" sound.
    try:
        person_commands.update_profile(*req.actor, p_id, data, group_ids)
    except PersonNotFoundError:
        return json_response(req, 404, {"error": "Person not found."})
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})
    return json_response(req, 200, {"status": "updated"})


def create(req: Request) -> Response:
    from backend.domain.people import person_commands

    data, refused = typed_body(req, PersonCreateRequest)
    if refused is not None:
        return refused
    try:
        image_url = normalize_person_image_url(data.get("image_url", "") or "")
    except PersonImageUrlError:
        return json_response(req, 400, {"error": "Invalid image_url"})
    fields = {
        "first_name": data.get("first_name", ""),
        "last_name": data.get("last_name", ""),
        "aliases": data.get("aliases", ""),
        "about": data.get("about", ""),
        "image_url": image_url,
    }
    for name in ("link_wikipedia", "link_stanford_encyclopedia", "link_iep", "links_other",
                 "birth_date", "death_date"):
        fields[name] = data.get(name, "") or ""
    p_id = person_commands.create(*req.actor, fields)
    return json_response(req, 200, {"id": p_id})


def delete(req: Request) -> Response:
    from backend.domain.people import person_commands

    try:
        person_commands.delete_if_unlinked(*req.actor, unquote(req.params["person_id"]))
    except ValueError as e:
        msg = str(e)
        if "not found" in msg.lower():
            return json_response(req, 404, {"error": msg})
        if "linked works" in msg.lower():
            return json_response(req, 409, {"error": msg})
        return json_response(req, 400, {"error": msg})
    return json_response(req, 200, {"status": "deleted"})


_MERGE_MESSAGES = {
    "MERGE_SAME_PERSON": "A Person cannot be merged into itself.",
    "ENTITY_NOT_FOUND": "No Person with that id in this Library.",
    "PERSON_MERGED": "That Person was merged into another one.",
    "MERGE_PLAN_CHANGED": "The People changed since the preview. Review the merge again.",
    "MERGE_LINK_NOTE_TOO_LONG": "A Research Project link would get a note that is too long. Shorten one of the two notes first.",
}


def _merge_target(req: Request) -> str:
    """The target Person id, or ``""`` when it is not one (a client error, not a lookup)."""
    from backend.domain import entity_ids

    target = req.data.get("target_person_id")
    target = target.strip() if isinstance(target, str) else ""
    return target if entity_ids.is_distributed(target, "P") else ""


def _merge_refused(req: Request, refused: Any) -> Response:
    result = dict(refused.result)
    return json_response(req, refused.status, {"error": _MERGE_MESSAGES[result["code"]], **result})


def merge_preview(req: Request) -> Response:
    """``POST /api/persons/:id/merge-preview``: what merging this Person into the target changes."""
    from backend.domain.people import merge, person_commands

    target = _merge_target(req)
    if not target:
        return json_response(req, 400, {"error": "target_person_id must be a Person id", "code": "invalid_request"})
    try:
        preview = person_commands.merge_preview(*req.actor, unquote(req.params["person_id"]), target)
    except merge.MergeRefused as refused:
        return _merge_refused(req, refused)
    return json_response(req, 200, preview)


def merge_into(req: Request) -> Response:
    """``POST /api/persons/:id/merge``: merge this Person into the target on the confirmed plan."""
    from backend.domain.people import merge, person_commands

    target = _merge_target(req)
    plan_token = req.data.get("plan_token")
    if not target or not isinstance(plan_token, str):
        return json_response(req, 400, {"error": "target_person_id and plan_token are required",
                                         "code": "invalid_request"})
    try:
        merged = person_commands.merge_persons(*req.actor, unquote(req.params["person_id"]), target, plan_token,
                                               req.keyed)
    except merge.MergeRefused as refused:
        return _merge_refused(req, refused)
    return json_response(req, 200, merged)


_TAG = "persons"
_PORTRAIT_BASE = Param("base_revision", schema={"type": "integer", "minimum": 0}, required=True, description=(
    "The `image_url` revision the user saw (`field_revisions` of the Person); 0 for a Person just created."))
_PORTRAIT_CHANGED = ("The portrait or `image_url` changed since `base_revision`, and nothing was written "
                     "(REVISION_CONFLICT). A request that is already carried out answers 200.")


ROUTES = (
    route("GET", "/api/persons", catalog, contract=revalidated_read(
        "listPersons", "Every Person with role types and groups", _TAG, list[PersonCard],
        "Every Person, by last name.")),
    route("POST", "/api/persons", create, outcome=Outcome.UNPROTECTED, contract=Operation(
        "createPerson", "Create a Person", _TAG,
        {200: ok(Created, "Created."), 400: error("An image_url that is not a public https URL of at most 2048 bytes.")},
        request=body(PersonCreateRequest, "Left out: an empty profile.", required=False))),
    route("GET", "/api/persons/{person_id}", detail, contract=Operation(
        "getPerson", "A Person with one Work row per credit and its groups", _TAG,
        {200: ok(PersonDetail, "The Person; for an id merged away, the Person it was merged into, with merged_from."),
         404: plain("No Person with that id.")})),
    route("GET", "/api/persons/{person_id}/note-mentions", note_mentions, contract=revalidated_read(
        "getPersonNoteMentions", "The Research Notes that link to a Person", _TAG, NoteMentions,
        "The notes with each link. Empty when no note links to the Person, also when there is no such Person.")),
    route("PATCH", "/api/persons/{person_id}", update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updatePerson", "Change a Person's profile and, with group_ids, its groups, together", _TAG,
        {200: ok(Done, "Updated."),
         400: error("A bad image_url or group_ids, an unknown group, or a refused value."),
         404: error("No Person with that id.")},
        request=body(PersonPatch, "Left out: nothing changes.", required=False))),
    route("DELETE", "/api/persons/{person_id}", delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deletePerson", "Delete a Person no role names", _TAG,
        {200: ok(Done, "Deleted."), 400: error("A domain refusal."), 404: error("No Person with that id."),
         409: error("The Person is credited on Works.")})),
    route("POST", "/api/persons/{person_id}/merge-preview", merge_preview, outcome=Outcome.NO_EFFECT, contract=Operation(
        "previewPersonMerge", "What merging this Person into another changes", _TAG,
        {200: ok(PersonMergePreview, "The plan to confirm. Nothing changed."),
         400: error("Merging a Person into itself (MERGE_SAME_PERSON), or no target_person_id.", PersonMergeRefusal),
         404: error("Either Person is not in this Library (ENTITY_NOT_FOUND).", PersonMergeRefusal),
         409: error("Either Person was merged away (PERSON_MERGED, with target_person_id).", PersonMergeRefusal)},
        request=body(PersonMergePreviewRequest))),
    route("POST", "/api/persons/{person_id}/merge", merge_into, outcome=Outcome.KEYED, contract=Operation(
        "mergePerson", "Merge this Person into another", _TAG,
        {200: ok(PersonMerged, "Merged: the target holds every credit, group and name of this Person, "
                               "and this id reads as the target."),
         400: error("Self-merge, Research Project link notes too long to join (MERGE_LINK_NOTE_TOO_LONG) "
                    "or a malformed body.", PersonMergeRefusal),
         404: error("Either Person is not in this Library (ENTITY_NOT_FOUND).", PersonMergeRefusal),
         409: error("Merged away already (PERSON_MERGED), changed since the preview (MERGE_PLAN_CHANGED, "
                    "with the new plan_token).",
                    PersonMergeRefusal)},
        request=body(PersonMergeRequest),
        description="One SERIALIZABLE transaction; nothing changes on a refusal. Pending operations "
                    "that name this Person are refused PERSON_MERGED.")),
    route("PUT", "/api/persons/{person_id}/portrait", upload_portrait, Body.STREAM, outcome=Outcome.IDEMPOTENT,
          cost=Cost.RENDER, contract=Operation(
              "putPersonPortrait", "Make a picture the Person's portrait", _TAG,
              {200: ok(PersonPortraitStored, "Stored: the profile, with an empty image_url."),
               400: error("A bad base_revision or Content-Length, or a body shorter than it (PORTRAIT_INCOMPLETE)."),
               404: error("No Person with that id."),
               409: error(_PORTRAIT_CHANGED),
               408: error("The body stalled or was too slow (PORTRAIT_UPLOAD_TIMEOUT)."),
               411: error("No Content-Length (PORTRAIT_LENGTH_REQUIRED)."),
               413: error("Larger than 8 MB (PORTRAIT_TOO_LARGE)."),
               415: error("Not sent as a JPEG, PNG, WebP or GIF (unsupported_media_type)."),
               422: error("Not a picture PRKS can use: another format, animated, more than 25 megapixels or more "
                          "than 12,000 pixels on a side (PORTRAIT_UNREADABLE).")},
              request=body(BINARY, media_type=IMAGE_MEDIA_TYPES[0],
                           alternatives=tuple((name, BINARY) for name in IMAGE_MEDIA_TYPES[1:])),
              params=(_PORTRAIT_BASE,
                      Param("Content-Length", "header", {"type": "integer", "minimum": 1}, required=True)),
              description="PRKS keeps a copy of at most 512 pixels, encoded again without metadata, and never the "
                          "file it was sent. The copy replaces any earlier portrait and clears `image_url`.")),
    route("DELETE", "/api/persons/{person_id}/portrait", remove_portrait, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deletePersonPortrait", "Take an uploaded portrait away", _TAG,
        {200: ok(PersonPortraitStored, "The profile. A portrait made from `image_url` stays."),
         400: error("A bad base_revision."),
         404: error("No Person with that id."),
         409: error(_PORTRAIT_CHANGED)},
        params=(_PORTRAIT_BASE,))),
    route("GET", "/api/persons/{person_id}/profile-image", profile_image, fetches=True, contract=Operation(
        "getPersonProfileImage", "A Person's portrait; the one of image_url is fetched on a miss", _TAG,
        {200: ok(BINARY, "The portrait.", media_type=("image/webp", "image/jpeg"), headers=ATTACHMENT),
         404: plain("No such Person, no image_url, a miss from another sender, or the image could not "
                    "be fetched.")},
        description="A miss fetches only for a request from the PRKS page or the user (`Sec-Fetch-Site: "
                    "same-origin` or `none`); any other miss is a 404 and fetches nothing. An editor's same-origin "
                    "request fills the cache; a reader's request and the user's own navigation are served the "
                    "image uncached.")),
)
