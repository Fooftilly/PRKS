"""Request keys for tests that call a keyed command directly (#822)."""

from __future__ import annotations

import uuid
from typing import Any, Optional

from backend.domain.request_outcomes import RequestKey, request_sha256


def test_key(route: str, key: Optional[str] = None, body: Any = None,
             params: Optional[dict[str, str]] = None) -> RequestKey:
    """A key for ``route`` (``METHOD /pattern``), fresh unless ``key`` is given."""
    return RequestKey(key or str(uuid.uuid4()), route, request_sha256(route, params or {}, body))
