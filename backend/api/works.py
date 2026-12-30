"""Works HTTP controller (PG-C3 #642, #1424).

``GET /api/works`` (every Work summary, or with ``?projection=browse`` the
compact browse catalog; both with ETags), ``POST /api/works`` (create a Work
from an existing managed PDF, a video URL or no file),
``GET /api/works/:id`` (the detail with its Research refs; an id merged
away reads as the Work it was merged into),
``GET /api/works/:id/metadata-state``, ``/source-state`` and ``/notes-state``
(with ETags), ``GET /api/recent``, ``GET /api/recently-added`` and
``GET /api/bibtex/:id``; ``PATCH`` and ``DELETE /api/works/:id``,
``POST /api/works/bulk``, ``POST /api/citations``,
``POST /api/works/:id/opened``, the Work merge
(``POST /api/works/:id/merge-preview``, ``POST /api/works/:id/merge``), the
BibTeX and RIS import (``POST /api/works/import-preview``,
``POST /api/works/import``), the DOI and ISBN lookup
(``POST /api/works/lookup``), the check for a Work that is here already
(``POST /api/works/alike``) and the facts that tell Works apart
(``POST /api/works/facts``). :func:`thumbnail_fields` serves the
thumbnail route.

The calls go to ``backend/domain/works/work_commands`` for the admitted
request's context on the served Library's database, so authorization stays
in ``library_query`` and ``library_command``. The commands are imported
when a route runs: the served app loads no PostgreSQL module at import time
(``tests/test_e2e_policy.py``).

A video Work names a video of a site PRKS knows
(``backend/domain/works/video_sites``): its URL is validated before any
mutation, and its title, author and thumbnail are filled from the site's
oEmbed answer (``video_details``) when the request leaves them empty.
``POST /api/works/video-details`` answers the same to New File.
"""

from __future__ import annotations

import base64
import logging
import time
from typing import TYPE_CHECKING, Any, Optional
from urllib.parse import quote

from backend.domain.objects.content_url import parse_content_url
from backend.domain.works import internet_archive, source_rules, video_details, video_sites
from backend.api.common import objects, revalidated, text_field, typed_body
from backend.api_contract.citations import CitationsRequest, CitationsResult
from backend.api_contract.errors import NotPortedEnvelope
from backend.api_contract.operation import Operation, Param, Reply, body, error, ok, plain
from backend.api_contract.operation import revalidated as revalidated_read
from backend.api_contract.research import NoteMentions
from backend.api_contract.works_import import (
    ImportConflictRefusal,
    ImportPreview,
    ImportPreviewRequest,
    ImportRequest,
    ImportResult,
    LookupRequest,
    LookupResult,
)
from backend.api_contract.works import (
    AlikeRequest,
    AlikeResult,
    BulkWorkRequest,
    BulkWorkResult,
    CopyPlaces,
    RecentlyAddedWork,
    RecentWork,
    ArchiveItemRequest,
    ArchiveItemResult,
    VideoDetailsRequest,
    VideoDetailsResult,
    WorkCatalog,
    WorkCreated,
    WorkCreateRequest,
    WorkDetail,
    WorkFactsList,
    WorkFactsRequest,
    WorkMerged,
    WorkMergePreview,
    WorkMergePreviewRequest,
    WorkMergeRefusal,
    WorkMergeRequest,
    WorkMetadataState,
    WorkNotesState,
    WorkPatch,
    WorkSourceState,
    WorkStatus,
)
from backend.domain.people.errors import MissingPersonError
from backend.domain.works.rules import effective_source_kind
from backend.runtime.log_safety import safe_error_type, safe_log_id, safe_log_label
from backend.web.dispatch import not_ported
from backend.web.http import Request, Response, bytes_response, error_response, json_response
from backend.web.routing import Cost, Outcome, route

if TYPE_CHECKING:
    from backend.domain.works import work_commands

LOGGER = logging.getLogger("prks.server")

COLLECTION = "/api/works"
_ALIKE_CHARS = 1000
#: The picture of a video in New File, in pixels.
_PREVIEW_EDGE = 320


# -- for other routes ---------------------------------------------------------------


def thumbnail_fields(req: Request, work_id: str) -> Optional[dict[str, Any]]:
    """The Work's primary Asset ``file_path`` and thumbnail fields; ``None`` for a missing Work."""
    from backend.domain.works import work_commands

    return work_commands.thumbnail_fields(*req.actor, work_id)


# -- reads --------------------------------------------------------------------------


def catalog(req: Request) -> Response:
    from backend.domain.works import work_commands

    # ``?projection=browse`` is an explicit, additive contract: the compact
    # catalog the browse routes cache. The default keeps its semantics for
    # every other caller. Each list is built once and the ETag comes from
    # these rows; file_size_bytes is the primary Asset's byte_size.
    if req.query_value("projection") == "browse":
        if "ids" in req.query:
            ids = [work_id for work_id in req.query_value("ids").split(",") if work_id]
            if len(ids) > work_commands.RECENT_LIMIT:
                return json_response(req, 400, {"error": "Too many files named."})
            return revalidated(req, "works-named", work_commands.browse_named(*req.actor, ids))
        return revalidated(req, "works-browse", work_commands.browse_catalog(*req.actor))
    return revalidated(req, "works", work_commands.catalog(*req.actor))


def metadata_state(req: Request) -> Response:
    from backend.domain.works import work_commands

    return revalidated(req, "work-metadata-state", work_commands.metadata_state(*req.actor, req.params["work_id"]))


def source_state(req: Request) -> Response:
    from backend.domain.works import work_commands

    # The revision and the stored source, from one snapshot: the editor's
    # base is this pair, never a revision beside a separately read Work.
    data = work_commands.source_state(*req.actor, req.params["work_id"])
    if data == source_rules.INVALID_SOURCE_STATE:
        # The product reads this row as a video, but its identity cannot
        # be stated. Said plainly rather than answered with a revision the
        # mutation would then refuse to act on.
        return json_response(req, 409, {
            "error": "This file's video source cannot be read. Its link is not a "
                     "supported video URL.",
            "code": source_rules.INVALID_SOURCE_STATE})
    return revalidated(req, "work-source-state", data)


def notes_state(req: Request) -> Response:
    from backend.domain.works import work_commands

    return revalidated(req, "work-notes-state", work_commands.notes_state(*req.actor, req.params["work_id"]))


def note_mentions(req: Request) -> Response:
    from backend.domain.research import note_links

    return revalidated(req, "note-mentions", note_links.note_mentions(*req.actor, "work", req.params["work_id"]))


def detail(req: Request) -> Response:
    from backend.domain.works import work_commands

    w_id = req.params["work_id"]
    database, ctx = req.actor
    data = work_commands.detail(database, ctx, w_id, follow=True)
    if not data:
        return error_response(404, "Work not found")
    return json_response(req, 200, data)


# Representation-derived ETags: a COUNT + MAX(last_opened_at) probe cannot
# see a re-open of the most recent Work, nor a display field changing on a
# row already in the result.
def recent(req: Request) -> Response:
    from backend.domain.works import work_commands

    return revalidated(req, "recent", work_commands.recent_browse(*req.actor))


def recently_added(req: Request) -> Response:
    from backend.domain.works import work_commands

    return revalidated(req, "recently-added", work_commands.recently_added_browse(*req.actor))


def bibtex(req: Request) -> Response:
    from backend.domain.works import work_commands

    entry = work_commands.bibtex(*req.actor, req.params["work_id"])
    return bytes_response(200, entry.encode(), "text/plain; charset=utf-8")


# -- create -------------------------------------------------------------------------


def _new_work(req: Request, file_path: str, fields: dict[str, Any], filing: work_commands.Filing) -> str:
    """Create and file a Work from another Asset's managed PDF, a stream or no file; its id.

    ``fields`` are the create's other fields (``new_work.NEW_WORK_DEFAULTS``);
    ``filing`` is its ``work_commands.Filing``.
    No adoption lock: the command checks an existing file for an actor who
    may edit and adopts it in the create's transaction, and the settle that
    removes bytes re-checks every Asset under the per-object lock (§7.4,
    §11.2).
    """
    from backend.domain.works import new_work, work_commands

    stored_key = ""
    if file_path:
        # Adopting a file is sharing the bytes of an Asset of this Library,
        # named by its content URL (#1427); nothing else names a file. A
        # versioned URL adopts only the bytes it names: an earlier version is
        # refused, never resolved to a replacement's bytes.
        reference = parse_content_url(file_path)
        stored_key = (work_commands.asset_object(*req.actor, *reference) if reference else None) or ""
        if not stored_key:
            raise ValueError("file_path is not a managed PDF")
    return work_commands.create(*req.actor, objects(req),
                                new_work.new_work_fields(stored_key=stored_key, **fields), filing=filing,
                                key=req.keyed)


def create(req: Request) -> Response:
    """``POST /api/works``: create, file, credit and optionally list a new Work."""
    from backend.api import folders as folders_api
    from backend.api import work_roles as work_roles_api
    from backend.domain.works import work_commands

    data = dict(req.data)
    raw_file_path = data.get("file_path", "")
    file_path = raw_file_path if isinstance(raw_file_path, str) else ""
    source_kind = text_field(data, "source_kind").lower()
    source_url = text_field(data, "source_url")

    # Before any mutation: an address that names no video never creates a broken video Work.
    video = video_sites.read_video(source_url)
    if source_kind == "video" and video is None:
        return json_response(req, 400, {"error": "Invalid video URL"})

    # A named destination that does not exist is refused before a row is
    # created, matching the durable CREATE_WORK
    # boundary. Filing only after the commit used to fail with the Work
    # already created, so a retry duplicated it.
    requested_folder = data.get("folder_id")
    requested_folder = str(requested_folder).strip() if requested_folder is not None else ""
    if requested_folder and not folders_api.exists(req, requested_folder):
        return json_response(req, 404, {
            "error": "The selected folder no longer exists.",
            "code": "FOLDER_NOT_FOUND",
        })
    # Same for the People the Work is born with: a Person this server has
    # not heard of yet (e.g. still queued on the device that created it)
    # would fail its foreign key only after the Work was committed. Only
    # roles creation would insert count: one it skips (no role type,
    # unknown type) must not block the Work.
    if work_roles_api.missing_initial_person_ids(req, data.get("roles")):
        return json_response(req, 409, {
            "error": "A person on this file has not finished saving yet.",
            "code": "PERSON_NOT_FOUND",
        })

    provider = text_field(data, "provider").lower()
    provider_id = text_field(data, "provider_id")
    thumb_url = text_field(data, "thumb_url")
    source_mime = text_field(data, "source_mime")
    urldate = text_field(data, "urldate")

    # Video ingest: URL + oEmbed metadata.
    #
    # Decided by the EFFECTIVE kind, using the same authoritative function
    # the create classifies with. A caller that omitted a redundant
    # `source_kind` still created a video -- the inference makes "no file,
    # has a URL" one -- and enriching only the explicitly labelled ones
    # meant two Works with identical canonical identity got different
    # titles, authors and thumbnails purely because one request said so
    # twice.
    if effective_source_kind(source_kind, source_url, file_path) == "video":
        details = video_details.video_details(source_url)
        if details is not None:
            thumb_url = thumb_url or details.picture_url
            # An empty title or author is filled from oEmbed.
            if not text_field(data, "title") and details.title:
                data["title"] = details.title
            if not text_field(data, "author_text") and details.author:
                data["author_text"] = details.author
        if not urldate:
            urldate = time.strftime("%Y-%m-%d")

    # A source identity that contradicts itself is the caller's mistake,
    # not a server fault: the create refuses it at the creation boundary,
    # and that refusal is a 400.
    work_fields = dict(
        title=data.get("title", "Untitled"),
        status=data.get("status", "Not Started"),
        abstract=data.get("abstract", ""),
        text_content=data.get("text_content", ""),
        published_date=data.get("published_date", ""),
        author_text=data.get("author_text", ""),
        year=data.get("year", ""),
        publisher=data.get("publisher", ""),
        location=data.get("location", ""),
        edition=data.get("edition", ""),
        journal=data.get("journal", ""),
        volume=data.get("volume", ""),
        issue=data.get("issue", ""),
        pages=data.get("pages", ""),
        isbn=data.get("isbn", ""),
        doi=data.get("doi", ""),
        doc_type=data.get("doc_type", "article"),
        source_kind=source_kind,
        source_url=source_url,
        source_mime=source_mime,
        thumb_url=thumb_url,
        provider=provider,
        provider_id=provider_id,
        urldate=urldate,
        thumb_page=data.get("thumb_page"),
        private_notes=data.get("private_notes", ""),
    )
    # No adoption lock or discard here: the create checks an adopted file
    # under the actor's edit right, and bytes a refused create stored are
    # the orphan sweep's (§11.2).
    try:
        w_id = _new_work(req, file_path, work_fields,
                         work_commands.Filing(requested_folder, data.get("roles", []),
                                              text_field(data, "playlist_id")))
    except work_commands.FolderGone as e:
        return json_response(req, 409, {"error": str(e)})
    except MissingPersonError:
        return json_response(req, 409, {
            "error": "A person on this file no longer exists.",
            "code": "PERSON_NOT_FOUND",
        })
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})

    return json_response(req, 200, {"id": w_id})


# -- writes -------------------------------------------------------------------------


def delete_work(req: Request, work_id: str) -> None:
    """Delete a Work, then its thumbnails (derived files under the root), best effort.

    The delete records its files' cleanup claims in its own transaction and
    the orphan sweep removes the bytes (§11.2); the text and Research indexes
    are the database's.
    """
    from backend.domain.works import work_commands

    work_commands.delete(*req.actor, work_id, thumbs_dir=_thumbs_dir(req))


def _thumbs_dir(req: Request) -> Optional[str]:
    storage = req.library.storage
    return storage.thumbs_dir if storage is not None else None


def delete(req: Request) -> Response:
    delete_work(req, req.params["work_id"])
    return json_response(req, 200, {"status": "deleted"})


def _stored_file_path(req: Request, work_id: str) -> str:
    """The Work's stored ``file_path``, its primary Asset's (``""`` when none or no such Work)."""
    return str((thumbnail_fields(req, work_id) or {}).get("file_path") or "")


def update(req: Request) -> Response:
    """``PATCH /api/works/:id``: a Folder move, the Research Note and the metadata fields."""
    from backend.api import folders as folders_api
    from backend.api import research_notes as research_notes_api
    from backend.domain.research.rules import ResearchError
    from backend.domain.works import work_commands

    w_id = req.params["work_id"]
    body = dict(req.data)
    # Only a file_path that would change the stored one is refused. Echoing
    # the same file_path on a title/status PATCH must not fail when the
    # bytes are already gone; the echo is dropped below so this request
    # cannot rewrite it after a concurrent retarget or cleanup.
    if "file_path" in body and str(body.get("file_path") or "") != _stored_file_path(req, w_id):
        # Adopting another file is not ported. Refuse before any part of the
        # PATCH (a folder move, notes) commits, so a 501 never hides an
        # applied change.
        return not_ported(req, "Changing a Work's file_path is not ported to PostgreSQL yet.")
    if "folder_id" in body:
        raw_folder = body.pop("folder_id")
        try:
            folders_api.move_work(req, w_id, raw_folder)
        except ValueError as e:
            return json_response(req, 400, {"error": str(e)})
    body.pop("file_path", None)
    if "text_content" in body:
        notes_text = body.pop("text_content")
        try:
            research_notes_api.save(req, w_id, notes_text)
        except ResearchError as e:
            return json_response(req, e.http_status, {"error": str(e), "code": e.code})
    if body:
        try:
            work_commands.update_metadata(*req.actor, w_id, body)
        except ValueError as e:
            # A refused value or length is the caller's mistake, not a
            # server fault: say so rather than 500.
            return json_response(req, 400, {"error": str(e)})
    return json_response(req, 200, {"status": "updated"})


def bulk(req: Request) -> Response:
    """``POST /api/works/bulk``: one action on many Works, all or nothing."""
    from backend.domain.works import work_commands
    from backend.domain.works.rules import BulkWorkError

    try:
        result = work_commands.bulk_update(*req.actor, req.data)
    except BulkWorkError as e:
        return json_response(req, int(e.http_status), {"error": str(e)})
    LOGGER.info(
        "bulk_work_update action=%s work_count=%s target_count=%s request_id=%s",
        safe_log_label(result.get("action")),
        int(result.get("requested") or 0),
        int(result.get("target_count") or 0),
        safe_log_id(req.request_id),
    )
    return json_response(req, 200, {
        "status": result.get("status"),
        "action": result.get("action"),
        "requested": result.get("requested"),
        "updated": result.get("updated"),
        "changes": result.get("changes"),
    })


def citations(req: Request) -> Response:
    """``POST /api/citations``: CSL-JSON items or combined BibTeX for selected Works.

    A read: it changes nothing. It is a POST because a selection of up to
    ``PRKS_BULK_WORK_MAX`` ids does not fit a query string.
    """
    from backend.domain.works import work_commands
    from backend.domain.works.rules import BulkWorkError

    try:
        result = work_commands.citations(*req.actor, req.data)
    except BulkWorkError as e:
        return json_response(req, int(e.http_status), {"error": str(e)})
    return json_response(req, 200, result)


def _import_refused(req: Request, refused: Any) -> Response:
    return json_response(req, refused.http_status, {"error": str(refused), "code": refused.code, **refused.detail})


def import_preview(req: Request) -> Response:
    """``POST /api/works/import-preview``: a BibTeX or RIS file's entries; changes nothing."""
    from backend.domain.works import bib_import

    try:
        return json_response(req, 200, bib_import.preview(*req.actor, req.data))
    except bib_import.ImportRefused as refused:
        return _import_refused(req, refused)


def import_works(req: Request) -> Response:
    """``POST /api/works/import``: the chosen entries as new Works, all or none."""
    from backend.domain.works import bib_import

    try:
        return json_response(req, 200, bib_import.commit(*req.actor, req.data, req.keyed))
    except bib_import.ImportRefused as refused:
        return _import_refused(req, refused)


def lookup(req: Request) -> Response:
    """``POST /api/works/lookup``: one DOI or ISBN, looked up at its public service; changes nothing.

    Admitted like an edit (``EDIT_LIBRARY`` and the epoch), so only someone
    who may change a Work makes PRKS send a request.
    """
    from backend.domain.works import lookup as metadata_lookup

    data = req.data
    kind = data.get("kind") if isinstance(data, dict) else None
    value = data.get("value") if isinstance(data, dict) else None
    if not isinstance(kind, str) or not isinstance(value, str):
        return json_response(req, 400, {"error": "Send kind and value.", "code": "invalid_request"})
    label = kind if kind in metadata_lookup.SERVICES else "other"  # the body is the person's text
    try:
        found = metadata_lookup.lookup(kind, value)
    except metadata_lookup.LookupRefused as refused:
        LOGGER.info("works_lookup kind=%s outcome=%s", label, refused.code)
        return json_response(req, refused.http_status, {"error": str(refused), "code": refused.code})
    LOGGER.info("works_lookup kind=%s outcome=found", label)
    return json_response(req, 200, found)


def _preview(url: str) -> Optional[str]:
    """A small copy of a picture as a ``data:`` URL: the page itself loads nothing from the site."""
    from backend.media.person_image import fetch_and_prepare

    picture = fetch_and_prepare(url, _PREVIEW_EDGE) if url else None
    return None if picture is None else \
        f"data:image/{picture.subtype};base64,{base64.b64encode(picture.body).decode('ascii')}"


def describe_archive_item(req: Request) -> Response:
    """``POST /api/works/archive-item``: what the Internet Archive says about one item; changes nothing."""
    sent, refusal = typed_body(req, ArchiveItemRequest)
    if refusal is not None:
        return refusal
    identifier = internet_archive.identifier_of(sent["url"])
    if identifier is None:
        return json_response(req, 400, {"error": "Invalid Internet Archive URL", "code": "ARCHIVE_URL_INVALID"})
    try:
        found = internet_archive.item(identifier)
    except internet_archive.Unavailable:
        LOGGER.info("works_archive_item outcome=unavailable")
        return json_response(req, 502, {"error": "The Internet Archive did not answer.", "code": "ARCHIVE_UNAVAILABLE"})
    LOGGER.info("works_archive_item outcome=%s", "found" if found else "none")
    if found is None:
        return json_response(req, 404, {"error": "The Internet Archive has no such public item.",
                                        "code": "ARCHIVE_ITEM_NOT_FOUND"})
    page = video_sites.SITES["archive"].page(identifier)
    picture_url = internet_archive.picture_url(identifier)
    return json_response(req, 200, {
        "identifier": identifier, "url": page, "medium": found.medium, "fields": found.fields,
        "rights": found.rights, "lend_only": found.lend_only, "pages": found.pages,
        "pdfs": [{"name": one.name, "title": one.title, "size": one.size} for one in found.pdfs],
        "recordings": [{"url": f"{page}/{quote(one.name, safe='/')}", "name": one.name, "title": one.title,
                        "seconds": one.seconds} for one in found.recordings],
        "picture_url": picture_url, "picture": _preview(picture_url),
    })


def describe_video(req: Request) -> Response:
    """``POST /api/works/video-details``: what the site says about one video; changes nothing.

    Admitted like an edit, as :func:`lookup` is. The picture comes with the
    answer, because no Work names it yet and the page loads none from the site.
    """
    sent, refusal = typed_body(req, VideoDetailsRequest)
    if refusal is not None:
        return refusal
    video = video_sites.read_video(sent["url"])
    if video is None:
        from backend.domain.works import player_sites

        try:
            details = player_sites.details(*req.actor, sent["url"])
        except player_sites.SiteRefused:
            return json_response(req, 400, {"error": "Invalid video URL", "code": "VIDEO_URL_INVALID"})
    else:
        details = video_details.video_details(sent["url"])
    LOGGER.info("works_video_details provider=%s outcome=%s", video[0] if video else "added",
                "found" if details else "unavailable")
    if details is None:
        return json_response(req, 502, {"error": "The site says nothing about this video.",
                                        "code": "VIDEO_DETAILS_UNAVAILABLE"})
    return json_response(req, 200, {
        "title": details.title, "author": details.author, "seconds": details.seconds,
        "picture_url": details.picture_url, "picture": _preview(details.picture_url),
    })


def alike(req: Request) -> Response:
    """``POST /api/works/alike``: the Works that look like the one being added; changes nothing."""
    from backend.domain.works import alike as alike_works

    sent, refusal = typed_body(req, AlikeRequest)
    if refusal is not None:
        return refusal
    item_id = sent.pop("processing_item_id", None)
    video_url = sent.pop("video_url", "")
    # The form refuses longer values itself; here they only bound the comparison.
    probe = alike_works.Probe(**{name: value[:_ALIKE_CHARS] for name, value in sent.items()}, item_id=item_id,
                              video_url=video_url)
    return json_response(req, 200, {"works": alike_works.read(*req.actor, probe)})


def copy_places(req: Request) -> Response:
    """``GET /api/works/copy-places``: where the paper copies are, the last used first."""
    from backend.domain.search import search_commands

    return json_response(req, 200, {"places": search_commands.copy_places(*req.actor)})


def facts(req: Request) -> Response:
    """``POST /api/works/facts``: what tells the given Works apart; changes nothing."""
    from backend.domain.works import facts as work_facts

    sent, refusal = typed_body(req, WorkFactsRequest)
    if refusal is not None:
        return refusal
    return json_response(req, 200, {"works": work_facts.read(*req.actor, sent["work_ids"])})


def opened(req: Request) -> Response:
    """``POST /api/works/:id/opened``: an open now, with server time as its event time.

    ``GET /api/works/:id`` is a pure read. PRKS's own UI takes the durable
    ``MARK_WORK_OPENED`` path instead, so that an open made from cache while
    the server is unreachable is recorded identically; this endpoint remains
    for other canonical callers and shares the same max-register.
    """
    from backend.domain.works import work_commands

    try:
        marked = work_commands.mark_opened(*req.actor, req.params["work_id"])
    except ValueError as e:
        return json_response(req, 400, {"error": str(e)})
    if not marked:
        return error_response(404, "Work not found")
    return json_response(req, 200, {"status": "opened"})


_MERGE_MESSAGES = {
    "MERGE_SAME_WORK": "A Work cannot be merged into itself.",
    "ENTITY_NOT_FOUND": "No Work with that id in this Library.",
    "WORK_MERGED": "That Work was merged into another one.",
    "MERGE_BLOCKED": "These Works cannot be merged yet: a person is credited differently on each.",
    "MERGE_PLAN_CHANGED": "The Works changed since the preview. Review the merge again.",
    "MERGE_CHOICE_REQUIRED": "Choose what to keep for every difference.",
    "MERGE_NOTE_TOO_LONG": "The joined notes are too long. Keep one of them.",
    "MERGE_SUMMARY_TOO_LONG": "The two summaries are too long together. Shorten one of them first.",
    "MERGE_LINK_NOTE_TOO_LONG": "A Research Project link would get a note that is too long. Shorten one of the two notes first.",
}


def _merge_refused(req: Request, refused: Any) -> Response:
    result = dict(refused.result)
    return json_response(req, refused.status, {"error": _MERGE_MESSAGES[result["code"]], **result})


def _merge_target(req: Request) -> str:
    """The target Work id, or ``""`` when it is not one (a client error, not a lookup)."""
    from backend.domain import entity_ids

    target = req.data.get("target_work_id")
    target = target.strip() if isinstance(target, str) else ""
    return target if entity_ids.is_generated(target, "W") else ""


def merge_preview(req: Request) -> Response:
    """``POST /api/works/:id/merge-preview``: what merging this Work into the target changes."""
    from backend.domain.works import merge, work_commands

    target = _merge_target(req)
    if not target:
        return json_response(req, 400, {"error": "target_work_id must be a Work id", "code": "invalid_request"})
    try:
        preview = work_commands.merge_preview(*req.actor, req.params["work_id"], target)
    except merge.MergeRefused as refused:
        return _merge_refused(req, refused)
    return json_response(req, 200, preview)


def merge_into(req: Request) -> Response:
    """``POST /api/works/:id/merge``: merge this Work into the target on the confirmed plan."""
    from backend.domain.works import merge, work_commands

    target = _merge_target(req)
    plan_token = req.data.get("plan_token")
    try:
        choices = merge.check_choices(req.data.get("choices", {}))
    except ValueError:
        choices = None
    if not target or not isinstance(plan_token, str) or choices is None:
        return json_response(req, 400, {"error": "target_work_id, plan_token and known choices are required",
                                         "code": "invalid_request"})
    source = req.params["work_id"]
    try:
        merged = work_commands.merge_works(*req.actor, source, target, plan_token, choices, req.keyed,
                                           thumbs_dir=_thumbs_dir(req))
    except merge.MergeRefused as refused:
        return _merge_refused(req, refused)
    return json_response(req, 200, merged)


def linearize_existing(req: Request) -> Response:
    # Managed PDFs on PostgreSQL are immutable stored objects; rewriting
    # them in place is not ported.
    return not_ported(req, "Linearizing existing PDFs is not ported to PostgreSQL yet.")


_TAG = "works"
_MISSING = error("No Work with that id in this Library.")
_MISSING_TEXT = plain("No Work with that id in this Library.")
_NOT_PORTED = error("Not ported to PostgreSQL yet (not_ported).", NotPortedEnvelope)


def _revalidated(op_id: str, summary: str, schema: Any, description: str,
                 more: Optional[dict[int, Reply]] = None, params: tuple[Param, ...] = ()) -> Operation:
    return revalidated_read(op_id, summary, _TAG, schema, description, more, params)


_PROJECTION = Param("projection", schema={"type": "string", "enum": ["browse"]},
                    description="``browse``: the compact card rows, by title. Left out: every summary, newest first.")
_IDS = Param("ids", description="With ``browse``: up to 30 Work ids, separated by commas. Only those that exist, "
                                "in the order named.")

ROUTES = (
    route("GET", COLLECTION, catalog, contract=_revalidated(
        "listWorks", "Every Work, as summaries or browse rows", WorkCatalog,
        "Summaries newest first, or with ``projection=browse`` browse rows by title.",
        {400: error("Too many ids.")}, params=(_PROJECTION, _IDS))),
    route("POST", COLLECTION, create, outcome=Outcome.KEYED, contract=Operation(
        "createWork", "Create a Work from a managed PDF, a video URL or no file", _TAG,
        {200: ok(WorkCreated, "Created, filed and credited."),
         400: error("An invalid video URL, file_path or field value."),
         404: error("The named Folder does not exist (FOLDER_NOT_FOUND)."),
         409: error("A credited Person is missing or not saved yet (PERSON_NOT_FOUND), or the file "
                    "cannot be filed.")},
        request=body(WorkCreateRequest, "Left out: an Untitled Work with no file.", required=False))),
    route("POST", COLLECTION + "/bulk", bulk, outcome=Outcome.UNPROTECTED, contract=Operation(
        "bulkUpdateWorks", "One action on many Works, all or nothing", _TAG,
        {200: ok(BulkWorkResult, "Applied."),
         400: error("Unknown action, a bad status or Folder, or an empty, malformed or too large selection."),
         404: error("A selected Work, the Folder or a Tag does not exist; nothing changed.")},
        request=body(BulkWorkRequest))),
    route("POST", COLLECTION + "/import-preview", import_preview, outcome=Outcome.NO_EFFECT, contract=Operation(
        "previewWorkImport", "Read a BibTeX or RIS file's entries for import", _TAG,
        {200: ok(ImportPreview, "Each entry with its duplicate, if any, and each entry that failed."),
         400: error("Not an object, an unknown format, or no text."),
         413: error("The file is too large or holds too many entries.")},
        request=body(ImportPreviewRequest),
        description="Changes nothing. Needs the right to edit, as an import does.")),
    route("POST", COLLECTION + "/import", import_works, outcome=Outcome.KEYED, contract=Operation(
        "importWorks", "Create the chosen entries of a BibTeX or RIS file as Works", _TAG,
        {200: ok(ImportResult, "Created and filed in one Folder."),
         400: error("Not an object, an unknown format, no entry chosen, a chosen entry that failed "
                    "to parse or is not in the file, or a Folder that is gone or whose title is taken "
                    "(IMPORT_FOLDER). Nothing was created."),
         409: error("A chosen entry matches a Work of this Library or another chosen entry "
                    "(IMPORT_DUPLICATE). Nothing was created.", ImportConflictRefusal),
         413: error("The file is too large or holds too many entries.")},
        request=body(ImportRequest),
        description="The file is read again; the chosen entries are created in one transaction.")),
    route("POST", COLLECTION + "/lookup", lookup, outcome=Outcome.NO_EFFECT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "lookupWorkMetadata", "Look up a DOI at Crossref or an ISBN at Open Library", _TAG,
        {200: ok(LookupResult, "The record as Work fields, for the person to review. Nothing was saved."),
         400: error("Not a DOI or not one ISBN (LOOKUP_INVALID), or no kind and value."),
         404: error("The service has no usable record (LOOKUP_NOT_FOUND)."),
         502: error("The service could not be reached or answered badly (LOOKUP_UNAVAILABLE).")},
        request=body(LookupRequest),
        description="Sends exactly one request from the server to the service. Needs the right to edit.")),
    route("POST", COLLECTION + "/archive-item", describe_archive_item, outcome=Outcome.NO_EFFECT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "describeArchiveItem", "What the Internet Archive says about one item", _TAG,
        {200: ok(ArchiveItemResult, "The record, the rights, the PDFs and the recordings. Nothing was saved."),
         400: error("No address of an item of archive.org (ARCHIVE_URL_INVALID)."),
         404: error("The archive has no such public item (ARCHIVE_ITEM_NOT_FOUND)."),
         502: error("The archive did not answer (ARCHIVE_UNAVAILABLE).")},
        request=body(ArchiveItemRequest),
        description="Sends one request from the server to the archive, and one for the picture. Needs the right to "
                    "edit.")),
    route("POST", COLLECTION + "/video-details", describe_video, outcome=Outcome.NO_EFFECT, fetches=True, cost=Cost.LOOKUP, contract=Operation(
        "describeVideo", "What a video site says about one video", _TAG,
        {200: ok(VideoDetailsResult, "The title, channel, length and picture. Nothing was saved."),
         400: error("No address of a video on a site PRKS knows (VIDEO_URL_INVALID)."),
         502: error("The site did not answer, or has no public video there (VIDEO_DETAILS_UNAVAILABLE).")},
        request=body(VideoDetailsRequest),
        description="Sends one request from the server to the site, and one for the picture. Needs the right to "
                    "edit.")),
    route("GET", COLLECTION + "/copy-places", copy_places, contract=Operation(
        "listCopyPlaces", "The places of the Library's paper copies", "works",
        {200: ok(CopyPlaces, "At most 200, the last used first.")})),
    route("POST", COLLECTION + "/alike", alike, outcome=Outcome.NO_EFFECT, cost=Cost.SEARCH, contract=Operation(
        "findAlikeWorks", "Works that look like the one being added", _TAG,
        {200: ok(AlikeResult, "The matches, for the person to judge. Nothing was saved."),
         400: error("A field of another type.")},
        request=body(AlikeRequest), description="Needs the right to edit.")),
    route("POST", COLLECTION + "/facts", facts, outcome=Outcome.NO_EFFECT, contract=Operation(
        "readWorkFacts", "What tells Works with the same title apart", _TAG,
        {200: ok(WorkFactsList, "The facts of each Work found."),
         400: error("No ids, or more than 50.")},
        request=body(WorkFactsRequest), description="Needs the right to edit, as the merge that shows them does.")),
    route("POST", COLLECTION + "/linearize-existing-pdfs", linearize_existing, outcome=Outcome.UNPROTECTED, contract=Operation(
        "linearizeExistingPdfs", "Rewrite the managed PDFs for fast web view (not ported)", _TAG,
        {501: _NOT_PORTED}, request=body({"type": "object"}, "A JSON object, ignored; may be left out.", required=False))),
    route("GET", COLLECTION + "/{work_id}", detail, contract=Operation(
        "getWork", "A Work with its notes, credits, Tags, annotations and Research refs", _TAG,
        {200: ok(WorkDetail, "The Work; for an id merged away, the Work it was merged into, with merged_from."),
         404: _MISSING_TEXT})),
    route("PATCH", COLLECTION + "/{work_id}", update, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "updateWork", "Change a Work's metadata, notes or Folder", _TAG,
        {200: ok(WorkStatus, "Updated."),
         400: error("A refused value, length, Folder or note. The Folder move, the note and the metadata "
                    "commit in that order, so a later refusal leaves the earlier steps applied: read the "
                    "Work again. A changed file_path is refused (501) before any step."),
         404: error("No Work with that id (not_found)."),
         409: error("The Research Note was refused."),
         501: _NOT_PORTED},
        request=body(WorkPatch, "Left out: nothing changes.", required=False))),
    route("DELETE", COLLECTION + "/{work_id}", delete, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteWork", "Delete a Work", _TAG,
        {200: ok(WorkStatus, "Deleted, or there was no such Work.")})),
    route("POST", COLLECTION + "/{work_id}/merge-preview", merge_preview, outcome=Outcome.NO_EFFECT, contract=Operation(
        "previewWorkMerge", "What merging this Work into another changes", _TAG,
        {200: ok(WorkMergePreview, "The plan to confirm. Nothing changed."),
         400: error("Merging a Work into itself (MERGE_SAME_WORK), or no target_work_id.", WorkMergeRefusal),
         404: error("Either Work is not in this Library (ENTITY_NOT_FOUND).", WorkMergeRefusal),
         409: error("Either Work was merged away (WORK_MERGED, with target_work_id).", WorkMergeRefusal)},
        request=body(WorkMergePreviewRequest))),
    route("POST", COLLECTION + "/{work_id}/merge", merge_into, outcome=Outcome.KEYED, contract=Operation(
        "mergeWork", "Merge this Work into another", _TAG,
        {200: ok(WorkMerged, "Merged: the target owns everything this Work owned, and this id reads as the target."),
         400: error("Self-merge, a missing decision (MERGE_CHOICE_REQUIRED), notes too long to join "
                    "(MERGE_NOTE_TOO_LONG), summaries too long to join (MERGE_SUMMARY_TOO_LONG), Research Project link notes too long to join "
                    "(MERGE_LINK_NOTE_TOO_LONG) or a malformed body.", WorkMergeRefusal),
         404: error("Either Work is not in this Library (ENTITY_NOT_FOUND).", WorkMergeRefusal),
         409: error("Merged away already (WORK_MERGED), changed since the preview (MERGE_PLAN_CHANGED, "
                    "with the new plan_token), or not possible yet (MERGE_BLOCKED).", WorkMergeRefusal)},
        request=body(WorkMergeRequest),
        description="One SERIALIZABLE transaction; nothing changes on a refusal. Pending operations "
                    "that name this Work are refused WORK_MERGED.")),
    route("GET", COLLECTION + "/{work_id}/metadata-state", metadata_state, contract=_revalidated(
        "getWorkMetadataState", "A Work's small synchronized fields", WorkMetadataState,
        "Each synchronized field's value and revision, except the byte-limited ones: the "
        "Work detail carries those.", {404: _MISSING})),
    route("GET", COLLECTION + "/{work_id}/source-state", source_state, contract=_revalidated(
        "getWorkSourceState", "A Work's stored source and its revision", WorkSourceState,
        "The stored source and its revision, from one read.",
        {404: _MISSING,
         409: error("The video source cannot be read: its link is not a supported video URL "
                    "(INVALID_SOURCE_STATE).")})),
    route("GET", COLLECTION + "/{work_id}/notes-state", notes_state, contract=_revalidated(
        "getWorkNotesState", "A Work's note revisions", WorkNotesState, "The two revisions.",
        {404: _MISSING})),
    route("GET", COLLECTION + "/{work_id}/note-mentions", note_mentions, contract=_revalidated(
        "getWorkNoteMentions", "The Research Notes that link to a Work", NoteMentions,
        "The notes with each link. Empty when no note links to the Work, also when there is no such Work.")),
    route("POST", COLLECTION + "/{work_id}/opened", opened, outcome=Outcome.UNPROTECTED, contract=Operation(
        "markWorkOpened", "Record an open of a Work now", _TAG,
        {200: ok(WorkStatus, "Recorded."), 400: error("The id cannot name a Work."), 404: _MISSING_TEXT},
        request=body({"type": "object"}, "A JSON object, ignored; may be left out.", required=False))),
    route("GET", "/api/recent", recent, contract=_revalidated(
        "listRecentWorks", "The most recently opened Works", list[RecentWork], "Newest open first.")),
    route("GET", "/api/recently-added", recently_added, contract=_revalidated(
        "listRecentlyAddedWorks", "The most recently created Works", list[RecentlyAddedWork],
        "Newest first.")),
    route("GET", "/api/bibtex/{work_id}", bibtex, contract=Operation(
        "getWorkBibtex", "A Work's BibTeX entry", "citations",
        {200: ok({"type": "string"}, "The entry; empty for a Work not in this Library.",
                 media_type="text/plain")})),
    route("POST", "/api/citations", citations, outcome=Outcome.NO_EFFECT, contract=Operation(
        "exportCitations", "Read the selected Works' citations as CSL-JSON or BibTeX", "citations",
        {200: ok(CitationsResult, "The found Works' citations, in request order."),
         400: error("Domain refusal: not an object, unknown format, or an empty, malformed or too "
                    "large selection.")},
        request=body(CitationsRequest),
        description="Changes nothing. Each Work is cited from its citation Manifestation. Ids this "
                    "Library has no Work for are listed in `missing` and left out.")),
)
