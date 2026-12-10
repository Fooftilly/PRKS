"""Candidate classifier for the integration freshness status (#1761), run in shadow mode.

The required status still comes from ``integration_freshness.judge``. This
module decides the same question from the content of both sides' changes
and the repository's dependency structure:

- **Substance.** A change counts unless it is proven inert: the metadata of
  an npm manifest, comments in a requirements file, a workflow or action
  whose parsed YAML is equal. Unknown content always counts.
- **Same file.** Both sides change one path (renames at both names).
- **Dependency.** A changed file on one side reaches a changed file on the
  other through imports (Python, JS, TS, TSX, JSX, Vue, ``require``),
  globals and events that classic scripts share, paths that scripts and
  workflows name, or a code file that names a changed data file. Reaching
  is transitive, except that a parent package initializer and an HTTP API
  contract end the walk: importing ``a.b.c`` runs ``a/__init__.py`` but
  does not depend on everything that initializer imports, and a browser
  file depends on the route family and its contract module, not on the
  domain code behind them. A changed npm dependency pin is a changed node
  that its importers reach.
- **Functional module.** Both sides change one domain package
  (``backend/domain/<name>``), one Vue feature folder, or files that the
  E2E selection policy assigns to one browser feature.
- **Shared scope.** A substantive change to a shared input relates to the
  files it can affect: dependency pins, an npm root's toolchain, the
  database schema, the frontend core and Vue bootstrap.
- **Evidence.** A required gate workflow, a local action it uses, or a
  script it runs outside ``continue-on-error`` reporting steps relates to
  every file whose evidence that gate gives.
- **Fallback.** A file whose dependencies cannot be listed (a dynamic
  import, an unresolved specifier, a data file that no code names) relates
  to the other side's changes in its folder module.

Every reason is listed. Any read or parse failure is ``error``.
"""

from __future__ import annotations

import ast
import functools
import json
import posixpath
import re
from collections import deque
from collections.abc import Callable, Collection, Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any

from scripts import build_frontend
from scripts.ci import deploy_scope
from scripts.ci.docs_only import is_approved_markdown, is_audited_config
from tests.e2e import policy as e2e_policy

try:
    import yaml
except ImportError:  # pragma: no cover - the workflow installs the locked PyYAML
    yaml = None  # type: ignore[assignment]

MASTER = "master"
PULL = "this pull request"

# Required gate workflows, each with the files whose evidence its checks give.
GATE_WORKFLOWS: dict[str, str] = {
    ".github/workflows/actionlint.yml": "workflows",
    ".github/workflows/codeql.yml": "any",
    ".github/workflows/deployment-validation.yml": "deployment",
    ".github/workflows/e2e-gate.yml": "e2e",
    ".github/workflows/static-analysis.yml": "any",
    ".github/workflows/test-gate.yml": "any",
}
# Package keys that no build, test or runtime reads (audited in #1761).
MANIFEST_METADATA = frozenset({"author", "bugs", "contributors", "description", "funding", "homepage",
                               "keywords", "repository"})
MANIFEST_DEPENDENCIES = ("dependencies", "optionalDependencies", "peerDependencies")
NPM_ROOTS = ("frontend-app", "tools/frontend-vendor", "tools/pdf-viewer", "tools/research-graph")
# The pages, bundles and browser tests that every npm root's build output reaches.
BUILT_FRONTEND = ("frontend/", "tests/e2e/", "tests/browser/")
E2E_INFRASTRUCTURE = ("e2e-framework", "frontend-build", "shared-frontend-core", "vue-frontend")
PRODUCT = ("backend/", "frontend/", "frontend-app/src/", "prks_app.py") + tuple(f"{root}/src/" for root in NPM_ROOTS)
CODE_SUFFIXES = (".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts", ".vue")
SCRIPT_SUFFIXES = (".sh", ".yml", ".yaml", ".html")
# A bounded read of master's tree; a larger tree fails closed.
MAX_TREE_BYTES = 96 * 1024 * 1024
TEST_LOADER = "loads tests by name"


class Unreadable(Exception):
    """A changed file that exists but cannot be read or parsed."""


class TooLarge(Exception):
    """The comparison exceeds its read budget."""


def counts(path: str, previous: str = "") -> bool:
    """A rename counts when either name does: the old path's removal can matter."""
    return any(name and not (is_approved_markdown(name) or is_audited_config(name)) for name in (path, previous))


def is_code(path: str) -> bool:
    return path.endswith(CODE_SUFFIXES)


def names_paths(path: str) -> bool:
    """A file whose dependencies are the repository paths that it names."""
    return path.endswith(SCRIPT_SUFFIXES) or (
        path.startswith(("scripts/", ".github/")) and "." not in posixpath.basename(path))


def _under(path: str, prefixes: Iterable[str]) -> bool:
    return any(path == prefix or (prefix.endswith("/") and path.startswith(prefix)) for prefix in prefixes)


# ---------------------------------------------------------------------------
# Substance
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Substance:
    inert: bool = False
    packages: frozenset[str] = frozenset()  # changed dependency pins of an npm manifest
    toolchain: bool = True  # anything else that the build reads
    why: str = ""


SUBSTANTIVE = Substance()


def substance(path: str, old: str | None, new: str | None) -> Substance:
    """What a change alters; unknown content is substantive."""
    if old is None or new is None:
        return SUBSTANTIVE
    name = posixpath.basename(path)
    if name == "package.json":
        return _manifest(old, new)
    if name == "package-lock.json":
        return _lockfile(old, new)
    if name.startswith("requirements") and name.endswith(".txt"):
        if _requirement_lines(old) == _requirement_lines(new):
            return Substance(inert=True, why="requirements comments only")
        return SUBSTANTIVE
    if path.startswith(".github/") and path.endswith((".yml", ".yaml")) and yaml is not None:
        before, after = yaml_nodes(old), yaml_nodes(new)
        if before is not None and before == after:
            return Substance(inert=True, why="YAML formatting or comments only")
    return SUBSTANTIVE


def yaml_nodes(text: str) -> Any:
    """The YAML document as tagged nodes with their source scalars, or None when unparsable.

    Plain equality of loaded values would equate ``true`` and ``1``, ``1`` and
    ``1.0``, or ``yes`` and ``true``, which a workflow reads differently.
    """
    root = _compose(text)
    return None if root is None else _node_key(root)


def _compose(text: str) -> Any:
    if yaml is None:
        return None
    try:
        return yaml.compose(text, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        return None


MAX_YAML_NODES = 100_000
MAX_YAML_DEPTH = 200


class _YamlTooLarge(Exception):
    pass


def _load(text: str) -> Any:
    """``text`` loaded; None when unparsable or past the node or depth limit."""
    root = _compose(text)
    if root is None or _node_key(root) is None:
        return None
    assert yaml is not None
    try:
        return yaml.safe_load(text)
    except yaml.YAMLError:
        return None


def _node_key(root: Any) -> Any:
    """``root`` as nested tuples; None past the node or depth limit.

    An alias repeats its anchor's whole subtree, so a few bytes can name
    billions of nodes.
    """
    assert yaml is not None
    scalar, sequence, mapping = yaml.ScalarNode, yaml.SequenceNode, yaml.MappingNode
    left = [MAX_YAML_NODES]

    def key(node: Any, depth: int) -> Any:
        left[0] -= 1
        if left[0] < 0 or depth > MAX_YAML_DEPTH:
            raise _YamlTooLarge
        if isinstance(node, scalar):
            return ("scalar", node.tag, node.value)
        if isinstance(node, sequence):
            return ("sequence", node.tag, tuple(key(item, depth + 1) for item in node.value))
        if isinstance(node, mapping):
            return ("mapping", node.tag, tuple(sorted(((key(k, depth + 1), key(v, depth + 1))
                                                       for k, v in node.value), key=repr)))
        return ("other", repr(node))

    try:
        return key(root, 0)
    except _YamlTooLarge:
        return None


def _same(before: Any, after: Any) -> bool:
    """JSON values equal in type too: ``true`` is not ``1``."""
    return json.dumps(before, sort_keys=True) == json.dumps(after, sort_keys=True)


def _json(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        return None


def _manifest(old: str, new: str) -> Substance:
    before, after = _json(old), _json(new)
    if not (isinstance(before, dict) and isinstance(after, dict)):
        return SUBSTANTIVE
    packages: set[str] = set()
    toolchain = False
    for key in set(before) | set(after):
        if key in MANIFEST_METADATA or _same(before.get(key), after.get(key)):
            continue
        if key in MANIFEST_DEPENDENCIES and isinstance(before.get(key, {}), dict) \
                and isinstance(after.get(key, {}), dict):
            old_pins, new_pins = before.get(key, {}), after.get(key, {})
            packages.update(name for name in set(old_pins) | set(new_pins)
                            if not _same(old_pins.get(name), new_pins.get(name)))
        else:
            toolchain = True
    if not packages and not toolchain:
        return Substance(inert=True, why="package metadata only")
    return Substance(packages=frozenset(packages), toolchain=toolchain)


def _lockfile(old: str, new: str) -> Substance:
    before, after = _json(old), _json(new)
    if not (isinstance(before, dict) and isinstance(after, dict)):
        return SUBSTANTIVE

    def strip(lock: dict[str, Any]) -> dict[str, Any]:
        lock = {key: value for key, value in lock.items() if key not in ("name", "version")}
        packages = lock.get("packages")
        if isinstance(packages, dict) and isinstance(packages.get(""), dict):
            root = {key: value for key, value in packages[""].items() if key not in MANIFEST_METADATA | {"name", "version"}}
            lock["packages"] = {**packages, "": root}
        return lock

    if _same(strip(before), strip(after)):
        return Substance(inert=True, why="lockfile metadata only")
    return SUBSTANTIVE


_REQUIREMENT_COMMENT = re.compile(r"(?:^|\s)#.*")


def _requirement_lines(text: str) -> list[str]:
    # pip reads "#" as a comment only at the start or after whitespace; "url#sha256=..." is not one.
    lines = (_REQUIREMENT_COMMENT.sub("", line).strip() for line in text.splitlines())
    return [line for line in lines if line]


# ---------------------------------------------------------------------------
# Dependency edges
# ---------------------------------------------------------------------------

@dataclass
class Edges:
    strong: set[str] = field(default_factory=set)
    # Reached, but the walk does not continue from it.
    weak: set[str] = field(default_factory=set)
    # A dependency that cannot be listed: the file falls back to its folder.
    dynamic: str = ""


_JS_SPEC = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bexport\s*\*\s*from\s*)(['"])([^'"\s]+)\1""")
_JS_DYNAMIC = re.compile(r"""\b(?:import|require)\s*\(\s*(?!['"])[^)\s]|\bimport\.meta\.glob\b""")
_JS_SUFFIXES = ("", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".json", ".d.ts",
                "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs", "/index.vue")
_NODE_BUILTIN = re.compile(r"(?:node:.*|assert|buffer|child_process|crypto|events|fs|http|https|module|"
                           r"net|os|path|process|readline|stream|url|util|vm|worker_threads|zlib)\Z")
# A build recipe's entry and the classic script it writes into frontend/js.
_RECIPE = re.compile(r"""entry:\s*['"]([^'"]+)['"][^}]*?fileName:\s*['"]([^'"]+)['"]""", re.S)
_GLOBAL_REF = re.compile(r"\b(?:window|globalThis|root|self)\.([A-Za-z_$][\w$]*)")
_GLOBAL_DEF = re.compile(r"\b(?:window|globalThis|root|self)\.([A-Za-z_$][\w$]*)\s*=(?!=)")
_TOP_DECL = re.compile(r"^(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)", re.M)
_TOKEN = re.compile(r"[A-Za-z_$][\w$]*")
_SYMBOL_SUFFIXES = (".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue")
_EVENT = re.compile(r"""(?:CustomEvent|addEventListener|removeEventListener|\$emit|\bemit)\s*\(\s*['"`]([\w.-]*:[\w:.-]+|prks[\w:.-]+)['"`]""")
_API_USE = re.compile(r"""['"`]/api/([a-z0-9][\w-]*)""")
_API_ROUTE = re.compile(r"""\broute\(\s*"[A-Z]+",\s*"/api/([a-z0-9][\w-]*)""")
_ROUTE_BY_NAME = re.compile(r"""\broute\(\s*"[A-Z]+",\s*([A-Za-z_]\w*)""")
_ROUTE_CONSTANT = re.compile(
    r"""^([A-Za-z_]\w*)\s*(?::[^=\n]*)?=\s*(?:f?["']/api/([a-z0-9][\w-]*)|([A-Za-z_]\w*)\s*\+)""", re.M)
_PATH_RUN = re.compile(r"[\w.@/-]+")
_NAMED_EXTENSIONS = frozenset({"py", "sh", "js", "mjs", "ts", "json", "yml", "yaml", "html", "css", "sql", "txt",
                               "toml"})
_WORD = re.compile(r"\w")
_EXTENSION = re.compile(r"[a-z]+")
_USES_ACTION = re.compile(r"""uses['"]?:\s*['"]?\./(\.github/actions/[\w.-]+)""")


def _is_test(path: str) -> bool:
    name = posixpath.basename(path)
    return (path.startswith("tests/") or "/test-support/" in path or ".test." in name or ".stories." in name
            or name.startswith(("test_", "test-setup")))


def _child_programs(path: str, text: str, exists: Callable[[str], bool]) -> set[str]:
    """The build and check programs that a non-product program names, as child processes it can run."""
    if path.startswith(PRODUCT) or _test_program(path):
        return set()
    root = npm_root(path)
    return {name for name in named_paths(path, literal_text(path, text), exists, (root,) if root else ())
            if (is_code(name) or (names_paths(name) and not name.endswith((".yml", ".yaml", ".html"))))
            and not name.startswith(PRODUCT) and not _test_program(name)}


def _test_program(path: str) -> bool:
    """A test that a gate runs, rather than the machinery that runs it."""
    name = posixpath.basename(path)
    return name.startswith("test_") or "selftest" in name or ".test." in name


def _is_es_module(text: str) -> bool:
    return re.search(r"^\s*(?:import\s|export\s)", text, re.M) is not None


def _python_targets(path: str, text: str) -> Iterator[tuple[str, tuple[str, ...]]]:
    """Each imported dotted name and the names it imports from it."""
    try:
        tree = ast.parse(text, filename=path)
    except (SyntaxError, ValueError) as error:
        raise Unreadable(path) from error
    package = posixpath.dirname(path)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name, ()
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                parts = package.split("/") if package else []
                if node.level - 1 > len(parts):
                    continue
                anchor = ".".join(parts[:len(parts) - (node.level - 1)])
                base = ".".join(part for part in (anchor, base) if part)
            yield base, tuple(alias.name for alias in node.names if alias.name != "*")
        elif isinstance(node, ast.Call):
            func = node.func
            name = func.attr if isinstance(func, ast.Attribute) else func.id if isinstance(func, ast.Name) else ""
            if name in ("import_module", "__import__", "loadTestsFromName", "loadTestsFromNames", "discover"):
                argument = node.args[0] if node.args else None
                if name in ("import_module", "__import__") and isinstance(argument, ast.Constant) \
                        and isinstance(argument.value, str) and not argument.value.startswith("."):
                    yield argument.value, ()
                else:
                    yield "", ("<dynamic>" if name in ("import_module", "__import__") else "<tests>",)


def python_edges(path: str, text: str, exists: Callable[[str], bool]) -> Edges:
    edges = Edges()
    for dotted, names in _python_targets(path, text):
        if not dotted:
            if names == ("<dynamic>",):
                edges.dynamic = "dynamic import"
            elif names == ("<tests>",) and not edges.dynamic:
                edges.dynamic = TEST_LOADER
            continue
        parts = dotted.split(".")
        for end in range(1, len(parts)):
            init = "/".join(parts[:end]) + "/__init__.py"
            if exists(init):
                edges.weak.add(init)
        stem = "/".join(parts)
        module = next((candidate for candidate in (stem + ".py", stem + "/__init__.py") if exists(candidate)), None)
        submodules = [found for name in names
                      for found in (f"{stem}/{name}.py", f"{stem}/{name}/__init__.py") if exists(found)]
        if submodules:
            edges.strong.update(submodules)
            if module and module.endswith("__init__.py"):
                edges.weak.add(module)
            # ``from pkg import a, b`` where only some are submodules also reads the package.
            if module and len(submodules) < len(names):
                edges.strong.add(module)
        elif module:
            edges.strong.add(module)
    edges.weak -= edges.strong
    return edges


WEB_ROOT = "frontend"


def npm_root(path: str) -> str | None:
    return next((root for root in NPM_ROOTS if path.startswith(root + "/")), None)


def script_edges(path: str, text: str, exists: Callable[[str], bool],
                 dependencies: Callable[[str], frozenset[str]],
                 generated: Callable[[str], set[str] | None] = lambda target: None) -> Edges:
    edges = Edges()
    folder = posixpath.dirname(path)
    root = npm_root(path)
    for _, spec in _JS_SPEC.findall(text):
        spec = spec.split("?", 1)[0]
        if spec.startswith(".") or (spec.startswith("/") and not spec.startswith("//")):
            target = posixpath.normpath(WEB_ROOT + spec if spec.startswith("/") else posixpath.join(folder, spec))
            stems = [target]
            stem, suffix = posixpath.splitext(target)
            if suffix in (".js", ".jsx", ".mjs"):
                stems.append(stem)
            found = next((s + end for s in stems for end in _JS_SUFFIXES if exists(s + end)), None)
            sources = None if found else generated(target)
            if found:
                edges.strong.add(found)
            elif sources:
                edges.strong.update(sources)
            elif not suffix or suffix in (".js", ".ts", ".vue", ".mjs", ".tsx", ".jsx"):
                edges.dynamic = f"unresolved import {spec}"
        elif spec.startswith("/"):
            continue
        else:
            parts = spec.split("/")
            name = "/".join(parts[:2]) if spec.startswith("@") else parts[0]
            if _NODE_BUILTIN.match(name):
                continue
            if root and name in dependencies(root):
                edges.strong.add(f"npm:{root}:{name}")
            else:
                edges.dynamic = f"unresolved package {name}"
    if _JS_DYNAMIC.search(text):
        edges.dynamic = "dynamic import"
    return edges


_BLOCK_COMMENT = re.compile(r"/\*.*?\*/|<!--.*?-->", re.S)
_LINE_COMMENT = re.compile(r"(?<![:\w'\"`\\])//[^\n]*")
_HASH_COMMENT = re.compile(r"(?:^|(?<=\s))#[^\n]*", re.M)


def literal_text(path: str, text: str) -> str:
    """The parts of a file that a program can act on: no comments, no Python docstrings."""
    if path.endswith(".py"):
        try:
            tree = ast.parse(text, filename=path)
        except (SyntaxError, ValueError):
            return text
        docstrings = {id(node.body[0].value) for node in ast.walk(tree)
                      if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
                      and node.body and isinstance(node.body[0], ast.Expr)
                      and isinstance(node.body[0].value, ast.Constant)}
        return "\n".join(node.value for node in ast.walk(tree)
                         if isinstance(node, ast.Constant) and isinstance(node.value, str)
                         and id(node) not in docstrings)
    if path.endswith((".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".css")):
        return _LINE_COMMENT.sub("", _BLOCK_COMMENT.sub("", text))
    if path.endswith((".html", ".md")):
        return _BLOCK_COMMENT.sub("", text)
    if names_paths(path) or path.endswith((".toml", ".cfg", ".txt")):
        return _HASH_COMMENT.sub("", text)
    return text


def is_tsconfig(path: str) -> bool:
    name = posixpath.basename(path)
    return name.startswith("tsconfig") and name.endswith(".json")


def has_edges(path: str) -> bool:
    """A file whose own text names what it depends on."""
    return is_code(path) or names_paths(path) or is_tsconfig(path)


_JSON_COMMENT = re.compile(r'"(?:[^"\\]|\\.)*"|//[^\n]*|/\*.*?\*/', re.S)


def _ts_glob(pattern: str) -> Callable[[str], object]:
    """TypeScript's ``include`` glob: ``**/`` is any folder depth, zero included; ``*`` and ``?`` stay in one folder."""
    parts = re.split(r"(\*\*/|\*|\?)", pattern)
    wild = {"**/": "(?:[^/]+/)*", "*": "[^/]*", "?": "[^/]"}
    return re.compile("".join(wild.get(part, re.escape(part)) for part in parts) + r"\Z").match


def tsconfig_edges(path: str, text: str, files: Iterable[str], exists: Callable[[str], bool]) -> Edges:
    """The files that a TypeScript config checks (``files``, ``include``) and the config it extends."""
    try:
        config = json.loads(_JSON_COMMENT.sub(lambda m: m.group(0) if m.group(0).startswith('"') else "", text))
    except ValueError:
        config = None
    lists = {key: [config[key]] if key == "extends" and isinstance(config[key], str) else config[key]
             for key in ("files", "include", "extends")
             if isinstance(config, dict) and config.get(key) is not None}
    if not isinstance(config, dict) or not all(
            isinstance(value, list) and all(isinstance(entry, str) for entry in value) for value in lists.values()):
        return Edges(dynamic="unparsable TypeScript config")
    folder = posixpath.dirname(path)
    edges = Edges()

    def under(entry: str) -> str:
        return posixpath.normpath(posixpath.join(folder, entry))

    for entry in [*lists.get("files", []), *lists.get("extends", [])]:
        if exists(under(entry)):
            edges.strong.add(under(entry))
    patterns = [under(entry) for entry in lists.get("include", [])]
    if patterns:
        matches = [_ts_glob(pattern) for pattern in patterns]
        edges.strong.update(name for name in files if is_code(name) and any(
            match(name) or name.startswith(pattern + "/") for match, pattern in zip(matches, patterns)))
    edges.strong.discard(path)
    return edges


def path_tokens(run: str) -> list[str]:
    """The path-shaped tokens of a run of path characters, in one pass.

    Two or more non-empty ``/`` segments are one token. A lone segment gives
    each ``name.ext`` in it that has a known extension.
    """
    tokens: list[str] = []
    chain: list[str] = []
    for segment in [*run.split("/"), ""]:
        if segment:
            chain.append(segment)
            continue
        if len(chain) > 1:
            tokens.append("/".join(chain))
        elif chain:
            pieces = chain[0].split(".")
            rest = pieces[0]
            for tail in pieces[1:]:
                stem = rest.rpartition("@")[2]
                extension = _EXTENSION.match(tail)
                if stem and extension and extension.group() in _NAMED_EXTENSIONS \
                        and not _WORD.match(tail, extension.end()):
                    tokens.append(f"{stem}.{extension.group()}")
                    rest = tail[extension.end():]
                else:
                    rest = tail
        chain = []
    return tokens


def route_families(text: str) -> set[str]:
    """The API route families that a controller serves, with its module-level path constants resolved."""
    families = set(_API_ROUTE.findall(text))
    constants: dict[str, str] = {}
    chained: dict[str, str] = {}
    for name, family, other in _ROUTE_CONSTANT.findall(text):
        if family:
            constants[name] = family
        else:
            chained[name] = other
    unresolved: set[str] = set()
    for start in chained:
        path: list[str] = []
        visited: set[str] = set()
        current = start
        while current in chained and current not in constants and current not in unresolved \
                and current not in visited:
            path.append(current)
            visited.add(current)
            current = chained[current]
        family = constants.get(current)
        for name in path:
            if family:
                constants[name] = family
            else:
                unresolved.add(name)
    families.update(constants[name] for name in _ROUTE_BY_NAME.findall(text) if name in constants)
    return families


def named_paths(path: str, text: str, exists: Callable[[str], bool], bases: Iterable[str] = ()) -> set[str]:
    """Repository paths that a script, workflow or page names, from the root, its folder or ``bases``."""
    folder = posixpath.dirname(path)
    found = set()
    runs = set(_PATH_RUN.findall(text))
    # A lone name with more than one dot, such as tsconfig.classic-sync.json, is one token.
    dotted = {run.strip(".") for run in runs if "/" not in run and run.strip(".").count(".") > 1}
    for token in {token for run in runs for token in path_tokens(run)} | dotted:
        token = token.strip("./") if token.startswith("./") else token
        for candidate in (token, *(posixpath.normpath(posixpath.join(base, token)) for base in (folder, *bases))):
            if candidate != path and exists(candidate):
                found.add(candidate)
                break
    return found


# ---------------------------------------------------------------------------
# The dependency graph of master's tip, with the pull request's files over it
# ---------------------------------------------------------------------------

class Universe:
    """Master's tip: its files, their texts and their dependency edges, read once per tip."""

    def __init__(self, files: Iterable[str], texts: dict[str, str]) -> None:
        self.files = set(files)
        self.texts = texts
        self._edges: dict[str, Edges] = {}
        self._dependencies: dict[str, frozenset[str]] = {}
        self._globals: dict[str, set[str]] | None = None
        self._events: dict[str, set[str]] | None = None
        self._routes: dict[str, set[str]] | None = None
        self._uses: dict[str, tuple[frozenset[str], frozenset[str]]] = {}
        self.sources: frozenset[str] | None = None
        self._harness: dict[str, frozenset[str]] = {}
        self._chunks: dict[str, list[str]] = {}
        self._readers: dict[str, set[str]] = {}
        self._literals: dict[str, str] = {}
        self._names: dict[str, int] | None = None
        self._outputs: dict[str, set[str]] | None = None

    @staticmethod
    def reads(path: str) -> bool:
        """Files whose text the graph needs."""
        return counts(path) and (has_edges(path) or posixpath.basename(path) in ("package.json", "Dockerfile"))

    def dependencies(self, root: str) -> frozenset[str]:
        if root not in self._dependencies:
            manifest = _json(self.texts.get(f"{root}/package.json", "")) or {}
            names: set[str] = set()
            for key in (*MANIFEST_DEPENDENCIES, "devDependencies"):
                section = manifest.get(key) if isinstance(manifest, dict) else None
                if isinstance(section, dict):
                    names.update(section)
            self._dependencies[root] = frozenset(names)
        return self._dependencies[root]

    def edges(self, path: str, text: str | None = None, known: Collection[str] | None = None,
              packages: Callable[[str], frozenset[str]] | None = None) -> Edges:
        """The file's edges; ``text`` judges another version of it, among the ``known`` paths and ``packages``."""
        if text is None:
            if path in self._edges:
                return self._edges[path]
            text = self.texts.get(path)
            if text is None:
                return Edges()
        found = self._parse(path, text, self.files if known is None else known, packages or self.dependencies)
        if known is None and packages is None and path in self.texts and text is self.texts[path]:
            self._edges[path] = found
        return found

    def _parse(self, path: str, text: str, known: Collection[str],
               packages: Callable[[str], frozenset[str]]) -> Edges:
        exists = known.__contains__
        if path.endswith(".py"):
            edges = python_edges(path, text, exists)
        elif is_code(path):
            edges = script_edges(path, text, exists, packages, self.generated)
            edges.strong.update(self._symbol_targets(path, text))
            edges.weak.update(self._api_targets(path, text))
            edges.strong.update(_child_programs(path, text, exists))
        elif is_tsconfig(path):
            edges = tsconfig_edges(path, text, known, exists)
        elif names_paths(path):
            named = named_paths(path, literal_text(path, text), exists)
            # A workflow that names a file checks or passes it; what that file runs is the gate harness's concern.
            edges = Edges(weak=named) if path.startswith(".github/workflows/") else Edges(strong=named)
            for action in _USES_ACTION.findall(text):
                edges.strong.update(name for name in known if name.startswith(action + "/"))
            edges.weak -= edges.strong
        else:
            return Edges()
        edges.strong.discard(path)
        return edges

    def generated(self, target: str) -> set[str] | None:
        """The sources of a build output that is not in Git, from the frontend build's islands and recipes."""
        if self._outputs is None:
            self._outputs = {}
            for island in build_frontend.ISLANDS:
                for output in island.outputs:
                    self._outputs[output] = {name for name in self.files
                                             if name.startswith(island.directory + "/src/")
                                             or name == f"{island.directory}/package.json"}
            for recipe, text in self.texts.items():
                if recipe.startswith("frontend-app/scripts/build-") and recipe.endswith(".mjs"):
                    for entry, file_name in _RECIPE.findall(text):
                        source = f"frontend-app/{entry}"
                        if source in self.files:
                            self._outputs[f"frontend/js/{file_name}"] = {source}
        return next((sources for output, sources in self._outputs.items()
                     if target == output or target.startswith(output + "/")), None)

    def _index(self) -> None:
        globals_: dict[str, set[str]] = {}
        events: dict[str, set[str]] = {}
        routes: dict[str, set[str]] = {}
        for path, text in self.texts.items():
            if path.endswith(_SYMBOL_SUFFIXES):
                defined, named = self.provides(path, text)
                for name in defined:
                    globals_.setdefault(name, set()).add(path)
                for name in named:
                    events.setdefault(name, set()).add(path)
            elif path.startswith("backend/api/") and path.endswith(".py"):
                for segment in route_families(text):
                    routes.setdefault(segment, set()).add(path)
        self._globals, self._events, self._routes = globals_, events, routes

    @staticmethod
    def _defines(path: str, text: str) -> set[str]:
        names = set(_GLOBAL_DEF.findall(text))
        if path.startswith("frontend/") and path.endswith(".js") and not _is_es_module(text):
            names.update(_TOP_DECL.findall(text))
        return names

    @classmethod
    def provides(cls, path: str, text: str) -> tuple[set[str], set[str]]:
        """Globals that the file defines for the product, and the events that it names."""
        if not path.endswith(_SYMBOL_SUFFIXES):
            return set(), set()
        # A test that stubs a global does not define it for the product.
        return (set() if _is_test(path) else cls._defines(path, text)), set(_EVENT.findall(text))

    def symbols(self) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
        """The tip's files by the globals that they define and by the events that they name."""
        if self._globals is None or self._events is None:
            self._index()
        assert self._globals is not None and self._events is not None
        return self._globals, self._events

    def uses(self, path: str, text: str | None = None) -> tuple[frozenset[str], frozenset[str]]:
        """Globals that the file reads and does not define, and the events that it names."""
        tip = text is None or text is self.texts.get(path)
        if tip and path in self._uses:
            return self._uses[path]
        text = self.texts.get(path) if text is None else text
        if text is None:
            return frozenset(), frozenset()
        refs = set(_GLOBAL_REF.findall(text))
        if path.startswith("frontend/") and not _is_es_module(text):
            refs |= set(_TOKEN.findall(text))
        found = frozenset(refs - self._defines(path, text)), frozenset(_EVENT.findall(text))
        if tip:
            self._uses[path] = found
        return found

    def _symbol_targets(self, path: str, text: str) -> set[str]:
        globals_, events = self.symbols()
        refs, named = self.uses(path, text)
        targets: set[str] = set()
        for name in refs:
            targets |= globals_.get(name, set())
        for name in named:
            targets |= events.get(name, set())
        return targets

    def routes(self) -> dict[str, set[str]]:
        """The tip's API controllers by the route families that they serve."""
        if self._routes is None:
            self._index()
        assert self._routes is not None
        return self._routes

    @staticmethod
    def calls(path: str, text: str) -> set[str]:
        """The API route families that a product client file names."""
        if not path.startswith(PRODUCT) or path.startswith("backend/"):
            return set()
        return set(_API_USE.findall(text))

    def _api_targets(self, path: str, text: str) -> set[str]:
        routes = self.routes()
        targets: set[str] = set()
        for segment in self.calls(path, text):
            for controller in routes.get(segment, ()):
                targets.add(controller)
                targets.update(name for name in self.edges(controller).strong
                               if name.startswith("backend/api_contract/"))
        return targets

    def readers(self, path: str) -> set[str]:
        """Files that name a data file by its path or, when distinctive, its file name."""
        if path not in self._readers:
            self._readers[path] = self._find_readers(path)
        return self._readers[path]

    def names(self, path: str, literal: str) -> bool:
        """``literal`` names ``path`` by its path or by a file name that only it has."""
        name = posixpath.basename(path)
        return path in literal or (len(name) >= 8 and "." in name and self._basenames().get(name, 0) <= 1
                                   and name in literal)

    def _find_readers(self, path: str) -> set[str]:
        name = posixpath.basename(path)
        by_path = {reader for reader in self.texts if reader != path and path in self.literal(reader)}
        if len(name) < 8 or "." not in name or self._basenames().get(name, 0) > 1:
            return by_path
        by_name = {reader for reader in self.texts if reader != path and name in self.literal(reader)}
        return by_path | by_name if len(by_name) <= 40 else by_path

    def literal(self, path: str) -> str:
        """The file's text without comments and docstrings: a path cited there is not read."""
        if path not in self._literals:
            self._literals[path] = literal_text(path, self.texts[path])
        return self._literals[path]

    def _basenames(self) -> dict[str, int]:
        if self._names is None:
            self._names = {}
            for name in self.files:
                base = posixpath.basename(name)
                self._names[base] = self._names.get(base, 0) + 1
        return self._names

    def evidence_texts(self, workflow: str) -> list[str]:
        if workflow not in self._chunks:
            text = self.texts.get(workflow)
            self._chunks[workflow] = [] if text is None else _evidence_texts(text)
        return self._chunks[workflow]

    def harness(self, workflow: str) -> frozenset[str]:
        if workflow not in self._harness:
            self._harness[workflow] = harness(self, workflow)
        return self._harness[workflow]

    def image_sources(self) -> frozenset[str] | None:
        if self.sources is None:
            try:
                self.sources = deploy_scope.image_sources(self.texts.get("Dockerfile", ""))
            except deploy_scope.Unbounded:
                return None
        return self.sources


@dataclass(frozen=True)
class Changed:
    path: str
    side: str  # MASTER or PULL
    old: str | None  # the text before, None when added
    new: str | None  # the text after, None when removed
    previous: str = ""  # a rename's old path


@dataclass(frozen=True)
class Reason:
    rule: str
    owner: str  # the side whose change is the cause
    path: str
    other: str
    detail: str = ""

    def short(self) -> str:
        who = "master" if self.owner == MASTER else "PR"
        if self.rule == "same-file":
            return f"both changed {self.path}"
        if self.rule == "dependency":
            return f"{self.other} depends on {who}'s {self.path}"
        if self.rule == "module":
            return f"both changed {self.detail}"
        if self.rule == "evidence":
            return f"{who} changed {self.path} of {self.detail}"
        if self.rule == "fallback":
            return f"{who}'s {self.path} has unlisted dependencies ({self.detail})"
        return f"{who} changed {self.detail} {self.path}"

    def full(self) -> str:
        via = f" via {self.detail}" if self.rule == "dependency" and self.detail else ""
        return f"[{self.rule}] {self.short()}; affects {self.other}{via}"


@dataclass(frozen=True)
class Decision:
    state: str  # success, failure or error
    reasons: tuple[Reason, ...] = ()
    message: str = ""
    inert: tuple[str, ...] = ()

    def description(self, limit: int = 140) -> str:
        if self.state != "failure":
            return self.message[:limit]
        head = f"Update branch ({len(self.reasons)}): "
        parts = [reason.short() for reason in self.reasons]
        text = head + "; ".join(parts)
        if len(text) <= limit:
            return text
        kept: list[str] = []
        for part in parts:
            more = f"; +{len(parts) - len(kept) - 1} more"
            if len(head + "; ".join([*kept, part]) + more) > limit:
                break
            kept.append(part)
        rest = len(parts) - len(kept)
        text = head + "; ".join(kept) + (f"; +{rest} more" if rest else "")
        return text[:limit]


def module(path: str) -> str | None:
    """The functional module that groups files beyond their imports, if any."""
    parts = path.split("/")
    if path.startswith("backend/domain/") and len(parts) > 3:
        return "/".join(parts[:3])
    if path.startswith("frontend-app/src/features/") and len(parts) > 4:
        return "/".join(parts[:4])
    return None


@functools.lru_cache(maxsize=8192)
def features(path: str) -> frozenset[str]:
    """Browser features that the E2E selection policy assigns to a file; never the smoke tier."""
    classified = e2e_policy.classify_affected_path(path)
    if classified["skip"] or set(classified["rules"]) & set(E2E_INFRASTRUCTURE):
        return frozenset()
    return frozenset(classified["features"]) - {"smoke"}


def _names(change: Changed) -> tuple[str, ...]:
    """A change's path, and its old path when it is a rename."""
    return (change.path, change.previous) if change.previous else (change.path,)


def _fallback_module(path: str) -> str:
    """The folder that an unlisted dependency stays within, as the authoritative rule groups it."""
    parts = posixpath.dirname(path).split("/")
    if path.startswith(("backend/", "frontend/", "frontend-app/", "tools/")):
        if len(parts) < 2:
            return path
        deep = path.startswith(("frontend-app/src/features/", "backend/domain/"))
        return "/".join(parts[:4 if deep else 3])
    return posixpath.dirname(path)


def _in_group(path: str, group: str) -> bool:
    """``path`` is in the fallback folder ``group``; the root folder ("") holds only root-level files."""
    if not group:
        return "/" not in path
    return path == group or path.startswith(group + "/")


def _is_manifest(path: str) -> bool:
    name = posixpath.basename(path)
    return name in ("package.json", "package-lock.json") or (name.startswith("requirements") and name.endswith(".txt"))


def _e2e_relevant(path: str) -> bool:
    return not e2e_policy.classify_affected_path(path)["skip"]


def _rule_paths(name: str) -> tuple[str, ...]:
    rule = next(rule for rule in e2e_policy.AFFECTED_RULES if rule["name"] == name)
    return tuple(path[:-2] if path.endswith("/**") else path for path in rule["paths"])


FRONTEND_CORE = _rule_paths("shared-frontend-core")
VUE_BOOTSTRAP = tuple(path for path in _rule_paths("vue-frontend")
                      if posixpath.basename(path) not in ("package.json", "package-lock.json"))
FRONTEND_BUILD = _rule_paths("frontend-build")
TOOLCHAIN_NAMES = ("package-lock.json", "tsconfig.json", "vite.config.ts", "build.mjs", ".npmrc")


class Judge:
    """One pull request against master's newer changes, over master's dependency graph."""

    def __init__(self, universe: Universe, changes: Iterable[Changed]) -> None:
        self.universe = universe
        self.changes = [change for change in changes if counts(change.path, change.previous)]
        self.paths = {side: {c.path for c in self.changes if c.side == side} | {
            c.previous for c in self.changes if c.side == side and c.previous} for side in (MASTER, PULL)}
        self.known = set(universe.files) | self.paths[MASTER] | self.paths[PULL]
        # Names that only the changes know: a deleted module or a removed npm package.
        self.hints: set[str] = set()
        self.pins: dict[str, set[str]] = {}
        self._reparsed: dict[str, Edges] = {}
        # Globals and events that only a changed version defines or names, by the changed path.
        self.globals: dict[str, set[str]] = {}
        self.events: dict[str, set[str]] = {}
        # API route families that only a changed controller version serves, to that controller and its contracts.
        self.routes: dict[str, set[str]] = {}
        self._symbolic: dict[str, Edges] = {}
        self._harnesses: dict[str, frozenset[str]] = {}
        self.overlay: dict[str, Edges] = {}
        self.substance: dict[tuple[str, str], Substance] = {}
        self.dynamic: dict[tuple[str, str], str] = {}
        self.reasons: dict[tuple[str, str, str], Reason] = {}

    def decide(self) -> Decision:
        try:
            return self._decide()
        except Unreadable as error:
            return Decision("error", message=f"Cannot read {error}; update branch or rerun")

    def _decide(self) -> Decision:
        inert = []
        for change in self.changes:
            # A rename moves a path that the other side can still name.
            found = SUBSTANTIVE if change.previous else substance(change.path, change.old, change.new)
            self.substance[(change.side, change.path)] = found
            if found.inert:
                inert.append(f"{change.side}: {change.path} ({found.why})")
        live = {side: [c for c in self.changes if c.side == side and not self.substance[(side, c.path)].inert]
                for side in (MASTER, PULL)}
        if not live[MASTER]:
            return Decision("success", message="Master changed nothing that a check reads since this was tested",
                            inert=tuple(inert))
        if not live[PULL]:
            return Decision("success", message="This pull request changes nothing that a check reads",
                            inert=tuple(inert))
        self._overlay()
        for side, other in ((MASTER, PULL), (PULL, MASTER)):
            self._same_file(live[side], live[other])
            self._modules(live[side], live[other])
            self._shared(live[side], live[other])
            self._evidence(live[side], live[other])
            self._fallback(live[side], live[other])
        self._dependencies(live)
        if self.reasons:
            ordered = sorted(self.reasons.values(), key=lambda r: (_RULE_ORDER.index(r.rule), r.owner, r.path))
            return Decision("failure", tuple(ordered), inert=tuple(inert))
        count = len({c.path for c in live[MASTER]})
        return Decision("success", message=f"Master changed {count} unrelated file(s) since this was tested",
                        inert=tuple(inert))

    def _add(self, rule: str, owner: str, path: str, other: str, detail: str = "") -> None:
        self.reasons.setdefault((rule, owner, path), Reason(rule, owner, path, other, detail))

    def packages(self, root: str) -> frozenset[str]:
        return self.universe.dependencies(root) | self.pins.get(root, set())

    def _overlay(self) -> None:
        """Both versions of every changed file add their edges: a removed import still relates."""
        for name in self.known - self.universe.files:
            stem = posixpath.splitext(posixpath.basename(name))[0]
            self.hints.add(posixpath.basename(posixpath.dirname(name)) if stem == "__init__" else stem)
        for (side, path), found in self.substance.items():
            root = npm_root(path)
            if root and posixpath.basename(path) == "package.json" and found.packages:
                self.pins.setdefault(root, set()).update(found.packages)
                self.hints.update(found.packages)
        tip_globals, tip_events = self.universe.symbols()
        tip_routes = self.universe.routes()
        for change in self.changes:
            for name, text in ((change.previous or change.path, change.old), (change.path, change.new)):
                if text is not None and name.startswith("backend/api/") and name.endswith(".py"):
                    families = route_families(text)
                    contracts = {edge for edge in self.universe.edges(name, text, self.known, self.packages).strong
                                 if edge.startswith("backend/api_contract/")} if families else set()
                    # A family the tip still serves keeps the contracts that only the other version imports.
                    for segment in families:
                        served = set() if change.path in tip_routes.get(segment, ()) else {change.path}
                        if served or contracts:
                            self.routes.setdefault(segment, set()).update(served | contracts)
                defined, named = Universe.provides(name, text or "")
                for symbol in defined:
                    if change.path not in tip_globals.get(symbol, ()):
                        self.globals.setdefault(symbol, set()).add(change.path)
                for symbol in named:
                    if change.path not in tip_events.get(symbol, ()):
                        self.events.setdefault(symbol, set()).add(change.path)
        for change in self.changes:
            # A rename's old text is read as the file it was.
            for name, text in ((change.previous or change.path, change.old), (change.path, change.new)):
                if text is None or not has_edges(name):
                    continue
                edges = self.universe.edges(name, text, self.known, self.packages)
                merged = self.overlay.setdefault(change.path, Edges())
                extra = self._symbol_edges(name, text)
                merged.strong |= edges.strong | (extra.strong - {change.path})
                merged.weak |= edges.weak | (extra.weak - {change.path})
                if edges.dynamic:
                    self.dynamic[(change.side, change.path)] = edges.dynamic
            for name in _names(change):
                if not is_code(name):
                    # A reader takes the bytes, not what the file names in turn.
                    for reader in self.universe.readers(name):
                        self.overlay.setdefault(reader, Edges()).weak.add(name)
        data = {name for change in self.changes for name in _names(change) if not is_code(name)}
        for change in self.changes:
            for version, text in ((change.previous or change.path, change.old), (change.path, change.new)):
                if text is None or not data:
                    continue
                if version.endswith(".py"):
                    # Python joins adjacent string literals: its source text does not bound its constants.
                    literal = self.universe.literal(version) if self.universe.texts.get(version) == text \
                        else literal_text(version, text)
                    named = [name for name in data - {change.path} if self.universe.names(name, literal)]
                else:
                    # Stripping comments only removes text, so the raw text bounds what the literal text names.
                    named = [name for name in data - {change.path} if self.universe.names(name, text)]
                    literal = literal_text(version, text) if named else ""
                for name in named:
                    if self.universe.names(name, literal):
                        self.overlay.setdefault(change.path, Edges()).weak.add(name)

    def neighbours(self, path: str) -> tuple[set[str], set[str]]:
        base = self._unchanged(path) if path in self.universe.files else Edges()
        strong, weak = base.strong, base.weak
        if path in self.universe.files and (self.globals or self.events or self.routes):
            if path not in self._symbolic:
                found = self._symbol_edges(path)
                self._symbolic[path] = Edges(found.strong - {path}, found.weak - {path})
            strong, weak = strong | self._symbolic[path].strong, weak | self._symbolic[path].weak
        extra = self.overlay.get(path)
        if extra is not None:
            strong, weak = strong | extra.strong, weak | extra.weak
        if self.hints:
            # The tip's route edges carry the contracts that the controller imports on the tip only.
            for controller in [name for name in weak if name.startswith("backend/api/") and name.endswith(".py")]:
                weak = weak | {name for name in self._unchanged(controller).strong
                               if name.startswith("backend/api_contract/")}
        return strong, weak

    def _symbol_edges(self, path: str, text: str | None = None) -> Edges:
        """Changed files whose other version defines a global, names an event or serves a route that this text uses."""
        found = Edges()
        if path.endswith(".py") or not is_code(path):
            return found
        refs, named = self.universe.uses(path, text)
        for symbol in refs & self.globals.keys():
            found.strong |= self.globals[symbol]
        for symbol in named & self.events.keys():
            found.strong |= self.events[symbol]
        if self.routes:
            source = self.universe.texts.get(path, "") if text is None else text
            for segment in Universe.calls(path, source) & self.routes.keys():
                found.weak |= self.routes[segment]
        return found

    def _unchanged(self, path: str) -> Edges:
        """Master's edges of a file, read again when its text names something only the changes know."""
        text = self.universe.texts.get(path)
        if not text or not any(hint in text for hint in self.hints):
            return self.universe.edges(path)
        if path not in self._reparsed:
            self._reparsed[path] = self.universe.edges(path, text, self.known, self.packages)
        return self._reparsed[path]

    def _targets(self, side: str, changes: list[Changed]) -> dict[str, str]:
        """Nodes whose reaching relates to ``side``: changed files and changed npm pins, by node."""
        targets = {c.path: c.path for c in changes}
        targets.update({c.previous: c.path for c in changes if c.previous})
        for change in changes:
            found = self.substance[(side, change.path)]
            root = npm_root(change.path)
            if root and posixpath.basename(change.path) == "package.json":
                for name in found.packages:
                    targets[f"npm:{root}:{name}"] = f"{change.path} ({name})"
        return targets

    def _dependencies(self, live: dict[str, list[Changed]]) -> None:
        for side, other in ((MASTER, PULL), (PULL, MASTER)):
            targets = self._targets(side, live[side])
            for node, chain in self._walk([c.path for c in live[other]], targets).items():
                via = " -> ".join(chain[1:-1][:3])
                self._add("dependency", side, targets[node], chain[0], via)

    def _walk(self, starts: list[str], targets: dict[str, str]) -> dict[str, list[str]]:
        """Targets that any start reaches, each with one path from a start to it.

        A weak edge reaches a node without walking on from it, unless a strong
        edge reaches that node too.
        """
        found: dict[str, list[str]] = {}
        # The node a strong edge first reached each walked node from; chains follow these only.
        parent: dict[str, str | None] = {start: None for start in starts}
        queue = deque(starts)

        def chain(node: str, last: str) -> list[str]:
            steps = [node]
            step: str | None = last
            while step is not None:
                steps.append(step)
                step = parent[step]
            return steps[::-1]

        while queue:
            node = queue.popleft()
            strong, weak = self.neighbours(node)
            for nxt in strong:
                if nxt not in parent:
                    parent[nxt] = node
                    queue.append(nxt)
                if nxt in targets and nxt not in found:
                    found[nxt] = chain(nxt, node)
            for nxt in weak:
                if nxt in targets and nxt not in found:
                    found[nxt] = chain(nxt, node)
        return found

    def _same_file(self, side: list[Changed], other: list[Changed]) -> None:
        theirs = {c.path for c in other} | {c.previous for c in other if c.previous}
        for change in side:
            for name in (change.path, change.previous):
                if name and name in theirs:
                    self._add("same-file", MASTER, name, name)

    def _modules(self, side: list[Changed], other: list[Changed]) -> None:
        mine = {}
        for change in side:
            for name in _names(change):
                if module(name):
                    mine.setdefault(module(name), change.path)
        for change in other:
            group = next((module(name) for name in _names(change) if module(name) in mine), None)
            if group:
                self._add("module", side[0].side, mine[group], change.path, group)
        for change in side:
            shared_features = set().union(*(features(name) for name in _names(change)))
            if not shared_features:
                continue
            for theirs in other:
                common = shared_features & set().union(*(features(name) for name in _names(theirs)))
                if common:
                    self._add("module", change.side, change.path, theirs.path, f"feature {sorted(common)[0]}")

    def _scopes(self, change: Changed) -> list[tuple[str, Callable[[str], bool]]]:
        """The shared inputs at either name of a change: a removed input still affects what it fed."""
        return [scope for path in _names(change) if (scope := self._scope(change, path))]

    def _scope(self, change: Changed, path: str) -> tuple[str, Callable[[str], bool]] | None:
        """A shared input's name and the files it can affect."""
        found = self.substance[(change.side, change.path)]
        name = posixpath.basename(path)
        root = npm_root(path)
        if name in ("requirements.txt", "requirements-lock.txt") and "/" not in path:
            sources = self._image_sources()
            return "runtime dependencies", lambda p: p.endswith(".py") or sources is None or \
                deploy_scope.is_relevant(p, sources)
        if path == "requirements-dev.txt":
            return "development dependencies", lambda p: p.endswith(".py") and p.startswith(("tests/", "scripts/")) \
                or p == "run_tests.py"
        if root and (name in TOOLCHAIN_NAMES and path == f"{root}/{name}" or path.startswith(f"{root}/patches/")
                     or name == "package.json" and found.toolchain):
            return f"{root} toolchain", lambda p: p.startswith((root + "/", *BUILT_FRONTEND, "tools/"))
        if path.startswith("backend/db/schema/"):
            return "database schema", lambda p: p.endswith(".py") and p.startswith(("backend/", "tests/", "scripts/")) \
                or p == "prks_app.py" or p.startswith("backend/db/schema/")
        if _under(path, FRONTEND_CORE):
            return "frontend core", lambda p: p.startswith(("frontend/", "frontend-app/", "tests/e2e/",
                                                            *(f"{r}/src/" for r in NPM_ROOTS)))
        if _under(path, VUE_BOOTSTRAP):
            return "Vue bootstrap", lambda p: p.startswith(("frontend-app/", *BUILT_FRONTEND))
        if _under(path, FRONTEND_BUILD):
            return "frontend build", lambda p: p.startswith(("frontend-app/", "tools/", *BUILT_FRONTEND))
        return None

    def _image_sources(self) -> frozenset[str] | None:
        """What any Dockerfile version on either side copies into the image; None when one is unbounded."""
        sources = self.universe.image_sources()
        for change in self.changes:
            if change.path != "Dockerfile" and change.previous != "Dockerfile":
                continue
            for text in (change.old, change.new):
                if text is None or sources is None:
                    continue
                try:
                    sources = sources | deploy_scope.image_sources(text)
                except deploy_scope.Unbounded:
                    sources = None
        return sources

    def _shared(self, side: list[Changed], other: list[Changed]) -> None:
        for change in side:
            for label, affects in self._scopes(change):
                hit = next((theirs.path for theirs in other if any(map(affects, _names(theirs)))), None)
                if hit:
                    self._add("shared", change.side, change.path, hit, label)

    def _domain(self, name: str) -> Callable[[str], bool]:
        if name == "any":
            return lambda p: True
        if name == "workflows":
            return lambda p: p.startswith(".github/")
        if name == "e2e":
            return _e2e_relevant
        sources = self._image_sources()
        return lambda p: sources is None or deploy_scope.is_relevant(p, sources)

    def _evidence(self, side: list[Changed], other: list[Changed]) -> None:
        for change in side:
            for workflow in self._gates_of(change):
                domain = self._domain(GATE_WORKFLOWS[workflow])
                hit = next((theirs.path for theirs in other if any(map(domain, _names(theirs)))), None)
                if hit:
                    self._add("evidence", change.side, change.path, hit, posixpath.basename(workflow))

    def _gates_of(self, change: Changed) -> list[str]:
        gates: set[str] = set()
        for path in _names(change):
            if path in GATE_WORKFLOWS:
                before = evidence_view(change.old) if change.old is not None and not change.previous else None
                if before is not None and change.new is not None and before == evidence_view(change.new):
                    continue
                gates.add(path)
                continue
            gates.update(workflow for workflow in GATE_WORKFLOWS if path in self._harness(workflow))
            if path in deploy_scope.DEPLOYMENT_FILES or path.startswith(deploy_scope.DEPLOYMENT_DIRS):
                gates.add(".github/workflows/deployment-validation.yml")
        return sorted(gates | self._script_gates(change))

    def _script_gates(self, change: Changed) -> set[str]:
        """Gates whose steps run a package script that the change to a manifest defines differently."""
        before = change.previous or change.path
        if "package.json" not in (posixpath.basename(before), posixpath.basename(change.path)):
            return set()
        names = {before, change.path}

        def invoked(chunks: list[str], at: str, version: str | None) -> dict[tuple[str, str], str]:
            def read(path: str) -> str | None:
                if path in names:
                    return version if path == at else None
                return self.universe.texts.get(path)
            return {(manifest, key): script for chunk in chunks for manifest, key, script in npm_scripts(chunk, read)
                    if manifest in names}

        return {workflow for workflow in GATE_WORKFLOWS
                if invoked(chunks := self._npm_texts(workflow), before, change.old)
                != invoked(chunks, change.path, change.new)}

    def _npm_texts(self, workflow: str) -> list[str]:
        """The gate's steps, with the package scripts that its frontend build runs."""
        wrapped = list(WRAPPER_COMMANDS) if BUILD_WRAPPER in self._harness(workflow) else []
        return self.universe.evidence_texts(workflow) + wrapped

    def _harness(self, workflow: str) -> frozenset[str]:
        """The gate's harness, with paths that only the changes know (a deleted or renamed harness file)."""
        if not self.hints:
            return self.universe.harness(workflow)
        if workflow not in self._harnesses:
            self._harnesses[workflow] = harness(self.universe, workflow, self.known.__contains__,
                                                lambda path: set().union(*self.neighbours(path)), self.known)
        return self._harnesses[workflow]

    def _fallback(self, side: list[Changed], other: list[Changed]) -> None:
        for change in side:
            names = _names(change)
            why = self.dynamic.get((change.side, change.path))
            if not why and not any(has_edges(name) or _is_manifest(name) or self.universe.readers(name)
                                   for name in names) \
                    and not self._scopes(change) and not self._gates_of(change):
                why = "no file names it"
            if not why:
                continue
            groups = {_fallback_module(name) for name in names}
            hit = next((theirs.path for theirs in other if any(
                _in_group(name, group) for name in _names(theirs) for group in groups)), None)
            if hit:
                self._add("fallback", change.side, change.path, hit, why)


_RULE_ORDER = ("evidence", "shared", "same-file", "module", "dependency", "fallback")


BUILD_WRAPPER = "scripts/build_frontend.py"
# The scripts that `npm ci` runs, in order, unless it ignores scripts.
CI_SCRIPTS = ("preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare")
# Keep in step with build_frontend.run_island_build.
WRAPPER_COMMANDS = tuple(command for island in build_frontend.ISLANDS for command in (
    f"npm ci {'' if island.lifecycle_scripts else '--ignore-scripts '}--no-audit --no-fund --prefix {island.directory}",
    f"npm run build --prefix {island.directory}",
    *([f"npm run guard --prefix {island.directory}"] if island.guard else [])))
_TOOL_CONFIG = re.compile(r"[\w-]+\.config\.(?:js|mjs|cjs|ts|mts|cts)|tsconfig\.json")
_NPM_COMMAND = re.compile(r"""\bnpm\s+([^;&|"'\\]*)""")
_WORKING_DIRECTORY = re.compile(r'"working-directory":\s*"([^"]+)"')


def npm_scripts(chunk: str, read: Callable[[str], str | None]) -> list[tuple[str, str, str]]:
    """The package scripts that the npm commands in ``chunk`` run: ``pre`` and ``post`` scripts and ``npm ci``'s too.

    Each entry is the manifest path, the script's name and its command. A
    script's own ``npm run`` commands are followed too.
    """
    folder = next(iter(_WORKING_DIRECTORY.findall(chunk)), "")
    found: list[tuple[str, str, str]] = []
    seen: set[tuple[str, tuple[str, ...]]] = set()
    pending = [(folder, command) for command in _NPM_COMMAND.findall(chunk)]
    while pending:
        folder, command = pending.pop()
        words = iter(command.split())
        prefix = folder
        verbs: list[str] = []
        ignores_scripts = False
        for word in words:
            if word == "--":
                break
            if word in ("--prefix", "-C"):
                prefix = posixpath.join(folder, next(words, ""))
            elif word.startswith("--prefix="):
                prefix = posixpath.join(folder, word.split("=", 1)[1])
            elif word in ("--ignore-scripts", "--ignore-scripts=true"):
                ignores_scripts = True
            elif not word.startswith("-"):
                verbs.append(word)
        if verbs[:1] in (["run"], ["run-script"]) and len(verbs) > 1:
            keys: tuple[str, ...] = (f"pre{verbs[1]}", verbs[1], f"post{verbs[1]}")
        elif verbs[:1] in (["test"], ["t"]):
            keys = ("pretest", "test", "posttest")
        elif verbs[:1] == ["ci"] and not ignores_scripts:
            keys = CI_SCRIPTS
        else:
            continue
        manifest = posixpath.normpath(posixpath.join(prefix, "package.json"))
        if (manifest, keys) in seen:
            continue
        seen.add((manifest, keys))
        try:
            scripts = json.loads(read(manifest) or "{}").get("scripts")
        except (ValueError, AttributeError):
            continue
        if not isinstance(scripts, dict):
            continue
        for key in keys:
            script = scripts.get(key)
            if isinstance(script, str):
                found.append((manifest, key, script))
                pending += [(posixpath.dirname(manifest), inner) for inner in _NPM_COMMAND.findall(script)]
    return found


def _script_files(commands: str, read: Callable[[str], str | None], exists: Callable[[str], bool]) -> set[str]:
    """Files that the package scripts which ``commands`` run name."""
    return {path for manifest, _, script in npm_scripts(commands, read)
            for path in named_paths(manifest, script, exists) if has_edges(path)}


def harness(universe: Universe, workflow: str, exists: Callable[[str], bool] | None = None,
            reaches: Callable[[str], set[str]] | None = None, names: Collection[str] | None = None) -> frozenset[str]:
    """Files that a gate workflow's steps run, outside ``continue-on-error`` steps that nothing reads.

    Follows imports and named paths among non-product files; the product
    files themselves relate through the gate's evidence domain instead.
    ``exists``, ``reaches`` and ``names`` (the paths an action folder can hold) default to master's tip.
    """
    exists = exists or universe.files.__contains__
    roots: set[str] = set()
    for chunk in universe.evidence_texts(workflow):
        # Files that a step runs; a data file that a step reads relates through its readers.
        roots |= {path for path in named_paths(workflow, chunk, exists) if has_edges(path)}
        for action in _USES_ACTION.findall(chunk):
            roots.update(name for name in (universe.files if names is None else names) if name.startswith(action + "/"))
        for dotted in re.findall(r"python3?\s+-m\s+([\w.]+)", chunk):
            module_path = dotted.replace(".", "/") + ".py"
            if exists(module_path):
                roots.add(module_path)
        roots |= _script_files(chunk, universe.texts.get, exists)
    seen: set[str] = set()
    configured: set[str] = set()
    queue = deque(sorted(roots))
    while queue:
        path = queue.popleft()
        if path in seen or path.startswith(PRODUCT) or _test_program(path) \
                or (path.startswith(".github/workflows/") and path != workflow) or not has_edges(path):
            continue
        seen.add(path)
        root = npm_root(path)
        if root and root not in configured:
            # Vite, Vitest, ESLint and tsc load these from the folder they run in, without a name.
            configured.add(root)
            queue.extend(sorted(name for name in (universe.files if names is None else names)
                                if posixpath.dirname(name) == root and _TOOL_CONFIG.fullmatch(posixpath.basename(name))))
        if path == BUILD_WRAPPER:
            queue.extend(sorted(set().union(*(_script_files(command, universe.texts.get, exists)
                                              for command in WRAPPER_COMMANDS))))
        if reaches is None:
            edges = universe.edges(path)
            found = edges.strong | edges.weak
        else:
            found = reaches(path)
        # The files that a TypeScript config checks are its input, not machinery: they relate as dependencies.
        queue.extend(found if not is_tsconfig(path) else {name for name in found if is_tsconfig(name)})
    return frozenset(seen)


def _evidence_texts(text: str) -> list[str]:
    """The parts of a workflow or action that can change a check's outcome."""
    flow = _load(text)
    if not isinstance(flow, dict):
        return [text]
    chunks: list[str] = []
    containers = list((flow.get("jobs") or {}).values()) if isinstance(flow.get("jobs"), dict) else []
    if isinstance(flow.get("runs"), dict):
        containers.append(flow["runs"])
    rest = {key: value for key, value in flow.items() if key not in ("jobs", "runs")}
    chunks.append(json.dumps(rest, default=str))
    reporting = _reporting_steps(flow, text)
    if reporting is None:
        return [text]
    for job in containers:
        chunks.append(json.dumps({k: v for k, v in job.items() if k != "steps"}, default=str))
        steps = job.get("steps") or []
        chunks += [json.dumps(step, default=str) for step in steps[:len(steps) - reporting.get(id(job), 0)]]
    return chunks


def _reporting_steps(flow: dict[str, Any], text: str) -> dict[int, int] | None:
    """How many steps at the end of each job (by ``id`` of its mapping) only report; None: unknown shape.

    Such a step continues on error, no step or output reads its ``id``, it
    uploads no artifact that this workflow downloads, and only such steps follow
    it, so it cannot change what the job's checks decide.
    """
    used = set(re.findall(r"""steps\s*(?:\.\s*([\w-]+)\s*\.|\[\s*['"]([\w-]+)['"]\s*\])""", text))
    used = {name for pair in used for name in pair if name}
    containers = list((flow.get("jobs") or {}).values()) if isinstance(flow.get("jobs"), dict) else []
    if isinstance(flow.get("runs"), dict):
        containers.append(flow["runs"])
    # A computed index can name any step.
    if len(re.findall(r"steps\s*\[", text)) > len(re.findall(r"""steps\s*\[\s*(['"])[\w-]+\1\s*\]""", text)):
        return {id(job): 0 for job in containers}
    every_step = [step for job in containers if isinstance(job, dict) for step in job.get("steps") or []]
    if not all(isinstance(job, dict) for job in containers) or not all(isinstance(s, dict) for s in every_step):
        return None
    downloads = [step for step in every_step if str(step.get("uses", "")).startswith("actions/download-artifact")]
    downloaded = {str((step.get("with") or {}).get("name")) for step in downloads}
    downloads_all = any(not (step.get("with") or {}).get("name") for step in downloads)

    def only_reports(step: dict[str, Any]) -> bool:
        if step.get("continue-on-error") is not True or step.get("id") in used:
            return False
        if str(step.get("uses", "")).startswith("actions/upload-artifact"):
            return not downloads_all and str((step.get("with") or {}).get("name")) not in downloaded
        return True

    counts_: dict[int, int] = {}
    for job in containers:
        steps = job.get("steps") or []
        tail = 0
        while tail < len(steps) and only_reports(steps[len(steps) - 1 - tail]):
            tail += 1
        counts_[id(job)] = tail
    return counts_


def evidence_view(text: str) -> Any:
    """A workflow's typed YAML nodes without the steps that only report; None when unknown."""
    root = _compose(text)
    flow = _load(text)
    if yaml is None or not isinstance(flow, dict) or not isinstance(root, yaml.MappingNode):
        return None
    reporting = _reporting_steps(flow, text)
    if reporting is None:
        return None
    jobs: dict[Any, Any] = flow["jobs"] if isinstance(flow.get("jobs"), dict) else {}
    # Anchors share nodes between jobs, so trimmed nodes are copies, never edits.
    for index, (key, value) in enumerate(root.value):
        if key.value == "jobs" and isinstance(value, yaml.MappingNode):
            trimmed = [(name, _without_tail(job, reporting.get(id(jobs.get(name.value)), 0)))
                       for name, job in value.value]
            root.value[index] = (key, yaml.MappingNode(value.tag, trimmed))
        elif key.value == "runs" and isinstance(flow.get("runs"), dict):
            root.value[index] = (key, _without_tail(value, reporting.get(id(flow["runs"]), 0)))
    return _node_key(root)


def _without_tail(container: Any, count: int) -> Any:
    assert yaml is not None
    if not count or not isinstance(container, yaml.MappingNode):
        return container
    return yaml.MappingNode(container.tag, [
        (key, yaml.SequenceNode(value.tag, value.value[:len(value.value) - count]))
        if key.value == "steps" and isinstance(value, yaml.SequenceNode) else (key, value)
        for key, value in container.value])
