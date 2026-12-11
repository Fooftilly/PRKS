#!/usr/bin/env python3
"""Optional, source-only PRKS repository visualizations; never runs PRKS."""
from __future__ import annotations

import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import gzip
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
TOOLS = ("codecharta", "dependencies", "structurizr")
SOURCE_LINK = re.compile(
    r"https://github\.com/Fooftilly/PRKS/(blob|tree)/@REVISION@/([^\s\"()#]+)"
)
TIMEOUT = 1200


class VizError(Exception):
    pass


def tool_env(root: Path) -> dict[str, str]:
    # Analysis tools do not need PRKS credentials or CI tokens.
    env = {k: v for k, v in os.environ.items() if k in {
        "HOME", "PATH", "LANG", "LANGUAGE", "LC_ALL", "TERM", "TMPDIR",
        "JAVA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
        "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
        "XDG_RUNTIME_DIR",
    }}
    java_home = Path(env.get("JAVA_HOME", "/usr/lib/jvm/java-25-openjdk"))
    paths = [str(root / "tools/node_modules/.bin")]
    if (java_home / "bin/java").is_file():
        env["JAVA_HOME"] = str(java_home)
        paths.append(str(java_home / "bin"))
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
        raise VizError(f"Missing {name}; see the optional visualization setup guide.")
    return path


def git(source, env, *args, capture=True) -> bytes:
    # No global filters, Git hooks, remote helpers or inherited Git configuration.
    git_env = {**env, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    return run(["git", "-c", "core.hooksPath=/dev/null", "-C", source, *args],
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
        run(["git", "-c", "core.hooksPath=/dev/null", "clone", "--shared",
             "--no-checkout", "--single-branch", "--no-tags", "--",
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
        raise VizError(f"Missing {war}; see the setup guide.")
    return [executable("java", env), "-jar", war]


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
        run([executable("ccsh", env), "analyse", source, "-o", output], env, cwd=root)
        with gzip.open(output, "rt", encoding="utf-8") as stream:
            if not json.load(stream):
                raise VizError("CodeCharta produced an empty map")
    elif target == "dependencies":
        front = source / "frontend-app"
        cruise = executable("dependency-cruiser", env)
        fmt = executable("depcruise-fmt", env)
        dot = executable("dot", env)
        graph = stage / "vue-dependencies.json"
        args = [cruise, "src", "--no-config", "--no-cache", "--ts-config",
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
            run([fmt, *options, "--output-type", "dot", graph], env, cwd=front, output=dot_file)
            run([dot, "-Tsvg", dot_file, "-o", stage / (name + ".svg")], env)
            dot_file.unlink()
        run([*args, "--collapse", "2", "--output-type", "dot-webpage"], env,
            cwd=front, output=stage / "vue-interactive.html")
        for path in stage.iterdir():
            if path.is_file() and not path.stat().st_size:
                raise VizError(f"Empty dependency report: {path.name}")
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
}


def write_index(reports):
    parts = ['<!doctype html><html lang="en"><meta charset="utf-8">',
             '<title>PRKS source visualization</title><h1>PRKS source visualization</h1>',
             '<p>Each report has its own analyzed revision. Reports may differ when updated separately.</p>']
    for target in TOOLS:
        latest = reports / target / "latest"
        revision = latest / "revision.txt"
        parts.append(f"<h2>{target}</h2>")
        if not revision.is_file():
            parts.append("<p>Not generated yet.</p>")
            continue
        sha = revision.read_text(encoding="utf-8").strip()
        parts.append(f'<p>Revision <a href="{REPO}/commit/{html.escape(sha, quote=True)}">'
                     f'{html.escape(sha)}</a></p><ul>')
        for name, label in REPORT_LINKS[target]:
            parts.append(f'<li><a href="{target}/latest/{name}">{html.escape(label)}</a></li>')
        if target == "structurizr":
            parts.append('<li>Run the serve command; open <a href="http://localhost:8092">Structurizr</a>.</li>')
        parts.append("</ul>")
    parts.append("<p>Import graphs omit runtime globals and dynamic calls. C4 diagrams are maintained views, not an inferred call graph.</p></html>")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=reports,
                                     prefix=".index-", delete=False) as stream:
        temp = Path(stream.name)
        stream.write("\n".join(parts))
    try:
        os.replace(temp, reports / "index.html")
    finally:
        temp.unlink(missing_ok=True)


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
            revisions.mkdir(parents=True, exist_ok=True)
            latest = directory / "latest"
            if latest.exists() and not latest.is_symlink():
                raise VizError(f"Refusing to overwrite {latest}")
            stage = Path(tempfile.mkdtemp(prefix=".build-", dir=revisions))
            stages.append((stage, revisions / run_id, latest))
            print(f"Generating {name} at {sha[:12]}...", flush=True)
            generate(root, source, stage, sha, tracked, name, env)
        check_snapshot(source, sha, env, tracked)
        for stage, dest, latest in stages:
            stage.rename(dest)
            temp = latest.with_name(".latest-" + run_id)
            try:
                temp.symlink_to(Path("revisions") / run_id, target_is_directory=True)
                os.replace(temp, latest)
            finally:
                temp.unlink(missing_ok=True)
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
        "5": ("Open report dashboard", ["open"]),
        "6": ("Start Structurizr viewer", ["serve"]),
        "7": ("Show command help", ["--help"]),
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
        print("Invalid selection. Enter a number from 0 to 7.")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    refresh = commands.add_parser("update", help="generate all or one report")
    refresh.add_argument("target", nargs="?", choices=("all", *TOOLS), default="all")
    commands.add_parser("serve", help="view the latest validated Structurizr model on localhost:8092")
    commands.add_parser("open", help="open the report index")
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
    if root.is_symlink():
        raise VizError("The local visualization directory must not be a symlink.")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = tool_env(root)
    if args.command == "update":
        with (root / ".repo-viz.lock").open("w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise VizError("Another visualization update is running.") from exc
            update(REPO_ROOT, root, env, args.target)
    elif args.command == "serve":
        workspace = root / "reports/structurizr/latest"
        if not (workspace / "workspace.dsl").is_file():
            raise VizError("Generate the Structurizr report first.")
        java, _, war = java_command(root, env)
        print("Structurizr: http://localhost:8092 (restart after regenerating the model)")
        run([java, "-Dserver.address=127.0.0.1", "-Dserver.port=8092",
             "-jar", war, "local", workspace.resolve()], env, timeout=None)
    else:
        index = root / "reports/index.html"
        if not index.is_file():
            raise VizError("Generate at least one report first.")
        run([executable("xdg-open", env), index], env)


if __name__ == "__main__":
    try:
        main()
    except (VizError, OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"repo-viz: {exc}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
