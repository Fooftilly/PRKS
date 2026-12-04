"""Persons HTTP controller (PG-C3 #642).

``/api/persons`` (GET the catalog with an ETag, POST create),
``/api/persons/:id`` (GET with its Works and groups; PATCH profile fields
and, with ``group_ids``, the exact group set in the same transaction;
DELETE one no role names), ``GET /api/persons/:id/metadata-state`` (field
revisions), ``GET /api/persons/:id/profile-image`` (the cached portrait), and
the Person merge (``POST /api/persons/:id/merge-preview``,
``POST /api/persons/:id/merge``).
An ``image_url`` that is not a public http(s) URL is ``400 Invalid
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
from typing import Any, Optional
from urllib.parse import unquote

from backend.api.common import objects, revalidated
from backend.api_contract.operation import BINARY, Header, Operation, body, error, ok, plain
from backend.api_contract.operation import revalidated as revalidated_read
from backend.api_contract.organization import Created, Done
from backend.api_contract.people import (
    PersonCard,
    PersonCreateRequest,
    PersonDetail,
    PersonMerged,
    PersonMergePreview,
    PersonMergePreviewRequest,
    PersonMergeRefusal,
    PersonMergeRequest,
    PersonMetadataState,
    PersonPatch,
)
from backend.runtime.log_safety import safe_error_type, safe_log_id
from backend.media.person_image import (
    PersonImageUrlError,
    fetch_and_prepare,
    identify_cached_portrait_subtype,
    normalize_person_image_url,
)
from backend.web.http import Request, Response, bytes_response, error_response, json_response
from backend.web.routing import route

LOGGER = logging.getLogger("prks.server")


def image_response(body: bytes, subtype: str, *, max_age: int = 86400,
                   cache_control: Optional[str] = None, etag: Optional[str] = None) -> Response:
    """A cached image (a portrait or a saved remote image), typed by its bytes."""
    actual = identify_cached_portrait_subtype(body) or subtype
    mime = "image/webp" if actual == "webp" else "image/jpeg"
    headers = [("Cache-Control", cache_control or f"private, max-age={max_age}")]
    if etag:
        headers.append(("ETag", etag))
    return bytes_response(200, body, mime, headers)


def catalog(req: Request) -> Response:
    from backend.domain.people import person_commands

    return revalidated(req, "persons", person_commands.catalog(*req.actor))


def metadata_state(req: Request) -> Response:
    """``GET /api/persons/:id/metadata-state``."""
    from backend.domain.people import person_commands

    # REVISIONS ONLY. The Person detail already carries every profile value
    # and none of them has a length bound, so echoing them here would make a
    # second copy of the whole biography in what this sends and what
    # IndexedDB stores.
    data = person_commands.metadata_state(*req.actor, unquote(req.params["person_id"]))
    return revalidated(req, "person-metadata-state", data, missing="Person not found")


def detail(req: Request) -> Response:
    from backend.domain.people import person_commands

    data = person_commands.detail(*req.actor, unquote(req.params["person_id"]))
    if data:
        return json_response(req, 200, data)
    return error_response(404, "Person not found")


def profile_image(req: Request) -> Response:
    """Serve the Person's portrait from the Library's ``portraits`` objects.

    A cached portrait is the immutable object the Person row names
    (``portrait_locator``), so it is backed up, restored and cleaned up with
    the Library. On a miss an editor fetches ``image_url`` and makes it the
    cached portrait in one command, at the epoch admission read
    (``backend.api.session``: an ``<img>`` sends none). A reader never
    writes (§9.4): its miss serves the fetched bytes uncached, as does a fill
    a restore fenced. Nothing is read from or written to ``people_dir``.
    """
    from backend.domain.identity.authorization import AccessRefused, Refusal
    from backend.domain.people import person_commands

    person_id = unquote(req.params["person_id"])
    database, ctx = req.actor
    row = person_commands.detail(database, ctx, person_id)
    if not row:
        return error_response(404, "Person not found")
    url = (row.get("image_url") or "").strip()
    if not url:
        return error_response(404, "Profile image not available")
    store = objects(req)
    try:
        cached = person_commands.portrait(database, ctx, store, person_id)
        if cached is not None:
            return image_response(cached["body"], cached["subtype"])
        # ``fetch_and_prepare`` is looked up when called, so the module's
        # binding is the one used.
        fresh = person_commands.cache_portrait(database, ctx, store, person_id,
                                               lambda source: fetch_and_prepare(source))
    except LookupError:
        return error_response(404, "Person not found")
    except AccessRefused as exc:
        # A reader may not fill the cache, and a restore since admission
        # fences the fill: either way the image is served uncached.
        if exc.refusal not in (Refusal.FORBIDDEN, Refusal.LIBRARY_EPOCH_CHANGED):
            raise
        prepared = fetch_and_prepare(url)
        fresh = None if prepared is None else {"body": prepared.body, "subtype": prepared.subtype}
    if fresh is None:
        LOGGER.info("portrait_fetch_failed request_id=%s", safe_log_id(req.request_id))
        return error_response(404, "Profile image not available")
    return image_response(fresh["body"], fresh["subtype"], max_age=3600)


def update(req: Request) -> Response:
    from backend.domain.people import person_commands
    from backend.domain.people.errors import PersonNotFoundError

    p_id = unquote(req.params["person_id"])
    data = dict(req.data)
    group_ids = data.pop("group_ids", None)
    if "image_url" in data:
        try:
            data["image_url"] = normalize_person_image_url(data.get("image_url"))
        except PersonImageUrlError:
            return json_response(req, 400, {"error": "Invalid image_url"})
    if group_ids is not None and not isinstance(group_ids, list):
        return json_response(req, 400, {"error": "group_ids must be a JSON array"})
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

    data = req.data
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
    "MERGE_ATTEMPT_CLOSED": "This merge request was closed. Nothing was merged.",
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
    from backend.domain import merge_attempts
    from backend.domain.people import merge, person_commands

    target = _merge_target(req)
    plan_token = req.data.get("plan_token")
    attempt_id = merge_attempts.parse(req.data.get("attempt_id"))
    if not target or not isinstance(plan_token, str) or attempt_id is None:
        return json_response(req, 400, {"error": "target_person_id, plan_token and attempt_id are required",
                                         "code": "invalid_request"})
    try:
        merged = person_commands.merge_persons(*req.actor, unquote(req.params["person_id"]), target, plan_token,
                                               attempt_id)
    except merge.MergeRefused as refused:
        return _merge_refused(req, refused)
    return json_response(req, 200, {"status": "merged", **merged})


_TAG = "persons"


ROUTES = (
    route("GET", "/api/persons", catalog, contract=revalidated_read(
        "listPersons", "Every Person with role types and groups", _TAG, list[PersonCard],
        "Every Person, by last name.")),
    route("POST", "/api/persons", create, contract=Operation(
        "createPerson", "Create a Person", _TAG,
        {200: ok(Created, "Created."), 400: error("An image_url that is not a public http(s) URL.")},
        request=body(PersonCreateRequest, "Left out: an empty profile.", required=False))),
    route("GET", "/api/persons/{person_id}", detail, contract=Operation(
        "getPerson", "A Person with one Work row per credit and its groups", _TAG,
        {200: ok(PersonDetail, "The Person; for an id merged away, the Person it was merged into, with merged_from."),
         404: plain("No Person with that id.")})),
    route("PATCH", "/api/persons/{person_id}", update, contract=Operation(
        "updatePerson", "Change a Person's profile and, with group_ids, its groups, together", _TAG,
        {200: ok(Done, "Updated."),
         400: error("A bad image_url or group_ids, an unknown group, or a refused value."),
         404: error("No Person with that id.")},
        request=body(PersonPatch, "Left out: nothing changes.", required=False))),
    route("DELETE", "/api/persons/{person_id}", delete, contract=Operation(
        "deletePerson", "Delete a Person no role names", _TAG,
        {200: ok(Done, "Deleted."), 400: error("A domain refusal."), 404: error("No Person with that id."),
         409: error("The Person is credited on Works.")})),
    route("POST", "/api/persons/{person_id}/merge-preview", merge_preview, contract=Operation(
        "previewPersonMerge", "What merging this Person into another changes", _TAG,
        {200: ok(PersonMergePreview, "The plan to confirm. Nothing changed."),
         400: error("Merging a Person into itself (MERGE_SAME_PERSON), or no target_person_id.", PersonMergeRefusal),
         404: error("Either Person is not in this Library (ENTITY_NOT_FOUND).", PersonMergeRefusal),
         409: error("Either Person was merged away (PERSON_MERGED, with target_person_id).", PersonMergeRefusal)},
        request=body(PersonMergePreviewRequest))),
    route("POST", "/api/persons/{person_id}/merge", merge_into, contract=Operation(
        "mergePerson", "Merge this Person into another", _TAG,
        {200: ok(PersonMerged, "Merged: the target holds every credit, group and name of this Person, "
                               "and this id reads as the target."),
         400: error("Self-merge or a malformed body.", PersonMergeRefusal),
         404: error("Either Person is not in this Library (ENTITY_NOT_FOUND).", PersonMergeRefusal),
         409: error("Merged away already (PERSON_MERGED), changed since the preview (MERGE_PLAN_CHANGED, "
                    "with the new plan_token), or attempt_id closed or used (MERGE_ATTEMPT_CLOSED).",
                    PersonMergeRefusal)},
        request=body(PersonMergeRequest),
        description="One SERIALIZABLE transaction; nothing changes on a refusal. Pending operations "
                    "that name this Person are refused PERSON_MERGED.")),
    route("GET", "/api/persons/{person_id}/metadata-state", metadata_state, contract=revalidated_read(
        "getPersonMetadataState", "A Person's field revisions", _TAG, PersonMetadataState,
        "The revisions only.", {404: error("No Person with that id.")})),
    route("GET", "/api/persons/{person_id}/profile-image", profile_image, contract=Operation(
        "getPersonProfileImage", "A Person's cached portrait, fetched and cached on a miss", _TAG,
        {200: ok(BINARY, "The portrait.", media_type=("image/webp", "image/jpeg"),
                 headers={"Cache-Control": Header("Private: a day from the cache, an hour when just fetched.",
                                                  {"type": "string",
                                                   "enum": ["private, max-age=86400", "private, max-age=3600"]},
                                                  required=True)}),
         404: plain("No such Person, no image_url, or the image could not be fetched.")})),
)
