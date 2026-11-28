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

Limits: the rule resolves names bound by ``import`` and ``from ... import``
statements and the bare ``__import__`` builtin. It does not follow a function
stored in a variable or attribute (``load = importlib.import_module``),
``getattr`` lookups, ``sys.modules``, ``pkgutil``, ``runpy``,
``importlib.util.spec_from_file_location``, ``importlib.reload``, ``exec`` or
``eval``. Review those by hand.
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
_IMPORTABLE = ("builtins", "importlib", "importlib.util")


def _aliases(tree: ast.Module) -> dict[str, str]:
    """Local name -> dotted name, for the modules and functions above."""
    aliases: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.asname is not None:
                    aliases[alias.asname] = alias.name
                else:
                    head = alias.name.split(".")[0]
                    aliases[head] = head
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            for alias in node.names:
                aliases[alias.asname or alias.name] = f"{node.module}.{alias.name}"
    return aliases


def _dotted(node: ast.expr, aliases: dict[str, str]) -> str | None:
    if isinstance(node, ast.Name):
        if node.id in aliases:
            return aliases[node.id]
        return "builtins.__import__" if node.id == "__import__" else None
    if isinstance(node, ast.Attribute):
        base = _dotted(node.value, aliases)
        return None if base is None else f"{base}.{node.attr}"
    return None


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


def check_dynamic_imports(tree: ast.Module, relpath: str) -> list[Finding]:
    aliases = {
        name: target
        for name, target in _aliases(tree).items()
        if target in _IMPORTABLE or target in DYNAMIC_IMPORT_CALLS
    }
    findings: list[Finding] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        callee = _dotted(node.func, aliases)
        if callee not in DYNAMIC_IMPORT_CALLS:
            continue
        name = callee.rsplit(".", 1)[1]
        argument = _module_argument(node)
        level = _import_level(node) if callee in _DUNDER_IMPORTS else 0
        if level > 0:
            findings.append(
                Finding(
                    CODE,
                    relpath,
                    node.lineno,
                    f"{name}() with level={level} is a relative backend import hidden "
                    "from Import Linter; use an import statement",
                )
            )
        elif level == 0 and isinstance(argument, ast.Constant) and isinstance(argument.value, str):
            if argument.value.startswith(("backend", ".")):
                findings.append(
                    Finding(
                        CODE,
                        relpath,
                        node.lineno,
                        f"{name}({argument.value!r}) hides a backend import from Import Linter; "
                        "use an import statement",
                    )
                )
        elif relpath not in DYNAMIC_IMPORT_ALLOWLIST:
            findings.append(
                Finding(
                    CODE,
                    relpath,
                    node.lineno,
                    f"{name}() with a computed module name is outside the reviewed "
                    "dynamic-import boundary; use an import statement",
                )
            )
    return findings
