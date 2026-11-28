"""INV-IMPORT-001: no dynamic import crosses the Import Linter layers.

Import Linter reads ``import`` statements only, so
``importlib.import_module("backend.web")`` in domain code passes every
contract in ``.importlinter``. This rule reports each call of
``importlib.import_module``, ``importlib.__import__``, ``__import__`` or
``importlib.util.find_spec`` in production Python whose module name is:

- a string literal that starts with ``backend`` or ``.``, or an
  ``__import__`` call with a ``level`` above 0 (inside ``backend/`` a
  relative name is always a backend module), or
- not a string literal, or an ``__import__`` call whose ``level`` is not a
  literal, outside ``DYNAMIC_IMPORT_ALLOWLIST``.

The checker resolves each callee in the call's lexical scope with the
shared provenance tracking (``code_rules``): ``import`` / ``from ... import``
aliases, a function stored in a name or one-level attribute, ``getattr`` with
a literal name and ``functools.partial``. A local name that shadows a module
or ``__import__`` is not a dynamic import.

Limits: a function returned by a helper or kept in a container,
``sys.modules``, ``pkgutil``, ``runpy``,
``importlib.util.spec_from_file_location``, ``importlib.reload``, ``exec`` and
``eval`` are not seen. Review those by hand.
"""
from __future__ import annotations

import ast

from .boundaries import DYNAMIC_IMPORT_ALLOWLIST
from .findings import Finding

CODE = "INV-IMPORT-001"
DYNAMIC_IMPORT_CALLS = frozenset(
    {
        "builtins.__import__",
        "importlib.__import__",
        "importlib.import_module",
        "importlib.util.find_spec",
    }
)


def _module_argument(call: ast.Call) -> ast.expr | None:
    for keyword in call.keywords:
        if keyword.arg == "name":
            return keyword.value
    if call.args and not isinstance(call.args[0], ast.Starred):
        return call.args[0]
    return None


_DUNDER_IMPORTS = frozenset({"builtins.__import__", "importlib.__import__"})
_LEVEL_POSITION = 4
_UNKNOWN = -1


def _import_level(call: ast.Call) -> int:
    """The ``level`` of an ``__import__`` call; ``_UNKNOWN`` when computed."""
    if any(keyword.arg is None for keyword in call.keywords):
        return _UNKNOWN
    level: ast.expr | None = next(
        (keyword.value for keyword in call.keywords if keyword.arg == "level"), None
    )
    for index, arg in enumerate(call.args):
        if isinstance(arg, ast.Starred):
            return _UNKNOWN if level is None else _level_value(level)
        if index == _LEVEL_POSITION:
            level = arg
    return 0 if level is None else _level_value(level)


def _level_value(node: ast.expr) -> int:
    if isinstance(node, ast.Constant) and type(node.value) is int and node.value >= 0:
        return node.value
    return _UNKNOWN


def dynamic_import_findings(call: ast.Call, callees: set[str], relpath: str) -> list[Finding]:
    """INV-IMPORT-001 findings for ``call``, whose callee may be any of ``callees``.

    ``callees`` are the dotted names the caller resolved in the call's
    lexical scope (``builtins.__import__`` for the unshadowed builtin).
    """
    matched = sorted(callees & DYNAMIC_IMPORT_CALLS)
    if not matched:
        return []
    callee = matched[0]
    name = callee.rsplit(".", 1)[1]
    argument = _module_argument(call)
    literal = (
        argument.value
        if isinstance(argument, ast.Constant) and isinstance(argument.value, str)
        else None
    )
    level = _import_level(call) if callee in _DUNDER_IMPORTS else 0
    if level > 0:
        message = (
            f"{name}() with level={level} is a relative backend import hidden "
            "from Import Linter; use an import statement"
        )
    elif literal is not None and literal.startswith(("backend", ".")):
        message = (
            f"{name}({literal!r}) hides a backend import from Import Linter; "
            "use an import statement"
        )
    elif level == 0 and literal is not None:
        return []
    elif relpath in DYNAMIC_IMPORT_ALLOWLIST:
        return []
    else:
        message = (
            f"{name}() with a computed module name is outside the reviewed "
            "dynamic-import boundary; use an import statement"
        )
    return [Finding(CODE, relpath, call.lineno, message)]
