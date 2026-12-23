"""When a durable field edit's base revision refuses it.

Pure: the caller holds the entity's lock, has read the revision and the stored
value, and has brought the requested value to the stored spelling. Applying the
edit, its acknowledgement and every other refusal stay with the caller.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Optional

from backend.domain.works.metadata_rules import fit_terminal_result


def refusal(subject: Mapping[str, Any], *, base_revision: int, revision: int,
            current: str, desired: str) -> Optional[tuple[int, dict[str, Any]]]:
    """``(status, result)`` when the base refuses the edit; None when the caller applies it.

    ``subject`` names the entity and field in the result, which is fitted to
    what a client can durably store.
    """
    if base_revision > revision:
        status, code = 400, "FUTURE_REVISION"
    elif base_revision < revision and current != desired:
        status, code = 409, "REVISION_CONFLICT"
    else:
        return None
    return status, fit_terminal_result(
        {**subject, "code": code, "current_revision": revision,
         "current_value": current, "requested_value": desired}, current, desired)
