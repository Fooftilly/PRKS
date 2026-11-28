#!/usr/bin/env python3
"""List the OpenAPI changes that may break an existing client (advisory, #1519).

Compares ``docs/api/openapi.json`` at a base commit with the document the
route table builds now, and reports:

- removed paths and removed operations;
- removed 2xx responses, and 2xx response fields that are removed or no longer
  required;
- request body fields that are newly required, and a request body that is
  newly required.

A field is named by its place in the schema: ``items[].title`` is the
``title`` of each element of ``items``, ``*`` a value of a map. ``$ref`` and
``allOf`` are followed. Each ``oneOf`` / ``anyOf`` alternative is compared
on its own (``{format=bibtex}.missing``), matched by the discriminator
mapping, a shared ``const`` property or the component name. Alternatives
without such a label are listed as not compared. A response alternative
that is dropped, and a request alternative that is added, break no client. Changed types, enums,
formats, parameters and status codes other than removed 2xx responses are
not reported. Parameters stay out because a newly declared header usually
documents a rule the server already enforced (#1451 declared the existing
``PRKS-Library-Epoch`` header on each mutation).

This is advisory before 1.0: the script always exits 0, and the Test Gate
step that runs it MUST NOT fail the pull request.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DOCUMENT = "docs/api/openapi.json"
METHODS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
_MAX_DEPTH = 32
_COMMIT = re.compile(r"[0-9a-f]{7,64}")

Json = dict[str, Any]
INCOMPLETE = "Not compared: alternatives without a label"


@dataclass(frozen=True, order=True)
class Change:
    kind: str
    operation: str
    detail: str = ""

    def render(self) -> str:
        detail = f" {self.detail}" if self.detail else ""
        return f"- **{self.kind}** `{self.operation}`{detail}"


def _resolve(document: Json, node: Any) -> Any:
    seen: set[str] = set()
    while isinstance(node, dict) and isinstance(node.get("$ref"), str):
        ref = node["$ref"]
        if ref in seen or not ref.startswith("#/"):
            return {}
        seen.add(ref)
        target: Any = document
        for part in ref[2:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            target = target.get(part, {}) if isinstance(target, dict) else {}
        node = target
    return node


@dataclass
class FieldMap:
    """The fields of one schema.

    ``fields`` maps each field to whether it is required. A field of one
    ``oneOf`` / ``anyOf`` alternative carries the alternative's label in its
    path (``{format=bibtex}.missing``). ``slots`` maps each place to the
    objects found there: the prefix their fields use, and the names that
    identify them (label, component name, ``const`` properties), so that a
    union and a plain schema can be matched across versions. ``incomplete``
    holds each place whose alternatives have no label. Paths use ``.``
    between all parts (``items.[].title``), with ``.`` and the other path
    characters escaped in names; ``render_path`` tidies them.
    """

    fields: dict[str, bool]
    slots: dict[str, dict[str, set[str]]]
    incomplete: set[str]

    def add_slot(self, place: str, prefix: str, names: set[str]) -> None:
        self.slots.setdefault(place, {}).setdefault(prefix, set()).update(names)

    def absorb(self, other: FieldMap, prefix: str) -> None:
        """Add ``other``, walked at the root, as if it was walked at ``prefix``."""
        for path, required in other.fields.items():
            key = f"{prefix}{path}"
            self.fields[key] = self.fields.get(key, False) or required
        for place, found in other.slots.items():
            for inner, names in found.items():
                self.add_slot(f"{prefix}{place}", f"{prefix}{inner}", names)
        self.incomplete |= {f"{prefix}{place}" for place in other.incomplete}


# A property name or label MUST NOT read as a path separator, an array
# (``[]``), a map value (``*``) or an alternative (``{...}``).
_ESCAPES = {"%": "%25", ".": "%2E", "[": "%5B", "*": "%2A", "{": "%7B"}


def _key(name: str) -> str:
    return "".join(_ESCAPES.get(char, char) for char in name)


def render_path(path: str) -> str:
    text = ""
    for part in path.rstrip(".").split(".") if path else ():
        if part == "[]":
            text += part
        else:
            text += ("." if text else "") + unquote(part)
    return text


def _is_null(document: Json, node: Any) -> bool:
    node = _resolve(document, node)
    return isinstance(node, dict) and node.get("type") == "null" and len(node) <= 2


def _is_object(node: Json) -> bool:
    return node.get("type") == "object" or "properties" in node or "required" in node


def _const_names(body: Any) -> set[str]:
    properties = (body.get("properties") or {}) if isinstance(body, dict) else {}
    return {
        f"{name}={child['const']}"
        for name, child in properties.items()
        if isinstance(child, dict) and "const" in child
    }


def _variant_labels(document: Json, node: Json, branches: list[Any]) -> list[str | None]:
    """A label for each alternative that stays the same across versions.

    The discriminator mapping decides first, then a ``const`` property whose
    value differs in every alternative, then the component name (of the
    items, for an array). A label that two alternatives share is no label.
    """
    raw = node.get("discriminator")
    discriminator: Json = raw if isinstance(raw, dict) else {}
    mapping = discriminator.get("mapping") or {}
    tag = discriminator.get("propertyName")
    values = [_const_values(_resolve(document, branch)) for branch in branches]
    const_name = _distinct_const(values, tag)
    labels: list[str | None] = []
    for branch, branch_values in zip(branches, values):
        ref = branch.get("$ref") if isinstance(branch, dict) else None
        keys = sorted(key for key, target in mapping.items() if ref is not None and target == ref)
        if tag and keys:
            labels.append(f"{tag}={'|'.join(keys)}")
        elif const_name is not None:
            labels.append(f"{const_name}={branch_values[const_name]}")
        else:
            labels.append(_component_label(branch))
    return [label if labels.count(label) == 1 else None for label in labels]


def _distinct_const(values: list[dict[str, str]], tag: str | None) -> str | None:
    """A ``const`` property whose value differs in every alternative."""
    if not values:
        return None
    shared = set.intersection(*(set(v) for v in values))
    distinct = sorted(name for name in shared if len({v[name] for v in values}) == len(values))
    if tag in distinct:
        return tag
    return distinct[0] if distinct else None


def _const_values(body: Any) -> dict[str, str]:
    properties = (body.get("properties") or {}) if isinstance(body, dict) else {}
    return {
        name: str(child["const"])
        for name, child in properties.items()
        if isinstance(child, dict) and "const" in child
    }


def _component_label(branch: Any) -> str | None:
    """``Tag`` for a ``$ref`` to it, ``[Tag]`` for an array of them."""
    if not isinstance(branch, dict):
        return None
    ref = branch.get("$ref")
    if isinstance(ref, str):
        return ref.rsplit("/", 1)[-1]
    if branch.get("type") == "array":
        inner = _component_label(branch.get("items"))
        return None if inner is None else f"[{inner}]"
    return None


def fields(document: Json, schema: Any, chain_required: bool) -> FieldMap:
    """The fields under ``schema``.

    With ``chain_required`` a field is required only when every field above
    it is required too (what a request must send). Otherwise it is required
    when its own object requires it (what a response promises). ``allOf``
    combines its parts, and so do ``$ref`` and the keywords beside it.
    ``oneOf`` and ``anyOf`` keep each alternative apart, except a single
    alternative beside ``null`` with no discriminator (``X | None``), which
    stays inline. A name that the enclosing object requires but does not
    declare applies to each alternative.
    """
    out = FieldMap({}, {}, set())
    _Walker(document, chain_required).walk([(schema, ())], "", True, out)
    return out


Parts = list[tuple[Any, tuple[str, ...]]]


class _Walker:
    """Walks one schema of ``document`` into a ``FieldMap``."""

    def __init__(self, document: Json, chain_required: bool) -> None:
        self.document = document
        self.chain_required = chain_required

    def walk(self, schemas: Parts, prefix: str, parent_required: bool, into: FieldMap) -> None:
        """Walk the schemas that apply together at ``prefix``.

        Each schema keeps its own ``$ref`` ancestry: a reference stops only
        when it repeats on its own path.
        """
        names: set[str] = set()
        parts: list[tuple[Json, tuple[str, ...]]] = []
        for schema, refs in schemas:
            component = _component_label(schema)
            if component is not None:
                into.add_slot(prefix, prefix, {component})
            parts.extend(self.expand(schema, refs, names))
        if any(_is_object(part) for part, _ in parts):
            for part, _ in parts:
                names |= _const_names(part)
            into.add_slot(prefix, prefix, names)
        pending = self.properties(parts, prefix, parent_required, into)
        split = False
        for part, part_refs in parts:
            for key in ("anyOf", "oneOf"):
                split |= self.alternatives(part, key, prefix, parent_required, part_refs, into, pending)
        if not split:
            for name in pending:
                path = f"{prefix}{_key(name)}"
                into.fields[path] = into.fields.get(path, False) or self.required(parent_required, True)
        for key, step in (("items", "[]."), ("additionalProperties", "*.")):
            inner = [(part[key], refs) for part, refs in parts if isinstance(part.get(key), dict)]
            if inner:
                self.walk(inner, f"{prefix}{step}", parent_required, into)

    def required(self, parent_required: bool, own: bool) -> bool:
        return (parent_required and own) if self.chain_required else own

    def expand(self, node: Any, refs: tuple[str, ...], names: set[str]) -> list[tuple[Json, tuple[str, ...]]]:
        """``node``, its ``$ref`` target and every ``allOf`` part under it.

        ``names`` collects the components that the expansion enters.
        """
        if not isinstance(node, dict) or len(refs) > _MAX_DEPTH:
            return []
        ref = node.get("$ref")
        if isinstance(ref, str):
            if ref in refs:
                return []
            names.add(ref.rsplit("/", 1)[-1])
            found = self.expand(_resolve(self.document, {"$ref": ref}), (*refs, ref), names)
            siblings = {key: value for key, value in node.items() if key != "$ref"}
            return found + (self.expand(siblings, refs, names) if siblings else [])
        found = [(node, refs)]
        for part in node.get("allOf") or ():
            found.extend(self.expand(part, refs, names))
        return found

    def properties(
        self,
        parts: list[tuple[Json, tuple[str, ...]]], prefix: str, parent_required: bool, into: FieldMap
    ) -> set[str]:
        """Record the declared properties; return the required names none declares."""
        required: set[str] = set()
        children: dict[str, Parts] = {}
        for part, part_refs in parts:
            required |= {name for name in part.get("required") or () if isinstance(name, str)}
            for name, child in (part.get("properties") or {}).items():
                children.setdefault(name, []).append((child, part_refs))
        for name, schemas in children.items():
            is_required = self.required(parent_required, name in required)
            path = f"{prefix}{_key(name)}"
            into.fields[path] = into.fields.get(path, False) or is_required
            self.walk(schemas, f"{path}.", is_required, into)
        return required - children.keys()

    def alternatives(
        self,
        node: Json,
        key: str,
        prefix: str,
        parent_required: bool,
        refs: tuple[str, ...],
        into: FieldMap,
        pending: set[str],
    ) -> bool:
        """Walk each alternative under its label; true when any applies here."""
        branches = [b for b in node.get(key) or () if not _is_null(self.document, b)]
        context: Parts = [({"required": sorted(pending)}, refs)] if pending else []
        if len(branches) == 1 and not node.get("discriminator"):
            self.walk([(branches[0], refs), *context], prefix, parent_required, into)
            return True
        from_context = {_key(name) for name in pending}
        kept: list[tuple[Any, FieldMap]] = []
        for branch in branches:
            probe = FieldMap({}, {}, set())
            self.walk([(branch, refs), *context], "", parent_required, probe)
            # A component object keeps its identity when it loses its last field.
            named = _component_label(branch) is not None and any(
                _is_object(part) for part, _ in self.expand(branch, refs, set())
            )
            if named or probe.incomplete or probe.fields.keys() - from_context:
                kept.append((branch, probe))
        labels = _variant_labels(self.document, node, [branch for branch, _ in kept])
        for (branch, probe), label in zip(kept, labels):
            if label is None:
                into.incomplete.add(prefix)
                continue
            variant = f"{prefix}{{{_key(label)}}}."
            names = {label, *_const_names(_resolve(self.document, branch))}
            component = _component_label(branch)
            if component is not None:
                names.add(component)
            into.add_slot(prefix, variant, names)
            into.absorb(probe, variant)
        return bool(kept)


def _has_alternatives(found: FieldMap, place: str) -> bool:
    return any(prefix != place for prefix in found.slots.get(place, {}))


def _match(target: FieldMap, place: str, names: set[str]) -> str | None:
    """The object at ``place`` that shares the most of ``names``.

    A tie names no object: a shared ``const`` alone does not tell two
    components apart.
    """
    scores = {
        prefix: len(known & names) for prefix, known in target.slots.get(place, {}).items()
    }
    best = max(scores.values(), default=0)
    winners = [prefix for prefix, score in scores.items() if score == best]
    if not best:
        return None
    return winners[0] if len(winners) == 1 else AMBIGUOUS


DROPPED = "dropped"
UNMATCHED = "unmatched"
AMBIGUOUS = "\0ambiguous"


def locate(path: str, source: FieldMap, target: FieldMap) -> tuple[str | None, str, str]:
    """Where ``path`` of ``source`` lies in ``target``.

    An alternative is matched by any name that identifies it, also when one
    side is a union and the other a plain schema. Without a match the result
    is ``(None, DROPPED)`` when ``target`` has other alternatives, nothing,
    or a plain schema that matches another alternative at that place, else
    ``(None, UNMATCHED)``. The third item is the ``source`` place where the
    match failed.
    """
    parts = path.split(".")
    here, there = "", ""
    for index, part in enumerate(parts):
        if part.startswith("{") and part.endswith("}"):
            mine = f"{here}{part}."
            found, why = _enter_alternative(source, target, here, there, mine)
            if found is None:
                return None, why, mine
            here, there = mine, found
            continue
        if _has_alternatives(target, there) and not _has_alternatives(source, here):
            found = _match(target, there, source.slots.get(here, {}).get(here, set()))
            if found is None or found == AMBIGUOUS:
                return None, UNMATCHED, here
            there = found
        if index == len(parts) - 1:
            return f"{there}{part}", "ok", ""
        here, there = f"{here}{part}.", f"{there}{part}."
    return None, DROPPED, here


def _enter_alternative(
    source: FieldMap, target: FieldMap, here: str, there: str, mine: str
) -> tuple[str | None, str]:
    """The ``target`` prefix of the ``source`` alternative ``mine``."""
    siblings = source.slots.get(here, {})
    found = _match(target, there, _own_names(siblings, mine))
    if found == AMBIGUOUS:
        return None, UNMATCHED
    if found is not None:
        # One target alternative MUST NOT stand for two source alternatives.
        rivals = (prefix for prefix in siblings if prefix not in (here, mine))
        if any(_match(target, there, _own_names(siblings, prefix)) == found for prefix in rivals):
            return None, UNMATCHED
        return found, "ok"
    plain = target.slots.get(there, {}).get(there)
    if plain is None or _has_alternatives(target, there):
        return None, DROPPED
    # The plain schema is another alternative of ``source``.
    others = _match(source, here, plain)
    return None, DROPPED if others not in (None, here, AMBIGUOUS) else UNMATCHED


def _own_names(siblings: dict[str, set[str]], mine: str) -> set[str]:
    """The names of alternative ``mine`` that no sibling shares."""
    names = set(siblings.get(mine) or {unquote(mine.rsplit(".", 2)[-2][1:-1])})
    for prefix, known in siblings.items():
        if prefix != mine:
            names -= known
    return names


def _operations(document: Json) -> dict[tuple[str, str], Json]:
    operations: dict[tuple[str, str], Json] = {}
    for path, item in (document.get("paths") or {}).items():
        item = _resolve(document, item)
        for method in METHODS:
            if isinstance(item.get(method), dict):
                operations[(method, path)] = item[method]
    return operations


def _media_schemas(document: Json, holder: Any) -> dict[str, Any]:
    holder = _resolve(document, holder)
    content = holder.get("content") if isinstance(holder, dict) else None
    return {
        media: entry.get("schema", {})
        for media, entry in (content or {}).items()
        if isinstance(entry, dict)
    }


def _response_changes(old: Json, new: Json, label: str, before: Json, after: Json) -> list[Change]:
    changes: list[Change] = []
    old_responses = before.get("responses") or {}
    new_responses = after.get("responses") or {}
    for status in sorted(old_responses):
        if not str(status).startswith("2"):
            continue
        if status not in new_responses:
            changes.append(Change("Removed 2xx response", label, f"{status}"))
            continue
        old_media = _media_schemas(old, old_responses[status])
        new_media = _media_schemas(new, new_responses[status])
        for media in sorted(old_media):
            was = fields(old, old_media[media], chain_required=False)
            if media not in new_media:
                # A lost media type takes every field away, of each
                # alternative too: no alternative is left to match.
                changes.extend(
                    Change("Removed response field", label, f"{status} `{render_path(path)}`")
                    for path in sorted(was.fields)
                )
                continue
            now = fields(new, new_media[media], chain_required=False)
            changes.extend(_compare_response(label, status, was, now))
    return changes


def _compare_response(label: str, status: str, was: FieldMap, now: FieldMap) -> list[Change]:
    changes: list[Change] = []
    places = set(was.incomplete | now.incomplete)
    for path in sorted(was.fields):
        where, why, place = locate(path, was, now)
        if where is None:
            # A dropped alternative is never sent again; no client breaks.
            if why == UNMATCHED:
                places.add(place)
            continue
        shown = f"{status} `{render_path(path)}`"
        if where not in now.fields:
            changes.append(Change("Removed response field", label, shown))
        elif was.fields[path] and not now.fields[where]:
            changes.append(Change("Response field no longer required", label, shown))
    for place in sorted(places):
        changes.append(Change(INCOMPLETE, label, f"{status} `{render_path(place) or '(body)'}`"))
    return changes


def _request_changes(old: Json, new: Json, label: str, before: Json, after: Json) -> list[Change]:
    changes: list[Change] = []
    old_body = _resolve(old, before.get("requestBody") or {})
    new_body = _resolve(new, after.get("requestBody") or {})
    if new_body.get("required") and not old_body.get("required"):
        changes.append(Change("Request body now required", label))
    old_media = _media_schemas(old, old_body)
    new_media = _media_schemas(new, new_body)
    # A new media type, or a body where there was none, is one more thing a
    # client may send; "Request body now required" covers a required one.
    for media in sorted(old_media.keys() & new_media.keys()):
        was = fields(old, old_media[media], chain_required=True)
        now = fields(new, new_media[media], chain_required=True)
        places = set(was.incomplete | now.incomplete)
        for path in sorted(now.fields):
            if not now.fields[path]:
                continue
            where, why, place = locate(path, now, was)
            if where is None:
                # A new alternative is one more thing a client may send.
                if why == UNMATCHED:
                    places.add(place)
                continue
            if not was.fields.get(where, False):
                changes.append(Change("New required request field", label, f"`{render_path(path)}`"))
        for place in sorted(places):
            changes.append(Change(INCOMPLETE, label, f"request `{render_path(place) or '(body)'}`"))
    return changes


def breaking_changes(old: Json, new: Json) -> list[Change]:
    changes: list[Change] = []
    old_paths = set(old.get("paths") or {})
    new_paths = set(new.get("paths") or {})
    for path in sorted(old_paths - new_paths):
        changes.append(Change("Removed path", path))
    old_ops = _operations(old)
    new_ops = _operations(new)
    for method, path in sorted(old_ops):
        label = f"{method.upper()} {path}"
        if path not in new_paths:
            continue
        if (method, path) not in new_ops:
            changes.append(Change("Removed operation", label))
            continue
        before, after = old_ops[(method, path)], new_ops[(method, path)]
        changes.extend(_response_changes(old, new, label, before, after))
        changes.extend(_request_changes(old, new, label, before, after))
    return changes


def summary(changes: list[Change], base: str) -> str:
    lines = ["### OpenAPI breaking changes (advisory)", ""]
    lines.append(f"`{DOCUMENT}` at `{base}` compared with this change's document.")
    lines.append("")
    breaking = [change for change in changes if change.kind != INCOMPLETE]
    incomplete = [change for change in changes if change.kind == INCOMPLETE]
    if not breaking:
        lines.append("No change found that may break an existing client.")
    else:
        lines.append(
            f"{len(breaking)} change(s) may break an existing client. "
            "This check never fails the pull request."
        )
        lines.append("")
        lines.extend(change.render() for change in breaking)
    if incomplete:
        lines.append("")
        lines.append("The comparison is incomplete here:")
        lines.append("")
        lines.extend(change.render() for change in incomplete)
    return "\n".join(lines) + "\n"


def _git(root: Path, *argv: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(  # nosec B603,B607 - fixed git argv, validated commit id
        ["git", *argv], cwd=root, capture_output=True, check=False
    )


def _commit(root: Path, revision: str) -> str | None:
    """The full id of commit ``revision``; None when this clone lacks it.

    The id MUST start with ``revision``, so a ref that only looks like an
    abbreviated id is refused.
    """
    if not _COMMIT.fullmatch(revision):
        raise ValueError(f"refused revision {revision!r}: it MUST be a hexadecimal commit id")
    parsed = _git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{revision}^{{commit}}")
    commit = parsed.stdout.decode("ascii", "replace").strip()
    return commit if not parsed.returncode and commit.startswith(revision) else None


def _document_at(root: Path, commit: str) -> Json | None:
    """The document at ``commit``; None when that commit has none."""
    if not _COMMIT.fullmatch(commit):
        raise ValueError(f"refused revision {commit!r}: it MUST be a hexadecimal commit id")
    shown = _git(root, "show", "--end-of-options", f"{commit}:{DOCUMENT}")
    if shown.returncode:
        return None
    return json.loads(shown.stdout)


def _current_document() -> Json:
    from backend.api_contract.openapi import openapi_document

    return openapi_document()


def run(argv: list[str] | None = None) -> str:
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--base", help="commit id to compare against (the pull request base SHA)"
    )
    source.add_argument("--old", type=Path, help="the old document as a file")
    parser.add_argument("--new", type=Path, help="the new document (default: build it)")
    args = parser.parse_args(argv)
    if args.old is not None:
        old: Json = json.loads(args.old.read_text(encoding="utf-8"))
        base = str(args.old)
    else:
        from scripts.ci.docs_only import effective_base

        base = effective_base(ROOT, args.base)
        commit = _commit(ROOT, base)
        if commit is None:
            return (
                f"### OpenAPI breaking changes (advisory)\n\nNot compared: commit `{base}` "
                f"is not in this clone. Fetch it (`git fetch origin {base}`) and run again.\n"
            )
        found = _document_at(ROOT, commit)
        if found is None:
            return f"### OpenAPI breaking changes (advisory)\n\nNo `{DOCUMENT}` at `{base}`.\n"
        old = found
    new = json.loads(args.new.read_text(encoding="utf-8")) if args.new else _current_document()
    shown = base[:12] if re.fullmatch(r"[0-9a-fA-F]{40}", base) else base
    return summary(breaking_changes(old, new), shown)


def main(argv: list[str] | None = None) -> int:
    try:
        text = run(argv)
    except SystemExit as exc:
        if exc.code in (0, None):
            raise  # --help
        text = _not_run("the arguments are not valid (see the usage above)")
    except Exception as exc:  # noqa: BLE001 - advisory: report, never fail
        text = _not_run(str(exc))
    print(text, end="")
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        try:
            with open(summary_path, "a", encoding="utf-8") as handle:
                handle.write(text)
        except OSError as exc:
            print(f"::warning::OpenAPI report not added to the job summary: {exc}", file=sys.stderr)
    return 0


def _not_run(reason: str) -> str:
    print(f"::warning::OpenAPI breaking-change report did not run: {reason}")
    return f"### OpenAPI breaking changes (advisory)\n\nThe comparison did not run: {reason}\n"


if __name__ == "__main__":
    raise SystemExit(main())
