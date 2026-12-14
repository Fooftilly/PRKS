"""Render the local Repository Atlas from generated report metadata."""
from __future__ import annotations

from collections import Counter
from html import escape
from pathlib import Path
import re

REPO = "https://github.com/Fooftilly/PRKS"
TEMPLATE = Path(__file__).with_name("repo_viz_dashboard.html")
NAMES = {
    "schema": ("Database schema", "Entity relationships and foreign keys"),
    "uml": ("Python UML", "Class and package diagrams"),
    "swagger": ("API reference", "Offline OpenAPI documentation"),
    "codecharta": ("CodeCharta", "Code size, complexity and Git history"),
    "dependencies": ("Frontend dependencies", "Vue and TypeScript import graphs"),
    "structurizr": ("Structurizr", "Maintained C4 architecture model"),
    "backend-dependencies": ("Backend dependencies", "Python package imports and coupling"),
}
ICONS = {
    "schema": "<svg width=\"21\" height=\"21\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><ellipse cx=\"12\" cy=\"5\" rx=\"8\" ry=\"3\"/><path d=\"M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3\"/></svg>",
    "uml": "<svg width=\"21\" height=\"21\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"8\" y=\"2\" width=\"8\" height=\"6\" rx=\"1\"/><rect x=\"2\" y=\"16\" width=\"8\" height=\"6\" rx=\"1\"/><rect x=\"14\" y=\"16\" width=\"8\" height=\"6\" rx=\"1\"/><path d=\"M12 8v4M6 16v-4h12v4\"/></svg>",
    "swagger": "<svg width=\"21\" height=\"21\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"2\" y=\"4\" width=\"20\" height=\"16\" rx=\"3\"/><path d=\"m9 9-3 3 3 3m6-6 3 3-3 3m-2-8-2 10\"/></svg>",
    "codecharta": "<svg width=\"19\" height=\"19\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M2 22h20M4 22V10h5v12M9 22V3h6v19m0 0V13h5v9M11 7h2m-2 4h2m-2 4h2\"/></svg>",
    "dependencies": "<svg width=\"19\" height=\"19\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"2\" y=\"9\" width=\"6\" height=\"6\" rx=\"1\"/><rect x=\"16\" y=\"2\" width=\"6\" height=\"6\" rx=\"1\"/><rect x=\"16\" y=\"16\" width=\"6\" height=\"6\" rx=\"1\"/><path d=\"M8 12h4m0 0V5h4m-4 7v7h4\"/></svg>",
    "structurizr": "<svg width=\"19\" height=\"19\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\"/><path d=\"M3 9h18M9 9v12M13 13h4m-4 4h4\"/></svg>",
    "backend-dependencies": "<svg width=\"19\" height=\"19\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.65\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"2\" y=\"9\" width=\"6\" height=\"6\" rx=\"1\"/><rect x=\"16\" y=\"2\" width=\"6\" height=\"6\" rx=\"1\"/><rect x=\"16\" y=\"16\" width=\"6\" height=\"6\" rx=\"1\"/><path d=\"M8 12h4m0 0V5h4m-4 7v7h4\"/></svg>"
}
ARROW = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"/></svg>'
COPY = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg>'
GIT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M6 7.5v9m0-2c0-6 12-3 12-6"/></svg>'
SCHEMA_LABELS = {
    "identity.svg": "Identity & access", "works-assets.svg": "Works & assets",
    "people.svg": "People", "organization.svg": "Organization",
    "research.svg": "Research", "documents.svg": "Documents",
    "sync-jobs-recovery.svg": "Sync, jobs & recovery", "derived.svg": "Derived tables",
}
UML_LABELS = {
    "web": "Web & HTTP", "identity": "Identity", "storage": "Storage",
    "sync": "Synchronization", "pdf": "PDF processing",
}


def esc(value):
    return escape(str(value), quote=True)


def copy_button(command, label):
    return (
        f'<button class="copy-button" type="button" data-copy="{esc(command)}" '
        f'aria-label="{esc(label)}" title="{esc(label)}">{COPY}</button>'
    )


def link(path, label, cls=""):
    return f'<a href="{esc(path)}" class="{cls}">{esc(label)}</a>'


def status(state):
    label = {"ready": "Generated", "pending": "Not generated", "stale": "Outdated"}[state]
    return f'<span class="status {state}"><span></span>{label}</span>'


def command_for(target):
    return f"python scripts/repo_viz.py update {target}"


def command_row(target, *, cls="pending-command"):
    command = command_for(target)
    return (f'<div class="{cls}"><code>update {esc(target)}</code>'
            f'{copy_button(command, "Copy generation command")}</div>')


def nav(target, ready):
    name, _ = NAMES[target]
    dot = " is-ready" if ready else ""
    return (f'<a href="#{target}" class="nav-link" data-nav="{target}">'
            f'{ICONS[target]}<span>{esc(name)}</span><span class="nav-dot{dot}"></span></a>')


def pending_card(target):
    name, description = NAMES[target]
    return (
        f'<article class="pending-card" id="{target}" data-state="pending" '
        f'data-search="{esc(target + " " + name + " " + description)}">'
        f'<div class="pending-top"><div class="card-icon subdued">{ICONS[target]}</div>'
        f'<div><h3>{esc(name)}</h3><p>{esc(description)}</p></div>{status("pending")}</div>'
        f'{command_row(target)}</article>'
    )


def commit_link(sha, cls=""):
    if not re.fullmatch(r"[a-f0-9]{40,64}", sha):
        return esc(sha[:12])
    return (f'<a class="{cls}" href="{REPO}/commit/{sha}" title="{sha}">'
            f'{sha[:12]}</a>')


def card_head(target, report, head):
    name, description = NAMES[target]
    sha = report["revision"]
    state = "stale" if head and sha != head else "ready"
    return (
        f'<div class="card-head"><div class="card-icon">{ICONS[target]}</div>'
        f'<div class="card-heading"><h3>{esc(name)}</h3><p>{esc(description)}</p></div>'
        f'{status(state)}</div><div class="card-meta">{GIT}<code>{commit_link(sha)}</code>'
        f'<span class="meta-dot"></span><span>{len(report["files"])} files</span>'
        f'<span class="meta-dot"></span><span>{esc(report["generated"])}</span></div>'
    )


def viewer_button(url, label, command):
    return (
        f'<a href="{url}" class="primary-button">{esc(label)} {ARROW}</a>'
        f'<div class="command-line"><code>repo_viz.py {command}</code>'
        f'{copy_button("python scripts/repo_viz.py " + command, "Copy launch command")}</div>'
    )


def ready_card(target, report, head):
    name, desc = NAMES[target]
    files = report["files"]
    # Key files by basename, never by list position; focused views may be absent.
    paths = {Path(path).name: (path, label) for path, label in files}
    search_terms = [target, name, desc, *[label for _, label in files]]
    header = card_head(target, report, head)
    body = []
    used = set()
    if target == "schema":
        if "overview.svg" in paths:
            path, _ = paths["overview.svg"]
            body.append(
                f'<a class="featured-link" href="{esc(path)}"><span class="feature-icon">'
                f'{ICONS["schema"]}</span><div><strong>Foreign-key overview</strong>'
                f'<small>Complete relationship diagram · SVG</small></div>{ARROW}</a>'
            )
            used.add("overview.svg")
            search_terms.append("Foreign-key overview Complete relationship diagram")
        body.append('<div class="mini-heading">Domain diagrams</div><div class="domain-grid">')
        for filename, label in SCHEMA_LABELS.items():
            if filename in paths:
                path, _ = paths[filename]
                body.append(f'<a href="{esc(path)}" class="domain-link">{esc(label)}{ARROW}</a>')
                used.add(filename)
                search_terms.append(label)
        body.append("</div>")
    elif target == "uml":
        body.append('<div class="mini-heading uml-title">Subsystem diagrams <span>SVG</span></div>'
                    '<table class="uml-table"><thead class="sr-only"><tr><th>Subsystem</th>'
                    '<th>Class diagram</th><th>Package diagram</th></tr></thead><tbody>')
        for key, label in UML_LABELS.items():
            cells = []
            for kind in ("classes", "packages"):
                filename = f"{kind}_{key}.svg"
                if filename in paths:
                    path, _ = paths[filename]
                    cells.append(f'<td><a href="{esc(path)}" class="format-link" '
                                 f'aria-label="{esc(label)} {kind}">{kind.title()} {ARROW}</a></td>')
                    used.add(filename)
                else:
                    cells.append("<td>—</td>")
            if any(f"{kind}_{key}.svg" in paths for kind in ("classes", "packages")):
                body.append(f'<tr><th scope="row">{esc(label)}</th>{"".join(cells)}</tr>')
                search_terms.append(label)
        body.append("</tbody></table>")
    elif target == "swagger":
        actions = viewer_button("http://localhost:8093", "Open Swagger UI", "swagger")
        search_terms.append("Open Swagger UI")
        for path, label in files:
            label = "OpenAPI JSON" if Path(path).name == "openapi.json" else label
            actions += link(path, label, "outline-button")
            search_terms.append(label)
        search = esc(" ".join(search_terms))
        return (
            f'<article class="report-card api-card" id="{target}" data-state="ready" data-search="{search}">'
            f'<div class="api-left">{header}<p class="api-detail">Inspect endpoints and request/response '
            f'models. API execution is disabled.</p></div><div class="api-right">{actions}</div></article>'
        )
    elif target == "structurizr":
        body.append(viewer_button("http://localhost:8092", "Open Structurizr", "serve"))
        search_terms.append("Open Structurizr")
    elif target == "codecharta":
        search_terms.append("CodeCharta Web Studio")
        body.append('<p class="mini-heading">Load the generated map in '
                    '<a href="https://codecharta.com/visualization/app/index.html">CodeCharta Web Studio</a>.</p>')
    rest = [(path, label) for path, label in files if Path(path).name not in used]
    footer = ""
    if target == "schema":
        sources = {"summary.json": "Coverage JSON", "schema.json": "Catalog JSON"}
        footer = '<div class="card-foot"><span>Source data</span>' + "".join(
            link(paths[filename][0], label) for filename, label in sources.items() if filename in paths
        ) + "</div>"
        search_terms.extend(label for filename, label in sources.items() if filename in paths)
        rest = [(path, label) for path, label in rest if Path(path).name not in sources]
    if rest:
        body.append('<div class="mini-heading">Report files</div><div class="domain-grid">' +
                    "".join(f'<a class="domain-link" href="{esc(path)}">{esc(label)}{ARROW}</a>'
                            for path, label in rest) + "</div>")
    if target == "uml":
        footer = '<div class="card-foot"><span>Static structure, not runtime behavior</span></div>'
    search = esc(" ".join(search_terms))
    return (
        f'<article class="report-card" id="{target}" data-state="ready" data-search="{search}">'
        f'{header}<div class="card-content">{"".join(body)}</div>{footer}</article>'
    )


def metrics(ready, pending, head):
    count = len(ready)
    files = [path for report in ready.values() for path, _ in report["files"]]
    extensions = Counter(Path(path).suffix.lstrip(".").upper() or "other" for path in files)
    file_summary = " · ".join(f"{n} {kind} {'file' if n == 1 else 'files'}" for kind, n in sorted(extensions.items()))
    revisions = {report["revision"] for report in ready.values()}
    stale = sum(bool(head and report["revision"] != head) for report in ready.values())
    if len(revisions) == 1:
        revision = commit_link(next(iter(revisions)), "metric-code")
        note = f"All {count} generated groups share this commit"
    elif revisions:
        revision = f"{len(revisions)} revisions"
        note = "Reports were generated separately"
    else:
        revision = "—"
        note = "No reports generated"
    if head:
        note += f"<br>Current HEAD: {commit_link(head)}"
    if stale:
        note += f"<br>{stale} generated groups differ from HEAD"
    progress = "".join('<span class="done"></span>' if i < count else "<span></span>" for i in range(len(NAMES)))
    return (
        f'<div class="metrics"><div class="metric"><div class="metric-label">Generated report groups</div>'
        f'<div class="metric-value">{count} <small>/ {len(NAMES)}</small></div>'
        f'<div class="progress" role="img" aria-label="{count} of {len(NAMES)} report groups generated">{progress}</div>'
        f'<div class="metric-sub">{len(pending)} groups not generated</div></div>'
        f'<div class="metric"><div class="metric-label">Indexed report files</div><div class="metric-value">{len(files)}</div>'
        f'<div class="metric-sub">{esc(file_summary or "No indexed files")}</div></div>'
        f'<div class="metric"><div class="metric-label">Analyzed revision {GIT}</div><div class="metric-value">{revision}</div>'
        f'<div class="metric-sub">{note}</div></div></div>'
    )


def render_dashboard(reports, head=None):
    ready = {target: reports[target] for target in NAMES if target in reports}
    pending = [target for target in NAMES if target not in ready]
    values = {
        "NAV": '<div class="nav-section">Generated reports</div>' + "".join(nav(t, True) for t in ready)
               + '<div class="nav-section">Not generated</div>' + "".join(nav(t, False) for t in pending),
        "METRICS": metrics(ready, pending, head),
        "TOTAL": str(len(NAMES)), "READY": str(len(ready)), "PENDING": str(len(pending)),
        "READY_HIDDEN": "" if ready else " hidden",
        "PENDING_HIDDEN": "" if pending else " hidden",
        "READY_CARDS": "".join(ready_card(t, r, head) for t, r in ready.items()),
        "PENDING_CARDS": "".join(pending_card(t) for t in pending),
    }
    return re.sub(r"@@([A-Z_]+)@@", lambda match: values[match[1]],
                  TEMPLATE.read_text(encoding="utf-8")) + "\n"
