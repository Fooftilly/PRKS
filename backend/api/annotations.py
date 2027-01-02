"""PDF annotations and Work PDF bytes HTTP controller (PG-C3 #642).

``GET /api/annotations/:id`` (the Works and pages of one annotation id), ``GET
/api/works/:id/annotations-state`` and ``/annotations-snapshot`` (with
ETags), ``GET /api/works/:id/pdf-materialization``, ``GET
/api/works/:id/annotations`` (the list as a JSON string), ``POST
/api/works/:id/annotations/adopt``
(byte-only user markup), ``POST /api/works/:id/pdf`` (the PDF as the body: replace the PDF, or with
``materialized_annotation_set_revision`` in the query store the viewer's
rendered annotations) and ``POST /api/works/:id/annotations`` (the legacy full-list
replace at ``canonical_annotation_set_revision``). Paths, codes and bodies are
those the HTTP adapter answered before PG-C3.

The calls go to ``backend/domain/annotations/annotation_commands`` for the
admitted request's context on the served Library's database, so authorization
stays in ``library_query`` and ``library_command``. A save is confirmed by
its own ``200``, which is sent only after its transaction committed; nothing
about a save is kept in this process (#1331).

The commands are imported when a route runs: the served app loads no
PostgreSQL module at import time (``tests/test_e2e_policy.py``).
"""

from __future__ import annotations

import re
from typing import Any, Optional
from urllib.parse import parse_qs, unquote

from backend.api.common import objects, revalidated
from backend.api_contract.annotations import (
    Adopted,
    AdoptRequest,
    AnnotationList,
    AnnotationLocations,
    AnnotationsReplaced,
    AnnotationsReplaceRequest,
    AnnotationsSnapshot,
    AnnotationsState,
    Materialization,
    MaterializationStale,
    PdfRepaired,
    PdfRepairRequest,
    PdfWritten,
)
from backend.api_contract.operation import BINARY, PDF, Operation, Param, body, error, ok
from backend.api_contract.operation import revalidated as revalidated_read
from backend.domain.annotations.store import Document
from backend.domain.objects.content_url import parse_content_url
from backend.pdf.pdf_annotations import WorkAnnotationError
from backend.pdf.work_pdf_replace import stale_materialization_body
from backend.web.http import Request, Response, json_response
from backend.web.routing import Body, Cost, Outcome, route
from backend.web.upload_body import (
    MAX_PDF_BYTES, PdfHeadRefused, TimedBody, UploadTimedOut, body_refused, pdf_content_length,
)



_SAFE_FLOAT = 2 ** 53
_ASSET_ID = re.compile("AS-[0-9A-Za-z-]{1,64}")
_SHA256 = re.compile("[0-9a-f]{64}")


def _whole(value: Any) -> Optional[int]:
    """A revision as JSON Schema reads an integer: ``1.0`` is 1; bool, a fraction and an unsafe float are not."""
    if type(value) is int:
        return value
    if type(value) is float and value.is_integer() and abs(value) <= _SAFE_FLOAT:
        return int(value)
    return None

def annotation_locations(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    found, named = annotation_commands.locations(
        *req.actor, unquote(req.params["annotation_id"]), asked := req.query_value("work_id") or None)
    # After a merge the caller can hold an unsent annotation of the kept Work.
    if not found and named in (None, asked):
        return json_response(req, 404, {"error": "Annotation not found"})
    return json_response(req, 200, {"locations": found, "named_work_id": named})


def annotations_state(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    # The revision state alone; a subset of the snapshot.
    return revalidated(req, "work-annotations-state",
                       annotation_commands.state(*req.actor, req.params["work_id"]))


def annotations_snapshot(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    # One snapshot: items + revisions + materialization revisions.
    return revalidated(req, "work-annotations-snapshot",
                       annotation_commands.snapshot(*req.actor, req.params["work_id"], req.query_value("asset_id") or None))


def pdf_materialization(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    data = annotation_commands.materialization(*req.actor, req.params["work_id"])
    if data is None:
        return json_response(req, 404, {"error": "Work not found"})
    return json_response(req, 200, data)


def annotation_list(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    w_id = req.params["work_id"]
    return json_response(req, 200, {"work_id": w_id,
                                    "annotations_json": annotation_commands.annotations_json(*req.actor, w_id)})


def adopt(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    viewer_annotations = req.data.get("viewer_annotations")
    if not isinstance(viewer_annotations, list):
        return json_response(req, 400, {"error": "viewer_annotations must be a JSON list",
                                        "code": "malformed_annotation_payload"})
    document = _document(req.data.get("asset_id"), req.data.get("source_sha256"))
    if document is None:
        return json_response(req, 400, {"error": "asset_id and source_sha256 must name the document the annotations were read from",
                                        "code": "malformed_annotation_payload"})
    try:
        result = annotation_commands.adopt(*req.actor, req.params["work_id"], viewer_annotations, document)
    except WorkAnnotationError as e:
        return json_response(req, e.http_status, {"error": str(e), "code": e.code})
    return json_response(req, 200, result)


_PDF_BODY_REFUSALS = {
    "not_a_pdf": (415, "PDF_NOT_A_PDF", "The body does not start with %PDF-."),
    "too_large": (413, "PDF_UPLOAD_TOO_LARGE", "The PDF is larger than the upload limit."),
    "incomplete": (400, "PDF_UPLOAD_INCOMPLETE", "The PDF ended before Content-Length bytes."),
}
_PDF_HEAD_REFUSALS = {
    "length_required": (411, "PDF_LENGTH_REQUIRED", "Send the PDF with Content-Length."),
    "invalid_length": (400, "invalid_request", "Invalid Content-Length."),
    "not_pdf_media": (415, "unsupported_media_type", "Send the PDF as application/pdf."),
}


def _claimed_revision(query: dict[str, list[str]]) -> tuple[Optional[int], bool]:
    """The ``materialized_annotation_set_revision`` query value, and whether it is well formed."""
    raw = query.get("materialized_annotation_set_revision")
    if raw is None:
        return None, True
    if len(raw) != 1 or not raw[0].isascii() or not raw[0].isdigit() or len(raw[0]) > 15:
        return None, False
    return int(raw[0]), True


def _document(asset_id: object, source_sha256: object) -> Optional[Document]:
    """The document a viewer shows; None unless both name it."""
    if not isinstance(asset_id, str) or not _ASSET_ID.fullmatch(asset_id):
        return None
    if not isinstance(source_sha256, str) or not _SHA256.fullmatch(source_sha256):
        return None
    return Document(asset_id, source_sha256)


def _rendered_document(query: dict[str, list[str]]) -> Optional[Document]:
    asset_ids, sources = query.get("asset_id", []), query.get("source_sha256", [])
    return _document(asset_ids[0], sources[0]) if len(asset_ids) == len(sources) == 1 else None


def _names_version(url: object) -> bool:
    """Whether ``url`` is the content URL of an Asset at one version."""
    parsed = parse_content_url(url)
    return parsed is not None and parsed[1] is not None


def post_pdf(req: Request) -> Response:
    """``POST /api/works/{id}/pdf``: replace the PDF, or store the viewer's rendered annotations.

    The body is the PDF, streamed to storage. With the
    ``materialized_annotation_set_revision`` query parameter the bytes are
    the viewer's rendered annotations and mark the Work materialized: the
    ``asset_id`` and ``source_sha256`` then name the document it rendered.
    Without it they replace the Work's PDF, only the one ``replaces`` names
    when that parameter is there. With ``first=true`` they become
    the PDF of a Work that has no file, and never replace one.
    """
    from backend.domain.annotations import annotation_commands
    from backend.domain.objects.ingest import PdfBodyRefused, pdf_body_writer
    from backend.domain.page_labels.rules import PageLabelsRefused
    from backend.domain.works.commands import WORK_HAS_FILE
    from backend.pdf.pdf_materialization import DOCUMENT_REPLACED_CODE, STALE_CODE

    query = parse_qs(req.query_string, keep_blank_values=True)
    claimed_set_rev, well_formed = _claimed_revision(query)
    if not well_formed:
        return json_response(req, 400, {"error": "Invalid materialization revision"})
    document = _rendered_document(query)
    if (document is None) != (claimed_set_rev is None) or (document is None and query.keys() & {"asset_id", "source_sha256"}):
        return json_response(req, 400, {"error": "asset_id, source_sha256 and the materialization revision go together"})
    keep = query.get("keep_page_labels", ["false"])
    if keep not in (["true"], ["false"]):
        return json_response(req, 400, {"error": "keep_page_labels is true or false"})
    first = query.get("first", ["false"])
    if first not in (["true"], ["false"]) or (first == ["true"] and (document is not None or "keep_page_labels" in query)):
        return json_response(req, 400, {"error": "first is true or false, and stands alone"})
    replaces = query.get("replaces", [])
    if replaces and (len(replaces) > 1 or not _names_version(replaces[0]) or document is not None or first == ["true"]):
        return json_response(req, 400, {"error": "replaces names one version of a PDF, on a replacement only"})
    try:
        content_length = pdf_content_length(req)
    except PdfHeadRefused as refused:
        status, code, message = _PDF_HEAD_REFUSALS[refused.reason]
        return json_response(req, status, {"error": message, "code": code})
    database, ctx = req.actor
    work_id = req.params["work_id"]
    previous_timeout = req.body.gettimeout()
    try:
        write = pdf_body_writer(TimedBody(req.body, content_length), content_length, MAX_PDF_BYTES)
        if first == ["true"]:
            result = annotation_commands.add_pdf(database, ctx, objects(req), work_id, write)
        elif claimed_set_rev is None or document is None:
            result = annotation_commands.replace_pdf(database, ctx, objects(req), work_id, write,
                                                     shown=replaces[0] if replaces else None,
                                                     keep_page_labels=keep == ["true"])
        else:
            result = annotation_commands.materialize_pdf(database, ctx, objects(req), work_id, write,
                                                         claimed_set_rev, document)
    except UploadTimedOut:
        return json_response(req, 408, {"error": "The PDF upload stalled or was too slow; send it again.",
                                        "code": "PDF_UPLOAD_TIMEOUT"})
    except PdfBodyRefused as refused:
        if refused.reason == "too_large":
            body_refused(req, "request_too_large")
        status, code, message = _PDF_BODY_REFUSALS[refused.reason]
        return json_response(req, status, {"error": message, "code": code})
    except LookupError:
        # The commands refuse a missing Work and a Work without managed PDF
        # bytes alike; answer each with its own 404.
        if annotation_commands.materialization(database, ctx, work_id) is None:
            return json_response(req, 404, {"error": "Work not found"})
        return json_response(req, 404, {"error": "Work has no managed PDF"})
    except PageLabelsRefused as e:
        return json_response(req, 400, {"error": str(e), "code": e.code})
    except ValueError as e:
        if str(e) == WORK_HAS_FILE:
            return json_response(req, 409, {"error": "The Work has a file already.", "code": WORK_HAS_FILE})
        if str(e) in (STALE_CODE, DOCUMENT_REPLACED_CODE):
            return json_response(req, 409, stale_materialization_body(
                annotation_commands.materialization(database, ctx, work_id), str(e)))
        return json_response(req, 400, {"error": "Invalid materialization revision"})
    finally:
        req.body.settimeout(previous_timeout)
    return json_response(req, 200, {**result, "status": "success"})


def repair_pdf(req: Request) -> Response:
    """``POST /api/works/{id}/pdf/repair``: show a repaired copy, and keep the uploaded file as its source."""
    from backend.domain.annotations import annotation_commands
    from backend.pdf.pdf_materialization import DOCUMENT_REPLACED_CODE
    from backend.pdf.pdf_repair import NotRepairable

    shown = req.data.get("file_path")
    if not isinstance(shown, str) or not _names_version(shown):
        return json_response(req, 400, {"error": "file_path must name one version of a PDF",
                                        "code": "invalid_request"})
    try:
        result = annotation_commands.repair_pdf(*req.actor, objects(req), req.params["work_id"], shown)
    except LookupError:
        return json_response(req, 404, {"error": "Work has no managed PDF"})
    except NotRepairable:
        return json_response(req, 422, {"error": "No page of this PDF can be read.", "code": "PDF_NOT_REPAIRABLE"})
    except ValueError as e:
        if str(e) != DOCUMENT_REPLACED_CODE:
            raise
        return json_response(req, 409, {"error": "The Work's document was replaced.", "code": str(e)})
    return json_response(req, 200, result)


def replace_all(req: Request) -> Response:
    from backend.domain.annotations import annotation_commands

    # Compat full-list replace. Product writes use durable
    # CREATE/SET/DELETE_PDF_ANNOTATION; this remains for online-legacy
    # when the durable store is unavailable (Slice G retirement).
    data = req.data
    if "annotations_json" not in data:
        return json_response(req, 400, {"error": "annotations_json is required",
                                        "code": "malformed_annotation_payload"})
    annotations_json = data.get("annotations_json")
    # Legacy saves are annotations-first: this endpoint only replaces
    # metadata and returns the exact replace generation. Never mark PDF
    # materialization here. Marking belongs to POST /pdf with
    # materialized_annotation_set_revision (the same claim path as durable).
    # The client must send its acknowledged tip so a stale viewer cannot
    # overwrite newer annotations or delete siblings omitted locally.
    base = _whole(data.get("canonical_annotation_set_revision"))
    # Null would skip the stale check.
    if base is None:
        return json_response(req, 400, {"error": "canonical_annotation_set_revision must be an integer",
                                        "code": "malformed_annotation_payload"})
    asset_id = data.get("asset_id")
    if not isinstance(asset_id, str) or not _ASSET_ID.fullmatch(asset_id):
        return json_response(req, 400, {"error": "asset_id must name the PDF the list belongs to",
                                        "code": "malformed_annotation_payload"})
    try:
        replace_gen = annotation_commands.save(*req.actor, req.params["work_id"], annotations_json,
                                               base_set_revision=base, asset_id=asset_id)
    except WorkAnnotationError as e:
        return json_response(req, e.http_status, {"error": str(e), "code": e.code})
    return json_response(req, 200, {
        "status": "saved",
        "path": "legacy-full-list",
        "canonical_annotation_set_revision": replace_gen,
    })


_TAG = "annotations"
_WORK = "/api/works/{work_id}"
_NO_WORK = error("No Work with that id.")
_REFUSED = error("A malformed list or annotation (malformed_annotation_payload).")


ROUTES = (
    route("GET", "/api/annotations/{annotation_id}", annotation_locations, contract=Operation(
        "getAnnotationLocations", "The Works and pages of an annotation id", _TAG,
        {200: ok(AnnotationLocations, "Where the annotation is."),
         404: error("No Work shows an annotation with that id.")},
        params=(Param("work_id", description="The Work that the link names. It comes first; an id that was merged "
                                              "away means the Work that was kept."),),
        description="A ``[[pdf:...]]`` link in Research Notes can name only the annotation. Two files can hold the "
                    "same id, such as two copies of one PDF. The annotation stored first comes first, and at most "
                    "20 are listed.")),
    route("GET", _WORK + "/annotations-state", annotations_state, contract=revalidated_read(
        "getAnnotationsState", "A Work's annotation revisions", _TAG, AnnotationsState,
        "Each annotation's revision and the kept tombstones.", {404: _NO_WORK})),
    route("GET", _WORK + "/annotations-snapshot", annotations_snapshot, contract=revalidated_read(
        "getAnnotationsSnapshot", "A Work's annotations with their revisions, in one snapshot", _TAG,
        AnnotationsSnapshot, "The annotations, their revisions and the set revisions.", {404: error("No Work with that id, or it has no such PDF.")},
        params=(Param("asset_id", description="A further PDF of the Work. Left out: its main PDF."),))),
    route("GET", _WORK + "/pdf-materialization", pdf_materialization, contract=Operation(
        "getPdfMaterialization", "Whether a Work's PDF bytes hold its current annotations", _TAG,
        {200: ok(Materialization, "The set revisions."), 404: _NO_WORK})),
    route("GET", _WORK + "/annotations", annotation_list, contract=Operation(
        "listAnnotations", "A Work's annotations as one JSON text", _TAG,
        {200: ok(AnnotationList, "The list (``[]`` for a missing Work).")})),
    route("POST", _WORK + "/annotations", replace_all, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "replaceAnnotations", "Replace a Work's whole annotation list at a set revision", _TAG,
        {200: ok(AnnotationsReplaced, "Saved; the new set revision."),
         400: error("No list, set revision or asset_id, or a malformed one (malformed_annotation_payload)."),
         404: error("No such Work, or it has no managed PDF."),
         409: error("The set revision is not the current one (ANNOTATION_SET_STALE), the Work has another PDF "
                    "now (ANNOTATION_DOCUMENT_REPLACED), or an id a deleted annotation used "
                    "(ANNOTATION_ID_REUSED).")},
        request=body(AnnotationsReplaceRequest),
        description="The legacy full-list path; the sync operations are the product's writes.")),
    route("POST", _WORK + "/annotations/adopt", adopt, outcome=Outcome.UNPROTECTED, contract=Operation(
        "adoptAnnotations", "Store the user markup only the PDF bytes hold", _TAG,
        {200: ok(Adopted, "Adopted, with what was skipped."),
         400: error("A malformed list, annotation, asset_id or source_sha256 (malformed_annotation_payload)."),
         404: error("No such Work, or it has no managed PDF."),
         409: error("The bytes are known stale (ANNOTATION_MATERIALIZATION_STALE), or the Work's document was "
                    "replaced since the viewer loaded it (ANNOTATION_DOCUMENT_REPLACED).")},
        request=body(AdoptRequest))),
    route("POST", _WORK + "/pdf/repair", repair_pdf, outcome=Outcome.IDEMPOTENT, cost=Cost.RENDER, contract=Operation(
        "repairWorkPdf", "Replace a damaged PDF with a readable copy", _TAG,
        {200: ok(PdfRepaired, "Repaired: what the Asset now holds, and the number of pages that can be read."),
         400: error("No file_path, or one that names no version of a PDF (invalid_request)."),
         404: error("No such Work, or it has no managed PDF."),
         409: error("The Work has other bytes than file_path names: another file, or the copy an earlier "
                    "call made (ANNOTATION_DOCUMENT_REPLACED)."),
         422: error("No page can be read (PDF_NOT_REPAIRABLE), or the malware scanner detected the copy "
                    "(MALWARE_DETECTED); the Work keeps its file."),
         503: error("The malware scan gave no clean result and scanning is required (MALWARE_SCAN_INCOMPLETE), no "
                    "document child could start in time (DOCUMENT_PROCESSING_BUSY, with Retry-After), or this "
                    "server cannot read documents (DOCUMENT_PROCESSING_UNAVAILABLE).")},
        request=body(PdfRepairRequest),
        description="The copy holds each page whose content can still be read. The uploaded file stays as the "
                    "source of the copy, and annotations and page labels stay.")),
    route("POST", _WORK + "/pdf", post_pdf, Body.STREAM, outcome=Outcome.UNPROTECTED, cost=Cost.RENDER, contract=Operation(
        "writeWorkPdf", "Add or replace a Work's PDF, or store its annotated rendering", _TAG,
        {200: ok(PdfWritten, "Stored; what the Asset now holds."),
         400: error("An invalid materialization revision, a materialization revision without the asset_id "
                    "and source_sha256 of the document or these without it, a keep_page_labels that is not true or false, a replaces that names no "
                    "version of a PDF or stands beside first or a set revision, a bad "
                    "Content-Length (invalid_request), a body shorter than Content-Length "
                    "(PDF_UPLOAD_INCOMPLETE), or a mapping to keep for a file that cannot be read as a PDF "
                    "(PAGE_LABELS_UNREADABLE)."),
         404: error("No such Work, or, without first, it has no managed PDF."),
         408: error("The body stalled for 30 seconds, or did not arrive within 60 seconds plus its length at "
                    "256 KiB/s (PDF_UPLOAD_TIMEOUT)."),
         409: ok(MaterializationStale, "The claimed set revision is not the current one, or the "
                                       "Work's document was replaced since the viewer loaded it, or is not the "
                                       "one replaces names; or, with "
                                       "first, the Work has a file already (WORK_HAS_FILE)."),
         411: error("No Content-Length (PDF_LENGTH_REQUIRED)."),
         413: error("Larger than the upload limit (PDF_UPLOAD_TOO_LARGE)."),
         415: error("Not sent as application/pdf (unsupported_media_type), or the body does not start with "
                    "%PDF- (PDF_NOT_A_PDF)."),
         422: error("The malware scanner detected the file; the Work keeps its PDF (MALWARE_DETECTED)."),
         503: error("The Work is unchanged: scanning is required and the file got no clean verdict "
                    "(MALWARE_SCAN_INCOMPLETE), no document child could start in time (DOCUMENT_PROCESSING_BUSY, "
                    "with Retry-After), or this server cannot read documents (DOCUMENT_PROCESSING_UNAVAILABLE).")},
        request=body(BINARY, media_type=PDF),
        params=(Param("materialized_annotation_set_revision", schema={"type": "integer", "minimum": 0},
                      description="The set revision the bytes render: they are the viewer's annotated PDF. "
                                  "Left out: the bytes replace the Work's PDF."),
                Param("asset_id", schema={"type": "string", "pattern": "^AS-[0-9A-Za-z-]{1,64}$"},
                      description="Required with the set revision: the file the viewer rendered. Two files of one "
                                  "Work can hold the same document."),
                Param("source_sha256", schema={"type": "string", "pattern": "^[0-9a-f]{64}$"},
                      description="Required with the set revision: the document the viewer rendered, as the "
                                  "annotations snapshot names it."),
                Param("keep_page_labels", schema={"type": "boolean", "default": False},
                      description="On a replacement: keep the user's page-label mapping for the new document, "
                                  "without the ranges it has no page for. Left out or false: the mapping is "
                                  "dropped and the new document shows its own labels."),
                Param("first", schema={"type": "boolean", "default": False},
                      description="True: the Work has no file yet and gets this one. Its details, notes and links "
                                  "stay. A file that is there is never replaced (WORK_HAS_FILE)."),
                Param("replaces", schema={"type": "string", "maxLength": 200},
                      description="On a replacement: the content URL of the PDF to replace, with its version, as "
                                  "the Work names it. Other bytes stay (ANNOTATION_DOCUMENT_REPLACED). Left out: "
                                  "the bytes replace what is there."),
                Param("Content-Length", "header", {"type": "integer", "minimum": 5}, required=True)),
        description="The body is the PDF. Any answer sent before the whole body was read carries "
                    "`Connection: close`.")),
)
