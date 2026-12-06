"""The statements a Library call issues through :class:`LibraryScope`, for tests that bound them."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, TypeVar
from unittest import mock

from backend.domain.identity.library_scope import LibraryScope

T = TypeVar("T")


def scoped_statements(call: Callable[[], T]) -> tuple[T, list[str]]:
    """Run ``call``; its result and the text of each statement it ran in a Library scope."""
    seen: list[str] = []
    real = LibraryScope.execute

    def record(scope: LibraryScope, query: Any, params: Any = None) -> Any:
        seen.append(str(query))
        return real(scope, query, params)

    with mock.patch.object(LibraryScope, "execute", autospec=True, side_effect=record):
        return call(), seen
