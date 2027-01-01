"""Run the pinned axe-core on one part of an open PRKS page."""
from __future__ import annotations

import json
from pathlib import Path

FRONTEND_APP = Path(__file__).resolve().parents[2] / "frontend-app"
# The frontend build installs it, and CI keeps it with the build (.github/actions/frontend-build).
AXE_JS = FRONTEND_APP / "node_modules" / "axe-core" / "axe.min.js"
AXE_PIN = json.loads((FRONTEND_APP / "package.json").read_text(encoding="utf-8"))["devDependencies"]["axe-core"]
RULE_TAGS = ("wcag2a", "wcag2aa", "wcag21a", "wcag21aa")

# Axe runs its document rules (language, title) only on a whole document. So the
# shell is the document without its routed content, not the element of the shell.
SHELL = {"exclude": [["#page-content"]]}

_RUN = """async ([context, tags]) => {
    const inside = context.exclude ? context.exclude[0][0] : context;
    if (!document.querySelector(inside)) throw new Error('No element for the axe scan: ' + inside);
    const data = await window.axe.run(context, { runOnly: { type: 'tag', values: tags } });
    const ids = (results) => results.map(result => result.id);
    return {
        version: window.axe.version,
        ran: [...ids(data.passes), ...ids(data.violations), ...ids(data.incomplete)],
        violations: data.violations.map(({ id, impact, help, nodes }) => ({
            id, impact, help, targets: nodes.map(node => node.target.flat().join(' ')),
        })),
    };
}"""


def scan(page, context: str | dict) -> dict:
    """The rules that ran on ``context`` (a selector or an axe context) and their violations."""
    if not page.evaluate("() => !!window.axe"):
        if not AXE_JS.is_file():
            raise RuntimeError("axe-core is not installed. Run python scripts/build_frontend.py first.")
        # The CSP refuses an injected <script>. DevTools evaluation is not subject to it.
        page.evaluate(AXE_JS.read_text(encoding="utf-8") + "\n;undefined")
    result = page.evaluate(_RUN, [context, list(RULE_TAGS)])
    if result["version"] != AXE_PIN:
        raise AssertionError(f"axe-core {result['version']} ran, but frontend-app/package.json pins {AXE_PIN}")
    if not result["ran"]:
        raise AssertionError(f"axe-core ran no rule on {context}")
    return result


def describe(name: str, result: dict) -> list[str]:
    """One line for each violation: the page, the rule and at most three elements."""
    return [
        f"{name}: {found['id']} ({found['impact']}), {found['help']}: "
        + ", ".join(found["targets"][:3]) + (f" and {len(found['targets']) - 3} more" if found["targets"][3:] else "")
        for found in result["violations"]
    ]
