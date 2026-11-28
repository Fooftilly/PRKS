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
``title`` of each element of ``items``, ``*`` a value of a map. ``$ref``,
``anyOf``, ``oneOf`` and ``allOf`` are followed. Changed types, enums,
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


def fields(document: Json, schema: Any, chain_required: bool) -> dict[str, bool]:
    """Each field under ``schema`` -> whether it is required.

    With ``chain_required`` a field is required only when every field above
    it is required too (what a request must send). Otherwise it is required
    when its own object requires it (what a response promises).
    """
    found: dict[str, bool] = {}

    def add(path: str, required: bool) -> None:
        found[path] = found.get(path, False) or required

    def walk(node: Any, prefix: str, parent_required: bool, refs: tuple[str, ...]) -> None:
        if len(refs) > _MAX_DEPTH or not isinstance(node, dict):
            return
        ref = node.get("$ref")
        if isinstance(ref, str):
            if ref in refs:
                return
            walk(_resolve(document, node), prefix, parent_required, (*refs, ref))
            return
        for key in ("anyOf", "oneOf", "allOf"):
            for branch in node.get(key) or ():
                walk(branch, prefix, parent_required, refs)
        required = set(node.get("required") or ())
        for name, child in (node.get("properties") or {}).items():
            own = name in required
            is_required = (parent_required and own) if chain_required else own
            path = f"{prefix}{name}"
            add(path, is_required)
            walk(child, f"{path}.", is_required, refs)
        if isinstance(node.get("items"), dict):
            walk(node["items"], f"{prefix}[].", parent_required, refs)
        if isinstance(node.get("additionalProperties"), dict):
            walk(node["additionalProperties"], f"{prefix}*.", parent_required, refs)

    walk(schema, "", True, ())
    return {path.replace(".[]", "[]"): required for path, required in found.items()}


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
        for media in sorted(old_media.keys() & new_media.keys()):
            was = fields(old, old_media[media], chain_required=False)
            now = fields(new, new_media[media], chain_required=False)
            for path in sorted(was):
                where = f"{status} `{path}`"
                if path not in now:
                    changes.append(Change("Removed response field", label, where))
                elif was[path] and not now[path]:
                    changes.append(Change("Response field no longer required", label, where))
    return changes


def _request_changes(old: Json, new: Json, label: str, before: Json, after: Json) -> list[Change]:
    changes: list[Change] = []
    old_body = _resolve(old, before.get("requestBody") or {})
    new_body = _resolve(new, after.get("requestBody") or {})
    if new_body.get("required") and not old_body.get("required"):
        changes.append(Change("Request body now required", label))
    old_media = _media_schemas(old, old_body)
    new_media = _media_schemas(new, new_body)
    for media in sorted(new_media):
        was = fields(old, old_media.get(media, {}), chain_required=True)
        now = fields(new, new_media[media], chain_required=True)
        for path in sorted(now):
            if now[path] and not was.get(path, False):
                changes.append(Change("New required request field", label, f"`{path}`"))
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
    if not changes:
        lines.append("No change found that may break an existing client.")
    else:
        lines.append(
            f"{len(changes)} change(s) may break an existing client. "
            "This check never fails the pull request."
        )
        lines.append("")
        lines.extend(change.render() for change in changes)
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
