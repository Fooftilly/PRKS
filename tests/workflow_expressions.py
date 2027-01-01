"""Evaluate this repository's own GitHub workflow expressions in unit tests."""
from __future__ import annotations

import re
from typing import Any

_CONTEXTS = (
    ("github.event.pull_request.labels.*.name", "labels"),
    ("github.event.pull_request.user.login", "user"),
    ("needs.e2e-plan.outputs.push_set", "push_set"),
    ("needs.scope.outputs.held", "held"),
    ("matrix.processor", "processor"),
    ("inputs.push_set", "dispatched_push_set"),
    ("inputs.shard_count", "shard_count"),
    ("github.event.label.name", "label"),
    ("github.event.action", "action"),
    ("github.event_name", "event"),
)


def evaluate(expression: str, *, event: str = "pull_request", action: str = "synchronize", labels: tuple[str, ...] = (),
             label: str = "", user: str = "Fooftilly", push_set: str = "", held: str = "",
             dispatched_push_set: bool = False, shard_count: str = "20",
             processor: str = "", values: dict[str, Any] | None = None) -> Any:
    """The value of a workflow expression, with GitHub's operators as Python's. ``values`` names more contexts."""
    code = re.sub(r"^\$\{\{|\}\}$", "", " ".join(expression.split())).strip()
    for source, value in (values or {}).items():
        code = re.sub(rf"{re.escape(source)}(?![\w.-])", repr(value), code)
    for source, target in (*_CONTEXTS, ("&&", " and "), ("||", " or ")):
        code = code.replace(source, target)
    code = re.sub(r"!(?!=)", " not ", code)
    return eval(code, {"__builtins__": {}}, {  # noqa: S307 -- this repository's own workflow text
        "event": event, "action": action, "labels": labels, "label": label, "user": user, "push_set": push_set,
        "held": held, "dispatched_push_set": dispatched_push_set, "shard_count": shard_count,
        "processor": processor,
        "contains": lambda items, item: item in items, "cancelled": lambda: False, "always": lambda: True,
    })
