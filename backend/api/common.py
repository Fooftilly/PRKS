"""Helpers the route families share (#1424)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Optional

from pydantic import BaseModel

from backend.api_contract.boundary import parse_request
from backend.web.etags import etag_for_representation
from backend.web.http import Request, Response, json_response

if TYPE_CHECKING:
    from backend.storage.objects import LocalFilesystemStorage


def objects(req: Request) -> "LocalFilesystemStorage":
    """The served Library's managed objects (Work PDFs, portraits, saved images)."""
    from backend.storage.objects import LocalFilesystemStorage

    storage = req.library.storage
    if storage is None:
        raise RuntimeError("this PostgreSQL library has no data root")
    return LocalFilesystemStorage.for_config(storage)


def revalidated(req: Request, label: str, data: Any, missing: str = "Work not found") -> Response:
    """``data`` with a representation ETag (304 when the client holds it); 404 ``missing`` for ``None``."""
    if data is None:
        return json_response(req, 404, {"error": missing})
    return json_response(req, 200, data, etag=etag_for_representation(label, data))


def text_field(data: dict[str, Any], name: str) -> str:
    """``data[name]`` stripped when it is a string, else ``""`` (a missing or mistyped field)."""
    value = data.get(name)
    return value.strip() if isinstance(value, str) else ""


def typed_body(req: Request, model: type[BaseModel]) -> tuple[dict[str, Any], Optional[Response]]:
    """The body's fields as sent once ``model`` accepts their types, else the 400 that refuses it."""
    parsed, refusal = parse_request(model, req.data)
    if parsed is None:
        return {}, json_response(req, 400, refusal)
    return parsed.model_dump(exclude_unset=True), None
