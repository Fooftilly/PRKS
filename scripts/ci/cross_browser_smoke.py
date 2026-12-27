#!/usr/bin/env python3
"""Advisory Firefox/WebKit smoke on PRKS's existing isolated Playwright AppServer.

It runs the shell, first-run setup with the first passkey, two-step sign-in
and sign-out, and one offline Research Notes edit on disposable --testing
servers only. Neither engine has a Playwright virtual authenticator, so a
software authenticator answers the page's WebAuthn calls
(tests/e2e/software_webauthn.py). It is not a
PostgreSQL performance probe and is not part of the required Chromium full-E2E
gate. No arbitrary origins or storage.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
from collections.abc import Mapping
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.e2e.fixtures import seed_library  # noqa: E402
from tests.e2e.harness import AppServer, PageCollector, open_app_page, wait_for_async  # noqa: E402
from tests.e2e.install_browser import apply_playwright_browser_env  # noqa: E402
from tests.e2e.pdf_readiness import _wait_pdf_tab, _wait_pdf_viewer  # noqa: E402
from tests.e2e.postgres_identity import OWNER_LOGIN, PASSWORD, issue_setup_token  # noqa: E402
from tests.e2e.software_webauthn import install_software_webauthn  # noqa: E402
from tests.e2e.test_offline import _wait_entity_cached, _wait_sw_active  # noqa: E402
from tests.software_authenticator import SoftwareAuthenticator  # noqa: E402

ENGINES = ("firefox", "webkit")
SHELL_CHECKS = ("folders", "work_detail", "notes_editor", "notes_save_reload", "settings_focus", "pdf_render", "split_panes", "split_reload")
SESSION_CHECKS = ("first_run_setup", "password_sign_in", "sign_out")
OFFLINE_CHECKS = ("offline_edit_reload", "offline_sync_reconnect")
CHECKS = SHELL_CHECKS + SESSION_CHECKS + OFFLINE_CHECKS
# An engine gap stays visible: its check still runs and must still show the
# gap, its owner issue is in the report, and a fixed gap fails the smoke.
KNOWN_ENGINE_GAPS: dict[str, dict[str, int]] = {}
# Playwright's Firefox bypasses the cache on a page with a route, and Gecko
# fails a forced-offline load that bypasses the cache before the service
# worker sees it (#1549). These engines drop the collector route while the
# context is offline; it is back before the context goes online.
ROUTE_LIFTED_OFFLINE = frozenset({"firefox"})
COLLECTOR_ROUTE = "**/*"
SETUP_LOGIN = "first-owner"
# A live deployment's settings. PRKS_TEST_DATABASE_URL is allowed: the E2E
# AppServer needs that disposable server and only ever uses databases its own
# harness created (tests/e2e/postgres_identity.py, tests/pg/harness.py).
INHERITED_DB_SETTINGS = ("PRKS_AUTH", "PRKS_DATABASE_URL", "PRKS_DATABASE_URL_FILE")

_SPLIT_PDF_OWNERS = """({mainTabId, secondaryTabId, mainWorkId, secondaryWorkId}) => {
    const get = window.prksGetTabContext;
    const main = get && get(mainTabId);
    const secondary = get && get(secondaryTabId);
    const workA = main && main.getEntity && main.getEntity('work');
    const workB = secondary && secondary.getEntity && secondary.getEntity('work');
    const pdfA = main && main.getResource && main.getResource('pdf');
    const pdfB = secondary && secondary.getResource && secondary.getResource('pdf');
    return !!(workA && workB && pdfA && pdfB &&
        String(workA.id) === String(mainWorkId) &&
        String(workB.id) === String(secondaryWorkId) &&
        String(pdfA.workId) === String(mainWorkId) &&
        String(pdfB.workId) === String(secondaryWorkId));
}"""


class SmokeFailure(RuntimeError):
    """Only synthetic engine/stage and exception type; no browser diagnostics."""

    def __init__(self, engine: str, stage: str, cause_type: str) -> None:
        self.engine = engine
        self.stage = stage
        self.cause_type = cause_type
        super().__init__(f"{engine}/{stage} ({cause_type})")


def close_preserving_failure(resource, *, engine: str, stage: str, failed: bool) -> None:
    """Do not replace the primary failure with an error during cleanup."""
    try:
        resource.close()
    except Exception as exc:
        if not failed:
            raise SmokeFailure(engine, stage, type(exc).__name__) from None


def collector_failure_categories(collector) -> str:
    """Only fixed category names/counts, never URLs, exceptions or page text."""
    categories = (
        ("pageerrors", "page"),
        ("console_errors", "console"),
        ("failed_requests", "request"),
        ("http_5xx", "http5xx"),
        ("external", "external"),
    )
    flagged = []
    for attr, label in categories:
        values = getattr(collector, attr, None)
        if isinstance(values, list) and values:
            flagged.append(f"{label}-{min(len(values), 99)}")
    if collector.pageerrors:
        # The E2E collector captures Playwright's exception class separately
        # from its potentially sensitive message. Only fixed names escape.
        allowed = frozenset((
            "TypeError", "ReferenceError", "SyntaxError", "RangeError",
            "AbortError", "InvalidStateError", "NotFoundError", "Error",
        ))
        labels = []
        names = getattr(collector, "pageerror_names", None)
        for name in (names[:5] if isinstance(names, list) else []):
            labels.append(name.lower() if name in allowed else "unknown")
        if len(labels) < min(len(collector.pageerrors), 5):
            labels.extend(["unknown"] * (min(len(collector.pageerrors), 5) - len(labels)))
        flagged.append("kinds-" + "_".join(labels))
    return "_".join(flagged) or "unknown"


def verify_isolation(environ: Mapping[str, str]) -> None:
    """Never let a synthetic cross-browser test inherit a real database."""
    if any(environ.get(name, "").strip() for name in INHERITED_DB_SETTINGS):
        raise RuntimeError("Cross-browser smoke refuses inherited auth/database settings")


def known_gaps(engine: str) -> list[dict]:
    return [
        {"gap": gap, "issue": issue}
        for gap, issue in sorted(KNOWN_ENGINE_GAPS.get(engine, {}).items())
    ]


def verify_report(report: dict, requested: tuple[str, ...]) -> None:
    """Fail closed if a browser or any required interaction went unrecorded."""
    if report.get("format") != "prks-cross-browser-smoke-v1":
        raise ValueError("cross-browser report has an unknown format")
    if report.get("fixture") != "disposable_appserver_disposable_postgres":
        raise ValueError("cross-browser smoke fixture is not isolated")
    cases = report.get("browsers")
    if not isinstance(cases, list) or len(cases) != len(requested):
        raise ValueError("a requested browser was not tested")
    if [item.get("engine") for item in cases if isinstance(item, dict)] != list(requested):
        raise ValueError("cross-browser report missing or duplicating an engine")
    for item in cases:
        if item.get("checks") != list(CHECKS) or item.get("passed") is not True:
            raise ValueError("cross-browser report lacks completed interaction checks")
        version = item.get("version")
        if not isinstance(version, str) or not version or len(version) > 64:
            raise ValueError("cross-browser report has invalid browser version")
        if item.get("known_gaps") != known_gaps(item.get("engine", "")):
            raise ValueError("cross-browser report does not list the known engine gaps")


def smoke(browser, origin: str, work_id: str, related_work_id: str, *, engine: str) -> None:
    """One real app session; label each failure without printing page details."""
    stage = "app_open"
    context = None
    failed = False
    try:
        page, context, collector = open_app_page(
            browser, origin, allow_webkit_resize_notices=(engine == "webkit"),
            allow_webkit_select_style_notices=(engine == "webkit"),
            route_external=True,
        )
        stage = "folders"
        page.locator("[data-prks-folder-library-view]").wait_for(
            state="visible", timeout=15000
        )
        stage = "work_detail"
        page.evaluate("id => window.prksNavigate('#/works/' + id)", work_id)
        page.locator(".work-detail").first.wait_for(state="visible", timeout=20000)
        stage = "notes_editor"
        # A visible wrapper alone does not mean the async editor has mounted.
        page.locator(".CodeMirror").first.wait_for(state="visible", timeout=30000)
        stage = "notes_save_reload"
        # Real keyboard edit, not a programmatic value assignment. Use a
        # different synthetic value per browser so an unchanged backend body
        # cannot pass the second run against the shared disposable server.
        note_text = f"PRKS cross-browser synthetic notes ({engine})"
        page.locator(".work-notes-editor-wrap .CodeMirror").first.click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(note_text)
        # A green UI label is insufficient: require independent server state.
        page.locator(
            '[data-prks-role="editor-status"]', has_text="All changes saved"
        ).wait_for(state="visible", timeout=30000)
        wait_for_async(
            page,
            """async ({id, text}) => {
                const response = await fetch('/api/works/' + encodeURIComponent(id),
                                             { cache: 'no-store' });
                if (!response.ok) return false;
                const work = await response.json();
                return !!(work && work.text_content === text);
            }""",
            arg={"id": work_id, "text": note_text},
            timeout=30000,
        )
        # A fresh document must load the committed value, not merely keep an
        # unsaved draft in the current CodeMirror instance.
        page.reload(wait_until="domcontentloaded")
        page.locator(".work-detail").first.wait_for(state="visible", timeout=20000)
        page.locator(".CodeMirror").first.wait_for(state="visible", timeout=30000)
        page.wait_for_function(
            """({id, text}) => {
                const ctx = window.prksGetFocusedTabContext &&
                            window.prksGetFocusedTabContext();
                const work = ctx && ctx.getEntity && ctx.getEntity('work');
                const notes = ctx && ctx.getResource && ctx.getResource('workNotes');
                return !!(work && String(work.id) === String(id) &&
                    notes && notes.editor && notes.editor.value() === text);
            }""",
            arg={"id": work_id, "text": note_text},
            timeout=30000,
        )
        stage = "settings_focus"
        settings = page.locator("button.settings-btn")
        settings.focus()
        page.keyboard.press("Enter")
        page.locator("#settings-modal:not(.hidden)").wait_for(
            state="visible", timeout=15000
        )
        page.keyboard.press("Escape")
        page.locator("#settings-modal").wait_for(state="hidden", timeout=15000)
        if not page.evaluate(
            "() => !!(document.activeElement && "
            "document.activeElement.classList.contains('settings-btn'))"
        ):
            raise AssertionError("settings dialog did not restore keyboard focus")
        stage = "pdf_render"
        # Existing Chromium E2E readiness contract: a real page image, not
        # merely a PDF toolbar or a completed HTTP response.
        _wait_pdf_viewer(page)

        stage = "split_panes"
        page.evaluate(
            "id => window.prksNavigate('#/works/' + id, { target: 'tile' })",
            related_work_id,
        )
        page.wait_for_function(
            """() => {
                const s = window.prksWorkspaceSnapshot && window.prksWorkspaceSnapshot();
                return !!(s && s.mode === 'tiled' &&
                    s.secondaryTree && s.secondaryTree.type === 'leaf' &&
                    s.mainTabId && s.secondaryTree.tabId &&
                    s.mainTabId !== s.secondaryTree.tabId);
            }""",
            timeout=30000,
        )
        snap = page.evaluate("() => window.prksWorkspaceSnapshot()")
        # Distinct tab IDs alone are insufficient: confirm two separately
        # owned Work and PDF resources, not two views of the same Work.
        page.wait_for_function(
            _SPLIT_PDF_OWNERS,
            arg={
                "mainTabId": snap["mainTabId"],
                "secondaryTabId": snap["secondaryTree"]["tabId"],
                "mainWorkId": work_id,
                "secondaryWorkId": related_work_id,
            },
            timeout=30000,
        )
        # Independently wait for both mounted PDFs. Merely seeing two panes
        # is not evidence that both reading contexts finished loading.
        _wait_pdf_tab(page, snap["mainTabId"])
        _wait_pdf_tab(page, snap["secondaryTree"]["tabId"])
        page.locator(".prks-tile--main .prks-pdf-render-image").first.wait_for(
            state="visible", timeout=30000,
        )
        page.locator(".prks-tile--secondary .work-detail").wait_for(
            state="visible", timeout=30000,
        )
        page.locator(".prks-tile--secondary .CodeMirror").wait_for(
            state="visible", timeout=30000,
        )
        page.locator(".prks-tile--secondary .prks-pdf-render-image").first.wait_for(
            state="visible", timeout=30000,
        )
        stage = "browser_errors_pre_reload"
        # Check earlier browser exceptions *before* remount. Keep them
        # visible with safe categories; never clear or excuse failures.
        try:
            collector.assert_clean()
        except AssertionError:
            stage += "_" + collector_failure_categories(collector)
            raise
        stage = "split_reload"
        # Match the existing Chromium E2E _flush_workspace test helper.
        # Fail closed if the persistence API was removed or renamed.
        page.evaluate("() => window.prksFlushWorkspacePersistence()")
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function(
            """({mainTabId, secondaryTabId}) => {
                if (window.__prksWorkspaceReady !== true) return false;
                const s = window.prksWorkspaceSnapshot && window.prksWorkspaceSnapshot();
                return !!(s && s.mode === 'tiled' &&
                    s.mainTabId === mainTabId &&
                    s.secondaryTree && s.secondaryTree.type === 'leaf' &&
                    s.secondaryTree.tabId === secondaryTabId);
            }""",
            arg={
                "mainTabId": snap["mainTabId"],
                "secondaryTabId": snap["secondaryTree"]["tabId"],
            },
            timeout=30000,
        )
        page.wait_for_function(
            _SPLIT_PDF_OWNERS,
            arg={
                "mainTabId": snap["mainTabId"],
                "secondaryTabId": snap["secondaryTree"]["tabId"],
                "mainWorkId": work_id,
                "secondaryWorkId": related_work_id,
            },
            timeout=30000,
        )
        # Verify both rendered PDF contexts again after remount. A restored
        # layout alone can conceal unloaded or incorrectly owned readers.
        _wait_pdf_tab(page, snap["mainTabId"])
        _wait_pdf_tab(page, snap["secondaryTree"]["tabId"])
        page.locator(".prks-tile--main .prks-pdf-render-image").first.wait_for(
            state="visible", timeout=30000,
        )
        page.locator(".prks-tile--secondary .prks-pdf-render-image").first.wait_for(
            state="visible", timeout=30000,
        )
        stage = "browser_errors"
        try:
            collector.assert_clean()
        except AssertionError:
            stage = "browser_errors_" + collector_failure_categories(collector)
            raise
    except Exception as exc:
        failed = True
        # Playwright exceptions may include URLs, selectors and page text.
        raise SmokeFailure(engine, stage, type(exc).__name__) from None
    finally:
        if context is not None:
            close_preserving_failure(
                context, engine=engine, stage="context_close", failed=failed
            )


def _signed_out_page(browser, origin: str, engine: str, passkey):
    """A fresh browser without a session whose passkey is ``passkey``: open_app_page needs a signed-in Library."""
    context = browser.new_context(
        viewport={"width": 1400, "height": 900}, service_workers="block"
    )
    install_software_webauthn(context, passkey, origin)
    page = context.new_page()
    collector = PageCollector(
        page, origin, allow_webkit_resize_notices=(engine == "webkit"),
        allow_webkit_select_style_notices=(engine == "webkit"),
        route_external=True,
    )
    return page, context, collector


def _assert_no_page_errors(collector) -> None:
    # Sign-in, setup and offline pages log expected 401s and failed requests,
    # as in their Chromium E2E tests; script exceptions still fail.
    if collector.pageerrors:
        raise AssertionError("page error")


def first_run_setup(browser, server, *, engine: str) -> None:
    """Browser setup on a database with no instance, the owner's first passkey, then the owner's sign-in."""
    stage = "first_run_setup"
    context = None
    failed = False
    try:
        passkey = SoftwareAuthenticator(server.origin)
        page, context, collector = _signed_out_page(browser, server.origin, engine, passkey)
        page.goto(server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for(state="visible", timeout=20000)
        page.fill("#prks-setup-token", issue_setup_token(server.library))
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Owner and Library").wait_for(timeout=15000)
        page.fill("#prks-setup-login", SETUP_LOGIN)
        # A fresh owner password per run.
        password = secrets.token_urlsafe(24)
        page.fill("#prks-setup-password", password)
        page.fill("#prks-setup-password-again", password)
        page.fill("#prks-setup-library", "Synthetic setup Library")
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Review").wait_for(timeout=15000)
        page.get_by_role("button", name="Finish setup").click()
        # Setup hands the owner's one-time code to the sign-in page; the code adds the first passkey.
        page.locator("#prks-sign-in-code-form").wait_for(state="visible", timeout=30000)
        response = context.request.get(server.origin + "/api/setup")
        if response.status != 200 or response.json().get("state") != "ready":
            raise AssertionError("setup did not finish on the server")
        if not page.input_value("#prks-sign-in-code"):
            raise AssertionError("setup handed over no code")
        page.fill("#prks-sign-in-new-password", password)
        page.fill("#prks-sign-in-new-again", password)
        page.click("#prks-sign-in-code-form button[type=submit]")
        page.locator("#prks-sign-in-recovery-code-list li").first.wait_for(timeout=30000)
        if page.locator("#prks-sign-in-recovery-code-list li").count() != 10:
            raise AssertionError("first passkey gave no recovery codes")
        page.click("#prks-sign-in-recovery-codes-done")
        _sign_in(page, SETUP_LOGIN, password)
        # A reload keeps the session: it opens the Library, not setup.
        page.reload(wait_until="domcontentloaded")
        page.locator(".prks-folder-library").wait_for(state="visible", timeout=30000)
        if page.locator("#prks-setup-heading").count() or page.locator("#prks-sign-in").count():
            raise AssertionError("setup or sign-in shown after setup")
        _assert_no_page_errors(collector)
    except Exception as exc:
        failed = True
        raise SmokeFailure(engine, stage, type(exc).__name__) from None
    finally:
        if context is not None:
            close_preserving_failure(
                context, engine=engine, stage="context_close", failed=failed
            )


_SERVER_SESSION = """async () => {
    const response = await fetch('/api/works', { cache: 'no-store' });
    return response.status;
}"""


def _sign_in(page, login: str, password: str) -> None:
    """Both steps in the page's dialog: the password (Enter), then the passkey the page asks for at once."""
    page.fill("#prks-sign-in-login", login)
    page.fill("#prks-sign-in-password", password)
    with page.expect_navigation(wait_until="domcontentloaded", timeout=30000):
        page.keyboard.press("Enter")
    page.locator(".prks-folder-library").wait_for(state="visible", timeout=30000)
    if page.locator("#prks-sign-in").count():
        raise AssertionError("sign-in dialog still shown")


def password_session(browser, origin: str, passkey, *, engine: str) -> None:
    """Password and passkey sign-in in the page's dialog, then an explicit sign-out."""
    stage = "password_sign_in"
    context = None
    failed = False
    try:
        page, context, collector = _signed_out_page(browser, origin, engine, passkey)
        page.goto(origin + "/#/folders", wait_until="domcontentloaded")
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        _sign_in(page, OWNER_LOGIN, PASSWORD)
        if page.evaluate(_SERVER_SESSION) != 200:
            raise AssertionError("server did not accept the session")
        if not page.evaluate(
            "async () => { const s = await prksBrowserScope.resolve(); return !!(s && s.userId); }"
        ):
            raise AssertionError("page did not bind the signed-in account")

        stage = "sign_out"
        page.locator("#prks-account-btn").click()
        page.locator("#prks-sign-out-btn").click()
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        if page.evaluate(_SERVER_SESSION) != 401:
            raise AssertionError("server session survived sign-out")
        _assert_no_page_errors(collector)
    except Exception as exc:
        failed = True
        raise SmokeFailure(engine, stage, type(exc).__name__) from None
    finally:
        if context is not None:
            close_preserving_failure(
                context, engine=engine, stage="context_close", failed=failed
            )


_PENDING_NOTES = """(count) => prksSync.store.listOperations().then(rows => {
    const notes = rows.filter(r => r.operation === 'SET_WORK_RESEARCH_NOTE');
    return notes.length === count && !notes.some(r => r.status === 'syncing');
})"""

_EDITOR_HOLDS = """({id, text}) => {
    const ctx = window.prksGetFocusedTabContext && window.prksGetFocusedTabContext();
    const work = ctx && ctx.getEntity && ctx.getEntity('work');
    const notes = ctx && ctx.getResource && ctx.getResource('workNotes');
    return !!(work && String(work.id) === String(id) &&
        notes && notes.editor && notes.editor.value() === text);
}"""

_SERVER_NOTE = """async ({id, text}) => {
    const response = await fetch('/api/works/' + encodeURIComponent(id), { cache: 'no-store' });
    if (!response.ok) return false;
    const work = await response.json();
    return !!(work && work.text_content === text);
}"""


def _go_offline(page, context, collector, *, engine: str) -> None:
    context.set_offline(True)
    if engine in ROUTE_LIFTED_OFFLINE:
        page.unroute(COLLECTOR_ROUTE, collector._on_route)


def _go_online(page, context, collector, *, engine: str) -> None:
    if engine in ROUTE_LIFTED_OFFLINE:
        page.route(COLLECTOR_ROUTE, collector._on_route)
    context.set_offline(False)


def offline_round_trip(browser, server, work_id: str, *, engine: str) -> None:
    """One offline Research Notes edit: queued, kept across a reload, sent on reconnect."""
    origin = server.origin
    stage = "app_open"
    # A fixed step label inside a check: Playwright's own error text is never reported.
    step = ""
    context = None
    probe = None
    failed = False
    try:
        page, context, collector = open_app_page(
            browser, origin, service_workers="allow",
            allow_webkit_resize_notices=(engine == "webkit"),
            allow_webkit_select_style_notices=(engine == "webkit"),
            route_external=True,
        )
        stage = "offline_edit_reload"
        step = "service_worker"
        _wait_sw_active(page)
        step = "open_work"
        page.evaluate("id => window.prksNavigate('#/works/' + id)", work_id)
        page.locator(".work-notes-editor-wrap .CodeMirror").first.wait_for(
            state="visible", timeout=30000
        )
        # A reload offline needs the Work in the offline store first.
        step = "cache_work"
        _wait_entity_cached(page, "work", work_id)
        step = "go_offline"
        # The same offline signal as the Chromium offline E2E helpers.
        _go_offline(page, context, collector, engine=engine)
        page.evaluate("() => prksOfflineNoteRequestFailure()")
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'", timeout=15000)
        step = "type"
        note_text = f"PRKS cross-browser offline notes ({engine})"
        page.locator(".work-notes-editor-wrap .CodeMirror").first.click()
        page.keyboard.press("Control+A")
        page.keyboard.insert_text(note_text)
        page.wait_for_function(
            _EDITOR_HOLDS, arg={"id": work_id, "text": note_text}, timeout=15000
        )
        step = "queue"
        page.evaluate(
            "() => window.prksFlushPendingWorkResearchNotes(window.prksGetFocusedTabContext())"
        )
        wait_for_async(page, _PENDING_NOTES, arg=1, timeout=25000)
        # Another browser context is not offline: the server must not hold the edit yet.
        step = "server_held"
        probe = browser.new_context()
        held = probe.request.get(origin + "/api/works/" + work_id)
        if held.status != 200 or held.json().get("text_content") == note_text:
            raise AssertionError("an offline edit reached the server")
        step = "reload"
        page.reload(wait_until="domcontentloaded")
        page.locator(".work-notes-editor-wrap .CodeMirror").first.wait_for(
            state="visible", timeout=30000
        )
        step = "reload_editor"
        page.wait_for_function(
            _EDITOR_HOLDS, arg={"id": work_id, "text": note_text}, timeout=30000
        )
        step = "reload_queue"
        # A page that thinks it is online would send the edit before reconnect.
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'", timeout=15000)
        wait_for_async(page, _PENDING_NOTES, arg=1, timeout=25000)

        stage = "offline_sync_reconnect"
        step = "go_online"
        _go_online(page, context, collector, engine=engine)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        page.wait_for_function("() => prksOfflineRuntimeState() === 'online'", timeout=15000)
        step = "drain"
        wait_for_async(page, _PENDING_NOTES, arg=0, timeout=30000)
        step = "server_note"
        wait_for_async(
            page, _SERVER_NOTE, arg={"id": work_id, "text": note_text}, timeout=30000
        )
        step = "page_errors"
        _assert_no_page_errors(collector)
    except Exception as exc:
        failed = True
        label = stage + "_" + step if step else stage
        raise SmokeFailure(engine, label, type(exc).__name__) from None
    finally:
        if probe is not None:
            close_preserving_failure(probe, engine=engine, stage="probe_close", failed=failed)
        if context is not None:
            close_preserving_failure(
                context, engine=engine, stage="context_close", failed=failed
            )


def stop_servers(servers, *, failed: bool) -> None:
    """Stop every server, even after one fails; never replace the primary failure."""
    error = None
    for server in reversed(servers):
        try:
            server.stop()
        except Exception as exc:
            if error is None:
                error = exc
    if error is not None and not failed:
        raise SmokeFailure("setup", "server_stop", type(error).__name__) from None


def run(engines: tuple[str, ...], output: Path | None = None) -> dict:
    verify_isolation(os.environ)
    if not engines or len(set(engines)) != len(engines) or any(
        engine not in ENGINES for engine in engines
    ):
        raise ValueError("select unique, supported Playwright browser engines")
    # Reuse Playwright's exact pinned revision and repository-local browser cache.
    apply_playwright_browser_env()
    from playwright.sync_api import sync_playwright

    server = AppServer(seed_fn=seed_library)
    # Password accounts; E2E elsewhere runs as the loopback owner.
    session_server = AppServer(seed_fn=seed_library, auth="session")
    servers = [server, session_server]
    report = {
        "format": "prks-cross-browser-smoke-v1",
        "fixture": "disposable_appserver_disposable_postgres",
        "browsers": [],
    }
    engine = "setup"
    stage = "server_start"
    run_failed = False
    try:
        server.start()  # only a throwaway --testing process bound to 127.0.0.1
        stage = "session_server_start"
        session_server.start()
        stage = "playwright_start"
        with sync_playwright() as playwright:
            for engine in engines:
                stage = "first_run_server_start"
                # Setup runs once per database, so each engine gets its own.
                setup_server = AppServer(first_run=True)
                servers.append(setup_server)
                setup_server.start()
                stage = "browser_launch"
                browser = getattr(playwright, engine).launch(headless=True)
                stage = "browser_smoke"
                failed = False
                try:
                    smoke(
                        browser, server.origin, server.ids["work_a"],
                        server.ids["work_b"], engine=engine,
                    )
                    first_run_setup(browser, setup_server, engine=engine)
                    if session_server.library is None:
                        raise RuntimeError("session server has no Library")
                    password_session(
                        browser, session_server.origin,
                        session_server.library.passkeys[OWNER_LOGIN], engine=engine,
                    )
                    offline_round_trip(
                        browser, server, server.ids["work_a"], engine=engine,
                    )
                    stage = "browser_version"
                    report["browsers"].append({
                        "engine": engine,
                        "version": browser.version,
                        "checks": list(CHECKS),
                        "known_gaps": known_gaps(engine),
                        "passed": True,
                    })
                except BaseException:
                    failed = True
                    raise
                finally:
                    close_preserving_failure(
                        browser, engine=engine, stage="browser_close", failed=failed
                    )
        engine = "setup"
        stage = "report_validation"
        verify_report(report, engines)
        if output is not None:
            stage = "report_write"
            output.write_text(json.dumps(report, sort_keys=True, indent=2) + "\n", encoding="utf-8")
        return report
    except SmokeFailure:
        run_failed = True
        raise
    except Exception as exc:
        run_failed = True
        raise SmokeFailure(engine, stage, type(exc).__name__) from None
    except BaseException:
        run_failed = True
        raise
    finally:
        stop_servers(servers, failed=run_failed)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--engines", nargs="+", choices=ENGINES, default=list(ENGINES),
        help="Selected Playwright browser engines; default Firefox and WebKit",
    )
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args(argv)
    try:
        report = run(tuple(args.engines), args.output)
    except SmokeFailure as exc:
        # Print only fixed synthetic engine/stage labels and exception type:
        # Playwright diagnostics may contain URLs, paths or research content.
        print(f"Cross-browser smoke failed at {exc.engine}/{exc.stage} "
              f"({exc.cause_type})", file=sys.stderr)
        return 1
    except Exception as exc:
        # Includes isolation preflight; never expose exception text or paths.
        print(f"Cross-browser smoke failed at setup/preflight "
              f"({type(exc).__name__})", file=sys.stderr)
        return 1
    for row in report["browsers"]:
        print(f"{row['engine']} {row['version']}: " + ", ".join(row["checks"]) + " PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
