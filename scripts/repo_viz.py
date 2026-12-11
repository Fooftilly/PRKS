#!/usr/bin/env python3
"""Optional, source-only PRKS repository visualizations; never runs PRKS."""
from __future__ import annotations

import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
import gzip
import hashlib
import html
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

REPO = "https://github.com/Fooftilly/PRKS"
REPO_ROOT = Path(__file__).resolve().parents[1]
MODEL = Path("docs/architecture/structurizr")
TOOLS = ("codecharta", "dependencies", "structurizr", "backend-dependencies", "schema", "uml", "swagger")
SOURCE_LINK = re.compile(
    r"https://github\.com/Fooftilly/PRKS/(blob|tree)/@REVISION@/([^\s\"()#]+)"
)
TIMEOUT = 1200
RUN_ID = re.compile(r"[a-f0-9]{12}-[0-9]{8}T[0-9]{12}Z")


class VizError(Exception):
    pass


class MissingTool(VizError):
    """An optional tool or its installed assets are unavailable."""


def tool_env(root: Path) -> dict[str, str]:
    # Analysis tools do not need PRKS credentials or CI tokens. Keep the
    # OS variables required for Windows processes, desktop viewers and Java.
    allowed = {
        "HOME", "PATH", "LANG", "LANGUAGE", "LC_ALL", "TERM", "TMPDIR",
        "JAVA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
        "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
        "XDG_RUNTIME_DIR", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
        "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA",
        "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
    }
    env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
    paths = [
        str(root / "tools/bin"), str(root / "tools/node_modules/.bin"),
        str(Path(sys.executable).parent),
    ]
    if env.get("JAVA_HOME"):
        java_bin = Path(env["JAVA_HOME"]) / "bin"
        if (java_bin / ("java.exe" if sys.platform == "win32" else "java")).is_file():
            paths.append(str(java_bin))
        else:
            # An invalid JAVA_HOME must not break a valid PATH installation.
            del env["JAVA_HOME"]
    env["PATH"] = os.pathsep.join([*paths, env.get("PATH", os.defpath)])
    return env


def run(args, env, *, cwd=None, capture=False, output=None,
        timeout: int | None = TIMEOUT) -> bytes:
    argv = [str(a) for a in args]
    if output is not None:
        with output.open("wb") as stream:
            subprocess.run(argv, env=env, cwd=cwd, stdout=stream,
                           check=True, timeout=timeout)
        return b""
    result = subprocess.run(argv, env=env, cwd=cwd, capture_output=capture,
                            check=True, timeout=timeout)
    return result.stdout or b""


def executable(name, env):
    path = shutil.which(name, path=env["PATH"])
    if not path:
        raise MissingTool(f"Missing {name}; see the optional visualization setup guide.")
    return path


def linked_path(path: Path) -> bool:
    return path.is_symlink() or path.is_junction()


@contextmanager
def update_lock(root: Path):
    """One updater per checkout, released by the OS when its process exits."""
    path = root / ".repo-viz.lock"
    if linked_path(path):
        raise VizError("The local update lock must not be a link.")
    with path.open("a+b") as lock:
        lock.seek(0)
        try:
            if sys.platform == "win32":
                import msvcrt

                # Locking beyond EOF is allowed; no write or stale PID file.
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise VizError("Cannot acquire the visualization update lock; another update may be running.") from exc
        # Closing the file releases either kind of lock, including on failure.
        yield


def npm_tool(root: Path, package: str, command: str, env) -> list[str]:
    """Use a Node entry directly when installed in the optional npm island.

    In particular, avoid passing regexes or paths through Windows .cmd shims.
    The package's published bin entry remains the source of truth.
    """
    directory = root / "tools/node_modules" / package
    manifest = directory / "package.json"
    if manifest.is_file():
        entry = json.loads(manifest.read_text(encoding="utf-8")).get("bin")
        if isinstance(entry, dict):
            entry = entry.get(command)
        if isinstance(entry, str):
            script = (directory / entry).resolve()
            if not script.is_relative_to(directory.resolve()) or not script.is_file():
                raise VizError(f"Invalid npm entry point for {command}")
            with script.open("rb") as stream:
                node_entry = stream.readline(256).startswith(b"#!/usr/bin/env node")
            if script.suffix in {".js", ".mjs", ".cjs"} or node_entry:
                return [executable("node", env), str(script)]
    return [executable(command, env)]


def open_dashboard(index: Path, env):
    # Python selects the desktop browser on Linux, macOS or Windows.
    # Keep the same filtered subprocess environment as the other viewers.
    run([sys.executable, "-I", "-c",
         "import sys, webbrowser; sys.exit(0 if webbrowser.open(sys.argv[1]) else 1)",
         index.resolve().as_uri()], env)


def git(source, env, *args, capture=True) -> bytes:
    # No global filters, Git hooks, remote helpers or inherited Git configuration.
    git_env = {**env, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    return run([executable("git", env), "-c", "core.hooksPath=/dev/null",
                "-c", "core.autocrlf=false", "-c", "core.longpaths=true", "-C", source, *args],
               git_env, capture=capture)


def git_text(source, env, *args) -> str:
    return git(source, env, *args).decode("utf-8").strip()


def tracked_files(repo, sha, env):
    tracked = set()
    for item in git(repo, env, "ls-tree", "-r", "-z", "--full-tree", sha).split(b"\0"):
        if not item:
            continue
        metadata, name = item.split(b"\t", 1)
        mode, kind, _ = metadata.split()
        if mode not in (b"100644", b"100755") or kind != b"blob":
            raise VizError("Analysis requires ordinary tracked files (no symlinks or submodules).")
        path = os.fsdecode(name)
        if path.split("/", 1)[0] in {
            "data", "data_testing", "data_screenshots", "secrets", ".env",
            ".venv", ".repo-viz",
        }:
            raise VizError(f"Refusing to analyze committed local data or tooling: {path}")
        tracked.add(path)
    if not tracked:
        raise VizError("Empty source revision")
    return tracked


def check_snapshot(source, sha, env, tracked):
    if git_text(source, env, "rev-parse", "HEAD") != sha:
        raise VizError("Analysis snapshot changed revision.")
    if git(source, env, "status", "--porcelain=v1", "--untracked-files=all",
           "--ignored=matching", "--ignore-submodules=none"):
        raise VizError("An analyzer changed the source snapshot; no report was published.")
    for path in tracked:
        file = source / path
        if not file.is_file() or file.resolve() != file:
            raise VizError(f"Not an ordinary source file: {path}")


@contextmanager
def source_snapshot(repo, env):
    """Use committed files and history from the current checkout, not its working tree."""
    if Path(git_text(repo, env, "rev-parse", "--show-toplevel")).resolve() != repo:
        raise VizError("Run the repository-owned launcher from a PRKS Git checkout.")
    sha = git_text(repo, env, "rev-parse", "HEAD")
    tracked = tracked_files(repo, sha, env)
    # A short-lived local clone shares Git objects. It has normal .git metadata
    # for CodeCharta's history analysis, but no ignored/untracked working files.
    # No fetch, pull, checkout, or merge is performed in the user's checkout.
    with tempfile.TemporaryDirectory(prefix="prks-viz-") as temporary:
        source = Path(temporary).resolve() / "source"
        git_env = {**env, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        run([executable("git", env), "-c", "core.hooksPath=/dev/null",
             "-c", "core.autocrlf=false", "-c", "core.longpaths=true",
             "clone", "--shared", "--no-checkout", "--single-branch", "--no-tags", "--",
             repo, source], git_env)
        git(source, env, "checkout", "--detach", sha, capture=False)
        check_snapshot(source, sha, env, tracked)
        yield source, sha, tracked


def source_link(sha, path, kind):
    return f"{REPO}/{kind}/{sha}/{path}"


def render_model(source, stage, sha, tracked):
    """Copy the reviewed model from the analyzed revision, not the launcher."""
    prefix = MODEL.as_posix() + "/"
    template = prefix + "workspace.dsl"
    if template not in tracked:
        raise VizError("This revision has no repository-owned Structurizr model.")
    selected = sorted(p for p in tracked if p == template or (
        p.startswith(prefix + "documentation/") or p.startswith(prefix + "decisions/")
    ) and p.endswith(".md"))
    for name in selected:
        rel = Path(name).relative_to(MODEL)
        text = (source / name).read_text(encoding="utf-8")
        for kind, path in SOURCE_LINK.findall(text):
            if kind == "blob":
                exists = path in tracked
            else:
                exists = any(p.startswith(path + "/") for p in tracked)
            if not exists:
                raise VizError(f"Architecture model references missing {kind}: {path}")
        out = stage / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text.replace("@REVISION@", sha), encoding="utf-8")
    for directory in ("documentation", "decisions"):
        if not (stage / directory).is_dir():
            raise VizError(f"Missing model {directory}")
    lines = [
        "# Source inventory", "", f"Revision: [{sha}]({REPO}/commit/{sha}).",
        "", "Counts are tracked files, not lines of code or inferred responsibilities.", "",
    ]
    for heading, parent in (
        ("Backend packages", "backend/"),
        ("Domain packages", "backend/domain/"),
        ("Vue source packages", "frontend-app/src/"),
        ("Classic runtime packages", "frontend/js/"),
    ):
        counts = Counter(p[len(parent):].split("/", 1)[0] for p in tracked
                         if p.startswith(parent) and "/" in p[len(parent):])
        lines.extend([f"## {heading}", "", "| Package | Tracked files |", "| --- | ---: |"])
        for name, count in sorted(counts.items()):
            lines.append(f"| [{name}]({source_link(sha, parent + name, 'tree')}) | {count} |")
        lines.append("")
    lines.extend(["## Database schema files", ""])
    for path in sorted(p for p in tracked if p.startswith("backend/db/schema/") and p.endswith(".sql")):
        lines.append(f"- [{Path(path).name}]({source_link(sha, path, 'blob')})")
    (stage / "documentation/99-source-inventory.md").write_text(
        "\n".join(lines) + "\n", encoding="utf-8")


def java_command(root, env):
    war = root / "tools/structurizr.war"
    if not war.is_file():
        raise MissingTool(f"Missing {war}; see the setup guide.")
    return [executable("java", env), "-jar", war]


# The catalog is the checked-in normalized PostgreSQL schema, not a live DB.
# Sequences appear in its tables map too; they are not entities.
SCHEMA_GROUPS = {
    "identity": r"^(instance|users$|libraries$|library_|sessions$|devices$|login_|bootstrap_)",
    "works-assets": r"^(works$|assets$|manifestation|duplicate_|publisher|citation_style)",
    "people": r"^(person|roles$)",
    "organization": r"^(folder|tag|playlist|saved_view|work_tags$)",
    "research": r"^(argument|concept|position|research_|passage|work_notes$)",
    "documents": r"^(annotation|asset_page_labels$|processing_|remote_images$|object_cleanup)",
    "sync-jobs-recovery": r"^(sync_|entity_revisions$|request_outcomes$|jobs$|backup_|restore_|schema_migrations$)",
}
FOREIGN_KEY = re.compile(r"^FOREIGN KEY \(([^)]+)\) REFERENCES ([a-z_][a-z_0-9]*\.[a-z_][a-z_0-9]*)\(([^)]+)\)")
UML_PACKAGES = {
    "web": "backend.web",
    "identity": "backend.domain.identity",
    "storage": "backend.storage",
    "sync": "backend.sync",
    "pdf": "backend.pdf",
}
BACKEND_PACKAGES = {"backend": "backend", "domain": "backend.domain"}


def schema_entities(catalog):
    if catalog.get("format") != 1 or not isinstance(catalog.get("tables"), dict):
        raise VizError("Unsupported PostgreSQL catalog snapshot format.")
    tables = {}
    for name, table in catalog["tables"].items():
        if table.get("kind") == "sequence":
            continue
        if not isinstance(table.get("columns"), list) or not isinstance(table.get("constraints"), dict):
            raise VizError(f"Incomplete catalog table: {name}")
        tables[name] = table
    if not tables:
        raise VizError("Empty PostgreSQL catalog snapshot.")
    edges = []
    for name, table in sorted(tables.items()):
        for constraint, definition in sorted(table["constraints"].items()):
            if not definition.startswith("FOREIGN KEY"):
                continue
            match = FOREIGN_KEY.match(definition)
            if match is None or match[2] not in tables:
                raise VizError(f"Unsupported foreign-key definition: {name}.{constraint}")
            edges.append((name, match[2], constraint, definition))
    return tables, edges


def schema_dot(tables, edges, seeds, *, detail):
    # Focused views add referenced neighbors, not every table referring to a
    # shared Library or identity table. The overview includes all constraints.
    visible = set(seeds)
    visible.update(dst for src, dst, _, _ in edges if src in seeds)
    lines = [
        "digraph schema {",
        'graph [rankdir=LR, bgcolor="white", overlap=false, splines=polyline];',
        'node [fontname="sans-serif", shape=plain];',
        'edge [fontname="sans-serif", fontsize=9, color="#64748b"];',
    ]
    for name in sorted(visible):
        table = tables[name]
        columns = table["columns"]
        color = "#dbeafe" if name.startswith("prks.") else "#dcfce7"
        if name not in seeds:
            color = "#e5e7eb"
        label = [
            '<TABLE BORDER="1" CELLBORDER="0" CELLSPACING="0" CELLPADDING="4">',
            f'<TR><TD BGCOLOR="{color}"><B>{html.escape(name)}</B></TD></TR>',
        ]
        if detail:
            for col in columns:
                field = html.escape(col["name"])
                kind = html.escape(col["type"])
                required = " NOT NULL" if col["not_null"] else ""
                label.append(f'<TR><TD ALIGN="LEFT">{field}: {kind}{required}</TD></TR>')
        label.append("</TABLE>")
        lines.append(f"{json.dumps(name)} [label=<{''.join(label)}>];")
    for src, dst, constraint, definition in edges:
        if src in visible and dst in visible and (src in seeds or dst in seeds):
            tooltip = json.dumps(f"{constraint}: {definition}", ensure_ascii=False)
            label = f", label={json.dumps(constraint)}" if detail else ""
            lines.append(f"{json.dumps(src)} -> {json.dumps(dst)} [tooltip={tooltip}{label}];")
    return "\n".join([*lines, "}"]) + "\n"


def render_schema(source, stage, env):
    dot = executable("dot", env)
    snapshot = source / "backend/db/schema/snapshot.json"
    catalog = json.loads(snapshot.read_text(encoding="utf-8"))
    tables, edges = schema_entities(catalog)
    views = {"overview": set(tables), "derived": {name for name in tables if name.startswith("derived.")}}
    for group, pattern in SCHEMA_GROUPS.items():
        views[group] = {name for name in tables if name.startswith("prks.")
                        and re.match(pattern, name.split(".", 1)[1])}
    for name, seeds in views.items():
        if not seeds:
            continue
        dot_path = stage / f"{name}.dot"
        dot_path.write_text(schema_dot(tables, edges, seeds, detail=name != "overview"), encoding="utf-8")
        run([dot, "-Tsvg", dot_path, "-o", stage / f"{name}.svg"], env)
    shutil.copyfile(snapshot, stage / "schema.json")
    (stage / "summary.json").write_text(json.dumps({
        "tables": len(tables), "foreign_keys": len(edges),
        "views": {name: sorted(seeds) for name, seeds in views.items() if seeds},
        "note": "Arrows are catalog foreign keys, not inferred relationships. Sequences are excluded.",
    }, indent=2) + "\n", encoding="utf-8")


def python_source_env(source, env):
    # Import analysis resolves the snapshot, never a dirty backend on PYTHONPATH.
    return {**env, "PYTHONPATH": str(source), "PYTHONDONTWRITEBYTECODE": "1"}


def render_backend_dependencies(source, stage, env):
    linter = executable("import-linter", env)
    dot = executable("dot", env)
    with tempfile.TemporaryDirectory(prefix="prks-import-graph-") as scratch:
        for name, package in BACKEND_PACKAGES.items():
            output = stage / f"{name}.dot"
            run([linter, "drawgraph", package, "--show-import-totals",
                 "--show-module-counts", "--show-cycle-breakers"],
                python_source_env(source, env), cwd=scratch, output=output)
            run([dot, "-Tsvg", output, "-o", stage / f"{name}.svg"], env)


def render_uml(source, stage, env):
    pyreverse = executable("pyreverse", env)
    executable("dot", env)
    with tempfile.TemporaryDirectory(prefix="prks-pyreverse-") as scratch:
        for name, package in UML_PACKAGES.items():
            folder = source / package.replace(".", "/")
            if not folder.is_dir():
                raise VizError(f"Missing UML source package: {package}")
            run([pyreverse, "--output", "svg", "--output-directory", stage,
                 "--project", name, "--module-names=y", "--colorized",
                 "--source-roots", source, folder],
                python_source_env(source, env), cwd=scratch)
            for kind in ("classes", "packages"):
                path = stage / f"{kind}_{name}.svg"
                if not path.is_file() or not path.stat().st_size:
                    raise VizError(f"Pyreverse did not produce {path.name}")


SWAGGER_ASSETS = ("swagger-ui-bundle.js", "swagger-ui.css",
                  "swagger-ui-bundle.js.LICENSE.txt", "NOTICE")


def swagger_assets(repo, source):
    pin = json.loads((source / "tools/frontend-vendor/package.json").read_text(
        encoding="utf-8"))["dependencies"]["swagger-ui-dist"]
    installed = repo / "tools/frontend-vendor/node_modules/swagger-ui-dist"
    if (installed / "package.json").is_file():
        version = json.loads((installed / "package.json").read_text(encoding="utf-8"))["version"]
        if version == pin and all((installed / name).is_file() for name in SWAGGER_ASSETS):
            return installed
    # Packaged assets may exist even when npm dependencies have been removed.
    # PRKS's existing vendor build records the exact version and both hashes.
    built = repo / "frontend/vendor/swagger-ui"
    if (built / "VERSION").is_file():
        lines = (built / "VERSION").read_text(encoding="utf-8").splitlines()
        if lines and lines[0] == pin and all((built / name).is_file() for name in SWAGGER_ASSETS):
            for name, prefix in (("swagger-ui-bundle.js", "sha256-js: "),
                                 ("swagger-ui.css", "sha256-css: ")):
                digest = hashlib.sha256((built / name).read_bytes()).hexdigest()
                if prefix + digest not in lines:
                    break
            else:
                return built
    raise MissingTool("Matching Swagger UI assets are unavailable; install the existing frontend vendor lockfile.")


def render_swagger(repo, source, stage):
    assets = swagger_assets(repo, source)
    for name in SWAGGER_ASSETS:
        shutil.copyfile(assets / name, stage / name)
    for name in ("LICENSE", "LICENSE.md", "LICENSE.txt", "license"):
        if (assets / name).is_file():
            shutil.copyfile(assets / name, stage / "LICENSE")
            break
    spec = json.loads((source / "docs/api/openapi.json").read_text(encoding="utf-8"))
    if not spec.get("openapi") or not isinstance(spec.get("paths"), dict):
        raise VizError("Invalid checked-in OpenAPI document.")
    # Keep data in an external script. Do not fetch an API, a remote
    # validator, or a spec from the running application.
    (stage / "openapi.json").write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")
    (stage / "swagger-init.js").write_text(
        "window.SwaggerUIBundle({dom_id: '#swagger-ui', spec: JSON.parse("
        + json.dumps(json.dumps(spec)) + "), deepLinking: true, validatorUrl: null, "
        "supportedSubmitMethods: [], persistAuthorization: false, queryConfigEnabled: false});\n",
        encoding="utf-8",
    )
    (stage / "index.html").write_text(
        """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>PRKS offline API reference</title>
<link rel="stylesheet" href="swagger-ui.css"></head><body>
<h1>PRKS API reference (read-only snapshot)</h1>
<p>Request execution is disabled. This viewer does not connect to a PRKS instance.</p>
<div id="swagger-ui"></div><script src="swagger-ui-bundle.js"></script>
<script src="swagger-init.js"></script></body></html>
""", encoding="utf-8",
    )


@contextmanager
def storybook_modules(modules: Path, link: Path, env):
    # Windows NTFS directory junctions do not need symbolic-link privileges.
    # Node is already required for Storybook. Remove the link, never its target.
    if sys.platform == "win32":
        run([executable("node", env), "-e",
             "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')",
             modules.resolve(), link], env)
    else:
        link.symlink_to(modules.resolve(), target_is_directory=True)
    try:
        yield
    finally:
        if link.is_junction():
            link.rmdir()
        elif link.is_symlink():
            link.unlink()


def launch_source_viewer(repo, command, env):
    # These viewers remain in the foreground; closing the command cleans up
    # the disposable source snapshot. They do not run the PRKS server.
    if command == "explore":
        tool = executable("import-linter", env)
    elif command == "gource":
        tool = executable("gource", env)
    elif command == "storybook":
        tool = executable("npm", env)
    else:
        raise VizError(f"Unknown source viewer: {command}")
    with source_snapshot(repo, env) as (source, sha, tracked):
        print(f"{command}: source revision {sha[:12]}", flush=True)
        if command == "explore":
            with tempfile.TemporaryDirectory(prefix="prks-import-explorer-") as scratch:
                run([tool, "explore", "backend"], python_source_env(source, env),
                    cwd=scratch, timeout=None)
        elif command == "gource":
            run([tool, "--path", source], env, cwd=source, timeout=None)
        else:
            front = source / "frontend-app"
            existing = repo / "frontend-app"
            modules = existing / "node_modules"
            if not (modules / "storybook/package.json").is_file():
                raise MissingTool("Run npm ci in frontend-app to install the existing Storybook dependencies.")
            if (front / "package-lock.json").read_bytes() != (existing / "package-lock.json").read_bytes():
                raise VizError("Frontend lockfile differs from committed HEAD. Select the matching revision first.")
            # Use the existing installed dependency island, not working-tree
            # frontend sources. Vite may write its normal dependency caches.
            with storybook_modules(modules, front / "node_modules", env):
                print("Building the existing Storybook catalogue from the snapshot...", flush=True)
                run([tool, "run", "build-storybook"], env, cwd=front)
            output = front / "storybook-static"
            if not (output / "iframe.html").is_file():
                raise VizError("Storybook did not produce its static catalogue.")
            serve_static(output, 6006, "Storybook", env)


def serve_static(directory, port, label, env):
    if linked_path(directory) or directory.resolve() != directory:
        raise VizError(f"{label} directory is linked; refusing to serve it.")
    if not (directory / "index.html").is_file():
        raise VizError(f"{label} has no generated index.")
    # Serve generated assets only, not source files or linked local directories.
    if any(linked_path(path) for path in directory.rglob("*")):
        raise VizError(f"{label} output contains a symlink; refusing to serve it.")
    print(f"{label}: http://localhost:{port}", flush=True)
    run([sys.executable, "-I", "-m", "http.server", str(port),
         "--bind", "127.0.0.1", "--directory", directory],
        env, cwd=directory, timeout=None)


def launch_swagger(root, env):
    directory = latest_report(root / "reports", "swagger")
    if directory is None or not (directory / "index.html").is_file():
        raise VizError("Generate the Swagger report first (update swagger).")
    serve_static(directory, 8093, "Read-only Swagger UI", env)


def generate(root, source, stage, sha, tracked, target, env):
    if target == "structurizr":
        command = java_command(root, env)
        render_model(source, stage, sha, tracked)
        workspace = stage / "workspace.dsl"
        run([*command, "validate", "-workspace", workspace], env, cwd=stage)
        run([*command, "inspect", "-workspace", workspace, "-severity", "error,warning"],
            env, cwd=stage)
    elif target == "codecharta":
        output = stage / "prks.cc.json.gz"
        run([*npm_tool(root, "codecharta-analysis", "ccsh", env),
             "analyse", source, "-o", output], env, cwd=root)
        with gzip.open(output, "rt", encoding="utf-8") as stream:
            if not json.load(stream):
                raise VizError("CodeCharta produced an empty map")
    elif target == "dependencies":
        front = source / "frontend-app"
        cruise = npm_tool(root, "dependency-cruiser", "dependency-cruiser", env)
        fmt = npm_tool(root, "dependency-cruiser", "depcruise-fmt", env)
        dot = executable("dot", env)
        graph = stage / "vue-dependencies.json"
        args = [*cruise, "src", "--no-config", "--no-cache", "--ts-config",
                "tsconfig.json", "--ts-pre-compilation-deps", "--include-only",
                "^src/", "--exclude", r"\.(test|spec|stories)\.[^.]+$"]
        run([*args, "--output-type", "json"], env, cwd=front, output=graph)
        modules = json.loads(graph.read_text(encoding="utf-8")).get("modules")
        if not modules:
            raise VizError("dependency-cruiser returned no modules")
        for name, options in (
            ("vue-architecture", ["--collapse", "2"]),
            ("vue-sync", ["--focus", "^src/sync/"]),
            ("vue-workspace", ["--focus", "^src/(workspace|workspace-shell|routing)/"]),
            ("vue-api", ["--focus", "^src/api/"]),
        ):
            dot_file = stage / (name + ".dot")
            run([*fmt, *options, "--output-type", "dot", graph], env, cwd=front, output=dot_file)
            run([dot, "-Tsvg", dot_file, "-o", stage / (name + ".svg")], env)
            dot_file.unlink()
        run([*args, "--collapse", "2", "--output-type", "dot-webpage"], env,
            cwd=front, output=stage / "vue-interactive.html")
        for path in stage.iterdir():
            if path.is_file() and not path.stat().st_size:
                raise VizError(f"Empty dependency report: {path.name}")
    elif target == "backend-dependencies":
        render_backend_dependencies(source, stage, env)
    elif target == "schema":
        render_schema(source, stage, env)
    elif target == "uml":
        render_uml(source, stage, env)
    elif target == "swagger":
        render_swagger(root.parent, source, stage)
    else:
        raise VizError(f"Unknown report: {target}")
    (stage / "revision.txt").write_text(sha + "\n", encoding="utf-8")


REPORT_LINKS = {
    "codecharta": [("prks.cc.json.gz", "CodeCharta map (load into Web Studio)")],
    "dependencies": [
        ("vue-interactive.html", "Interactive Vue graph"),
        ("vue-architecture.svg", "Folder-level graph"),
        ("vue-sync.svg", "Synchronization graph"),
        ("vue-workspace.svg", "Workspace and routing graph"),
        ("vue-api.svg", "API client graph"),
        ("vue-dependencies.json", "Raw import graph"),
    ],
    "structurizr": [],
    "backend-dependencies": [
        ("backend.svg", "Backend package imports"),
        ("domain.svg", "Domain package imports"),
    ],
    "schema": [
        ("overview.svg", "Database foreign-key overview"),
        *[(f"{name}.svg", name.replace("-", " ").title()) for name in SCHEMA_GROUPS],
        ("derived.svg", "Derived tables"),
        ("summary.json", "Schema summary and diagram coverage"),
        ("schema.json", "Full catalog snapshot"),
    ],
    "uml": [
        (f"{kind}_{name}.svg", f"{name.title()} {kind}")
        for name in UML_PACKAGES for kind in ("classes", "packages")
    ],
    "swagger": [("openapi.json", "OpenAPI contract")],
}


def latest_report(reports: Path, target: str) -> Path | None:
    """Read an ordinary pointer file rather than requiring symlink support."""
    directory = reports / target
    pointer = directory / "latest.txt"
    if linked_path(pointer) or pointer.resolve() != pointer:
        raise VizError(f"Linked report pointer: {pointer}")
    if not pointer.exists():
        return None
    name = pointer.read_text(encoding="utf-8").strip()
    if not RUN_ID.fullmatch(name):
        raise VizError(f"Invalid report pointer: {pointer}")
    report = directory / "revisions" / name
    if report.resolve() != report or not report.is_dir():
        raise VizError(f"Missing or linked report revision: {report}")
    return report


def write_atomic(path: Path, content: str):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     prefix=".publish-", delete=False) as stream:
        temp = Path(stream.name)
        stream.write(content)
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def write_index(reports):
    parts = ['<!doctype html><html lang="en"><meta charset="utf-8">',
             '<title>PRKS source visualization</title><h1>PRKS source visualization</h1>',
             '<p>Each report has its own analyzed revision. Reports may differ when updated separately.</p>']
    for target in TOOLS:
        latest = latest_report(reports, target)
        parts.append(f"<h2>{target}</h2>")
        if latest is None or not (latest / "revision.txt").is_file():
            parts.append("<p>Not generated yet.</p>")
            continue
        sha = (latest / "revision.txt").read_text(encoding="utf-8").strip()
        parts.append(f'<p>Revision <a href="{REPO}/commit/{html.escape(sha, quote=True)}">'
                     f'{html.escape(sha)}</a></p><ul>')
        for name, label in REPORT_LINKS[target]:
            if (latest / name).is_file():
                parts.append(f'<li><a href="{latest.relative_to(reports).as_posix()}/{name}">{html.escape(label)}</a></li>')
        if target == "structurizr":
            parts.append('<li>Run the serve command; open <a href="http://localhost:8092">Structurizr</a>.</li>')
        if target == "swagger":
            parts.append('<li>Run the swagger command; open <a href="http://localhost:8093">read-only Swagger UI</a>.</li>')
        parts.append("</ul>")
    parts.append("<h2>Interactive viewers</h2><p>Use explore for Import Linter Explorer, "
                 "storybook for the existing component catalog, and gource for Git history.</p>")
    parts.append("<p>Import graphs omit runtime globals and dynamic calls. C4 diagrams are maintained views, not an inferred call graph.</p></html>")
    write_atomic(reports / "index.html", "\n".join(parts))


def update(repo, root, env, target):
    with source_snapshot(repo, env) as (source, sha, tracked):
        publish_reports(root, source, sha, tracked, env, target)


def publish_reports(root, source, sha, tracked, env, target):
    reports = root / "reports"
    selected = TOOLS if target == "all" else (target,)
    run_id = sha[:12] + "-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    # Stage every requested target before moving any current-report pointer.
    stages = []
    try:
        for name in selected:
            directory = reports / name
            revisions = directory / "revisions"
            if revisions.resolve() != revisions:
                raise VizError(f"Linked report directory: {revisions}")
            revisions.mkdir(parents=True, exist_ok=True)
            latest = directory / "latest.txt"
            if linked_path(latest) or (latest.exists() and not latest.is_file()):
                raise VizError(f"Refusing to overwrite {latest}")
            stage = Path(tempfile.mkdtemp(prefix=".build-", dir=revisions))
            stages.append((stage, revisions / run_id, latest))
            print(f"Generating {name} at {sha[:12]}...", flush=True)
            try:
                generate(root, source, stage, sha, tracked, name, env)
            except MissingTool as exc:
                if target != "all":
                    raise
                print(f"Skipped {name}: {exc}", file=sys.stderr)
                shutil.rmtree(stage)
                stages.pop()
        if not stages:
            raise VizError("No report generated; install at least one optional tool.")
        check_snapshot(source, sha, env, tracked)
        for stage, dest, latest in stages:
            stage.rename(dest)
            write_atomic(latest, run_id + "\n")
        write_index(reports)
        print(f"Reports: {reports / 'index.html'}")
    finally:
        for stage, _, _ in stages:
            if stage.exists():
                shutil.rmtree(stage)


def interactive_command() -> list[str] | None:
    choices = {
        "1": ("Generate or update all reports", ["update"]),
        "2": ("Generate or update CodeCharta", ["update", "codecharta"]),
        "3": ("Generate or update dependency graphs", ["update", "dependencies"]),
        "4": ("Generate or update Structurizr", ["update", "structurizr"]),
        "5": ("Generate backend import graphs", ["update", "backend-dependencies"]),
        "6": ("Generate database relationship diagrams", ["update", "schema"]),
        "7": ("Generate Python UML diagrams", ["update", "uml"]),
        "8": ("Generate offline Swagger reference", ["update", "swagger"]),
        "9": ("Open report dashboard", ["open"]),
        "10": ("Start Structurizr viewer", ["serve"]),
        "11": ("Start Import Linter Explorer", ["explore"]),
        "12": ("Start Storybook", ["storybook"]),
        "13": ("Start offline Swagger UI", ["swagger"]),
        "14": ("Start Gource development history", ["gource"]),
        "15": ("Show command help", ["--help"]),
    }
    print("\nPRKS repository visualization\n")
    for number, (label, _) in choices.items():
        print(f"  {number}. {label}")
    print("  0. Exit\n")
    while True:
        try:
            choice = input("Select an option: ").strip()
        except EOFError:
            print()
            return None
        if choice == "0":
            return None
        if choice in choices:
            return choices[choice][1]
        print(f"Invalid selection. Enter a number from 0 to {len(choices)}.")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    refresh = commands.add_parser("update", help="generate all or one report")
    refresh.add_argument("target", nargs="?", choices=("all", *TOOLS), default="all")
    commands.add_parser("serve", help="view the latest validated Structurizr model on localhost:8092")
    commands.add_parser("open", help="open the report index")
    commands.add_parser("explore", help="explore backend imports in a local browser")
    commands.add_parser("storybook", help="start the existing component catalog on localhost:6006")
    commands.add_parser("swagger", help="serve generated offline API reference on localhost:8093")
    commands.add_parser("gource", help="animate the analyzed Git history")
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        if not sys.stdin.isatty():
            parser.error("a command is required without an interactive terminal; see --help")
        selected = interactive_command()
        if selected is None:
            return
        argv = selected
    args = parser.parse_args(argv)
    root = REPO_ROOT / ".repo-viz"
    if linked_path(root):
        raise VizError("The local visualization directory must not be a link.")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = tool_env(root)
    if args.command == "update":
        with update_lock(root):
            update(REPO_ROOT, root, env, args.target)
    elif args.command == "serve":
        workspace = latest_report(root / "reports", "structurizr")
        if workspace is None or not (workspace / "workspace.dsl").is_file():
            raise VizError("Generate the Structurizr report first.")
        java, _, war = java_command(root, env)
        print("Structurizr: http://localhost:8092 (restart after regenerating the model)")
        run([java, "-Dserver.address=127.0.0.1", "-Dserver.port=8092",
             "-jar", war, "local", workspace.resolve()], env, timeout=None)
    elif args.command in ("explore", "storybook", "gource"):
        launch_source_viewer(REPO_ROOT, args.command, env)
    elif args.command == "swagger":
        launch_swagger(root, env)
    else:
        index = root / "reports/index.html"
        if not index.is_file():
            raise VizError("Generate at least one report first.")
        open_dashboard(index, env)


if __name__ == "__main__":
    try:
        main()
    except (VizError, OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"repo-viz: {exc}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
