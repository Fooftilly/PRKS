"""Pure safeguards for the opt-in Firefox/WebKit smoke pilot (#651 C2)."""
from __future__ import annotations

import io
import sys
import unittest
from contextlib import redirect_stderr
from types import ModuleType
from unittest.mock import ANY, MagicMock, Mock, patch

from scripts.ci.cross_browser_smoke import (
    CHECKS, ENGINES, KNOWN_ENGINE_GAPS, OFFLINE_CHECKS, SESSION_CHECKS, SHELL_CHECKS, SmokeFailure,
    close_preserving_failure, collector_failure_categories, first_run_setup, known_gaps, main,
    offline_round_trip, password_session, run, smoke, verify_isolation, verify_report,
)


def report(engines=("firefox", "webkit")):
    return {
        "format": "prks-cross-browser-smoke-v1",
        "fixture": "disposable_appserver_disposable_postgres",
        "browsers": [
            {"engine": engine, "version": "1.2.3", "passed": True, "checks": list(CHECKS),
             "known_gaps": known_gaps(engine)}
            for engine in engines
        ],
    }


class CrossBrowserSmokeContracts(unittest.TestCase):
    def test_disallows_inherited_live_auth_and_database_connections(self):
        verify_isolation({})
        verify_isolation({"PRKS_STORAGE": "/nonexistent-user-storage"})
        # The disposable test server is what the E2E AppServer runs on.
        verify_isolation({"PRKS_TEST_DATABASE_URL": "postgresql://127.0.0.1/postgres"})
        for env in ("PRKS_AUTH", "PRKS_DATABASE_URL", "PRKS_DATABASE_URL_FILE"):
            with self.subTest(env=env), self.assertRaises(RuntimeError):
                verify_isolation({env: "sensitive-secret"})

    def test_complete_two_engine_report_is_accepted(self):
        self.assertEqual(ENGINES, ("firefox", "webkit"))
        verify_report(report(), ENGINES)
        verify_report(report(("webkit",)), ("webkit",))

    def test_missing_or_unproven_checks_fail_closed(self):
        for mutation in ("missing_browser", "missing_check", "wrong_order",
                         "not_passed", "missing_version", "wrong_fixture"):
            data = report()
            if mutation == "missing_browser":
                data["browsers"].pop()
            elif mutation == "missing_check":
                data["browsers"][0]["checks"].pop()
            elif mutation == "wrong_order":
                data["browsers"].reverse()
            elif mutation == "not_passed":
                data["browsers"][0]["passed"] = False
            elif mutation == "missing_version":
                data["browsers"][0]["version"] = ""
            else:
                data["fixture"] = "arbitrary_production_data"
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                verify_report(data, ENGINES)

    def test_no_arbitrary_browser_engine_or_unexpected_results(self):
        data = report(("firefox",))
        data["browsers"][0]["engine"] = "chromium"
        with self.assertRaises(ValueError):
            verify_report(data, ("firefox",))

    def test_each_browser_interaction_reports_only_engine_and_stage(self):
        # No real browser is required to verify that a failed check is
        # attributed precisely, even when Playwright embeds sensitive text.
        failures = (
            ("[data-prks-folder-library-view]", "folders"),
            (".work-detail", "work_detail"),
            (".CodeMirror", "notes_editor"),
            ("button.settings-btn", "settings_focus"),
        )
        for failed_selector, expected_stage in failures:
            with self.subTest(stage=expected_stage):
                page = Mock()
                context = Mock()
                collector = Mock()

                def locator(selector, **_kwargs):
                    if selector == failed_selector:
                        raise TimeoutError("secret-url-private-document-title")
                    return Mock()

                page.locator.side_effect = locator
                with (
                    patch("scripts.ci.cross_browser_smoke.open_app_page",
                          return_value=(page, context, collector)),
                    patch("scripts.ci.cross_browser_smoke.wait_for_async"),
                ):
                    with self.assertRaises(SmokeFailure) as caught:
                        smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="webkit")
                error = caught.exception
                self.assertEqual(
                    (error.engine, error.stage, error.cause_type),
                    ("webkit", expected_stage, "TimeoutError"),
                )
                self.assertNotIn("secret-url-private-document-title", str(error))
                context.close.assert_called_once()

    def test_error_bucket_diagnostics_omit_sensitive_browser_details(self):
        collector = Mock()
        collector.pageerrors = ["private-document-title", "secret-content"]
        collector.pageerror_names = ["TypeError", "ReferenceError"]
        collector.console_errors = ["credential=private"]
        collector.failed_requests = []
        collector.http_5xx = []
        collector.external = []
        self.assertEqual(
            collector_failure_categories(collector), "page-2_console-1_kinds-typeerror_referenceerror"
        )
        self.assertNotIn("private", collector_failure_categories(collector))

    def test_e2e_collector_keeps_pageerror_name_separate_from_private_message(self):
        from tests.e2e.harness import PageCollector

        collector = PageCollector.__new__(PageCollector)
        collector.pageerrors = []
        collector.pageerror_names = []

        class SyntheticError:
            name = "TypeError"

            def __str__(self):
                return "secret-research-note-in-exception"

        collector._on_page_error(SyntheticError())
        self.assertEqual(collector.pageerror_names, ["TypeError"])
        self.assertEqual(collector.pageerrors, ["secret-research-note-in-exception"])
        collector.console_errors = []
        collector.failed_requests = []
        collector.http_5xx = []
        collector.external = []
        self.assertEqual(
            collector_failure_categories(collector), "page-1_kinds-typeerror"
        )
        self.assertNotIn("secret", collector_failure_categories(collector))

    def test_a_request_the_page_cancelled_is_clean_and_a_lost_one_is_not(self):
        from tests.e2e.harness import PageCollector

        def failed(*texts):
            collector = PageCollector.__new__(PageCollector)
            collector.origin = "http://127.0.0.1:1"
            collector.failed_requests = []
            collector.external = []
            for text in texts:
                collector._on_failed(Mock(url="http://127.0.0.1:1/api/works", method="GET", failure=text))
            return collector.failed_requests

        for text in ("net::ERR_ABORTED", "NS_BINDING_ABORTED", "Load request cancelled"):
            with self.subTest(cancelled=text):
                self.assertEqual(failed(text), [])
        for text in ("net::ERR_CONNECTION_RESET", "NS_ERROR_NET_RESET",
                     "Connection terminated unexpectedly", None):
            with self.subTest(lost=text):
                self.assertEqual(failed(text), ["GET http://127.0.0.1:1/api/works"])

    def test_resize_loop_notice_is_bounded_and_webkit_only(self):
        from tests.e2e.harness import PageCollector

        class BrowserError:
            name = ""
            stack = ""

            def __init__(self, message):
                self.message = message

            def __str__(self):
                return self.message

        def collector(allow):
            instance = PageCollector.__new__(PageCollector)
            instance._allow_webkit_resize_notices = allow
            instance._webkit_resize_notices = 0
            instance.pageerrors = []
            instance.pageerror_names = []
            return instance

        notice = "ResizeObserver loop completed with undelivered notifications."
        webkit = collector(True)
        for _ in range(3):
            webkit._on_page_error(BrowserError(notice))
        self.assertEqual(webkit.pageerrors, [])
        self.assertEqual(webkit._webkit_resize_notices, 3)

        # Repeating every paint is a genuine loop: fail, never silently clear.
        webkit._on_page_error(BrowserError(notice))
        self.assertEqual(webkit.pageerrors, [notice])
        self.assertEqual(webkit._webkit_resize_notices, 4)

        # Another browser cannot opt in by accident.
        firefox = collector(False)
        firefox._on_page_error(BrowserError(notice))
        self.assertEqual(firefox.pageerrors, [notice])

        # Only the browser-defined literal is accepted, not related errors.
        variant = collector(True)
        variant._on_page_error(BrowserError(notice + " private"))
        self.assertEqual(variant.pageerrors, [notice + " private"])

        # Real script exceptions (with source or JS exception type) still fail.
        script = BrowserError(notice)
        script.stack = "at handler (http://127.0.0.1:1234/js/app.js:1:1)"
        sourced = collector(True)
        sourced._on_page_error(script)
        self.assertEqual(sourced.pageerrors, [notice])

        typed = BrowserError(notice)
        typed.name = "TypeError"
        typed_collector = collector(True)
        typed_collector._on_page_error(typed)
        self.assertEqual(typed_collector.pageerrors, [notice])

        # WebKit's older exact browser string uses the same bounded contract.
        older = collector(True)
        older._on_page_error(BrowserError("ResizeObserver loop limit exceeded"))
        self.assertEqual(older.pageerrors, [])
        self.assertEqual(older._webkit_resize_notices, 1)

    def test_webkit_select_style_notice_is_excused_only_against_unstyled_select_violations(self):
        from tests.e2e.harness import WEBKIT_SELECT_STYLE_NOTICE, PageCollector

        notice = WEBKIT_SELECT_STYLE_NOTICE + " (http://127.0.0.1:1/#/folders)"

        def collector(allow, violations, errors):
            instance = PageCollector.__new__(PageCollector)
            instance._allow_webkit_select_style_notices = allow
            instance.style_violations = list(violations or [])
            instance.console_errors = list(errors)
            instance.pageerrors = []
            instance.failed_requests = []
            instance.http_5xx = []
            instance.external = []
            instance._stale_pdf_paths = []
            return instance

        select = {"tag": "SELECT", "styled": False}
        # One notice per <select> violation is excused; the rest still fail.
        webkit = collector(True, [select], [notice, notice, "other error"])
        with self.assertRaises(AssertionError):
            webkit.assert_clean()
        self.assertEqual(webkit.console_errors, [notice, "other error"])

        clean = collector(True, [select, select], [notice, notice])
        clean.assert_clean()

        # A violation from anything but a <select>, or from a <select> that
        # carries a style attribute (a real blocked inline style), or an
        # unknown record, excuses nothing.
        for violation in ({"tag": "DIV", "styled": False}, {"tag": "SELECT", "styled": True},
                          {"tag": "SELECT"}):
            with self.subTest(violation=violation):
                mixed = collector(True, [select, violation], [notice])
                with self.assertRaises(AssertionError):
                    mixed.assert_clean()

        # No recorded violations, or a browser that did not opt in: fail.
        for allow, violations in ((True, []), (False, [select])):
            with self.subTest(allow=allow, violations=violations):
                strict = collector(allow, violations, [notice])
                with self.assertRaises(AssertionError):
                    strict.assert_clean()

    def test_notes_commit_and_reload_check_is_required(self):
        self.assertIn("notes_save_reload", CHECKS)
        data = report()
        data["browsers"][0]["checks"].remove("notes_save_reload")
        with self.assertRaises(ValueError):
            verify_report(data, ENGINES)

    def test_notes_keyboard_failure_is_safely_attributed(self):
        page, context = Mock(), Mock()
        page.keyboard.insert_text.side_effect = TimeoutError("private-note-body")
        with patch(
            "scripts.ci.cross_browser_smoke.open_app_page",
            return_value=(page, context, Mock()),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related",
                      engine="webkit")
        self.assertEqual(
            (caught.exception.engine, caught.exception.stage, caught.exception.cause_type),
            ("webkit", "notes_save_reload", "TimeoutError"),
        )
        self.assertNotIn("private-note-body", str(caught.exception))
        context.close.assert_called_once()

    def test_server_ack_never_passes_on_unresolved_or_stale_note(self):
        page, context = Mock(), Mock()
        with (
            patch("scripts.ci.cross_browser_smoke.open_app_page",
                  return_value=(page, context, Mock())),
            patch("scripts.ci.cross_browser_smoke.wait_for_async",
                  side_effect=AssertionError("private-uncommitted-note")) as poll,
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related",
                      engine="firefox")
        self.assertEqual(
            (caught.exception.engine, caught.exception.stage, caught.exception.cause_type),
            ("firefox", "notes_save_reload", "AssertionError"),
        )
        self.assertNotIn("private-uncommitted-note", str(caught.exception))
        self.assertEqual(poll.call_count, 1)
        # Guard against reverting to Playwright wait_for_function on a Promise.
        args, kwargs = poll.call_args
        self.assertIn("async", args[1])
        self.assertIn("text_content === text", args[1])
        self.assertEqual(kwargs["arg"]["id"], "synthetic")
        context.close.assert_called_once()

    def test_pdf_and_secondary_pane_checks_are_required(self):
        # These checks run through the same two-engine smoke and are not
        # implied by seeing the Work wrapper.
        self.assertEqual(SHELL_CHECKS[-3:-1], ("pdf_render", "split_panes"))
        data = report()
        data["browsers"][0]["checks"].remove("pdf_render")
        with self.assertRaises(ValueError):
            verify_report(data, ENGINES)

    def test_pdf_render_failure_is_attributed_without_leaking_details(self):
        page, context, collector = Mock(), Mock(), Mock()
        page.evaluate.return_value = True
        with (
            patch("scripts.ci.cross_browser_smoke.open_app_page",
                  return_value=(page, context, collector)),
            patch("scripts.ci.cross_browser_smoke._wait_pdf_viewer",
                  side_effect=TimeoutError("private-pdf-content")),
            patch("scripts.ci.cross_browser_smoke.wait_for_async"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="webkit")
        self.assertEqual((caught.exception.stage, caught.exception.cause_type),
                         ("pdf_render", "TimeoutError"))
        self.assertNotIn("private-pdf-content", str(caught.exception))
        context.close.assert_called_once()

    def test_split_failure_is_attributed_without_leaking_details(self):
        page, context, collector = Mock(), Mock(), Mock()
        page.evaluate.return_value = True
        def fail_split_only(js, **_kwargs):
            if "s.mode === 'tiled'" in js:
                raise TimeoutError("secret-tab-title")
            return None
        page.wait_for_function.side_effect = fail_split_only
        with (
            patch("scripts.ci.cross_browser_smoke.open_app_page",
                  return_value=(page, context, collector)),
            patch("scripts.ci.cross_browser_smoke._wait_pdf_viewer"),
            patch("scripts.ci.cross_browser_smoke.wait_for_async"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="firefox")
        self.assertEqual((caught.exception.stage, caught.exception.cause_type),
                         ("split_panes", "TimeoutError"))
        self.assertNotIn("secret-tab-title", str(caught.exception))
        context.close.assert_called_once()

    def test_split_reload_must_be_recorded_in_every_browser(self):
        self.assertEqual(SHELL_CHECKS[-1], "split_reload")
        missing = report()
        missing["browsers"][1]["checks"].remove("split_reload")
        with self.assertRaises(ValueError):
            verify_report(missing, ENGINES)

    def test_split_reload_failure_reports_safe_stage_not_private_page(self):
        page, context, collector = Mock(), Mock(), Mock(unsafe=True)
        original = {"mainTabId": "main-tab", "secondaryTree": {"tabId": "related-tab"}}
        page.evaluate.side_effect = lambda script, *args, **kwargs: (
            original if script == "() => window.prksWorkspaceSnapshot()" else True
        )
        page.reload.side_effect = [None, TimeoutError("secret-work-title")]
        with (
            patch("scripts.ci.cross_browser_smoke.open_app_page",
                  return_value=(page, context, collector)),
            patch("scripts.ci.cross_browser_smoke.wait_for_async"),
            patch("scripts.ci.cross_browser_smoke._wait_pdf_viewer"),
            patch("scripts.ci.cross_browser_smoke._wait_pdf_tab"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related",
                      engine="firefox")
        self.assertEqual(
            (caught.exception.engine, caught.exception.stage, caught.exception.cause_type),
            ("firefox", "split_reload", "TimeoutError"),
        )
        self.assertNotIn("secret-work-title", str(caught.exception))
        self.assertEqual(page.reload.call_count, 2)
        context.close.assert_called_once()

    def test_both_panes_must_show_a_page_image_before_and_after_the_reload(self):
        page, context = Mock(), Mock()
        page.evaluate.side_effect = lambda script, *args: (
            {"mainTabId": "main-tab", "secondaryTree": {"tabId": "related-tab"}}
            if script == "() => window.prksWorkspaceSnapshot()" else True
        )
        for missing, stage in ((1, "split_panes"), (2, "split_panes"),
                               (3, "split_reload"), (4, "split_reload"), (None, None)):
            results = [TimeoutError("no image") if call == missing else None for call in range(1, 5)]
            with (
                self.subTest(missing=missing),
                patch("scripts.ci.cross_browser_smoke.open_app_page",
                      return_value=(page, context, Mock(unsafe=True))),
                patch("scripts.ci.cross_browser_smoke.wait_for_async"),
                patch("scripts.ci.cross_browser_smoke._wait_pdf_viewer"),
                patch("scripts.ci.cross_browser_smoke._wait_pdf_tab"),
                patch("scripts.ci.cross_browser_smoke._wait_pdf_page_image", side_effect=results) as image,
            ):
                if stage is None:
                    smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="firefox")
                    self.assertEqual([call.args[1] for call in image.call_args_list],
                                     [".prks-tile--main", ".prks-tile--secondary"] * 2)
                    continue
                with self.assertRaises(SmokeFailure) as caught:
                    smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="firefox")
                self.assertEqual((caught.exception.stage, caught.exception.cause_type),
                                 (stage, "TimeoutError"))

    def test_context_cleanup_failure_has_its_own_safe_stage(self):
        page = Mock()
        page.evaluate.side_effect = lambda js, *args: (
            {"mainTabId": "main", "secondaryTree": {"tabId": "second"}}
            if js == "() => window.prksWorkspaceSnapshot()" else True
        )
        context = Mock()
        context.close.side_effect = RuntimeError("secret-context-path")
        with (
            patch("scripts.ci.cross_browser_smoke.open_app_page",
                  return_value=(page, context, Mock(unsafe=True))),
            patch("scripts.ci.cross_browser_smoke._wait_pdf_viewer"),
            patch("scripts.ci.cross_browser_smoke._wait_pdf_tab"),
            patch("scripts.ci.cross_browser_smoke.wait_for_async"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="webkit")
        self.assertEqual(
            (caught.exception.engine, caught.exception.stage, caught.exception.cause_type),
            ("webkit", "context_close", "RuntimeError"),
        )
        self.assertNotIn("secret-context-path", str(caught.exception))

    def test_cleanup_never_replaces_the_original_check_failure(self):
        context = Mock()
        context.close.side_effect = RuntimeError("private-url-in-cleanup")
        failed_page = Mock()
        failed_page.locator.side_effect = TimeoutError("private-work-title")
        with patch(
            "scripts.ci.cross_browser_smoke.open_app_page",
            return_value=(failed_page, context, Mock()),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                smoke(object(), "http://127.0.0.1:1", "synthetic", "related", engine="firefox")
        self.assertEqual(
            (caught.exception.engine, caught.exception.stage, caught.exception.cause_type),
            ("firefox", "folders", "TimeoutError"),
        )
        self.assertNotIn("private-work-title", str(caught.exception))
        self.assertNotIn("private-url-in-cleanup", str(caught.exception))

    def test_browser_cleanup_preserves_original_and_reports_unpaired_failure(self):
        browser = Mock()
        browser.close.side_effect = RuntimeError("sensitive-page-url")
        # A cleanup failure during exception propagation must be suppressed.
        close_preserving_failure(
            browser, engine="firefox", stage="browser_close", failed=True,
        )
        with self.assertRaises(SmokeFailure) as caught:
            close_preserving_failure(
                browser, engine="webkit", stage="browser_close", failed=False,
            )
        self.assertEqual((caught.exception.engine, caught.exception.stage),
                         ("webkit", "browser_close"))
        self.assertNotIn("sensitive-page-url", str(caught.exception))

    def test_browser_version_failure_is_not_mislabeled_as_browser_close(self):
        # Build an in-memory Playwright module so unit tests don't need the
        # optional installed browser/package. Real engines run in advisory CI.
        class Browser:
            @property
            def version(self):
                raise ValueError("sensitive-version-diagnostic")

            def close(self):
                raise RuntimeError("sensitive-close-diagnostic")

        fake_session = MagicMock()
        fake_session.__enter__.return_value.firefox.launch.return_value = Browser()
        fake_playwright = ModuleType("playwright")
        fake_sync_api = ModuleType("playwright.sync_api")
        setattr(fake_sync_api, "sync_playwright", Mock(return_value=fake_session))
        servers = []

        def app_server(**_kwargs):
            server = Mock()
            server.ids = {"work_a": "synthetic-work", "work_b": "synthetic-related"}
            server.library.passkeys = {"owner": Mock()}
            servers.append(server)
            return server

        with (
            patch.dict(sys.modules, {
                "playwright": fake_playwright,
                "playwright.sync_api": fake_sync_api,
            }),
            patch("scripts.ci.cross_browser_smoke.AppServer", side_effect=app_server),
            patch("scripts.ci.cross_browser_smoke.apply_playwright_browser_env"),
            patch("scripts.ci.cross_browser_smoke.verify_isolation"),
            patch("scripts.ci.cross_browser_smoke.smoke"),
            patch("scripts.ci.cross_browser_smoke.first_run_setup"),
            patch("scripts.ci.cross_browser_smoke.password_session"),
            patch("scripts.ci.cross_browser_smoke.offline_round_trip"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                run(("firefox",))
        self.assertEqual(
            (caught.exception.engine, caught.exception.stage, caught.exception.cause_type),
            ("firefox", "browser_version", "ValueError"),
        )
        self.assertNotIn("sensitive-version-diagnostic", str(caught.exception))
        self.assertNotIn("sensitive-close-diagnostic", str(caught.exception))
        self.assertEqual(len(servers), 3)
        for server in servers:
            server.stop.assert_called_once()

    def test_entrypoint_prints_only_safe_engine_and_check(self):
        output = io.StringIO()
        with patch(
            "scripts.ci.cross_browser_smoke.run",
            side_effect=SmokeFailure("webkit", "notes_editor", "TimeoutError"),
        ), redirect_stderr(output):
            self.assertEqual(main(["--engines", "webkit"]), 1)
        self.assertEqual(
            output.getvalue(),
            "Cross-browser smoke failed at webkit/notes_editor (TimeoutError)\n",
        )

    def test_unexpected_preflight_failure_does_not_leak_details(self):
        output = io.StringIO()
        with patch(
            "scripts.ci.cross_browser_smoke.run",
            side_effect=RuntimeError("sensitive-server-connection-string"),
        ), redirect_stderr(output):
            self.assertEqual(main(["--engines", "firefox"]), 1)
        self.assertEqual(
            output.getvalue(),
            "Cross-browser smoke failed at setup/preflight (RuntimeError)\n",
        )


def _response(status, body=None):
    response = Mock()
    response.status = status
    response.json.return_value = body or {}
    return response


def _signed_out_browser(page):
    browser, context = Mock(), Mock()
    browser.new_context.return_value = context
    context.new_page.return_value = page
    return browser, context


def _collector():
    collector = Mock()
    collector.pageerrors = []
    return collector


class SessionAndOfflineContracts(unittest.TestCase):
    """First-run setup, password sign-in/sign-out and the offline round trip (#1516)."""

    def assertSafeFailure(self, caught, engine, stage, cause, secret):
        error = caught.exception
        self.assertEqual((error.engine, error.stage, error.cause_type), (engine, stage, cause))
        self.assertNotIn(secret, str(error))

    def test_session_and_offline_checks_are_required(self):
        self.assertEqual(CHECKS, SHELL_CHECKS + SESSION_CHECKS + OFFLINE_CHECKS)
        self.assertEqual(SESSION_CHECKS, ("first_run_setup", "password_sign_in", "sign_out"))
        self.assertEqual(OFFLINE_CHECKS, ("offline_edit_reload", "offline_sync_reconnect"))
        for check in SESSION_CHECKS + OFFLINE_CHECKS:
            with self.subTest(check=check):
                data = report()
                data["browsers"][1]["checks"].remove(check)
                with self.assertRaises(ValueError):
                    verify_report(data, ENGINES)

    def _run_engines(self, offline_error=None, stop_errors=()):
        """run() over both engines with fake browsers; server N's stop raises stop_errors[N]."""
        class Browser:
            version = "1.0"

            def close(self):
                pass

        fake_session = MagicMock()
        fake_session.__enter__.return_value.firefox.launch.return_value = Browser()
        fake_session.__enter__.return_value.webkit.launch.return_value = Browser()
        fake_sync_api = ModuleType("playwright.sync_api")
        setattr(fake_sync_api, "sync_playwright", Mock(return_value=fake_session))
        servers = []

        def app_server(**kwargs):
            server = Mock()
            server.kwargs = kwargs
            server.origin = "http://127.0.0.1:%d" % (len(servers) + 1)
            server.ids = {"work_a": "synthetic-work", "work_b": "synthetic-related"}
            server.library.passkeys = {"owner": Mock(name="owner-passkey")}
            if len(servers) < len(stop_errors) and stop_errors[len(servers)] is not None:
                server.stop.side_effect = stop_errors[len(servers)]
            servers.append(server)
            return server

        calls = {}
        with (
            patch.dict(sys.modules, {
                "playwright": ModuleType("playwright"), "playwright.sync_api": fake_sync_api,
            }),
            patch("scripts.ci.cross_browser_smoke.AppServer", side_effect=app_server),
            patch("scripts.ci.cross_browser_smoke.apply_playwright_browser_env"),
            patch("scripts.ci.cross_browser_smoke.verify_isolation"),
            patch("scripts.ci.cross_browser_smoke.smoke"),
            patch("scripts.ci.cross_browser_smoke.first_run_setup") as calls["setup"],
            patch("scripts.ci.cross_browser_smoke.password_session") as calls["session"],
            patch("scripts.ci.cross_browser_smoke.offline_round_trip",
                  side_effect=offline_error) as calls["offline"],
        ):
            try:
                result = run(ENGINES)
            except SmokeFailure as error:
                result = error
        return result, servers, calls

    def test_each_engine_runs_setup_on_its_own_server_and_every_server_stops(self):
        result, servers, calls = self._run_engines()
        assert isinstance(result, dict)
        self.assertEqual([item["checks"] for item in result["browsers"]], [list(CHECKS)] * 2)
        library, accounts, *setups = servers
        self.assertNotIn("auth", library.kwargs)
        self.assertEqual(accounts.kwargs.get("auth"), "session")
        self.assertEqual([server.kwargs for server in setups], [{"first_run": True}] * 2)
        self.assertEqual([call.args[1] for call in calls["setup"].call_args_list], setups)
        self.assertEqual({call.args[1] for call in calls["session"].call_args_list}, {accounts.origin})
        # The session check signs in with the provisioned owner's passkey.
        self.assertEqual({call.args[2] for call in calls["session"].call_args_list},
                         {accounts.library.passkeys["owner"]})
        self.assertEqual({call.args[1] for call in calls["offline"].call_args_list}, {library})
        self.assertEqual([call.kwargs["engine"] for call in calls["offline"].call_args_list], list(ENGINES))
        for server in servers:
            server.start.assert_called_once()
            server.stop.assert_called_once()

    def test_a_failing_server_stop_never_skips_other_stops_or_hides_the_check_failure(self):
        primary = SmokeFailure("firefox", "offline_edit_reload_reload", "TimeoutError")
        stop = RuntimeError("private-database-url")
        result, servers, _calls = self._run_engines(
            offline_error=primary, stop_errors=(None, stop, stop))
        self.assertIs(result, primary)
        self.assertEqual(len(servers), 3)  # webkit never started its setup server
        for server in servers:
            server.stop.assert_called_once()

    def test_a_failing_server_stop_after_a_pass_is_a_safe_cleanup_failure(self):
        stop = RuntimeError("private-database-url")
        result, servers, _calls = self._run_engines(stop_errors=(stop, None, stop, None))
        assert isinstance(result, SmokeFailure)
        self.assertEqual((result.engine, result.stage, result.cause_type),
                         ("setup", "server_stop", "RuntimeError"))
        self.assertNotIn("private-database-url", str(result))
        for server in servers:
            server.stop.assert_called_once()

    def test_first_run_setup_failures_are_attributed_without_details(self):
        page = Mock()
        page.locator.side_effect = TimeoutError("private-setup-token")
        browser, context = _signed_out_browser(page)
        server = Mock(origin="http://127.0.0.1:1")
        with (
            patch("scripts.ci.cross_browser_smoke.PageCollector", return_value=_collector()),
            patch("scripts.ci.cross_browser_smoke.issue_setup_token", return_value="token"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                first_run_setup(browser, server, engine="webkit")
        self.assertSafeFailure(caught, "webkit", "first_run_setup", "TimeoutError", "private-setup-token")
        context.close.assert_called_once()

    def test_first_run_setup_requires_the_server_to_be_ready(self):
        page = Mock()
        page.locator.return_value.count.return_value = 0
        browser, context = _signed_out_browser(page)
        context.request.get.return_value = _response(200, {"state": "unconfigured"})
        with (
            patch("scripts.ci.cross_browser_smoke.PageCollector", return_value=_collector()),
            patch("scripts.ci.cross_browser_smoke.issue_setup_token", return_value="token"),
        ):
            with self.assertRaises(SmokeFailure) as caught:
                first_run_setup(browser, Mock(origin="http://127.0.0.1:1"), engine="firefox")
        self.assertSafeFailure(caught, "firefox", "first_run_setup", "AssertionError", "unconfigured")
        page.reload.assert_not_called()

    def _session_page(self, server_status):
        page = MagicMock()  # expect_navigation() is a context manager
        page.locator.return_value.count.return_value = 0

        def evaluate(script, *_args):
            if "/api/works" in script:
                return server_status.pop(0)
            return True

        page.evaluate.side_effect = evaluate
        return page

    def test_password_sign_in_must_reach_the_server(self):
        page = self._session_page([401])
        browser, context = _signed_out_browser(page)
        with patch("scripts.ci.cross_browser_smoke.PageCollector", return_value=_collector()):
            with self.assertRaises(SmokeFailure) as caught:
                password_session(browser, "http://127.0.0.1:1", Mock(), engine="firefox")
        self.assertSafeFailure(caught, "firefox", "password_sign_in", "AssertionError", "401")
        page.fill.assert_any_call("#prks-sign-in-password", ANY)
        # The page's WebAuthn calls reach the software passkey from its first script on.
        names = [name for name, *_ in context.method_calls]
        self.assertLess(names.index("add_init_script"), names.index("new_page"))
        self.assertLess(names.index("expose_binding"), names.index("new_page"))
        context.close.assert_called_once()

    def test_sign_out_must_end_the_server_session(self):
        page = self._session_page([200, 200])
        browser, _context = _signed_out_browser(page)
        with patch("scripts.ci.cross_browser_smoke.PageCollector", return_value=_collector()):
            with self.assertRaises(SmokeFailure) as caught:
                password_session(browser, "http://127.0.0.1:1", Mock(), engine="webkit")
        self.assertSafeFailure(caught, "webkit", "sign_out", "AssertionError", "200")
        page.locator.assert_any_call("#prks-sign-out-btn")
        page.locator.return_value.click.assert_called()
        page.reload.assert_not_called()

    def test_a_page_error_fails_the_session_check(self):
        page = self._session_page([200, 401])
        browser, _context = _signed_out_browser(page)
        collector = _collector()
        collector.pageerrors = ["private-page-error"]
        with patch("scripts.ci.cross_browser_smoke.PageCollector", return_value=collector):
            with self.assertRaises(SmokeFailure) as caught:
                password_session(browser, "http://127.0.0.1:1", Mock(), engine="webkit")
        self.assertSafeFailure(caught, "webkit", "sign_out", "AssertionError", "private-page-error")
        page.locator.assert_any_call("#prks-sign-in")
        page.reload.assert_not_called()

    def _offline(self, held_text="older", wait=None, engine="webkit", reload_error=None):
        page, context = Mock(), Mock()
        if reload_error is not None:
            page.reload.side_effect = reload_error
        server = Mock(origin="http://127.0.0.1:1")
        collector = _collector()
        events = Mock()
        events.attach_mock(context.set_offline, "set_offline")
        events.attach_mock(page.keyboard.insert_text, "insert_text")
        events.attach_mock(page.reload, "reload")
        events.attach_mock(page.route, "route")
        events.attach_mock(page.unroute, "unroute")
        browser, probe = Mock(), Mock()
        browser.new_context.return_value = probe
        probe.request.get.return_value = _response(200, {"text_content": held_text})
        with (
            patch("scripts.ci.cross_browser_smoke.open_app_page",
                  return_value=(page, context, collector)) as opened,
            patch("scripts.ci.cross_browser_smoke._wait_sw_active"),
            patch("scripts.ci.cross_browser_smoke._wait_entity_cached") as cached,
            patch("scripts.ci.cross_browser_smoke.wait_for_async", side_effect=wait) as poll,
        ):
            try:
                offline_round_trip(browser, server, "synthetic", engine=engine)
                caught = None
            except SmokeFailure as error:
                caught = error
        self.assertEqual(opened.call_args.kwargs["service_workers"], "allow")
        cached.assert_called_once_with(page, "work", "synthetic")
        probe.close.assert_called_once()
        context.close.assert_called_once()
        server.start.assert_not_called()
        server._release_process.assert_not_called()
        return caught, [(name, args) for name, args, _kwargs in events.mock_calls], poll, collector

    def assertRouteGuardsEveryOnlineWindow(self, events, collector):
        """Online means the collector route is on: it is off only inside an offline window."""
        guard = ("**/*", collector._on_route)
        online, routed = True, True
        for name, args in events:
            if name == "set_offline":
                online = not args[0]
                self.assertTrue(routed or not online, "the context went online without the route")
            elif name == "unroute":
                self.assertEqual(args, guard)
                self.assertFalse(online, "the route was lifted while online")
                routed = False
            elif name == "route":
                self.assertEqual(args, guard)
                routed = True
        self.assertTrue(routed)

    def test_offline_edit_is_made_offline_kept_across_reload_then_sent(self):
        caught, events, poll, collector = self._offline()
        self.assertIsNone(caught)
        self.assertEqual(events[0], ("set_offline", (True,)))
        self.assertEqual(events[1][0], "insert_text")
        self.assertEqual(events[2:], [("reload", ()), ("set_offline", (False,))])
        self.assertRouteGuardsEveryOnlineWindow(events, collector)
        pending = [call.kwargs["arg"] for call in poll.call_args_list if "listOperations" in call.args[1]]
        self.assertEqual(pending, [1, 1, 0])
        server = [call for call in poll.call_args_list if "text_content === text" in call.args[1]]
        self.assertEqual(len(server), 1)
        self.assertIn("offline", server[0].kwargs["arg"]["text"])

    def test_an_offline_edit_that_reaches_the_server_fails(self):
        page_text = "PRKS cross-browser offline notes (webkit)"
        caught, events, *_ = self._offline(held_text=page_text)
        assert caught is not None
        self.assertEqual((caught.stage, caught.cause_type), ("offline_edit_reload_server_held", "AssertionError"))
        self.assertNotIn(page_text, str(caught))
        self.assertNotIn(("reload", ()), events)

    def test_reconnect_that_never_drains_the_queue_fails_with_its_own_stage(self):
        def never_drains(_page, script, *, arg=None, **_kwargs):
            if arg == 0:
                raise TimeoutError("private-queued-note")

        caught, *_ = self._offline(wait=never_drains)
        assert caught is not None
        self.assertEqual((caught.engine, caught.stage, caught.cause_type),
                         ("webkit", "offline_sync_reconnect_drain", "TimeoutError"))
        self.assertNotIn("private-queued-note", str(caught))

    def test_known_gaps_have_an_owner_issue_and_are_reported(self):
        self.assertEqual(KNOWN_ENGINE_GAPS, {})
        for engine in ENGINES:
            self.assertEqual(known_gaps(engine), [])
            for mutation in ([{"gap": "offline_reload", "issue": 1}], None):
                data = report()
                data["browsers"][ENGINES.index(engine)]["known_gaps"] = mutation
                with self.subTest(engine=engine, mutation=mutation), self.assertRaises(ValueError):
                    verify_report(data, ENGINES)

    def test_firefox_reloads_offline_without_the_route_and_restores_it_before_reconnect(self):
        caught, events, poll, collector = self._offline(engine="firefox")
        self.assertIsNone(caught)
        guard = ("**/*", collector._on_route)
        self.assertEqual(events[:2], [("set_offline", (True,)), ("unroute", guard)])
        self.assertEqual(events[2][0], "insert_text")
        self.assertEqual(events[3:], [("reload", ()), ("route", guard), ("set_offline", (False,))])
        self.assertRouteGuardsEveryOnlineWindow(events, collector)
        pending = [call.kwargs["arg"] for call in poll.call_args_list if "listOperations" in call.args[1]]
        self.assertEqual(pending, [1, 1, 0])

    def test_a_failed_firefox_offline_reload_fails_the_smoke_and_never_goes_online(self):
        caught, events, _poll, collector = self._offline(
            engine="firefox", reload_error=RuntimeError("NS_ERROR_OFFLINE private-url"))
        assert caught is not None
        self.assertEqual((caught.engine, caught.stage, caught.cause_type),
                         ("firefox", "offline_edit_reload_reload", "RuntimeError"))
        self.assertNotIn("private", str(caught))
        self.assertNotIn(("set_offline", (False,)), events)


if __name__ == "__main__":
    unittest.main()
