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
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

if __package__:
    from .repo_viz_dashboard import render_dashboard
else:
    from repo_viz_dashboard import render_dashboard

REPO = "https://github.com/Fooftilly/PRKS"
REPO_ROOT = Path(__file__).resolve().parents[1]
MODEL = Path("docs/architecture/structurizr")
TOOLS = ("codecharta", "dependencies", "structurizr", "backend-dependencies", "schema", "uml", "swagger")
SOURCE_LINK = re.compile(
    r"https://github\.com/Fooftilly/PRKS/(blob|tree)/@REVISION@/([^\s\"()#]+)"
)
TIMEOUT = 1200
STRUCTURIZR_URL = "https://download.structurizr.com/structurizr.war"
CODECHARTA_PIN = "2.4.0"
DEPENDENCY_CRUISER_PIN = "18.9.1"
PYLINT_PIN = "4.1.3"
SETUP_TARGETS = (*TOOLS, "explore", "storybook", "gource")
NATIVE_ROLES = {
    "git": "committed snapshots and dashboard",
    "java": "Structurizr and CodeCharta",
    "node": "npm-based analyzers and Storybook; Swagger if installing assets",
    "npm": "missing npm packages and Storybook builds",
    "dot": "frontend and backend dependencies, schema and UML",
    "curl": "Structurizr WAR download only",
    "gource": "development history viewer only",
}
# Gource does not have a documented portable version-only command. Do not
# start a graphical process just to check its availability.
NATIVE_VERSION_ARGS = {
    "git": ("--version", r"git version (\d+(?:\.\d+)+)"),
    "java": ("-version", r'(?:openjdk|java)(?: version)?\s+"?(\d+(?:\.\d+)*)'),
    "node": ("--version", r"(?m)^v(\d+\.\d+\.\d+)\s*$"),
    "npm": ("--version", r"(?m)^(\d+\.\d+\.\d+)\s*$"),
    "dot": ("-V", r"graphviz version (\d+(?:\.\d+)+)"),
    "curl": ("--version", r"(?m)^curl (\d+(?:\.\d+)+)"),
}
JAVA_MINIMUM = {"structurizr": 21, "codecharta": 22}
RUN_ID = re.compile(r"[a-f0-9]{12}-[0-9]{8}T[0-9]{12}Z")


class VizError(Exception):
    pass


class MissingTool(VizError):
    """An optional tool or its installed assets are unavailable."""


def project_python(repo: Path) -> Path:
    return repo / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def existing_project_python(repo: Path) -> Path | None:
    venv = repo / ".venv"
    python = project_python(repo)
    if (venv / "pyvenv.cfg").is_file() and python.is_file():
        return python
    return None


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
    ]
    python = existing_project_python(root.parent)
    if python is not None:
        paths.append(str(python.parent))
    paths.append(str(Path(sys.executable).parent))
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


def native_install_hint(name):
    official = {
        "git": "https://git-scm.com/downloads",
        "java": "https://adoptium.net/",
        "node": "https://nodejs.org/en/download",
        "npm": "https://nodejs.org/en/download (npm comes with Node.js)",
        "dot": "https://graphviz.org/download/",
        "curl": "https://curl.se/download.html",
        "gource": "https://gource.io/",
    }
    # Node/Java versions matter; distribution defaults may not meet the
    # requirements. Use the upstream distributions for those runtimes.
    packages = {"git": "git", "dot": "graphviz", "curl": "curl", "gource": "gource"}
    prefix = ""
    if sys.platform.startswith("linux"):
        try:
            release = platform.freedesktop_os_release()
        except OSError:
            release = {}
        families = {release.get("ID", ""), *release.get("ID_LIKE", "").split()}
        if name in packages:
            if "arch" in families:
                prefix = f"Arch: sudo pacman -S --needed {packages[name]}. "
            elif families.intersection({"debian", "ubuntu"}):
                prefix = f"Debian/Ubuntu: sudo apt install {packages[name]}. "
        if not prefix:
            prefix = "Linux: use a compatible distribution package or the official distribution. "
    elif sys.platform == "darwin":
        if name in packages:
            prefix = f"macOS: brew install {packages[name]}. "
        else:
            prefix = "macOS: select a compatible runtime from the official distribution. "
    elif sys.platform == "win32":
        prefix = "Windows: install the official Windows distribution. "
    return f"{prefix}Official source: {official[name]}. Make the executable available on PATH."


def executable(name, env):
    path = shutil.which(name, path=env["PATH"])
    if not path:
        if name in NATIVE_ROLES:
            raise MissingTool(f"Missing {name}. {native_install_hint(name)} "
                              "Run check for the complete native-tool inventory.")
        raise MissingTool(f"Missing {name}; see the optional visualization setup guide.")
    return path


def require_native(env, *names):
    """Collect all missing native tools in a prerequisite group."""
    paths, missing = {}, []
    for name in names:
        try:
            paths[name] = executable(name, env)
        except MissingTool as exc:
            missing.append(str(exc))
    if missing:
        raise MissingTool("\n  ".join(missing))
    return paths


def native_version(name, path, env):
    """Read only the numeric version, with a bounded subprocess and filtered environment."""
    flag, pattern = NATIVE_VERSION_ARGS[name]
    try:
        result = subprocess.run([path, flag], env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, check=True, timeout=8)
    except (OSError, subprocess.SubprocessError) as exc:
        raise MissingTool(f"Cannot run {name} {flag}. {native_install_hint(name)}") from exc
    match = re.search(pattern, result.stdout.decode("utf-8", errors="replace"))
    if not match:
        raise MissingTool(f"Cannot identify the version of {name}. {native_install_hint(name)}")
    return match[1]


def java_problem(version, target):
    minimum = JAVA_MINIMUM[target]
    major = int(version.split(".")[0])
    if major < minimum:
        return f"{target} requires Java {minimum} or newer; found {version}."
    return None


def node_problem(version, requirement):
    # The committed frontend uses a bounded, inclusive-minimum/exclusive-major
    # engines range. Refuse unknown formats instead of guessing compatibility.
    bounds = re.fullmatch(r">=(\d+)\.(\d+)\.(\d+)\s+<(\d+)", requirement)
    if not bounds:
        return "Cannot verify the frontend Node.js engine range; see frontend-app/package.json."
    current = tuple(map(int, version.split(".")))
    minimum = tuple(map(int, bounds.groups()[:3]))
    if not minimum <= current < (int(bounds[4]), 0, 0):
        return f"Storybook requires Node.js {requirement}; found {version}."
    return None


def require_java(path, env, target):
    problem = java_problem(native_version("java", path, env), target)
    if problem:
        raise MissingTool(f"{problem} {native_install_hint('java')}")


def require_storybook_node(path, env, manifest):
    problem = node_problem(native_version("node", path, env), manifest["engines"]["node"])
    if problem:
        raise MissingTool(f"{problem} {native_install_hint('node')}")


def check_native(repo, env):
    """Inventory native tools without installing, cloning, locking or generating reports."""
    manifest = repo / "frontend-app/package.json"
    node_requirement = None
    if manifest.is_file():
        try:
            engine = json.loads(manifest.read_text(encoding="utf-8")).get("engines", {}).get("node")
            if isinstance(engine, str):
                node_requirement = engine
        except (OSError, ValueError, AttributeError):
            # A dirty or unreadable working manifest must not hide the
            # independent native-tool inventory.
            pass
    print("Native visualization tools (optional by target):")
    unavailable = []
    for name, role in NATIVE_ROLES.items():
        try:
            path = executable(name, env)
            version = native_version(name, path, env) if name in NATIVE_VERSION_ARGS else None
        except MissingTool as exc:
            unavailable.append(name)
            print(f"  {name}: UNAVAILABLE — {exc} [Used by: {role}]")
            continue
        problems = []
        if name == "java":
            problems = [problem for target in JAVA_MINIMUM
                        if (problem := java_problem(version, target))]
        elif name == "node" and node_requirement:
            if problem := node_problem(version, node_requirement):
                problems.append(problem)
        if problems:
            unavailable.append(name)
            print(f"  {name}: INCOMPATIBLE — {' '.join(problems)} {native_install_hint(name)}")
        else:
            detail = version or "version not checked (graphical tool)"
            print(f"  {name}: FOUND ({detail}) — {path} [Used by: {role}]")
    if node_requirement is None:
        print("  Storybook Node.js engine range not checked: frontend manifest unavailable or invalid.")
    print("This checks native tools, not analyzer packages, report assets or graphics support.")
    print("No system installation is performed. Use setup to configure missing local packages.")
    if unavailable:
        raise MissingTool("Unavailable or incompatible native tools: " + ", ".join(unavailable))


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
    """Find existing packages in the dedicated analysis and PRKS npm islands."""
    for modules in (
        root / "tools/node_modules",
        root.parent / "frontend-app/node_modules",
        root.parent / "tools/frontend-vendor/node_modules",
        root.parent / "tools/pdf-viewer/node_modules",
        root.parent / "tools/research-graph/node_modules",
    ):
        directory = modules / package
        manifest = directory / "package.json"
        if not manifest.is_file():
            continue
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
            shim = shutil.which(command, path=str(modules / ".bin"))
            if shim:
                return [shim]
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


def confirm(question: str, *, yes: bool = False) -> bool:
    """Never read stdin or approve changes implicitly in automation."""
    if yes:
        print(f"{question} [approved by --yes]")
        return True
    if not sys.stdin.isatty():
        return False
    try:
        return input(f"{question} [y/N] ").strip().lower() in {"y", "yes"}
    except EOFError:
        return False


def approve_install(description, commands, *, yes):
    print(description)
    for command in commands:
        print("  " + subprocess.list2cmdline([str(part) for part in command]))
    if not confirm("Proceed with this installation?", yes=yes):
        raise MissingTool("Installation not approved. Run setup in a terminal or use --yes to authorize it.")


def local_tools_directory(root):
    tools = root / "tools"
    if linked_path(tools) or tools.resolve() != tools:
        raise VizError("Refusing a linked optional tools directory.")
    tools.mkdir(parents=True, exist_ok=True)
    return tools


def ensure_structurizr(root, env, *, yes=False):
    war = root / "tools/structurizr.war"
    if linked_path(war) or war.resolve() != war:
        raise VizError("Refusing a linked Structurizr distribution.")
    cached = war.is_file()
    paths = require_native(env, "java", *(() if cached else ("curl",)))
    require_java(paths["java"], env, "structurizr")
    if cached:
        return
    curl = paths["curl"]
    command = [curl, "--fail", "--location", "--proto", "=https",
               "--proto-redir", "=https", "--silent", "--show-error",
               "--max-time", "300", "--max-filesize", "536870912",
               STRUCTURIZR_URL]
    approve_install(
        f"Download the current official Structurizr WAR to {war}. "
        "This upstream release URL is not checksum-pinned; the WAR will be executed by Java.",
        [[*command, "--output", "<temporary WAR>"]], yes=yes,
    )
    directory = local_tools_directory(root)
    with tempfile.NamedTemporaryFile(dir=directory, prefix=".structurizr-", suffix=".war",
                                     delete=False) as stream:
        temporary = Path(stream.name)
    try:
        run([*command, "--output", temporary], env, timeout=330)
        # Reject truncated downloads, error pages and archives that are not WARs.
        if not temporary.is_file() or not zipfile.is_zipfile(temporary):
            raise VizError("Structurizr download is not a valid WAR.")
        with zipfile.ZipFile(temporary) as archive:
            if "META-INF/MANIFEST.MF" not in archive.namelist() or not any(
                name.startswith("WEB-INF/") for name in archive.namelist()
            ):
                raise VizError("Structurizr download is not a Java web application.")
        os.replace(temporary, war)
    finally:
        temporary.unlink(missing_ok=True)


def require_same_manifests(repo, source, relative):
    # npm ci runs scripts from the real checkout. Do not authorize an install
    # using a different or dirty manifest/lockfile from the analyzed revision.
    for filename in ("package.json", "package-lock.json"):
        actual = repo / relative / filename
        committed = source / relative / filename
        if (not actual.is_file() or actual.resolve() != actual
                or actual.read_bytes() != committed.read_bytes()):
            raise VizError(f"{relative}/{filename} differs from the analyzed revision.")


def require_unlinked_npm_destination(directory):
    # npm may replace node_modules or write package and lock files. Refuse
    # both symlinks and Windows junctions before consenting to any install.
    for path in (directory, *(directory / name for name in
                             ("node_modules", "package.json", "package-lock.json",
                              "npm-shrinkwrap.json"))):
        if linked_path(path) or path.resolve() != path:
            raise VizError(f"Refusing to modify linked npm destination: {path}")


def install_existing_npm(repo, source, relative, env, *, yes):
    npm = require_native(env, "node", "npm")["npm"]
    directory = repo / relative
    require_same_manifests(repo, source, relative)
    # The current islands have no project-level install lifecycle hooks.
    # Do not execute an arbitrary new working-tree install script.
    package = json.loads((source / relative / "package.json").read_text(encoding="utf-8"))
    lifecycle = {"preinstall", "install", "postinstall", "prepublish",
                 "preprepare", "prepare", "postprepare", "dependencies"}
    if lifecycle.intersection(package.get("scripts", {})):
        raise VizError(f"{relative} defines project install scripts; install it manually.")
    require_unlinked_npm_destination(directory)
    command = [npm, "ci", "--include=dev", "--engine-strict", "--no-audit", "--no-fund"]
    approve_install(
        f"Install the existing npm lockfile in {directory}. "
        "npm ci replaces that island's node_modules and may run package lifecycle scripts.",
        [command], yes=yes,
    )
    require_same_manifests(repo, source, relative)
    require_unlinked_npm_destination(directory)
    run(command, env, cwd=directory)


def dependency_cruiser_ready(root, env):
    # --info reports enabled transpilers/extensions. A bare installation
    # without the optional TypeScript or Vue parser must not produce a
    # misleading graph that silently omits Vue components.
    command = npm_tool(root, "dependency-cruiser", "dependency-cruiser", env)
    npm_tool(root, "dependency-cruiser", "depcruise-fmt", env)
    info = run([*command, "--info"], env, capture=True).decode("utf-8", errors="replace")
    info = re.sub(r"\x1b\[[0-9;]*m", "", info)
    return all(re.search(r"(?m)^\s*[✔✓√]\s+" + re.escape(extension) + r"\s*$", info)
               for extension in (".ts", ".vue"))


def ensure_npm_analyzer(root, source, target, env, *, yes):
    if target == "codecharta":
        primary = "java"
        package, command = "codecharta-analysis", "ccsh"
        packages = [f"{package}@{CODECHARTA_PIN}"]
    else:
        primary = "dot"
        package, command = "dependency-cruiser", "dependency-cruiser"
        frontend = json.loads((source / "frontend-app/package.json").read_text(encoding="utf-8"))
        # The analyzer resolves its optional parsers in its own npm island.
        # Match the committed frontend's Vue and TypeScript versions.
        packages = [f"{package}@{DEPENDENCY_CRUISER_PIN}",
                    f"typescript@{frontend['devDependencies']['typescript']}",
                    f"@vue/compiler-sfc@{frontend['dependencies']['vue']}"]
    # Resolve installed entry points without running an analyzer. If local
    # installation is needed, report its native prerequisites together.
    try:
        npm_tool(root, package, command, env)
        if target == "dependencies":
            npm_tool(root, package, "depcruise-fmt", env)
    except MissingTool:
        installed = False
    else:
        installed = True
    paths = require_native(env, primary, *(() if installed else ("node", "npm")))
    if target == "codecharta":
        require_java(paths["java"], env, target)
        if installed:
            return
    elif installed:
        if dependency_cruiser_ready(root, env):
            return
        print("Installed dependency-cruiser lacks TypeScript or Vue support.")
    npm = require_native(env, "node", "npm")["npm"]
    directory = root / "tools"
    require_unlinked_npm_destination(directory)
    install = [npm, "install", "--prefix", directory, "--save-exact",
               "--no-audit", "--no-fund", *packages]
    approve_install(
        f"Install missing optional analyzer packages in {directory}. "
        "npm may run package lifecycle scripts. PRKS manifests remain unchanged.",
        [install], yes=yes,
    )
    require_unlinked_npm_destination(directory)
    local_tools_directory(root)
    run(install, env, cwd=directory)
    npm_tool(root, package, command, env)
    if target == "dependencies" and not dependency_cruiser_ready(root, env):
        raise MissingTool("The installed dependency-cruiser does not support both TypeScript and Vue.")


def python_has_modules(python, modules, env):
    probe = ("import importlib.util, sys; "
             "sys.exit(0 if all(importlib.util.find_spec(m) is not None "
             "for m in sys.argv[1:]) else 1)")
    try:
        run([python, "-I", "-c", probe, *modules], env, capture=True)
    except subprocess.CalledProcessError as exc:
        if exc.returncode == 1:
            return False
        raise
    return True


def ensure_python_analyzer(repo, source, target, env, *, yes):
    command = "pyreverse" if target == "uml" else "import-linter"
    python = existing_project_python(repo)
    modules = ["pylint"] if target == "uml" else ["importlinter"]
    if target == "explore":
        modules += ["fastapi", "uvicorn"]
    # Reuse a callable tool in the existing project environment or on PATH.
    # Explorer also needs its extra web dependencies in the interpreter.
    installed = shutil.which(command, path=env["PATH"])
    if installed and target != "explore":
        return
    if installed and target == "explore":
        interpreter = python or Path(sys.executable)
        if (Path(installed).parent.resolve() == interpreter.parent.resolve()
                and python_has_modules(interpreter, modules, env)):
            return
    venv = repo / ".venv"
    if linked_path(venv):
        raise MissingTool(f"Refusing to install into linked virtual environment {venv}.")
    if python is None and venv.exists():
        raise MissingTool(f"Existing {venv} is not a usable virtual environment; repair it first.")
    destination = python or project_python(repo)
    if target == "uml":
        requirement = f"pylint=={PYLINT_PIN}"
    else:
        constraints = (source / "requirements-dev.txt").read_text(encoding="utf-8")
        match = re.search(r"(?m)^import-linter==([0-9.]+)$", constraints)
        if not match:
            raise VizError("No exact Import Linter pin in committed requirements-dev.txt.")
        requirement = f"import-linter{'[ui]' if target == 'explore' else ''}=={match[1]}"
    uv = shutil.which("uv", path=env["PATH"])
    create = []
    if python is None:
        create = ([uv, "venv", "--python", sys.executable, venv] if uv else
                  [sys.executable, "-m", "venv", venv])
    if uv:
        install = [uv, "pip", "install", "--python", destination]
    else:
        if python is not None and not python_has_modules(python, ["pip"], env):
            raise MissingTool("The project virtual environment has no pip. Install uv or enable pip first.")
        install = [destination, "-m", "pip", "install"]
    install += ["-c", source / "requirements.txt", "-c", source / "requirements-dev.txt",
                requirement]
    approve_install(
        f"Install {requirement} into {venv}, constrained by the committed PRKS requirements. "
        "This may change installed dependencies inside that virtual environment only.",
        ([create] if create else []) + [install], yes=yes,
    )
    if create:
        run(create, env, cwd=repo)
    run(install, env, cwd=repo)
    # A newly created .venv must also be visible to the current launcher.
    env["PATH"] = os.pathsep.join([str(destination.parent), env["PATH"]])
    executable(command, env)
    if not python_has_modules(destination, modules, env):
        raise MissingTool(f"The installation did not provide {', '.join(modules)}.")


def prepare_target(repo, root, source, target, env, *, yes=False):
    """Resolve only the prerequisites for the requested action."""
    if target in {"schema", "backend-dependencies", "uml"}:
        executable("dot", env)
    if target == "structurizr":
        ensure_structurizr(root, env, yes=yes)
    elif target in {"codecharta", "dependencies"}:
        ensure_npm_analyzer(root, source, target, env, yes=yes)
    elif target in {"backend-dependencies", "uml", "explore"}:
        ensure_python_analyzer(repo, source, target, env, yes=yes)
    elif target == "swagger":
        try:
            swagger_assets(repo, source)
        except MissingTool:
            install_existing_npm(repo, source, Path("tools/frontend-vendor"), env, yes=yes)
            swagger_assets(repo, source)
    elif target == "storybook":
        paths = require_native(env, "node", "npm")
        require_same_manifests(repo, source, Path("frontend-app"))
        manifest = json.loads((source / "frontend-app/package.json").read_text(encoding="utf-8"))
        require_storybook_node(paths["node"], env, manifest)
        storybook = repo / "frontend-app/node_modules/storybook/package.json"
        if not storybook.is_file() or json.loads(storybook.read_text(
            encoding="utf-8"
        )).get("version") != manifest["devDependencies"]["storybook"]:
            install_existing_npm(repo, source, Path("frontend-app"), env, yes=yes)
    elif target == "gource":
        executable("gource", env)


def setup(repo, root, env, target, *, yes=False):
    selected = SETUP_TARGETS if target == "all" else (target,)
    unavailable = []
    with source_snapshot(repo, env) as (source, _, _):
        for name in selected:
            try:
                prepare_target(repo, root, source, name, env, yes=yes)
            except MissingTool as exc:
                unavailable.append(name)
                print(f"{name}: {exc}", file=sys.stderr)
            else:
                print(f"{name}: prerequisites available")
    if unavailable:
        raise MissingTool("Unavailable optional tools: " + ", ".join(unavailable))


def java_command(root, env):
    war = root / "tools/structurizr.war"
    if not war.is_file():
        raise MissingTool(f"Missing {war}; see the setup guide.")
    return [executable("java", env), "-jar", war]


# The catalog is the checked-in normalized PostgreSQL schema, not a live DB.
# Sequences appear in its tables map too; they are not entities.
SCHEMA_GROUPS = {
    "identity": r"^(instance|users$|libraries$|library_|recent_|pin_lists$|sessions$|devices$|login_|bootstrap_)",
    "works-assets": r"^(works$|assets$|manifestation|duplicate_|publisher|citation_style)",
    "people": r"^(person|roles$)",
    "organization": r"^(folder|tag|playlist|saved_view|work_tags$)",
    "research": r"^(argument|concept|position|research_|passage|work_notes$)",
    "documents": r"^(annotation|asset_page_labels$|reading_places$|recordings$|time_marks$|transcripts$|picture_(pages|regions|texts)$|processing_|remote_images$|object_cleanup)",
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


def launch_source_viewer(repo, command, env, *, yes=False):
    # These viewers remain in the foreground; closing the command cleans up
    # the disposable source snapshot. They do not run the PRKS server.
    with source_snapshot(repo, env) as (source, sha, tracked):
        with update_lock(repo / ".repo-viz"):
            prepare_target(repo, repo / ".repo-viz", source, command, env, yes=yes)
        tool = executable({"explore": "import-linter", "gource": "gource",
                           "storybook": "npm"}[command], env)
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


def generate(root, source, stage, sha, tracked, target, env, *, yes=False):
    prepare_target(root.parent, root, source, target, env, yes=yes)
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
        # Reports live outside the temporary frontend snapshot. Resolve links
        # against the analyzed commit, not the report directory or moving HEAD.
        prefix = f"{REPO}/tree/{sha}/frontend-app/"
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
            run([*fmt, *options, "--prefix", prefix, "--output-type", "dot", graph],
                env, cwd=front, output=dot_file)
            run([dot, "-Tsvg", dot_file, "-o", stage / (name + ".svg")], env)
            dot_file.unlink()
        run([*args, "--collapse", "2", "--prefix", prefix, "--output-type", "dot-webpage"], env,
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
    if report.resolve() != report or linked_path(report):
        raise VizError(f"Linked report revision: {report}")
    if not report.exists():
        return None
    if not report.is_dir():
        raise VizError(f"Not a report directory: {report}")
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


def write_index(reports, head=None):
    reports.mkdir(parents=True, exist_ok=True)
    groups = {}
    for target in TOOLS:
        latest = latest_report(reports, target)
        if latest is None or not (latest / "revision.txt").is_file():
            continue
        sha = (latest / "revision.txt").read_text(encoding="utf-8").strip()
        generated = datetime.strptime(latest.name.split("-", 1)[1], "%Y%m%dT%H%M%S%fZ")
        groups[target] = {
            "revision": sha,
            "generated": generated.strftime("%d %b %Y, %H:%M UTC"),
            "files": [(f"{latest.relative_to(reports).as_posix()}/{name}", label)
                      for name, label in REPORT_LINKS[target] if (latest / name).is_file()],
        }
    write_atomic(reports / "index.html", render_dashboard(groups, head))


def update(repo, root, env, target, *, yes=False):
    with source_snapshot(repo, env) as (source, sha, tracked):
        publish_reports(root, source, sha, tracked, env, target, yes=yes)


def publish_reports(root, source, sha, tracked, env, target, *, yes=False):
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
                generate(root, source, stage, sha, tracked, name, env, yes=yes)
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
        write_index(reports, sha)
        print(f"Reports: {reports / 'index.html'}")
    finally:
        for stage, _, _ in stages:
            if stage.exists():
                shutil.rmtree(stage)


def ensure_viewer_report(repo, root, env, target, *, yes=False):
    """Offer generation or refresh, then use only a complete published report."""
    reports = root / "reports"
    required = {"structurizr": ("workspace.dsl", "revision.txt"),
                "swagger": ("index.html", "openapi.json", "revision.txt", *SWAGGER_ASSETS,
                            "swagger-init.js")}[target]
    latest = latest_report(reports, target)
    complete = latest is not None and all((latest / name).is_file() for name in required)
    head = git_text(repo, env, "rev-parse", "HEAD")
    revision = ((latest / "revision.txt").read_text(encoding="utf-8").strip()
                if latest is not None and complete else "")
    if not complete or revision != head:
        reason = ("No complete report exists" if not complete else
                  f"Report revision {revision[:12]} differs from HEAD {head[:12]}")
        if confirm(f"{target}: {reason}. Generate at current HEAD before opening?", yes=yes):
            with update_lock(root):
                update(repo, root, env, target, yes=yes)
            latest = latest_report(reports, target)
            if latest is None or not all((latest / name).is_file() for name in required):
                raise VizError(f"{target} generation did not publish a complete report.")
            revision = (latest / "revision.txt").read_text(encoding="utf-8").strip()
            if revision != git_text(repo, env, "rev-parse", "HEAD"):
                print(f"HEAD changed during generation; opening {target} at {revision[:12]}.")
        elif not complete:
            raise MissingTool(f"No complete {target} report. Run update {target}, or authorize generation.")
        else:
            print(f"Opening the existing {target} report at {revision[:12]}; it is not current.")
    return latest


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
        "16": ("Check or install optional tools", ["setup"]),
        "17": ("Check native tools (no installation)", ["check"]),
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
    parser.add_argument("--yes", action="store_true",
                        help="authorize optional local installs and viewer report refreshes")
    commands = parser.add_subparsers(dest="command", required=True)
    installer = commands.add_parser("setup", help="check tools and offer local installation")
    installer.add_argument("target", nargs="?", choices=("all", *SETUP_TARGETS), default="all")
    commands.add_parser("check", help="read-only inventory of native tools and versions")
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
    env = tool_env(root)
    if args.command == "check":
        check_native(REPO_ROOT, env)
        return
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.command == "setup":
        with update_lock(root):
            setup(REPO_ROOT, root, env, args.target, yes=args.yes)
    elif args.command == "update":
        with update_lock(root):
            update(REPO_ROOT, root, env, args.target, yes=args.yes)
    elif args.command == "serve":
        workspace = ensure_viewer_report(REPO_ROOT, root, env, "structurizr", yes=args.yes)
        if workspace is None:
            raise VizError("No Structurizr report selected.")
        with update_lock(root):
            ensure_structurizr(root, env, yes=args.yes)
        java, _, war = java_command(root, env)
        print("Structurizr: http://localhost:8092 (restart after regenerating the model)")
        run([java, "-Dserver.address=127.0.0.1", "-Dserver.port=8092",
             "-jar", war, "local", workspace.resolve()], env, timeout=None)
    elif args.command in ("explore", "storybook", "gource"):
        launch_source_viewer(REPO_ROOT, args.command, env, yes=args.yes)
    elif args.command == "swagger":
        ensure_viewer_report(REPO_ROOT, root, env, "swagger", yes=args.yes)
        launch_swagger(root, env)
    else:
        index = root / "reports/index.html"
        with update_lock(root):
            write_index(root / "reports", git_text(REPO_ROOT, env, "rev-parse", "HEAD"))
        open_dashboard(index, env)


if __name__ == "__main__":
    try:
        main()
    except (VizError, OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"repo-viz: {exc}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
