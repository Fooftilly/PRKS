"""One openapi-core view of the served OpenAPI document per test process."""

from __future__ import annotations

import functools
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from openapi_core import OpenAPI


@functools.cache
def served_openapi() -> OpenAPI:
    """openapi-core over ``openapi_document()``.

    Building one validates the whole document, about one second, so tests
    that check many answers share this one.
    """
    from openapi_core import OpenAPI

    from backend.api_contract.openapi import openapi_document

    return OpenAPI.from_dict(openapi_document())
