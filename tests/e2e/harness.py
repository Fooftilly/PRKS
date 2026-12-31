"""Isolated real-app Playwright harness for PRKS E2E.

Never targets repo data/ or a live PRKS_STORAGE tree. Each AppServer owns a
TemporaryDirectory, binds 127.0.0.1, and tears down the subprocess even when
assertions fail.
"""
from __future__ import annotations

import atexit
import json
import math
import os
import random
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from contextlib import contextmanager, nullcontext
from pathlib import Path
from urllib.parse import urlparse
from typing import TYPE_CHECKING, Any, Protocol

from tests.e2e.install_browser import (
    INSTALL_HINT,
    apply_playwright_browser_env,
    chromium_executable,
    ensure_chromium_installed,
    install_command,
    installed_chromium_revisions,
    playwright_chromium_revision,
)
from tests.e2e.policy import (
    PROFILE_ENV,
    env_flag_enabled,
)
from tests.e2e import coverage_map, server_zygote
from tests.install_tree import install_tree
from tests.e2e.postgres_identity import (
    SESSION_HOST,
    provision_library,
    provision_unconfigured,
    seed_postgres_library,
)
from backend.runtime.startup_profile import PROFILE_ENV as CHILD_STARTUP_PROFILE_ENV, parse_records

if TYPE_CHECKING:
    from playwright.sync_api import ProxySettings

REPO = Path(__file__).resolve().parents[2]
HOST = "127.0.0.1"
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "[::1]")
# Nothing serves this port, so a proxied request fails inside the browser.
_DEAD_PROXY = "http://127.0.0.1:9"


_LOOPBACK_HOST_PATTERN = r"(?:127\.0\.0\.1|localhost|\[::1\])"


def other_loopback_origin_pattern(origin: str) -> re.Pattern[str]:
    """Loopback URLs that are not ``origin``: another port, or another scheme."""
    allowed = urlparse(origin)
    own = re.escape("%s://" % allowed.scheme) + _LOOPBACK_HOST_PATTERN + ":%d" % allowed.port
    return re.compile(
        r"^(?!%s(?:[/?#]|$))https?://%s(?::\d+)?(?:[/?#]|$)" % (own, _LOOPBACK_HOST_PATTERN)
    )


def network_guard_proxy() -> "ProxySettings":
    """A Playwright launch ``proxy`` that lets the browser reach only loopback.

    Every other request, service-worker fetches and redirects included, fails
    before it leaves the browser. Playwright proxies loopback too
    ("<-loopback>"), so the bypass names it. A request to another loopback
    port is not stopped here; ``PageCollector`` fails the test that made it.
    """
    return {"server": _DEAD_PROXY, "bypass": ",".join(LOOPBACK_HOSTS)}
READY_TIMEOUT_S = 25.0
STOP_TIMEOUT_S = 8.0

_ACTIVE_PROFILE = None
# These are event counters, not durations. The serial benchmark exports them
# separately from phase_seconds so partial telemetry cannot look complete.
NAV_TIMING_COUNT_KEYS = frozenset(("nav_timing_attempts", "nav_timing_samples"))

# Per-test hang diagnosis: always updated (printing remains opt-in via DIAGNOSTIC).
_HEARTBEAT_LOCK = threading.Lock()
_HEARTBEAT = {
    "test_id": "",
    "stage": "",
    "test_started_mono": 0.0,
    "heartbeat_mono": 0.0,
    "test_started_wall": 0.0,
    "heartbeat_wall": 0.0,
}
_HEARTBEAT_FILE = None


def _env_enabled(name: str, default: bool = False) -> bool:
    """Shared with the runner's benchmark-mode decision (tests.e2e.policy)."""
    return env_flag_enabled(name, default)


def start_test_profile(test_id: str) -> None:
    """Begin opt-in per-test infrastructure profiling for the runner."""
    global _ACTIVE_PROFILE
    if not _env_enabled(PROFILE_ENV):
        _ACTIVE_PROFILE = None
        return
    _ACTIVE_PROFILE = {"test_id": test_id, "phases": {}}


def _profile_phase(name: str, seconds: float) -> None:
    profile = _ACTIVE_PROFILE
    if profile is None:
        return
    phases = profile["phases"]
    phases[name] = phases.get(name, 0.0) + max(0.0, float(seconds))


def record_e2e_phase_seconds(name: str, seconds: float) -> None:
    """Record an externally timed phase (e.g. browser performance.now).

    Only opt-in profiles retain the sample. Reject non-finite or negative
    values rather than producing a convincing but invalid speed measurement.
    """
    value = float(seconds)
    if not math.isfinite(value) or value < 0:
        raise ValueError("E2E phase seconds must be finite and non-negative")
    _profile_phase(name, value)


@contextmanager
def profile_e2e_phase(name: str):
    """Time an opt-in test-specific phase without changing regular E2E work.

    These inclusive navigation/interaction diagnostics overlap with existing
    async_wait and infrastructure phases, so ranking must not add them twice.
    Record failed intervals separately; never mask the original exception.
    """
    if _ACTIVE_PROFILE is None:
        yield
        return
    started = time.perf_counter()
    try:
        yield
    except BaseException:
        _profile_phase(name + "_failed", time.perf_counter() - started)
        raise
    else:
        _profile_phase(name, time.perf_counter() - started)


def _profile_nav_count(name: str) -> None:
    """Count attempted/valid browser navigation samples, never elapsed seconds."""
    profile = _ACTIVE_PROFILE
    if profile is None:
        return
    if name not in NAV_TIMING_COUNT_KEYS:
        raise ValueError("unknown navigation timing counter")
    phases = profile["phases"]
    phases[name] = phases.get(name, 0) + 1


def finish_test_profile(test_id: str) -> dict:
    """Return and clear phase timings for test_id; empty when profiling is off."""
    global _ACTIVE_PROFILE
    profile = _ACTIVE_PROFILE
    _ACTIVE_PROFILE = None
    if not profile or profile.get("test_id") != test_id:
        return {}
    return {
        key: round(float(value), 6)
        for key, value in sorted(profile["phases"].items())
        if value > 0
    }


def diagnostic_enabled() -> bool:
    """Opt-in stage/heartbeat markers for hang diagnosis (``PRKS_E2E_DIAGNOSTIC=1``)."""
    return _env_enabled("PRKS_E2E_DIAGNOSTIC")


def set_heartbeat_file(path) -> None:
    """Optional JSON status file the parent polls for hung-worker attribution."""
    global _HEARTBEAT_FILE
    _HEARTBEAT_FILE = str(path) if path else None


def clear_e2e_heartbeat() -> None:
    """Clear in-flight test tracking (between tests / after STOP)."""
    with _HEARTBEAT_LOCK:
        _HEARTBEAT["test_id"] = ""
        _HEARTBEAT["stage"] = ""
        _HEARTBEAT["test_started_mono"] = 0.0
        _HEARTBEAT["heartbeat_mono"] = 0.0
        _HEARTBEAT["test_started_wall"] = 0.0
        _HEARTBEAT["heartbeat_wall"] = 0.0
        _write_heartbeat_file_locked()


def get_e2e_heartbeat() -> dict:
    """Snapshot of the current test id + stage for hang diagnosis."""
    with _HEARTBEAT_LOCK:
        return dict(_HEARTBEAT)


def _write_heartbeat_file_locked() -> None:
    path = _HEARTBEAT_FILE
    if not path:
        return
    payload = {
        "test_id": _HEARTBEAT["test_id"],
        "stage": _HEARTBEAT["stage"],
        "test_started_wall": _HEARTBEAT["test_started_wall"],
        "heartbeat_wall": _HEARTBEAT["heartbeat_wall"],
    }
    try:
        directory = os.path.dirname(path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        os.replace(tmp, path)
    except OSError:
        pass


def e2e_heartbeat(
    stage: str,
    test_id: str = "",
    *,
    begin_test: bool = False,
    end_test: bool = False,
) -> None:
    """Update hang-diagnosis state; print only when ``PRKS_E2E_DIAGNOSTIC=1``.

    Always tracks the current unittest id and latest lifecycle stage so a
    per-test watchdog can name what a hung worker was doing. Printing stays
    opt-in so ordinary runs stay quiet.

    Only ``begin_test=True`` replaces the tracked unittest id and resets the
    hang clock for a new test. Ordinary diagnostics (including Chromium
    recycle labels) update the stage only — they must not steal the id or
    restart the timer. Module fixtures arm an activity clock without an id.
    """
    stage_s = str(stage or "").strip() or "?"
    tid_arg = str(test_id or "").strip()
    now_mono = time.monotonic()
    now_wall = time.time()
    print_tid = tid_arg
    with _HEARTBEAT_LOCK:
        if end_test:
            if not print_tid:
                print_tid = _HEARTBEAT["test_id"]
            # Drop the unittest id but keep an activity clock so setUpModule /
            # tearDownModule hangs after stopTest are still watchdog-covered.
            _HEARTBEAT["test_id"] = ""
            _HEARTBEAT["stage"] = "BETWEEN_TESTS"
            _HEARTBEAT["test_started_mono"] = now_mono
            _HEARTBEAT["test_started_wall"] = now_wall
            _HEARTBEAT["heartbeat_mono"] = now_mono
            _HEARTBEAT["heartbeat_wall"] = now_wall
        else:
            if begin_test:
                _HEARTBEAT["test_id"] = tid_arg
                _HEARTBEAT["test_started_mono"] = now_mono
                _HEARTBEAT["test_started_wall"] = now_wall
            elif _HEARTBEAT["test_started_mono"] <= 0:
                # Pre-test fixture activity (e.g. require_chromium in
                # setUpModule): arm the hang clock without inventing an id
                # from diagnostic labels like ``after_N_contexts``.
                _HEARTBEAT["test_started_mono"] = now_mono
                _HEARTBEAT["test_started_wall"] = now_wall
            _HEARTBEAT["stage"] = stage_s
            _HEARTBEAT["heartbeat_mono"] = now_mono
            _HEARTBEAT["heartbeat_wall"] = now_wall
            if not print_tid:
                print_tid = _HEARTBEAT["test_id"]
        _write_heartbeat_file_locked()
    if diagnostic_enabled():
        if print_tid:
            print("[e2e-diag] %s %s" % (stage_s, print_tid), flush=True)
        else:
            print("[e2e-diag] %s" % stage_s, flush=True)


def e2e_diag(stage: str, test_id: str = "") -> None:
    """Privacy-safe stage marker: always heartbeats; prints when diagnostic is on.

    Only stage names and unittest ids — never storage paths, titles, or bodies.
    """
    e2e_heartbeat(stage, test_id)


def chromium_recycle_every(default: int = 0) -> int:
    """How many closed BrowserContexts before relaunching Chromium.

    ``PRKS_E2E_CHROMIUM_RECYCLE_EVERY`` overrides. ``0`` disables. Modules that
    open many service-worker contexts may pass a positive module default.
    """
    raw = os.environ.get("PRKS_E2E_CHROMIUM_RECYCLE_EVERY")
    if raw is None or not str(raw).strip():
        return max(0, int(default))
    try:
        return max(0, int(str(raw).strip()))
    except ValueError:
        return max(0, int(default))


class ChromiumHolder:
    """Module-scoped Playwright + Chromium with optional periodic relaunch.

    Fresh BrowserContexts remain per-test. After ``recycle_every`` contexts have
    been closed, the next ``get_browser()`` restarts Chromium to shed
    service-worker / process accumulation. Recycle is lazy: the last closed
    context only sets a flag, so ``tearDownModule`` / ``close()`` never launches
    an unused browser.
    """

    def __init__(self, *, recycle_every: int | None = None):
        if recycle_every is None:
            recycle_every = chromium_recycle_every(0)
        self.recycle_every = max(0, int(recycle_every))
        self._contexts_since_launch = 0
        self._needs_recycle = False
        self.pw, self.browser = require_chromium()

    def get_browser(self):
        """Return the live browser, relaunching first when a recycle is pending."""
        if self._needs_recycle or self.browser is None:
            self.recycle()
        return self.browser

    def after_context_closed(self) -> None:
        self._contexts_since_launch += 1
        if self.recycle_every and self._contexts_since_launch >= self.recycle_every:
            self._needs_recycle = True

    def recycle(self) -> None:
        # Stage-only: never pass the recycle label as a test_id (that reset
        # the hang clock and poisoned --last-failed attribution).
        e2e_diag("CHROMIUM_RECYCLE after_%d_contexts" % self._contexts_since_launch)
        # Stop the old process, then drop refs *before* relaunch so a failed
        # require_chromium cannot leave get_browser() serving closed instances.
        # Only clear _needs_recycle after a successful relaunch — otherwise the
        # next get_browser() retries instead of returning stale handles.
        try:
            if self.browser is not None:
                try:
                    self.browser.close()
                except Exception:
                    pass
            if self.pw is not None:
                try:
                    self.pw.stop()
                except Exception:
                    pass
        finally:
            self.browser = None
            self.pw = None
        try:
            self.pw, self.browser = require_chromium()
        except Exception:
            self.browser = None
            self.pw = None
            raise
        self._contexts_since_launch = 0
        self._needs_recycle = False

    def close(self) -> None:
        """Stop Chromium without relaunching, even if a recycle was pending."""
        e2e_heartbeat("CHROMIUM_CLOSE")
        self._needs_recycle = False
        try:
            if self.browser is not None:
                try:
                    self.browser.close()
                except Exception:
                    pass
        finally:
            try:
                if self.pw is not None:
                    self.pw.stop()
            finally:
                self.browser = None
                self.pw = None


def python_for_subprocess() -> str:
    """Interpreter that can exec a .py file as argv[1].

    Some IDE wrappers set sys.executable to an AppImage. Popen of that path
    with a script argument never binds HTTP and writes no stdio.
    """
    exe = sys.executable or ""
    name = Path(exe).name.lower()
    if "python" in name and not name.endswith(".appimage"):
        return exe
    versioned = os.path.join(sys.base_prefix, "bin", "python%d.%d" % sys.version_info[:2])
    generic = os.path.join(sys.base_prefix, "bin", "python3")
    for candidate in (versioned, generic, shutil.which("python3"), shutil.which("python")):
        if not candidate:
            continue
        if Path(candidate).name.lower().endswith(".appimage"):
            continue
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return exe


def apply_e2e_playwright_env() -> Path:
    """Use the repo-local Chromium cache and never download during a test run."""
    browsers = apply_playwright_browser_env()
    os.environ["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"
    os.environ.setdefault("PLAYWRIGHT_CHROMIUM_USE_HEADLESS_SHELL", "0")
    return browsers


def _playwright_missing() -> RuntimeError:
    return RuntimeError(
        "Playwright is not installed. From the repository root:\n"
        "  python -m pip install -r requirements-dev.txt\n"
        "  %s" % install_command()
    )


def _chromium_missing(revision: str | None = None) -> RuntimeError:
    browsers = apply_playwright_browser_env()
    found = installed_chromium_revisions(browsers)
    lines = [
        "Playwright Chromium is not installed in .playwright-browsers/.",
        "Interpreter: %s" % sys.executable,
    ]
    if revision:
        lines.append("This Playwright package expects chromium-%s." % revision)
    if found:
        lines.append("Found: %s" % ", ".join("chromium-%s" % rev for rev in found))
    else:
        lines.append("Found: (empty cache)")
    lines.append("Install with this same Python:")
    lines.append("  %s" % install_command())
    return RuntimeError("\n".join(lines))


def assert_chromium_installed() -> None:
    """Fail clearly when Playwright or its Chromium revision is absent. Never downloads.

    Inspects the repo-local cache against this interpreter's Playwright package.
    Does not start the Playwright driver, so a missing browser cannot leak
    'Task was destroyed' / TargetClosedError noise.
    """
    apply_e2e_playwright_env()
    try:
        import playwright  # noqa: F401
    except ImportError as exc:
        raise _playwright_missing() from exc
    try:
        revision = playwright_chromium_revision()
    except Exception as exc:
        raise _chromium_missing() from exc
    exe = chromium_executable(apply_playwright_browser_env(), revision)
    if exe is None:
        raise _chromium_missing(revision)


def require_chromium():
    """Return (playwright, browser). Installs Chromium into the repo cache if needed."""
    # Arm the hang clock before launch so setUpModule Chromium hangs are
    # covered even though unittest has not called startTest yet.
    e2e_heartbeat("CHROMIUM_LAUNCH")
    ensure_chromium_installed()
    apply_e2e_playwright_env()
    from playwright.sync_api import sync_playwright

    coverage_map.install_browser_hooks()
    pw = sync_playwright().start()
    try:
        browser = pw.chromium.launch(headless=True, proxy=network_guard_proxy())
    except Exception as exc:
        try:
            pw.stop()
        except Exception:
            pass
        raise _chromium_missing() from exc
    return pw, browser


# Ports handed out by find_free_port() in this process. A port is discovered by
# binding and closing, and only bound for real once the server subprocess starts,
# so nothing stops this process from rediscovering a port it has already promised
# to a server that has not finished starting. Remembering them closes that gap
# within a worker; PRKS_E2E_PORT_BASE closes it across workers.
_CLAIMED_PORTS: set[int] = set()

# Prefix of the lines a worker log carries for a server that exited on its own;
# tests/e2e/run.py prints them with the worker's failures.
SERVER_EXIT_MARKER = "[e2e-server-exit] "

PORT_ATTEMPTS = 40
SERVER_START_ATTEMPTS = 4

_ADDRESS_IN_USE_MARKERS = (
    "Address already in use",
    "EADDRINUSE",
    "[Errno 98]",
    "WinError 10048",
)


# Poll interval for wait_for_async (ms). Kept at 50 to match the historical
# Python-side loop so gates do not become arbitrarily tighter or looser.
_ASYNC_WAIT_POLL_MS = 50

# One browser-side evaluate: invoke the predicate, await a returned Promise,
# apply Python-like truthiness to the RESOLVED value, and sleep between polls
# without crossing the Python↔Playwright bridge each tick.
_WAIT_FOR_ASYNC_IN_PAGE = """
async ({ arg, timeoutMs, pollMs }) => {
    const isPyTruthy = (v) => {
        if (v === null || v === undefined) {
            return false;
        }
        switch (typeof v) {
            case 'boolean':
                return v;
            case 'number':
                // NaN !== 0 → true (matches Python bool(float('nan'))).
                return v !== 0;
            case 'bigint':
                return v !== 0n;
            case 'string':
                return v.length > 0;
            case 'object':
                if (Array.isArray(v)) {
                    return v.length > 0;
                }
                return Object.keys(v).length > 0;
            default:
                return true;
        }
    };

    // Function-shaped predicates are compiled once. Non-function expressions
    // (e.g. `window.__ready`) are re-evaluated every poll — same as the old
    // Python `page.evaluate(expression)` loop — so a later truthy value is seen.
    // The expression is spliced into this source in Python, not eval'd in the
    // page: the app's CSP refuses eval (#1305), and DevTools compiles this.
    const thunk = () => (__PRKS_WAIT_EXPRESSION__);
    const compiled = thunk();
    const predicateIsFunction = typeof compiled === 'function';
    const invoke = (pollArg) => {
        if (predicateIsFunction) {
            return compiled(pollArg);
        }
        return thunk();
    };

    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            return { ok: false, value: last };
        }

        // Bound each predicate await by remaining timeout. A Promise that never
        // settles must not block the loop past the caller's deadline (Qodo on
        // #220 / #222). Resolved falsey values still poll as before.
        // Clear the race timer when the predicate wins so fast false polls do
        // not accumulate armed setTimeouts until the overall deadline.
        let settled = null;
        const predicatePromise = Promise.resolve(invoke(arg)).then(
            (value) => {
                settled = { kind: 'value', value: value };
                return settled;
            },
            (err) => {
                settled = { kind: 'error', err: err };
                return settled;
            }
        );
        let timer = null;
        let timedOut = false;
        try {
            timedOut = await Promise.race([
                predicatePromise.then(() => false),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(true), remaining);
                }),
            ]);
        } finally {
            if (timer !== null) {
                clearTimeout(timer);
            }
        }
        if (!settled) {
            // Late settle/reject after we leave evaluate: avoid unhandled rejection.
            predicatePromise.catch(() => {});
            return { ok: false, value: last };
        }
        if (settled.kind === 'error') {
            throw settled.err;
        }
        last = settled.value;
        if (isPyTruthy(last)) {
            return { ok: true, value: last };
        }
        if (timedOut || Date.now() >= deadline) {
            return { ok: false, value: last };
        }
        const sleepMs = Math.min(pollMs, Math.max(0, deadline - Date.now()));
        if (sleepMs <= 0) {
            return { ok: false, value: last };
        }
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
}
"""


def unlink_person(page, person_id, role):
    """Unlink a Person from the open file with the menu of the chip in Details."""
    page.locator('.work-linked-persons__menu[data-person-id="%s"][data-role-type="%s"]' % (person_id, role)).click()
    page.locator('[data-person-action="unlink"]').click()


def wait_for_async(page, expression, arg=None, timeout: float = 15000, message: str = ""):
    """Wait until an ASYNCHRONOUS page predicate resolves to a truthy value.

    `page.wait_for_function` cannot express this. It does await a returned
    Promise, but it then treats the SETTLED PROMISE as the value to test for
    truthiness -- and a promise object is always truthy. So a gate written as

        page.wait_for_function("() => store.listOperations().then(r => !r.length)")

    passes on its first poll whether the queue is empty or not: it waits one
    round trip and reports success. Every durable-queue gate in this suite is
    asynchronous, so they are polled from here instead: one `page.evaluate`
    runs a browser-side loop that awaits each poll's RESOLVED value (same
    semantics as a Python `page.evaluate` loop) and only then tests truthiness.
    Each await is raced against the remaining timeout so a Promise that never
    settles fails with the usual diagnostic instead of hanging the evaluate.

    Truthiness matches Python's rules for JSON-serializable results (empty
    list/dict/string and 0/False/None are failure), so call sites that return
    non-empty sentinels keep working.

    Kept API-compatible with `wait_for_function` (`arg`, `timeout` in ms) so a
    call site converts by swapping the call, not by being rewritten.
    """
    started = time.perf_counter()
    last = None
    try:
        result = page.evaluate(
            _WAIT_FOR_ASYNC_IN_PAGE.replace("__PRKS_WAIT_EXPRESSION__", expression),
            {
                "arg": arg,
                "timeoutMs": float(timeout),
                "pollMs": _ASYNC_WAIT_POLL_MS,
            },
        )
        if not isinstance(result, dict):
            raise AssertionError(
                (message or "condition never became true")
                + " after %.1fs; last value was %r\n%s"
                % (timeout / 1000.0, result, expression)
            )
        last = result.get("value")
        if result.get("ok"):
            return last
        raise AssertionError(
            (message or "condition never became true")
            + " after %.1fs; last value was %r\n%s" % (timeout / 1000.0, last, expression)
        )
    finally:
        _profile_phase("async_wait", time.perf_counter() - started)


def _port_window():
    """(start, span) when the parent runner assigned this worker a port range.

    Parallel workers each get a disjoint window below the Linux ephemeral range,
    so two workers cannot discover the same free port, and the kernel will not
    hand the same port to an unrelated socket via bind(0) either.
    """
    base = os.environ.get("PRKS_E2E_PORT_BASE")
    span = os.environ.get("PRKS_E2E_PORT_SPAN")
    if not base:
        return None
    try:
        start = int(base)
        width = int(span) if span else 1000
    except ValueError:
        return None
    if start < 1024 or width < 1 or start + width - 1 > 65535:
        return None
    return start, width


def _bindable(port: int) -> bool:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind((HOST, port))
        return True
    except OSError:
        return False


def find_free_port() -> int:
    window = _port_window()
    if window is None:
        for _ in range(PORT_ATTEMPTS):
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.bind((HOST, 0))
                port = sock.getsockname()[1]
            if port not in _CLAIMED_PORTS:
                _CLAIMED_PORTS.add(port)
                return port
        raise RuntimeError("could not find an unclaimed ephemeral port")
    start, width = window
    for offset in random.sample(range(width), min(width, PORT_ATTEMPTS)):
        port = start + offset
        if port in _CLAIMED_PORTS:
            continue
        if _bindable(port):
            _CLAIMED_PORTS.add(port)
            return port
    raise RuntimeError(
        "no free port in worker range %d-%d" % (start, start + width - 1)
    )


def wait_http(url: str, timeout: float = READY_TIMEOUT_S) -> None:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            req = urllib.request.Request(url, headers={"Host": HOST})
            with urllib.request.urlopen(req, timeout=2) as res:
                if 200 <= res.status < 500:
                    return
        except urllib.error.HTTPError as err:
            # A session-mode server answers 401 before anyone signs in: it is up.
            if err.code < 500:
                return
            last = err
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            last = err
        time.sleep(0.05)
    raise RuntimeError("server did not become ready at %s: %s" % (url, last))


class _Process(Protocol):
    def poll(self) -> int | None: ...
    def terminate(self) -> None: ...
    def kill(self) -> None: ...
    def wait(self, timeout: float | None = None) -> int: ...


def _terminate(proc: _Process, timeout: float = STOP_TIMEOUT_S) -> None:
    """SIGTERM, wait ``timeout``, then SIGKILL and wait ``timeout`` again."""
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=timeout)


_ZYGOTE: server_zygote.ZygoteClient | None = None
_ZYGOTE_LOCK = threading.Lock()


def _server_zygote() -> server_zygote.ZygoteClient | None:
    """This process's server zygote, started on first use; None where Linux pidfds are missing."""
    global _ZYGOTE
    if not server_zygote.available():
        return None
    with _ZYGOTE_LOCK:
        if _ZYGOTE is None or not _ZYGOTE.alive():
            _ZYGOTE = server_zygote.ZygoteClient(python_for_subprocess())
            atexit.register(_ZYGOTE.close)
        return _ZYGOTE


# Every AppServer that has started and not yet stopped, in this process. A
# worker terminated by the parent (--fail-fast, Ctrl-C) would otherwise leave
# its PRKS subprocess and TemporaryDirectory behind, because a signal does not
# run unittest cleanups. tests/e2e/run.py drains this on SIGTERM/SIGINT.
_LIVE_SERVERS = []


# run.py's parent gives a worker WORKER_STOP_TIMEOUT_S (20 s) to exit after
# SIGTERM before it kills it. stop_all_servers() spends at most this much, so
# the worker still exits on its own and runs its last cleanups.
SHUTDOWN_BUDGET_S = 15.0


def stop_all_servers(budget_s: float = SHUTDOWN_BUDGET_S) -> int:
    """Stop every still-running AppServer within ``budget_s``. Never raises.

    Returns how many servers this call stopped or saw stopped by their
    teardown. Every live process gets SIGTERM first, so all of them exit in
    parallel. A server whose background teardown is still running stays
    that teardown's: this call never runs a second _finish_stop on it (two
    threads would drop the same database and delete the same storage). If
    the teardown is still running when the budget is spent, its process is
    killed outright so no PRKS server outlives the worker; the teardown's
    database drop is then lost with the process, which beats a worker the
    parent has to kill.
    """
    deadline = time.monotonic() + max(0.0, budget_s)

    def remaining() -> float:
        return max(0.0, deadline - time.monotonic())

    live = list(_LIVE_SERVERS)
    for server in live:
        proc = server.proc
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
    records = [record for record in _teardown_records() if not _claim_unstarted(record)]
    for record in records:
        record[0].join(timeout=remaining())
    # Decided after the joins, from the teardowns as they are now: one that
    # started meanwhile (the watchdog thread runs this beside the tests)
    # owns its server too.
    owned = _owned_servers()
    _forget_finished_teardowns()
    stopped = sum(1 for server in live if server not in _LIVE_SERVERS)
    for server in list(_LIVE_SERVERS):
        if id(server) in owned:
            proc = server.proc
            if proc is not None and proc.poll() is None:
                try:
                    proc.kill()
                except OSError:
                    pass
            continue
        try:
            # Half the time left for SIGTERM, half for SIGKILL (_terminate).
            server._finish_stop(timeout=remaining() / 2, drop=False)
            stopped += 1
        except Exception:
            continue
        # Its process is gone. The drop and storage delete get what is left
        # of the budget; past it they are left behind rather than overrunning
        # the parent's stop timeout.
        _run_bounded(server._drop_data, remaining())
    return stopped


def _run_bounded(fn, timeout):
    """Run ``fn`` on a daemon thread for at most ``timeout`` seconds; ignore its errors."""
    if timeout <= 0:
        return

    def run():
        try:
            fn()
        except Exception:
            pass

    thread = threading.Thread(target=run, name="prks-e2e-shutdown-drop", daemon=True)
    thread.start()
    thread.join(timeout=timeout)


def _address_in_use(text: str) -> bool:
    """True only for a real bind conflict, so other startup failures still surface."""
    return any(marker in text for marker in _ADDRESS_IN_USE_MARKERS)


_TRANSIENT_WEBKIT_RESIZE_NOTICES = frozenset({
    "ResizeObserver loop completed with undelivered notifications.",
    "ResizeObserver loop limit exceeded",
})
# WebKit (Playwright 1.64's 27.2) logs this, and fires a style-src-attr
# violation at the element, for the user-agent styles of every <select> it
# creates under PRKS's no-inline-style CSP (backend/server.py). The text names
# no source, so it is excused only one-for-one against recorded violations
# that all target a <select> with no style attribute. A blocked inline style
# keeps its attribute in the DOM; the CSP has no 'report-sample', so the
# violation's sample is always empty and cannot tell the two apart.
WEBKIT_SELECT_STYLE_NOTICE = (
    "Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' "
    "does not appear in the style-src directive of the Content Security Policy."
)
_RECORD_STYLE_VIOLATIONS = """
document.addEventListener('securitypolicyviolation', (event) => {
  if (!String(event.effectiveDirective || event.violatedDirective).startsWith('style-src')) return;
  const target = event.target;
  window.__prksReportStyleViolation(
    target && target.tagName ? String(target.tagName) : '',
    !!(target && target.hasAttribute && target.hasAttribute('style')));
}, true);
"""


def _response_code(res) -> str | None:
    try:
        body = res.json()
    except Exception:  # an unreadable answer excuses nothing
        return None
    return body.get("code") if isinstance(body, dict) else None


# A reload, a navigation or an AbortController ended the request, in the words
# of Chromium, Firefox and WebKit.
_CANCELLED_BY_THE_PAGE = ("net::ERR_ABORTED", "NS_BINDING_ABORTED", "Load request cancelled")


class PageCollector:
    """Fail the scenario on unexpected page errors, console errors, 5xx, and off-origin HTTP."""

    pageerror_stack = ""

    def __init__(self, page, origin: str, *, allow_webkit_resize_notices: bool = False,
                 allow_webkit_select_style_notices: bool = False, route_external: bool = False):
        """A request to another loopback origin is aborted before it is sent.
        ``route_external`` blocks every off-origin request instead, for a
        browser launched without ``network_guard_proxy``."""
        self.origin = origin.rstrip("/")
        # Only the synthetic WebKit pilot opts in; see WEBKIT_SELECT_STYLE_NOTICE.
        self._allow_webkit_select_style_notices = allow_webkit_select_style_notices
        # Kept here, not in the page, so a reload does not lose them.
        self.style_violations = []
        if allow_webkit_select_style_notices:
            page.expose_function(
                "__prksReportStyleViolation",
                lambda tag, styled: self.style_violations.append({"tag": tag, "styled": bool(styled)}),
            )
            page.add_init_script(_RECORD_STYLE_VIOLATIONS)
        self.pageerrors = []
        self.pageerror_names = []
        # WebKit may emit a spec-defined ResizeObserver notification when a
        # transient layout cycle is deferred to the next paint. Only the
        # explicitly opted-in synthetic WebKit pilot can tolerate <=3 exact
        # notifications; continuous loops and all other errors still fail.
        self._allow_webkit_resize_notices = allow_webkit_resize_notices
        self._webkit_resize_notices = 0
        self.console_errors = []
        self.failed_requests = []
        self.http_5xx = []
        self.external = []
        self._pdf_posts = []
        self._ann_posts = []
        self._stale_pdf_paths = []
        page.on("pageerror", self._on_page_error)
        page.on("console", self._on_console)
        page.on("requestfailed", self._on_failed)
        page.on("response", self._on_response)
        if route_external:
            page.route("**/*", self._on_route)
        else:
            # The pattern is matched in the Playwright driver, so the test
            # process sees only the requests it blocks.
            page.route(other_loopback_origin_pattern(self.origin), self._on_other_loopback)

    def _on_page_error(self, err):
        message = str(err)
        stack = str(getattr(err, "stack", "") or "")
        if (
            getattr(self, "_allow_webkit_resize_notices", False)
            and message.strip() in _TRANSIENT_WEBKIT_RESIZE_NOTICES
            and "http://" not in stack and "https://" not in stack
            and getattr(err, "name", None) not in {
                "TypeError", "ReferenceError", "SyntaxError", "RangeError"
            }
        ):
            self._webkit_resize_notices += 1
            if self._webkit_resize_notices <= 3:
                return
        self.pageerrors.append(message)
        self.pageerror_stack = self.pageerror_stack or stack
        # Keep browser-provided exception names separate from their messages,
        # which may contain private document text or URLs. Callers may report
        # only strict allow-listed names; never expose raw error strings.
        self.pageerror_names.append(getattr(err, "name", None))

    def _on_console(self, msg):
        if msg.type != "error":
            return
        # "Failed to load resource: net::ERR_*" carries no URL in its text, so a
        # resource failure would otherwise be unattributable. The location is
        # what makes such a report actionable.
        url = ""
        try:
            location = msg.location or {}
            if isinstance(location, dict):
                url = location.get("url") or ""
        except Exception:
            url = ""
        # A blob: URL is revoked when the document that owns it goes away, so a
        # reload or teardown racing an in-flight blob load logs
        # ERR_FILE_NOT_FOUND for it. `_on_failed` already classifies blob:
        # request failures as teardown noise rather than signal; the very same
        # event also surfaces as a console error and gets the same treatment.
        # Only the known revoked-blob teardown error is benign.
        if (url.startswith("blob:") and "Failed to load resource" in msg.text
                and "ERR_FILE_NOT_FOUND" in msg.text):
            return
        self.console_errors.append(msg.text + (" (%s)" % url if url else ""))

    def _on_failed(self, req):
        url = req.url
        if url.startswith("blob:") or url.startswith("data:") or url.startswith("about:"):
            return
        failure = req.failure or {}
        err = failure.get("errorText") if isinstance(failure, dict) else str(failure)
        if "ERR_PROXY_CONNECTION_FAILED" in str(err) and self._is_external(url):
            self.external.append(url)
        if any(text in str(err) for text in _CANCELLED_BY_THE_PAGE):
            return
        self.failed_requests.append("%s %s" % (req.method, url))

    def _on_response(self, res):
        url = res.url
        method = res.request.method
        status = res.status
        parsed = urlparse(url)
        path = parsed.path or ""
        if method == "POST" and path.endswith("/pdf"):
            self._pdf_posts.append(status)
            if status == 409 and _response_code(res) == "ANNOTATION_MATERIALIZATION_STALE":
                self._stale_pdf_paths.append(path)
        if method == "POST" and path.endswith("/annotations"):
            self._ann_posts.append(status)
        # A test's own route may answer another origin; only a reply that came
        # over the network has a server address.
        if self._is_external(url) and res.server_addr() is not None:
            self.external.append(url)
        if status >= 500:
            self.http_5xx.append("%s %s -> %s" % (method, path, status))

    def _allowed_http_origin(self, url: str) -> bool:
        parsed = urlparse(url)
        origin = "%s://%s" % (parsed.scheme, parsed.netloc)
        if origin == self.origin:
            return True
        allowed = urlparse(self.origin)
        try:
            req_host = parsed.hostname
            req_port = parsed.port
            allow_host = allowed.hostname
            allow_port = allowed.port
        except ValueError:
            return False
        if parsed.scheme != allowed.scheme:
            return False
        if req_port != allow_port:
            return False
        loopback = {"127.0.0.1", "localhost", "::1"}
        return req_host in loopback and allow_host in loopback

    def _is_external(self, url: str) -> bool:
        return urlparse(url).scheme in ("http", "https") and not self._allowed_http_origin(url)

    def _on_other_loopback(self, route):
        self.external.append(route.request.url)
        route.abort()

    def _on_route(self, route):
        if self._is_external(route.request.url):
            route.abort()
            return
        route.continue_()

    def reset_handshake(self) -> None:
        self._pdf_posts.clear()
        self._ann_posts.clear()

    def wait_pdf_handshake(self, page, timeout_ms: int = 25000, since_ms: int = 0) -> None:
        page.wait_for_function(
            """(since) => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
                const st = pdf && pdf.syncState;
                return !!(
                    st
                    && st.lastSuccessAt > since
                    && !st.pendingChanges
                    && !st.inFlight
                    && st.lastConfirmedToken
                );
            }""",
            arg=since_ms,
            timeout=timeout_ms,
        )
        if not self._pdf_posts:
            raise AssertionError("expected POST /api/works/{id}/pdf during PDF save handshake")
        # Durable path materializes PDF bytes only; legacy POSTs full-list
        # annotations first, then PDF with a claimed generation. Accept either:
        # PDF+annotations, or PDF with durable ops.
        durable = page.evaluate(
            """() => {
                const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
                const pdf = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
                return !!(pdf && pdf.annotationMutationDurable);
            }"""
        )
        if not durable and not self._ann_posts:
            raise AssertionError("expected POST /api/works/{id}/annotations during PDF save handshake")
        statuses = list(self._pdf_posts)
        if not durable:
            statuses.extend(self._ann_posts)
        if any(s >= 400 for s in statuses):
            raise AssertionError("PDF save handshake had a failed response")

    def _excuse_webkit_select_style_notices(self) -> None:
        """Drop one WebKit <select> notice per matching violation; fail closed otherwise."""
        if not getattr(self, "_allow_webkit_select_style_notices", False):
            return
        violations, self.style_violations = self.style_violations, []
        if not violations or any(v.get("tag") != "SELECT" or v.get("styled") is not False for v in violations):
            return
        budget = len(violations)
        kept = []
        for entry in self.console_errors:
            if budget and entry.split(" (", 1)[0] == WEBKIT_SELECT_STYLE_NOTICE:
                budget -= 1
                continue
            kept.append(entry)
        self.console_errors[:] = kept

    def _excuse_stale_materialization_notices(self) -> None:
        """Drop Chromium's resource line for each 409 POST /api/works/{id}/pdf.

        Only an ANNOTATION_MATERIALIZATION_STALE answer counts: an ACK moved
        the set while the export was on the wire, and the page claims again.
        Each excused line needs its own recorded response.
        """
        paths, self._stale_pdf_paths = self._stale_pdf_paths, []
        kept = []
        for entry in self.console_errors:
            match = next((p for p in paths if "status of 409 (Conflict)" in entry
                          and (entry.endswith(p + ")") or p + "?" in entry)), None)
            if match is None:
                kept.append(entry)
            else:
                paths.remove(match)
        self.console_errors[:] = kept

    def assert_clean(self) -> None:
        self._excuse_webkit_select_style_notices()
        self._excuse_stale_materialization_notices()
        problems = []
        if self.pageerrors:
            problems.append("pageerror: " + "; ".join(self.pageerrors[:5]))
            problems.append("first pageerror stack: " + self.pageerror_stack)
        if self.console_errors:
            problems.append("console error: " + "; ".join(self.console_errors[:5]))
        if self.failed_requests:
            problems.append("failed request: " + "; ".join(self.failed_requests[:5]))
        if self.http_5xx:
            problems.append("http 5xx: " + "; ".join(self.http_5xx[:5]))
        if self.external:
            problems.append("external network: " + "; ".join(self.external[:5]))
        if problems:
            raise AssertionError("unexpected browser failures:\n" + "\n".join(problems))


class AppServer:
    """One PRKS subprocess + temp storage. Seed before start()."""

    def __init__(self, seed_fn=None, extra_env=None, auth=None, members=(), first_run=False, choosable=False, script=None):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="prks-e2e-")
        # The storage root is a fresh, empty child directory so PRKS treats it
        # as a new root (storage-architecture §7.1); server output lives beside
        # it, never inside it, because a root holding unrelated files is refused.
        self.storage_root = os.path.join(self._tmpdir.name, "storage")
        os.mkdir(self.storage_root)
        self.port = find_free_port()
        self._auth = auth
        self._first_run = bool(first_run)
        self.origin = self._origin()
        self.ids = {}
        self.proc = None
        self._stdout_path = os.path.join(self._tmpdir.name, "server.stdout")
        self._stderr_path = os.path.join(self._tmpdir.name, "server.stderr")
        self._stdout = None
        self._stderr = None
        self._seed_fn = seed_fn
        # Optional subprocess env overrides (e.g. HTTPS_PROXY to deny a specific
        # best-effort outbound call deterministically). Never used to change how the
        # app talks to its own storage/port.
        self._extra_env = dict(extra_env or {})
        # A script that runs prks_app.py with a stand-in for what the internet
        # answers. Never one that changes PRKS's own routes.
        self._script = script
        # The disposable PostgreSQL Library behind this server; kept across
        # start retries, dropped by stop() (tests/e2e/postgres_identity.py).
        # `auth="session"` signs accounts in by password; `members` adds
        # editors beside the owner.
        self.library = None
        # The test's own handle on this Library (tests/e2e/library_store.py),
        # closed before the database is dropped.
        self._library_store = None
        self._members = tuple(members)
        # `first_run=True`: a database with no instance, so the server starts
        # in browser setup (#612) and is ready once /api/setup answers.
        if self._first_run and (seed_fn is not None or auth is not None or members):
            raise ValueError("a first-run server has no seed, auth mode or members: setup creates the owner")
        # `choosable=True` (first run only): the server runs without
        # --testing, its folder selected by a bootstrap config file in the
        # temporary directory rather than by PRKS_STORAGE, so setup still
        # offers another folder (#720). A choice rewrites that file and takes
        # effect at the next start().
        self._choosable = bool(choosable)
        if self._choosable and not self._first_run:
            raise ValueError("only a first-run server can still choose its folder")
        self.config_file = os.path.join(self._tmpdir.name, "config", "config.json")

    def _origin(self) -> str:
        """Where the browser opens this server; accounts that sign in need a host name a passkey accepts."""
        host = SESSION_HOST if self._auth == "session" or self._first_run else HOST
        return "http://%s:%s" % (host, self.port)

    def start(self):
        # The test this server belongs to, for the coverage map: its
        # background teardown finishes while the next test is running.
        self._owner_test_id = get_e2e_heartbeat().get("test_id") or ""
        if self.library is None and self._first_run:
            with profile_e2e_phase("postgres_provision"):
                self.library = provision_unconfigured(self.storage_root)
        if self.library is None:
            try:
                kwargs: dict[str, Any] = {"members": self._members}
                if self._auth is not None:
                    kwargs["auth"] = self._auth
                with profile_e2e_phase("postgres_provision"):
                    self.library = provision_library(self.storage_root, **kwargs)
            except Exception:
                self._tmpdir.cleanup()
                raise
        if self._seed_fn is not None:
            # The seed is rows in this server's own database, written through
            # the PostgreSQL facade as the owner, so each server builds its own.
            with profile_e2e_phase("seed_build"):
                self.ids = seed_postgres_library(self._seed_fn, self.storage_root, self.library)
        env = os.environ.copy()
        env.pop("PRKS_FOR_PROCESSING_DIR", None)
        if self._choosable:
            self._select_storage_by_config_file()
            for name in ("PRKS_TESTING", "PRKS_STORAGE"):
                env.pop(name, None)
            env["PRKS_CONFIG_FILE"] = self.config_file
            # Nothing may fall back to the real home's PRKS config or data.
            env["HOME"] = self._tmpdir.name
            env["PRKS_LOG_FILE"] = os.path.join(self._tmpdir.name, "prks-errors.log")
        else:
            env["PRKS_TESTING"] = "1"
            env["PRKS_STORAGE"] = self.storage_root
            env["PRKS_LOG_FILE"] = os.path.join(self.storage_root, "prks-errors.log")
        env["PYTHONUNBUFFERED"] = "1"
        env["PLAYWRIGHT_BROWSERS_PATH"] = str(apply_playwright_browser_env())
        # Only this server's own database: never a live deployment's settings.
        for name in ("PRKS_TEST_DATABASE_URL", "PRKS_DATABASE_URL_FILE"):
            env.pop(name, None)
        env.update(self.library.server_env())
        env.update(self._extra_env)
        # The child emits only fixed-name timing records in a disposable E2E
        # run. Never inherit this diagnostic from the ambient environment.
        env.pop(CHILD_STARTUP_PROFILE_ENV, None)
        if _ACTIVE_PROFILE is not None:
            env[CHILD_STARTUP_PROFILE_ENV] = "1"
            env["PRKS_E2E"] = "1"
        for attempt in range(SERVER_START_ATTEMPTS):
            started = time.perf_counter()
            profiled = _ACTIVE_PROFILE is not None
            try:
                self._spawn(env)
            except Exception:
                if profiled:
                    _profile_phase("server_spawn_failed", time.perf_counter() - started)
                raise
            # Do not sample extra clocks during ordinary (unprofiled) E2E.
            spawned = time.perf_counter() if profiled else None
            try:
                wait_http(self.origin + ("/api/setup" if self._first_run else "/api/works"))
            except Exception:
                # Keep failed/retried probes separate from the successful
                # attempt's inclusive server_start and its two detail phases.
                if profiled:
                    assert spawned is not None
                    _profile_phase("server_spawn_failed", spawned - started)
                    _profile_phase("server_http_ready_failed", time.perf_counter() - spawned)
                # Read the captured output *before* teardown: the log files live
                # in the server's temporary directory, which cleanup deletes.
                out = _read_file(self._stdout_path)
                err = _read_file(self._stderr_path)
                self._release_process()
                retryable = attempt + 1 < SERVER_START_ATTEMPTS and _address_in_use(out + err)
                if retryable:
                    # Only a genuine bind conflict earns another port. Any other
                    # startup failure is reported as itself.
                    self.port = find_free_port()
                    self.origin = self._origin()
                    continue
                self._drop_library()
                self._tmpdir.cleanup()
                raise RuntimeError(
                    "PRKS E2E server failed to start on %s\nstdout:\n%s\nstderr:\n%s"
                    % (self.origin, out[-4000:], err[-4000:])
                ) from None
            ready = time.perf_counter()
            # Only successful attempts train the historical inclusive phase.
            if profiled:
                assert spawned is not None
                _profile_phase("server_spawn", spawned - started)
                _profile_phase("server_http_ready", ready - spawned)
            _profile_phase("server_start", ready - started)
            if profiled:
                # Read only the successful subprocess's private stderr. Fresh
                # _spawn() truncates this file on any bind-conflict retry.
                for name, seconds in parse_records(_read_file(self._stderr_path)).items():
                    _profile_phase(name, seconds)
            e2e_heartbeat("SERVER_READY")
            return self
        raise RuntimeError("PRKS E2E server could not obtain a free port")

    def _select_storage_by_config_file(self):
        """Record ``storage_root`` in the config file, once, as ``storage choose`` would.

        A folder the config file selects must already carry its marker, so
        the root is stamped first. A later start keeps whatever the file says
        by then, including a folder the browser chose.
        """
        if os.path.exists(self.config_file):
            return
        from backend.storage import root_binding
        from backend.storage.bootstrap_config import BootstrapConfigStore, expect_absent
        from backend.storage.config import StorageConfig

        root_binding.open_storage_root(StorageConfig.for_testing(self.storage_root), register=False).release()
        BootstrapConfigStore(self.config_file).compare_and_set(expect=expect_absent(), local_root=self.storage_root)

    def _spawn(self, env):
        # Registered before the readiness probe, so a shutdown that lands while
        # the server is still starting still tears it down.
        if self not in _LIVE_SERVERS:
            _LIVE_SERVERS.append(self)
        # A start without --testing refuses a Git checkout, so a choosable
        # server runs from a tree without Git metadata, outside the zygote.
        tree = install_tree(os.path.join(self._tmpdir.name, "prks")) if self._choosable else REPO
        argv = [
            str(self._script or tree / "prks_app.py"),
            *(() if self._choosable else ("--testing",)),
            "--host",
            HOST,
            "--port",
            str(self.port),
        ]
        zygote = None if coverage_map.enabled() or self._choosable else _server_zygote()
        if zygote is not None:
            self.proc = zygote.spawn(argv, env, self._stdout_path, self._stderr_path, str(REPO))
            return
        self._stdout = open(self._stdout_path, "w", encoding="utf-8")
        self._stderr = open(self._stderr_path, "w", encoding="utf-8")
        # A coverage-map recording run (tests/e2e/coverage_map.py) runs the
        # same server under coverage.py; ordinary runs never do.
        interpreter = (
            coverage_map.server_argv(python_for_subprocess(), self._tmpdir.name)
            if coverage_map.enabled()
            else [python_for_subprocess()]
        )
        self.proc = subprocess.Popen(
            [*interpreter, *argv],
            cwd=str(tree),
            env=env,
            stdout=self._stdout,
            stderr=self._stderr,
        )

    def _release_process(self):
        """Terminate the subprocess and close its log handles, keeping storage."""
        try:
            _LIVE_SERVERS.remove(self)
        except ValueError:
            pass
        try:
            if self.proc is not None:
                _terminate(self.proc)
        finally:
            for handle in (self._stdout, self._stderr):
                if handle is not None:
                    try:
                        handle.close()
                    except OSError:
                        pass
            self._stdout = None
            self._stderr = None
            self.proc = None

    def captured_output(self) -> str:
        return "stdout:\n%s\nstderr:\n%s" % (
            _read_file(self._stdout_path),
            _read_file(self._stderr_path),
        )

    def _report_early_exit(self):
        """Print why the process already exited, before its logs are deleted."""
        proc = self.proc
        if proc is None:
            return
        code = proc.poll()
        if code is None:
            ended_without_report = getattr(proc, "ended_without_report", None)
            if ended_without_report is None:
                return
            if ended_without_report():
                code = "an unknown status"
            else:
                code = proc.poll()
                if code is None:
                    return
        lines = ["%s (pid %s) exited with %s before it was stopped; stderr:" % (self.origin, proc.pid, code)]
        lines += _read_file(self._stderr_path)[-4000:].splitlines()
        print("\n".join(SERVER_EXIT_MARKER + line for line in lines), file=sys.stderr, flush=True)

    def stop(self):
        """Stop the server, drop its database and delete its storage, then return."""
        started = time.perf_counter()
        self._report_early_exit()
        try:
            with profile_e2e_phase("server_stop_process"):
                self._finish_stop(drop=False)
            # Reached only once the process has exited: a live server keeps
            # its database and storage, and stays listed for stop_all_servers.
            try:
                self._drop_library()
            finally:
                with profile_e2e_phase("server_stop_temp_cleanup"):
                    self._tmpdir.cleanup()
        finally:
            try:
                finish_pending_teardown()
            finally:
                _profile_phase("server_stop", time.perf_counter() - started)

    def stop_later(self):
        """stop(), with the waiting moved off this test: the cleanup browser tests register.

        Sends SIGTERM and leaves the process exit (about 0.4 s on CI), the
        database drop and the temp cleanup to a background thread, so they
        overlap the next test. Isolation is unchanged: the next server has
        its own port, database and storage. One teardown runs at a time; a
        failed one is raised by the next stop or by the module cleanup that
        drains it, naming the test it belonged to.
        """
        started = time.perf_counter()
        self._report_early_exit()
        try:
            previous_failure = None
            try:
                finish_pending_teardown()
            except RuntimeError as exc:
                # Still stop this server; report the earlier failure after.
                previous_failure = exc
            if self.proc is not None and self.proc.poll() is None:
                self.proc.terminate()
            _start_teardown(self, get_e2e_heartbeat().get("test_id") or "")
            if previous_failure is not None:
                raise previous_failure
        finally:
            _profile_phase("server_stop", time.perf_counter() - started)

    def _finish_stop(self, *, drop=True, timeout=STOP_TIMEOUT_S):
        """End the process and close its logs; with ``drop``, also drop the database and storage.

        Records no profile phases itself: from stop_later() it runs while
        another test is active. If the process does not exit, raises and
        keeps everything (process, logs, database, storage, the
        _LIVE_SERVERS entry) so stop_all_servers() can try again.
        """
        if self.proc is not None:
            _terminate(self.proc, timeout)
            if self.proc.poll() is None:
                raise RuntimeError("PRKS E2E server process did not exit")
        for handle in (self._stdout, self._stderr):
            if handle is not None:
                try:
                    handle.close()
                except OSError:
                    pass
        self._stdout = None
        self._stderr = None
        self.proc = None
        try:
            _LIVE_SERVERS.remove(self)
        except ValueError:
            pass
        if coverage_map.enabled():
            try:
                coverage_map.record_server(getattr(self, "_owner_test_id", ""), self._tmpdir.name)
            except Exception as exc:  # noqa: BLE001 - a lost record must not fail the test
                print("coverage map: server record failed: %s" % type(exc).__name__, file=sys.stderr)
        if drop:
            self._drop_data()

    def _drop_data(self):
        """Drop the database and delete the storage of a server whose process has exited."""
        try:
            self._drop_library(profiled=False)
        finally:
            self._tmpdir.cleanup()

    def _drop_library(self, *, profiled=True):
        store, self._library_store = self._library_store, None
        if store is not None:
            store.close()  # its pool would hold the database open
        # Cleared only once dropped, so a failed drop can be retried by stop().
        if self.library is not None:
            with profile_e2e_phase("postgres_drop") if profiled else nullcontext():
                self.library.drop()
            self.library = None


# The one background teardown in flight: (thread, test id, error box, server). The
# lock is re-entrant and only guards the reference: run.py's SIGTERM handler
# calls stop_all_servers() on the main thread, possibly while that thread is
# inside one of these functions.
_TEARDOWN_LOCK = threading.RLock()
_PENDING_TEARDOWN = None
_TEARDOWN_CLEANUP_REGISTERED = False
_EXIT_DRAIN_REGISTERED = [False]
# Teardowns already reported as not finishing: their threads may still be
# running, so stop_all_servers() and the atexit drain wait for them too.
_STUCK_TEARDOWNS = []


def _start_teardown(server, test_id):
    global _PENDING_TEARDOWN, _TEARDOWN_CLEANUP_REGISTERED
    failure = []
    # "published" until the thread takes the server, or stop_all_servers()
    # claims it first (a signal between publishing and thread.start()).
    state = ["published"]

    def run():
        with _TEARDOWN_LOCK:
            if state[0] == "claimed":
                return  # shutdown stopped this server itself
            state[0] = "running"
        try:
            server._finish_stop()
        except BaseException as exc:  # noqa: BLE001 - re-raised by finish_pending_teardown
            failure.append(exc)

    thread = threading.Thread(target=run, name="prks-e2e-teardown", daemon=True)
    with _TEARDOWN_LOCK:
        _PENDING_TEARDOWN = (thread, test_id, failure, server, state)
        register = not _TEARDOWN_CLEANUP_REGISTERED
        _TEARDOWN_CLEANUP_REGISTERED = True
        register_exit = not _EXIT_DRAIN_REGISTERED[0]
        _EXIT_DRAIN_REGISTERED[0] = True
    if register_exit:
        # Registered here, after tests.pg.harness registered drop_all() for
        # this server's database: exit handlers run last-in first-out, so
        # the drain finishes the teardowns before that sweep drops what is left.
        atexit.register(_drain_teardowns_at_exit)
    thread.start()
    if register:
        # Drains the last teardown when the module ends, and reports a
        # failure there as a module error. Registered once per module.
        unittest.addModuleCleanup(_drain_teardown_for_module)


def _drain_teardown_for_module():
    global _TEARDOWN_CLEANUP_REGISTERED
    with _TEARDOWN_LOCK:
        _TEARDOWN_CLEANUP_REGISTERED = False
    finish_pending_teardown()


def finish_pending_teardown():
    """Wait for the background teardown; raise its failure, naming its test.

    The record stays visible while it is joined, so a signal handler or the
    atexit drain arriving meanwhile still finds and waits for it; it is
    cleared once, by whichever caller sees the thread finish.
    """
    global _PENDING_TEARDOWN
    with _TEARDOWN_LOCK:
        pending = _PENDING_TEARDOWN
    if pending is None:
        return
    thread, test_id, failure, _server, _state = pending
    # _terminate waits STOP_TIMEOUT_S, kills, and waits again; the drop and
    # cleanup are quick. A thread still alive after that is itself a failure.
    thread.join(timeout=4 * STOP_TIMEOUT_S)
    alive = thread.is_alive()
    with _TEARDOWN_LOCK:
        if _PENDING_TEARDOWN is not pending:
            return  # another caller already reported it
        # Listed as stuck before it stops being pending, so a signal handler
        # re-entering this lock always finds it in one of the two.
        if alive:
            _STUCK_TEARDOWNS.append(pending)
        _PENDING_TEARDOWN = None
    if alive:
        raise RuntimeError("PRKS E2E teardown of %s did not finish" % (test_id or "a server"))
    if failure:
        raise RuntimeError("PRKS E2E teardown of %s failed" % (test_id or "a server")) from failure[0]


def _join_stuck_teardowns(timeout):
    """Give teardowns that outlived their join one more wait, ``timeout`` in all.

    One shared deadline, not one per teardown: run.py's parent kills a
    worker that does not exit within its own shutdown budget.
    """
    with _TEARDOWN_LOCK:
        stuck = list(_STUCK_TEARDOWNS)
    deadline = time.monotonic() + timeout
    for record in stuck:
        record[0].join(timeout=max(0.0, deadline - time.monotonic()))
        if not record[0].is_alive():
            with _TEARDOWN_LOCK:
                if record in _STUCK_TEARDOWNS:
                    _STUCK_TEARDOWNS.remove(record)


def _teardown_records():
    """The pending teardown and the stuck ones: every thread that may still own a server."""
    with _TEARDOWN_LOCK:
        # The pending one first: it is the newest, and the likeliest to finish
        # within the budget. finish_pending_teardown() moves a record to the
        # stuck list before it clears the pending slot; a signal in between
        # must still see it once.
        pending = _PENDING_TEARDOWN
        if pending is None:
            return list(_STUCK_TEARDOWNS)
        return [pending] + [r for r in _STUCK_TEARDOWNS if r is not pending]


def _owned_servers():
    """ids of the servers a started teardown still holds (unstarted ones are claimed)."""
    with _TEARDOWN_LOCK:
        return {id(record[3]) for record in _teardown_records()
                if not _claim_unstarted(record) and record[0].is_alive()}


def _claim_unstarted(record):
    """Take a published teardown's server from a thread that has not started.

    Joining an unstarted thread raises, and once claimed the thread exits
    without touching the server, so shutdown can stop it itself.
    """
    with _TEARDOWN_LOCK:
        state = record[4]
        if state[0] == "published":
            state[0] = "claimed"
        return state[0] == "claimed"


def _forget_finished_teardowns():
    """Drop the teardowns that have finished (shutdown only: their failures are not reported)."""
    global _PENDING_TEARDOWN
    with _TEARDOWN_LOCK:
        _STUCK_TEARDOWNS[:] = [record for record in _STUCK_TEARDOWNS if record[0].is_alive()]
        if _PENDING_TEARDOWN is not None and not _PENDING_TEARDOWN[0].is_alive():
            _PENDING_TEARDOWN = None


def _drain_teardowns_at_exit():
    try:
        finish_pending_teardown()
    finally:
        _join_stuck_teardowns(STOP_TIMEOUT_S)


class FixtureServer:
    """tests/browser/serve.py on loopback for static fixtures."""

    def __init__(self):
        self.proc = None
        self.origin = None

    def start(self):
        self.proc = subprocess.Popen(
            [python_for_subprocess(), str(REPO / "tests" / "browser" / "serve.py")],
            cwd=str(REPO),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        origin = None
        t0 = time.time()
        assert self.proc.stdout is not None
        while time.time() - t0 < 15:
            line = self.proc.stdout.readline()
            if not line:
                break
            if "markdown_security.html" in line and "dompurify=" not in line:
                origin = line.strip().rsplit("/tests/", 1)[0]
                break
        if not origin:
            err = self.proc.stderr.read() if self.proc.stderr else ""
            self.stop()
            raise RuntimeError("could not parse serve.py URL\n%s" % err)
        self.origin = origin
        wait_http(origin + "/tests/browser/markdown_security.html")
        return self

    def stop(self):
        if self.proc is not None:
            _terminate(self.proc)
            for stream in (self.proc.stdout, self.proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass
            self.proc = None


def _profile_browser_navigation(page) -> None:
    """Capture opt-in Chromium navigation details without gating app readiness.

    These are browser PerformanceNavigationTiming durations, not another
    partition of the Python app_ready timer (which includes Playwright RPC).
    A missing/unsupported entry must never turn a passing E2E into a failure.
    """
    if _ACTIVE_PROFILE is None:
        return
    # Every successful open_app_page enters here once. Even exceptions,
    # unsupported entries and invalid ordering must count as missing samples.
    _profile_nav_count("nav_timing_attempts")
    try:
        timing = page.evaluate("""() => {
            const entry = performance.getEntriesByType('navigation')[0];
            if (!entry) return null;
            return {
                fetchStart: entry.fetchStart,
                responseStart: entry.responseStart,
                responseEnd: entry.responseEnd,
                domInteractive: entry.domInteractive,
                domContentLoadedEventStart: entry.domContentLoadedEventStart,
                domContentLoadedEventEnd: entry.domContentLoadedEventEnd
            };
        }""")
    except Exception:
        return
    if not isinstance(timing, dict):
        return
    keys = (
        "fetchStart", "responseStart", "responseEnd", "domInteractive",
        "domContentLoadedEventStart", "domContentLoadedEventEnd",
    )
    values = [timing.get(key) for key in keys]
    if not all((type(value) is int or type(value) is float) and math.isfinite(value) for value in values):
        return
    fetch, response_start, response_end, interactive, dcl_start, dcl_end = values
    assert fetch is not None
    assert response_start is not None
    assert response_end is not None
    assert interactive is not None
    assert dcl_start is not None
    if not 0 <= fetch <= response_start <= response_end <= interactive <= dcl_start <= dcl_end:
        return
    _profile_phase("nav_response_wait", (response_start - fetch) / 1000)
    _profile_phase("nav_response_body", (response_end - response_start) / 1000)
    assert dcl_end is not None
    _profile_phase("nav_dom_content_loaded", (dcl_end - response_end) / 1000)
    # Browser event milestones partition post-response DCL time, but cannot
    # distinguish parser work from synchronous JavaScript and resource stalls.
    _profile_phase("nav_until_interactive", (interactive - response_end) / 1000)
    _profile_phase("nav_interactive_to_dcl", (dcl_start - interactive) / 1000)
    _profile_phase("nav_dcl_handlers", (dcl_end - dcl_start) / 1000)
    _profile_nav_count("nav_timing_samples")


def _page_start_report(page, collector) -> str:
    """What a page that did not open had done: its problems, its answered requests, its locks and its route."""
    try:
        # `page.evaluate` has no timeout, and the page can be blocked.
        state = page.wait_for_function("""async () => {
            const context = window.prksGetMainTabContext?.();
            const locks = await navigator.locks.query();
            return {
                ready: document.readyState,
                worker: navigator.serviceWorker?.controller?.state ?? null,
                vue: typeof window.prksVuePresentRoute,
                route: context?.route?.canonicalHash ?? null,
                shown: context?.lastResolvedRoute?.canonicalHash ?? null,
                generation: context?.generation ?? null,
                locks: ['held', 'pending'].map(kind => kind + ': ' + locks[kind].map(lock => lock.name).join(', ')),
                answered: performance.getEntriesByType('resource')
                    .map(entry => new URL(entry.name).pathname + ' ' + Math.round(entry.responseEnd))
                    .filter(entry => /^\\/(api|vue)\\//.test(entry)),
            };
        }""", timeout=5000).json_value()
    except Exception as err:
        state = f"the page did not answer: {type(err).__name__}"
    problems = {
        "pageerrors": collector.pageerrors, "stack": collector.pageerror_stack, "console": collector.console_errors,
        "failed": collector.failed_requests, "http_5xx": collector.http_5xx,
    }
    report = f"page at the timeout: {state}\nproblems: { {name: found for name, found in problems.items() if found} }"
    if collector.http_5xx:
        report += "".join("\n" + server.captured_output()[-6000:] for server in _LIVE_SERVERS if page.url.startswith(server.origin))
    return report


def open_app_page(browser, origin: str, service_workers: str = "block", *, install_clock: bool = False,
                  allow_webkit_resize_notices: bool = False, allow_webkit_select_style_notices: bool = False,
                  route_external: bool = False):
    started = time.perf_counter()
    # Prefer-reduced-motion is opt-in (`PRKS_E2E_REDUCED_MOTION=1`). Emulating
    # it by default breaks layout/scroll assertions that measure real overflow
    # and compact collapsed chrome (global CSS zeroes transition durations).
    context_kwargs = {
        "viewport": {"width": 1400, "height": 900},
        "service_workers": service_workers,
    }
    if _env_enabled("PRKS_E2E_REDUCED_MOTION"):
        context_kwargs["reduced_motion"] = "reduce"
    context = browser.new_context(**context_kwargs)
    describe_videos(context)
    page = context.new_page()
    # Time-sensitive browser tests opt in before application scripts register
    # timers; installing after navigation can invalidate existing timer IDs.
    if install_clock:
        page.clock.install()
    collector = PageCollector(
        page, origin, allow_webkit_resize_notices=allow_webkit_resize_notices,
        allow_webkit_select_style_notices=allow_webkit_select_style_notices,
        route_external=route_external,
    )
    _profile_phase("browser_context", time.perf_counter() - started)
    e2e_heartbeat("CONTEXT_READY")

    started = time.perf_counter()
    # Canonical home is #/folders. Load it directly: empty-hash canonicalize already
    # mounts .prks-folder-library with location.hash === '#/folders', so the old
    # Folders nav click was a pure re-navigation (~45ms median measured waste).
    # Do not invent fake init state — wait on the real shell + Folders surface.
    profiled = _ACTIVE_PROFILE is not None
    # Stage details are held locally until this page opens successfully. If a
    # later step fails, all elapsed stages of THIS attempt use *_failed names,
    # so a prior successful app_ready in the same test cannot mask their cost.
    stages = {} if profiled else None
    stage_start = started
    stage = "app_navigation"
    try:
        page.goto(origin + "/#/folders", wait_until="domcontentloaded")
        if profiled:
            now = time.perf_counter()
            assert stages is not None
            stages[stage] = now - stage_start
            stage_start = now

        stage = "app_sidebar_wait"
        page.wait_for_selector("#sidebar", state="attached")
        if profiled:
            now = time.perf_counter()
            assert stages is not None
            stages[stage] = now - stage_start
            stage_start = now

        stage = "app_folder_wait"
        page.wait_for_selector(".prks-folder-library")
        if profiled:
            now = time.perf_counter()
            assert stages is not None
            stages[stage] = now - stage_start
            stage_start = now

        stage = "app_route_wait"
        page.wait_for_function("() => location.hash === '#/folders'")
    except Exception as err:
        if profiled:
            assert stages is not None
            stages[stage] = time.perf_counter() - stage_start
            assert stages is not None
            for name, seconds in stages.items():
                _profile_phase(name + "_failed", seconds)
        err.add_note(_page_start_report(page, collector))
        raise

    ready = time.perf_counter()
    if profiled:
        assert stages is not None
        stages[stage] = ready - stage_start
        assert stages is not None
        for name, seconds in stages.items():
            _profile_phase(name, seconds)
    # Real readiness failures still propagate; this inclusive phase is for
    # successfully completed navigation and all three original checks only.
    _profile_phase("app_ready", ready - started)
    e2e_heartbeat("APP_READY")
    # Profiling only: read browser-native milestones after the existing checks.
    # Never let telemetry exceptions relax or add to readiness assertions.
    if profiled:
        _profile_browser_navigation(page)
    return page, context, collector


def _read_file(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except OSError:
        return ""


VIDEO_DETAILS = "**/api/works/video-details"


def describe_videos(target, title: str = "", author: str = "", picture: str | None = None) -> None:
    """Answer what a video site says about any video: no test asks a real site."""
    answer = {"title": title, "author": author, "seconds": None, "picture_url": "", "picture": picture}
    target.route(VIDEO_DETAILS, lambda route: route.fulfill(json=answer))


def choose_video(page, url: str) -> None:
    """The first step of New File: an address of a video. Opens the fields of a video."""
    page.locator("#work-source-address").fill(url)
    page.locator("[data-look-up-source]").click()
    page.locator("#work-video-url").wait_for(state="visible")


def choose_entry(page) -> None:
    """The first step of New File: a file without a PDF, video or number."""
    page.locator("[data-new-entry]").click()
    page.locator("#work-title").wait_for(state="visible")
