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
    between all parts (``items.[].title``); ``render_path`` tidies them.
    """

    fields: dict[str, bool]
    slots: dict[str, dict[str, set[str]]]
    incomplete: set[str]

    def add_slot(self, place: str, prefix: str, names: set[str]) -> None:
        self.slots.setdefault(place, {}).setdefault(prefix, set()).update(names)


def render_path(path: str) -> str:
    return path.replace(".[]", "[]").rstrip(".")


def _is_null(document: Json, node: Any) -> bool:
    node = _resolve(document, node)
    return isinstance(node, dict) and node.get("type") == "null" and len(node) <= 2


def _is_object(node: Json) -> bool:
    return node.get("type") == "object" or "properties" in node or "required" in node


def _object_names(node: Json, parts: list[tuple[Json, tuple[str, ...]]]) -> set[str]:
    """The ``const`` properties and ``allOf`` components that identify an object."""
    names: set[str] = set()
    for part, _ in parts:
        names |= _const_names(part)
    for part in node.get("allOf") or ():
        component = _component_label(part)
        if component is not None:
            names.add(component)
    return names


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
    combines its parts. ``oneOf`` and ``anyOf`` keep each alternative apart,
    except a single alternative beside ``null`` with no discriminator
    (``X | None``), which stays inline.
    """
    out = FieldMap({}, {}, set())
    _Walker(document, chain_required).walk(schema, "", True, (), out)
    return out


class _Walker:
    """Walks one schema of ``document`` into a ``FieldMap``."""

    def __init__(self, document: Json, chain_required: bool) -> None:
        self.document = document
        self.chain_required = chain_required

    def walk(self, node: Any, prefix: str, parent_required: bool, refs: tuple[str, ...], into: FieldMap) -> None:
        if len(refs) > _MAX_DEPTH or not isinstance(node, dict):
            return
        component = _component_label(node)
        if component is not None:
            into.add_slot(prefix, prefix, {component})
        ref = node.get("$ref")
        if isinstance(ref, str):
            if ref in refs:
                return
            self.walk(_resolve(self.document, node), prefix, parent_required, (*refs, ref), into)
            return
        # allOf parts constrain one object together: a part may only add
        # ``required`` to properties that another part declares.
        parts = self.flatten(node, refs)
        if any(_is_object(part) for part, _ in parts):
            into.add_slot(prefix, prefix, _object_names(node, parts))
        self.properties(parts, prefix, parent_required, into)
        items: list[tuple[Any, tuple[str, ...]]] = []
        values: list[tuple[Any, tuple[str, ...]]] = []
        for part, part_refs in parts:
            for key in ("anyOf", "oneOf"):
                self.alternatives(part, key, prefix, parent_required, part_refs, into)
            if isinstance(part.get("items"), dict):
                items.append((part["items"], part_refs))
            if isinstance(part.get("additionalProperties"), dict):
                values.append((part["additionalProperties"], part_refs))
        self.walk_together(items, f"{prefix}[].", parent_required, into)
        self.walk_together(values, f"{prefix}*.", parent_required, into)

    def properties(
        self,
        parts: list[tuple[Json, tuple[str, ...]]], prefix: str, parent_required: bool, into: FieldMap
    ) -> None:
        required: set[str] = set()
        children: dict[str, list[tuple[Any, tuple[str, ...]]]] = {}
        for part, part_refs in parts:
            required |= set(part.get("required") or ())
            for name, child in (part.get("properties") or {}).items():
                children.setdefault(name, []).append((child, part_refs))
        for name, schemas in children.items():
            own = name in required
            is_required = (parent_required and own) if self.chain_required else own
            path = f"{prefix}{name}"
            into.fields[path] = into.fields.get(path, False) or is_required
            self.walk_together(schemas, f"{path}.", is_required, into)

    def walk_together(
        self,
        schemas: list[tuple[Any, tuple[str, ...]]], prefix: str, parent_required: bool, into: FieldMap
    ) -> None:
        """Walk the schemas that several allOf parts give one location as one."""
        if not schemas:
            return
        if len(schemas) == 1:
            self.walk(schemas[0][0], prefix, parent_required, schemas[0][1], into)
            return
        refs = tuple(dict.fromkeys(ref for _, part_refs in schemas for ref in part_refs))
        self.walk({"allOf": [schema for schema, _ in schemas]}, prefix, parent_required, refs, into)

    def flatten(self, node: Json, refs: tuple[str, ...]) -> list[tuple[Json, tuple[str, ...]]]:
        """``node`` and every ``allOf`` part under it, resolved."""
        found = [(node, refs)]
        for part in node.get("allOf") or ():
            part_refs = refs
            ref = part.get("$ref") if isinstance(part, dict) else None
            if isinstance(ref, str):
                if ref in refs or len(refs) >= _MAX_DEPTH:
                    continue
                part_refs = (*refs, ref)
                part = _resolve(self.document, part)
            if isinstance(part, dict):
                found.extend(self.flatten(part, part_refs))
        return found

    def alternatives(
        self,
        node: Json, key: str, prefix: str, parent_required: bool, refs: tuple[str, ...], into: FieldMap
    ) -> None:
        branches = [b for b in node.get(key) or () if not _is_null(self.document, b)]
        if len(branches) == 1 and not node.get("discriminator"):
            self.walk(branches[0], prefix, parent_required, refs, into)
            return
        with_fields = []
        for branch in branches:
            probe = FieldMap({}, {}, set())
            self.walk(branch, "", parent_required, refs, probe)
            if probe.fields or probe.incomplete:
                with_fields.append(branch)
        labels = _variant_labels(self.document, node, with_fields)
        for branch, label in zip(with_fields, labels):
            if label is None:
                into.incomplete.add(prefix)
                continue
            variant = f"{prefix}{{{label}}}."
            names = {label, *_const_names(_resolve(self.document, branch))}
            component = _component_label(branch)
            if component is not None:
                names.add(component)
            into.add_slot(prefix, variant, names)
            self.walk(branch, variant, parent_required, refs, into)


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
    names = set(siblings.get(mine, {mine[len(here) + 1 : -2]}))
    # A name another alternative shares tells nothing apart.
    for prefix, known in siblings.items():
        if prefix != mine:
            names -= known
    found = _match(target, there, names)
    if found == AMBIGUOUS:
        return None, UNMATCHED
    if found is not None:
        return found, "ok"
    plain = target.slots.get(there, {}).get(there)
    if plain is None or _has_alternatives(target, there):
        return None, DROPPED
    # The plain schema is another alternative of ``source``.
    others = _match(source, here, plain)
    return None, DROPPED if others not in (None, here, AMBIGUOUS) else UNMATCHED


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
            # A media type the response no longer has takes its fields away.
            was = fields(old, old_media[media], chain_required=False)
            now = fields(new, new_media.get(media, {}), chain_required=False)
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


def _document_at(root: Path, revision: str) -> Json | None:
    if not _COMMIT.fullmatch(revision):
        raise ValueError(f"refused revision {revision!r}: it MUST be a hexadecimal commit id")
    shown = subprocess.run(  # nosec B603,B607 - fixed git argv, validated commit id
        ["git", "show", "--end-of-options", f"{revision}:{DOCUMENT}"],
        cwd=root,
        capture_output=True,
        check=False,
    )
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
        found = _document_at(ROOT, base)
        if found is None:
            return f"### OpenAPI breaking changes (advisory)\n\nNo `{DOCUMENT}` at `{base}`.\n"
        old = found
    new = json.loads(args.new.read_text(encoding="utf-8")) if args.new else _current_document()
    shown = base[:12] if re.fullmatch(r"[0-9a-fA-F]{40}", base) else base
    return summary(breaking_changes(old, new), shown)


def main(argv: list[str] | None = None) -> int:
    try:
        text = run(argv)
    except Exception as exc:  # noqa: BLE001 - advisory: report, never fail
        text = f"### OpenAPI breaking changes (advisory)\n\nThe comparison did not run: {exc}\n"
        print(f"::warning::OpenAPI breaking-change report did not run: {exc}")
    print(text, end="")
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as handle:
            handle.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
