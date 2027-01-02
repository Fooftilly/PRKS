"""Backup and restore over HTTP on the PostgreSQL Library (§11.4; PG-C1 #640).

Every step is the PostgreSQL maintenance lane's:

- ``GET /api/backups`` answers when and by whom the last backup was made, and
  the counts of the actor's Library, which the page compares with a verified
  archive before a restore (:mod:`backend.domain.maintenance.overview`).
- ``POST /api/backups/progress`` queues ``backup.create`` for the actor's
  Library (:func:`backend.domain.maintenance.jobs.request_backup`, or follows
  the one already queued or running) and streams NDJSON progress lines until
  the job ends. The worker writes and verifies the archive; the last line is
  ``ready`` with the backup run's id as the download token, or ``failed``.
- ``GET /api/backups/download?token=<run>`` serves a ``published`` archive
  of the actor's Library from the root's archive directory, named after the
  Library and the time of the backup in the browser's time zone (``utc_offset``).
- ``POST /api/backups/stage`` streams an uploaded archive into
  ``<root>/.prks-maintenance/restore-staged``, verifies its structure,
  hashes and schema (R0) and answers its summary and a token
  (:mod:`backend.domain.maintenance.staged`). The token is bound to the
  uploading user: another account's token resolves to nothing.
- ``POST /api/backups/restore`` ``{"token", "confirm": "RESTORE"}`` restores
  the staged archive over the actor's Library
  (:func:`backend.domain.maintenance.restore.restore_library`) from a private,
  locked copy, then removes the staged file. The answer carries the new
  epoch, so the browser's pending work from before is fenced (§10.4).
- ``POST /api/backups/contents`` ``{"token"}`` lists the entries of the staged
  archive with their state in the actor's Library, and
  ``POST /api/backups/bring-back`` ``{"token", "entries"}`` adds missing ones
  (:mod:`backend.domain.maintenance.bring_back`). The staged file stays.

Every route requires ``ADMIN_LIBRARY`` in its own authorized snapshot first,
so only an owner learns whether a backup or a staged upload exists.
``AccessRefused`` propagates to the dispatcher (``backend.web.dispatch``),
which answers it as every PostgreSQL route does. Maintenance SQL and the staged files stay in
``backend/domain/maintenance``; this module maps requests and answers.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from typing import TYPE_CHECKING, Any, Callable, Final, Optional, TypeVar

from backend.api.common import typed_body
from backend.api_contract.maintenance import (
    BackupEntries,
    BackupOverview,
    BackupProgressLine,
    BackupRefusal,
    BackupRequest,
    BackupStaged,
    BringBackRequest,
    BroughtBack,
    ContentsRequest,
    Restored,
    RestoreRequest,
)
from backend.api_contract.operation import ATTACHMENT, BINARY, EPOCH_SCHEMA, Header, Operation, Param, body, error, ok
from backend.domain.maintenance.upload import RestoreError, backup_max_upload_bytes, stream_upload_to_file
from backend.runtime import security_events
from backend.runtime.log_safety import safe_error_type, safe_log_id
from backend.runtime.security_events import Event, Outcome as EventOutcome
from backend.web.hosts import octet_stream_content_type_allowed
from backend.web.http import Request, Response, Write, attachment, json_response
from backend.web.upload_body import body_refused
from backend.web.routing import Body, Outcome, route

if TYPE_CHECKING:
    from backend.domain.maintenance.jobs import PublishedArchive

T = TypeVar("T")
LOGGER = logging.getLogger("prks.api.maintenance")

# How often progress polls the backup job.
POLL_SECONDS = 0.25
CONFIRM = "RESTORE"
UPLOAD_GONE = "The uploaded backup is no longer available; nothing was changed. Choose the backup file again."
OTHER_BACKUP = "Another backup with other contents is being made now. Try again when it is ready."
# UTC+14 is the largest offset in use.
MAX_UTC_OFFSET_MINUTES = 14 * 60


def _record(event: Event, outcome: EventOutcome, ctx: Any, reason: Optional[str] = None) -> None:
    security_events.record(event, outcome, reason=reason, actor=ctx.user_id, library=ctx.library_id)


def _failure_reason(exc: BaseException) -> str:
    from backend.db.errors import failure_reason
    from backend.web.upload_body import UploadTimedOut

    if isinstance(exc, UploadTimedOut):
        return "upload_timeout"
    return failure_reason(exc)


def _lookup_reason(exc: BaseException) -> str:
    """The reason when finding an archive fails: its directory, or the database."""
    return "file_unavailable" if isinstance(exc, OSError) else _failure_reason(exc)


# -- backup -----------------------------------------------------------------------------


INCOMPLETE_BACKUP: Final = "This backup is not complete: the server does not have the files of some recordings or videos."
WITHOUT_RECORDINGS: Final = "This backup is without recordings and videos."


def stream_backup(library: Any, ctx: Any, write_line: Callable[[dict[str, Any]], None], *,
                  poll: float = POLL_SECONDS, without_recordings: bool = False) -> None:
    """Queue (or follow) the Library's backup job and write its progress until it ends.

    There is no deadline: the download token exists only in the ``ready``
    line, so the stream follows the job for as long as it runs, however
    large the Library. It ends when the job does (a job whose worker died
    fails when its lease is reaped) or when the browser disconnects, which
    ``write_line`` raises; a later request follows the same job while it is
    queued or running, but not one that leaves out other files.
    """
    from backend.domain.maintenance import jobs as backup_jobs

    job_id = backup_jobs.request_backup(library.database, ctx, without_recordings=without_recordings)
    if job_id is None:
        active = backup_jobs.active_backup_job(library.database, ctx)
        if active is None:  # it ended between the two reads: queue a new one
            job_id = backup_jobs.request_backup(library.database, ctx, without_recordings=without_recordings)
        elif active[1] == without_recordings:
            job_id = active[0]
        else:
            write_line({"phase": "failed", "percent": 0, "error": OTHER_BACKUP})
            return
    if job_id is None:
        write_line({"phase": "failed", "percent": 0, "error": "Another backup is starting; try again."})
        return
    write_line({"phase": "snapshot", "percent": 1})
    percent = 1
    while True:
        status = backup_jobs.backup_job_status(library.database, ctx, job_id)
        state, progress = status if status is not None else ("cancelled", {})
        if state == "succeeded":
            run = str(progress.get("backup_run") or "")
            if not run:
                break
            token = uuid.UUID(run).hex
            absent = int(progress.get("left_out_files") or 0)
            why = WITHOUT_RECORDINGS if without_recordings else INCOMPLETE_BACKUP
            write_line({"phase": "ready", "percent": 100, "token": token,
                        "warnings": [f"{why} Files: {absent}."] if absent else []})
            return
        if state not in ("queued", "running"):
            break
        percent = min(95, percent + 1)
        write_line({"phase": "snapshot" if state == "queued" else "objects", "percent": percent})
        time.sleep(poll)
    write_line({"phase": "failed", "percent": 0, "error": "Backup could not be created."})


def archive_for_download(library: Any, ctx: Any, root: str, token: str) -> Optional[PublishedArchive]:
    """The published archive ``token`` names in the actor's Library, or None."""
    from backend.domain.maintenance import jobs as backup_jobs
    from backend.domain.maintenance.staged import TOKEN_RE

    if not TOKEN_RE.fullmatch(token or ""):
        backup_jobs.authorize_admin(library.database, ctx)
        return None
    return backup_jobs.published_archive(library.database, ctx, root, uuid.UUID(token))


# -- restore ----------------------------------------------------------------------------


class StageRefused(Exception):
    def __init__(self, status: int, reason: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.reason = reason
        self.message = message


def stage_upload(library: Any, ctx: Any, root: str, receive: Callable[[str], None]) -> dict[str, Any]:
    """Receive an archive with ``receive(path)``, verify it (R0) and keep it for a restore."""
    from backend.domain.maintenance import jobs as backup_jobs
    from backend.domain.maintenance import staged
    from backend.domain.maintenance.archive import ArchiveRefused

    backup_jobs.authorize_admin(library.database, ctx)
    try:
        result = staged.stage_archive(library.database.config.conninfo, root, ctx.user_id, ctx.library_id,
                                      backup_jobs.restore_dir(root), receive)
    except ArchiveRefused as exc:
        _record(Event.BACKUP_UPLOAD, EventOutcome.REFUSED, ctx, exc.reason)
        raise StageRefused(400, exc.reason, exc.message) from None
    except RestoreError as exc:
        _record(Event.BACKUP_UPLOAD, EventOutcome.FAILURE, ctx, exc.reason)
        raise
    except Exception as exc:
        _record(Event.BACKUP_UPLOAD, EventOutcome.FAILURE, ctx, _failure_reason(exc))
        raise
    _record(Event.BACKUP_UPLOAD, EventOutcome.SUCCESS, ctx)
    return {"token": result.token, "verified": True, "summary": result.summary, "warnings": []}


class _Refused(Exception):
    def __init__(self, status: int, reason: str, message: str) -> None:
        super().__init__(reason)
        self.status = status
        self.body = {"error": message, "reason": reason}


def _with_staged(library: Any, ctx: Any, root: str, data: dict[str, Any], event: Event, failed: str,
                 act: Callable[[Any, str], T]) -> tuple[T, str]:
    """``act(storage, private_path)`` on the upload the request names: ``(its answer, the staged path)``.

    Records every outcome except success, and raises :class:`_Refused` for one
    that has an answer. ``failed`` opens the message of a run that failed.
    """
    from backend.api.session import record_route_refusal
    from backend.domain.identity.authorization import AccessRefused, record_privilege_refusal
    from backend.domain.maintenance import jobs as backup_jobs
    from backend.domain.maintenance import restore, staged
    from backend.domain.objects.jobs import root_storage

    token = data.get("token")
    token = token.strip() if isinstance(token, str) else ""
    try:
        archive = staged.find_staged(root, token, ctx.user_id)
    except Exception as exc:
        _record(event, EventOutcome.FAILURE, ctx, _lookup_reason(exc))
        raise
    if archive is None:
        _record(event, EventOutcome.REFUSED, ctx, "unknown_token")
        raise _Refused(400, "unknown_token", UPLOAD_GONE)
    storage = root_storage(root)
    if storage is None:
        _record(event, EventOutcome.REFUSED, ctx, "sqlite_catalogue")
        raise _Refused(409, "sqlite_catalogue", "This data root still holds a SQLite catalogue.")
    try:
        with backup_jobs.held_staged(archive, root) as private:
            return act(storage, private), archive
    except restore.RestoreFailed as exc:
        _record(event, EventOutcome.FAILURE, ctx, exc.reason)
        record_privilege_refusal(exc, ctx.user_id, ctx.library_id)
        raise _Refused(409, exc.reason, f"{failed} {exc.message}") from None
    except backup_jobs.CopyFailed as exc:
        if not _still_staged(root, token, ctx.user_id):
            # The upload passed its hour after the lookup, and the sweep holds or removed it.
            _record(event, EventOutcome.REFUSED, ctx, "unknown_token")
            raise _Refused(400, "unknown_token", UPLOAD_GONE) from None
        _record(event, EventOutcome.FAILURE, ctx, exc.reason)
        raise _Refused(507, exc.reason, "The backup could not be prepared; nothing was changed.") from None
    except backup_jobs.StagedLost as exc:
        if isinstance(exc.__cause__, AccessRefused):
            # The refusal stays a security event although the lost upload decides the answer.
            record_route_refusal(exc.__cause__, ctx)
        record_privilege_refusal(exc, ctx.user_id, ctx.library_id)
        _record(event, EventOutcome.FAILURE, ctx, "staged_lost")
        raise _Refused(507, "staged_lost", "The uploaded backup could not be kept; nothing was changed. "
                                           "Choose the backup file again.") from None
    except AccessRefused:
        raise
    except Exception as exc:
        _record(event, EventOutcome.FAILURE, ctx, _failure_reason(exc))
        raise


def restore_staged(library: Any, ctx: Any, root: str, data: dict[str, Any]) -> tuple[int, dict[str, Any], Optional[int]]:
    """Restore a staged archive over the actor's Library: ``(status, body, new epoch or None)``."""
    from backend.domain.maintenance import jobs as backup_jobs
    from backend.domain.maintenance import staged
    from backend.domain.maintenance.restore import RestoreResult, restore_library

    backup_jobs.authorize_admin(library.database, ctx)
    if data.get("confirm") != CONFIRM:
        _record(Event.BACKUP_RESTORE, EventOutcome.REFUSED, ctx, "confirmation_required")
        return 400, {"error": "Type RESTORE to confirm.", "reason": "confirmation_required"}, None

    def act(storage: Any, private: str) -> RestoreResult:
        return restore_library(library.database.config.conninfo, storage, private,
                                       ctx.library_id, owner_user_id=ctx.user_id,
                                       staging_dir=backup_jobs.restore_dir(root),
                                       expected_epoch=ctx.epoch,
                                       step_up_session=ctx.session_id if ctx.step_up else None,
                                       actor=ctx.user_id)

    try:
        result, archive = _with_staged(library, ctx, root, data, Event.BACKUP_RESTORE,
                                       "Restore failed. Current PRKS data was not changed.", act)
    except _Refused as exc:
        return exc.status, exc.body, None
    try:
        staged.discard(archive)
    except OSError as exc:
        # The restore is committed: a staged file left behind never turns it
        # into a failure the client would answer by keeping the old epoch. The
        # next upload's stage_archive prunes it once its TTL has passed.
        LOGGER.warning("restore_staged_discard_failed error_type=%s", safe_error_type(exc))
    LOGGER.info("restore_committed epoch=%d objects_held=%d", result.epoch, result.objects_held)
    _record(Event.BACKUP_RESTORE, EventOutcome.SUCCESS, ctx)
    return 200, {"status": "restored", "epoch": result.epoch, "objects_held": result.objects_held,
                 "files_left_out": result.objects_left_out,
                 "warnings": []}, result.epoch


def bring_back_staged(library: Any, ctx: Any, root: str, data: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """Add missing entries of a staged archive to the actor's Library; the upload stays for more."""
    from backend.domain.maintenance import bring_back
    from backend.domain.maintenance import jobs as backup_jobs

    backup_jobs.authorize_admin(library.database, ctx)
    chosen = [(entry["kind"], entry["id"]) for entry in data["entries"]]
    try:
        result, _archive = _with_staged(
            library, ctx, root, data, Event.BACKUP_BRING_BACK, "Nothing was brought back.",
            lambda storage, private: bring_back.bring_back(library.database, ctx, storage, private, chosen,
                                                           staging_dir=backup_jobs.restore_dir(root)))
    except _Refused as exc:
        return exc.status, exc.body
    _record(Event.BACKUP_BRING_BACK, EventOutcome.SUCCESS, ctx)
    return 200, {"added": dict(result.added)}


def staged_contents(library: Any, ctx: Any, root: str, data: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """The entries of a staged archive beside the actor's Library."""
    from backend.domain.maintenance import bring_back, staged
    from backend.domain.maintenance import jobs as backup_jobs
    from backend.domain.maintenance.archive import ArchiveRefused

    backup_jobs.authorize_admin(library.database, ctx)
    path = staged.find_staged(root, str(data["token"]).strip(), ctx.user_id)
    try:
        if path is not None:
            return 200, bring_back.contents(library.database, ctx, path)
    except FileNotFoundError:
        pass  # the sweep removed the upload after the lookup
    except ArchiveRefused as exc:
        return 409, {"error": exc.message, "reason": exc.reason}
    return 400, {"error": UPLOAD_GONE, "reason": "unknown_token"}


def _still_staged(root: str, token: str, user_id: Any) -> bool:
    from backend.domain.maintenance import staged

    try:
        return staged.find_staged(root, token, user_id) is not None
    except OSError:
        return True  # the first failure decides the answer


def ndjson(payload: dict[str, Any]) -> bytes:
    return (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")


# -- routes -----------------------------------------------------------------------------


def overview(req: Request) -> Response:
    """``GET /api/backups``: the last backup and the Library's present contents."""
    from backend.domain.maintenance.overview import library_overview

    return json_response(req, 200, library_overview(req.library.database, req.ctx))


def progress(req: Request) -> Response:
    """``POST /api/backups/progress``: NDJSON progress lines until the backup job ends."""
    from backend.api.session import record_route_refusal
    from backend.domain.identity.authorization import AccessRefused, record_privilege_refusal
    from backend.domain.maintenance import jobs as backup_jobs

    library, ctx = req.library, req.ctx
    data, refusal = typed_body(req, BackupRequest)
    if refusal is not None:
        return refusal
    # Refused before the stream starts, so a non-admin gets the dispatcher's
    # 403 rather than a 200 whose only line says the backup failed.
    backup_jobs.authorize_admin(library.database, ctx)

    def stream(write: Write) -> None:
        def write_line(payload: dict[str, Any]) -> None:
            # Each line is held to the published per-line shape.
            write(ndjson(BackupProgressLine.model_validate(payload).model_dump()))

        try:
            stream_backup(library, ctx, write_line, without_recordings=data.get("without_recordings", False))
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            if isinstance(exc, AccessRefused):
                record_route_refusal(exc, ctx)
            record_privilege_refusal(exc, ctx.user_id, ctx.library_id)
            LOGGER.error("backup_progress_failed error_type=%s request_id=%s",
                         safe_error_type(exc), safe_log_id(req.request_id))
            write_line({"phase": "failed", "percent": 0, "error": "Backup could not be created."})

    return Response(200, [("Content-Type", "application/x-ndjson; charset=utf-8")], stream=stream)


def _stage_length(req: Request) -> "int | Response":
    """The upload's declared length, or the refusal of its headers."""
    types = req.headers.get_all("Content-Type")
    if len(types) != 1 or not octet_stream_content_type_allowed(types[0]):
        LOGGER.info("request_rejected reason=unsupported_media_type request_id=%s", safe_log_id(req.request_id))
        body_refused(req, "unsupported_media_type")
        return json_response(req, 415, {"error": "unsupported_media_type"})
    raw_length = req.headers.get("Content-Length")
    try:
        content_length = int(raw_length) if raw_length is not None else -1
    except ValueError:
        content_length = -1
    if content_length < 0:
        body_refused(req, "invalid_content_length")
        return json_response(req, 400, {"error": "invalid Content-Length", "code": "invalid_request"})
    if content_length > backup_max_upload_bytes():
        body_refused(req, "request_too_large")
        return json_response(req, 413, {"error": "request_too_large"})
    return content_length


def stage(req: Request) -> Response:
    """``POST /api/backups/stage``: stream the uploaded archive to the staging directory.

    The body is read with the upload idle timeout and deadline,
    so a stalled client cannot hold a request thread; every answer that
    leaves it unread closes the connection.
    """
    from backend.web.upload_body import TimedBody, UploadTimedOut

    root = req.app.require_storage().root
    content_length = _stage_length(req)
    if isinstance(content_length, Response):
        return content_length
    previous_timeout = req.body.gettimeout()

    def receive(dest: str) -> None:
        body = TimedBody(req.body, content_length)
        stream_upload_to_file(body, dest, expected_length=content_length, max_bytes=backup_max_upload_bytes())

    try:
        summary = stage_upload(req.library, req.ctx, root, receive)
    except UploadTimedOut:
        return json_response(req, 408, {"error": "The backup upload stalled; try again.",
                                        "reason": "upload_timeout", "request_id": req.request_id})
    except StageRefused as exc:
        return json_response(req, exc.status, {"error": exc.message, "reason": exc.reason,
                                               "request_id": req.request_id})
    except RestoreError as exc:
        return json_response(req, exc.http_status, {"error": exc.message, "reason": exc.reason,
                                                    "request_id": req.request_id})
    finally:
        req.body.settimeout(previous_timeout)
    return json_response(req, 200, summary)


def restore(req: Request) -> Response:
    """``POST /api/backups/restore``: restore the staged archive over the actor's Library."""
    status, body, epoch = restore_staged(req.library, req.ctx, req.app.require_storage().root, req.data)
    if epoch is not None:
        # The Library the browser knew is gone: it reads the new epoch.
        req.library_epoch = epoch
    if status != 200:
        body = {**body, "request_id": req.request_id}
    return json_response(req, status, body)


def contents(req: Request) -> Response:
    """``POST /api/backups/contents``: what a staged archive holds, and what the Library lacks."""
    data, refusal = typed_body(req, ContentsRequest)
    if refusal is not None:
        return refusal
    status, body = staged_contents(req.library, req.ctx, req.app.require_storage().root, data)
    return json_response(req, status, body if status == 200 else {**body, "request_id": req.request_id})


def bring_back(req: Request) -> Response:
    """``POST /api/backups/bring-back``: add missing entries of a staged archive."""
    data, refusal = typed_body(req, BringBackRequest)
    if refusal is not None:
        return refusal
    status, body = bring_back_staged(req.library, req.ctx, req.app.require_storage().root, data)
    return json_response(req, status, body if status == 200 else {**body, "request_id": req.request_id})


def _utc_offset(raw: str) -> int:
    """Minutes from UTC, or 0 for a value no time zone has: the name alone depends on it."""
    minutes = int(raw) if re.fullmatch(r"-?[0-9]{1,3}", raw) else 0
    return minutes if abs(minutes) <= MAX_UTC_OFFSET_MINUTES else 0


def download(req: Request) -> Response:
    """``GET /api/backups/download?token=<run>``: a published archive of the actor's Library."""
    from backend.domain.identity.authorization import AccessRefused
    from backend.domain.maintenance.format import backup_file_name

    root = req.app.require_storage().root
    utc_offset = _utc_offset(req.query_value("utc_offset"))
    try:
        archive = archive_for_download(req.library, req.ctx, root, req.query_value("token"))
    except AccessRefused:
        raise
    except Exception as exc:
        _record(Event.BACKUP_DOWNLOAD, EventOutcome.FAILURE, req.ctx, _lookup_reason(exc))
        raise
    try:
        handle = None if archive is None else open(archive.path, "rb")
    except FileNotFoundError:
        # The sweep removed the expired archive after the lookup.
        handle = None
    except OSError:
        _record(Event.BACKUP_DOWNLOAD, EventOutcome.FAILURE, req.ctx, "file_unavailable")
        raise
    if archive is None or handle is None:
        _record(Event.BACKUP_DOWNLOAD, EventOutcome.FAILURE, req.ctx, "unknown_token")
        return json_response(req, 404, {"error": "Backup is not available.", "reason": "unknown_token",
                                        "request_id": req.request_id})
    try:
        size = os.fstat(handle.fileno()).st_size
    except BaseException:
        handle.close()
        _record(Event.BACKUP_DOWNLOAD, EventOutcome.FAILURE, req.ctx, "file_unavailable")
        raise

    def stream(write: Write) -> None:
        # One outcome per download: a disconnect after the first bytes is not a second one.
        sent = False
        try:
            while chunk := handle.read(65536):
                write(chunk)
                if not sent:
                    sent = True
                    _record(Event.BACKUP_DOWNLOAD, EventOutcome.SUCCESS, req.ctx)
        except BaseException:
            if not sent:
                _record(Event.BACKUP_DOWNLOAD, EventOutcome.FAILURE, req.ctx, "transfer_failed")
            raise
        if not sent:
            # A published archive is never empty: no byte reached the client.
            _record(Event.BACKUP_DOWNLOAD, EventOutcome.FAILURE, req.ctx, "transfer_failed")

    return Response(200, [
        ("Content-Type", "application/octet-stream"),
        attachment(backup_file_name(archive.library_name, archive.made, utc_offset)),
        ("Content-Length", str(size)),
    ], stream=stream, cleanup=handle.close)


_TAG = "backups"

ROUTES = (
    route("GET", "/api/backups", overview, contract=Operation(
        "backupOverview", "Read the last backup and what a restore would replace", _TAG,
        {200: ok(BackupOverview, "The last backup and the Library's contents.")})),
    route("POST", "/api/backups/progress", progress, outcome=Outcome.UNPROTECTED, contract=Operation(
        "backupProgress", "Make a backup and stream its progress", _TAG,
        {200: ok({"type": "string", "description": "Newline-delimited JSON: each line is one "
                                                   "BackupProgressLine object."},
                 "One JSON object per line until `ready` (with the download token) or `failed`.",
                 media_type="application/x-ndjson", line_schema=BackupProgressLine),
         400: error("A body of the wrong shape.", BackupRefusal)},
        request=body(BackupRequest, required=False),
        description="Queues the Library's backup job, or follows the one already queued or running with the same "
                    "contents.")),
    route("POST", "/api/backups/stage", stage, Body.STREAM, outcome=Outcome.UNPROTECTED, contract=Operation(
        "stageBackup", "Upload a backup archive and verify it for a restore", _TAG,
        {200: ok(BackupStaged, "Verified; the token names it to the restore."),
         400: error("A bad Content-Length (invalid_request), or an archive that failed verification "
                    "(`reason`).", BackupRefusal),
         408: error("The upload stalled (upload_timeout).", BackupRefusal),
         413: error("Larger than the upload limit (request_too_large).", BackupRefusal),
         415: error("Not sent as application/octet-stream (unsupported_media_type).", BackupRefusal),
         507: error("The upload could not be stored durably (staged_not_durable); send it again.", BackupRefusal)},
        request=body(BINARY, media_type="application/octet-stream"),
        params=(Param("Content-Length", "header", {"type": "integer", "minimum": 0}, required=True),))),
    route("POST", "/api/backups/restore", restore, outcome=Outcome.UNPROTECTED, step_up=True, contract=Operation(
        "restoreBackup", "Restore a staged archive over the Library", _TAG,
        {200: ok(Restored, "Restored.",
                 headers={"PRKS-Library-Epoch": Header("The Library's new epoch.", EPOCH_SCHEMA, required=True)}),
         400: error("No `confirm: RESTORE` (confirmation_required) or an unknown token (unknown_token).",
                    BackupRefusal),
         409: error("The restore failed and nothing changed (`reason`).", BackupRefusal),
         507: error("The staged archive could not be prepared for the restore, or could not be kept after a "
                    "restore that did not run (staged_lost: the token is gone); nothing changed.", BackupRefusal)},
        request=body(RestoreRequest))),
    route("POST", "/api/backups/contents", contents, outcome=Outcome.NO_EFFECT, contract=Operation(
        "backupContents", "List a staged archive's entries beside the Library", _TAG,
        {200: ok(BackupEntries, "Every entry of the archive with its state in the Library."),
         400: error("A body of the wrong shape, or an unknown token (unknown_token).", BackupRefusal),
         409: error("An archive of another Library (other_library), or one this PRKS version cannot read "
                    "(`reason`).", BackupRefusal)},
        request=body(ContentsRequest), description="Changes nothing.")),
    route("POST", "/api/backups/bring-back", bring_back, outcome=Outcome.IDEMPOTENT, step_up=True, contract=Operation(
        "bringBackEntries", "Add missing entries of a staged archive to the Library", _TAG,
        {200: ok(BroughtBack, "Added, with the entries they need."),
         400: error("A body of the wrong shape, or an unknown token (unknown_token).", BackupRefusal),
         409: error("Nothing was added (`reason`); library_changed: an entry is not missing any more.",
                    BackupRefusal),
         507: error("The staged archive could not be prepared, or could not be kept (staged_lost: the token is "
                    "gone); nothing was added.", BackupRefusal)},
        request=body(BringBackRequest),
        description="Entries that the Library has are never changed. All entries are added, or none. "
                    "Sent again, it is refused (library_changed): the entries are not missing any more.")),
    route("GET", "/api/backups/download", download, step_up=True, contract=Operation(
        "downloadBackup", "Download a published backup archive", _TAG,
        {200: ok(BINARY, "The archive.", media_type="application/octet-stream",
                 headers=ATTACHMENT),
         404: error("No published archive with that token (unknown_token).", BackupRefusal)},
        params=(Param("token", required=True, description="The `ready` line's token."),
                Param("utc_offset", schema={"type": "integer", "minimum": -MAX_UTC_OFFSET_MINUTES,
                                            "maximum": MAX_UTC_OFFSET_MINUTES},
                      description="Minutes from UTC of the time in the file name; UTC when left out."),))),
)
