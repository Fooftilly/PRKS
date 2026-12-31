"""HTTP controller of the further files of a Work (#2376).

``GET /api/works/:id`` answers them with the Work, and ``/api/assets/:id/content`` sends the bytes. A new one is an
upload that names the Work (``backend.api.processing``).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.api_contract.more_files import MainFileRequest, MoreFileName, MoreFiles, MoreFilesConflict
from backend.api_contract.operation import Operation, Param, body, error, ok
from backend.web.http import Request, Response, json_response
from backend.web.routing import Outcome, route

if TYPE_CHECKING:
    from collections.abc import Callable


def _answer(req: Request, change: "Callable[[], dict[str, Any]]") -> Response:
    from backend.domain.works import more_files

    try:
        return json_response(req, 200, change())
    except more_files.Invalid as refused:
        return json_response(req, 400, {"error": str(refused)})
    except more_files.NoSuchFile:
        return json_response(req, 404, {"error": "The Work has no such file."})
    except more_files.NotAMainFile:
        return json_response(req, 400, {"error": "This file cannot be the main file of this Work.", "code": "NOT_A_MAIN_FILE"})
    except more_files.FilesChanged as changed:
        return json_response(req, 409, {"error": "The files changed.", "code": "FILES_CHANGED", "more_files": changed.files})


def rename(req: Request) -> Response:
    from backend.domain.works import more_files

    return _answer(req, lambda: more_files.rename(
        *req.actor, req.params["work_id"], req.params["asset_id"], req.data.get("name")))


def remove(req: Request) -> Response:
    from backend.domain.works import more_files

    seen: dict[str, int] = {}
    for name in ("changed", "highlights", "passages"):
        value = req.query_value(name)
        if not value.isascii() or not value.isdigit() or len(value) > 18:
            return json_response(req, 400, {"error": f"{name} must be a number."})
        seen[name] = int(value)
    return _answer(req, lambda: more_files.remove(*req.actor, req.params["work_id"], req.params["asset_id"], **seen))


def use_as_main(req: Request) -> Response:
    from backend.domain.works import more_files

    asset_id = req.data.get("asset_id")
    if not isinstance(asset_id, str):
        return json_response(req, 400, {"error": "asset_id must be the id of a file."})
    changed = req.data.get("changed")
    if type(changed) is not int:
        return json_response(req, 400, {"error": "changed must be a number."})
    return _answer(req, lambda: more_files.use_as_main(
        *req.actor, req.params["work_id"], asset_id, req.data.get("instead_of"), changed))


_FILE = "/api/works/{work_id}/files/{asset_id}"
_NOW = ok(MoreFiles, "The further files as they are now.")
_NOT_FOUND = error("The Library has no such Work, or the Work no such file.")

ROUTES = (
    route("PUT", _FILE, rename, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "renameMoreFile", "Rename a further file of a Work", "works",
        {200: _NOW, 400: error("The name is empty or too long."), 404: _NOT_FOUND}, request=body(MoreFileName))),
    route("DELETE", _FILE, remove, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "deleteMoreFile", "Delete a further file of a Work, with its highlights and Passages", "works",
        {200: _NOW, 400: error("A parameter is not a number."), 404: error("The Library has no such Work."),
         409: error("The files are not what the parameters say. Nothing is deleted.", MoreFilesConflict)},
        params=(Param("changed", required=True, description="The ``changed`` of the files that the client shows."),
                Param("highlights", required=True, description="How many highlights the user was told go with the file."),
                Param("passages", required=True, description="How many Passages the user was told go with the file.")),
        description="Deleting a file that is gone changes nothing.")),
    route("PUT", "/api/works/{work_id}/main-file", use_as_main, outcome=Outcome.IDEMPOTENT, contract=Operation(
        "useAsMainFile", "Let a further file and the main file of a Work change places", "works",
        {200: _NOW, 400: error("No ``asset_id`` or ``changed``, or what the two show cannot change places (`NOT_A_MAIN_FILE`)."), 404: _NOT_FOUND,
         409: error("The main file is not ``instead_of`` any more, or the files changed after ``changed``. Nothing is changed.", MoreFilesConflict)},
        request=body(MainFileRequest), description="Highlights stay with the file on which they were made.")),
)
