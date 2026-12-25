"""Every sync operation that a PostgreSQL test runs is answered with a code its family declares.

The page is tested against the declared codes (``tests/test_frontend_sync_operations.py``),
so a code outside them is an answer that the page may ask for again for ever.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from backend.domain.identity.library_scope import LibraryScope
from backend.sync.families import Environment, FamilyHandler, Result

# The coordinator of the page answers the two merge refusals for every family.
ALWAYS = frozenset({"ACKNOWLEDGED", "WORK_MERGED", "PERSON_MERGED"})
_apply = FamilyHandler.apply


def _checked(self: FamilyHandler, scope: LibraryScope, op: dict[str, Any], received_at: datetime,
             env: Environment) -> Result:
    status, result = _apply(self, scope, op, received_at, env)
    if result["code"] not in ALWAYS | self.refusals:
        raise AssertionError(f"{op['operation']} answers {result['code']}, which its handler does not declare")
    return status, result


def install() -> None:
    FamilyHandler.apply = _checked  # type: ignore[method-assign]
