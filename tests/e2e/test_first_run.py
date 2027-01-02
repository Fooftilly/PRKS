"""First-run setup in the browser (#612), end to end.

The server starts on a migrated database with no instance, so it serves the
setup page instead of the Library. The browser walks the steps with a
token issued as ``prks_app.py admin bootstrap issue-token`` would, adds the
owner's passkey (a Chromium virtual authenticator) without asking for the
password again and shows the recovery codes. The owner signs in with the
password and the passkey, and then:

- a reload, a restart and a second tab never show setup again;
- a new browser (no session) gets the sign-in dialog, not setup, and the
  owner signs in there with the password and the same passkey.

The 409 for a second setup request is covered without a browser in
``tests/pg/test_readiness.py``.

A server whose folder is still choosable (#720: selected by a config file,
not by PRKS_STORAGE) offers another folder on the token step. Choosing one
asks for a restart; after it, PRKS runs on the chosen folder, setup finishes
there with the same token, and the folder can no longer be changed.
"""
from __future__ import annotations

import base64
import json
import os
import unittest

from tests.e2e.harness import AppServer, PageCollector, require_chromium
from tests.e2e.postgres_identity import add_virtual_authenticator, issue_setup_token, virtual_credentials
from tests.e2e.recovery_codes import assert_recovery_codes_can_be_saved

OWNER_LOGIN = "first-owner"
OWNER_PASSWORD = "first run owner passphrase"
LIBRARY_NAME = "First Library"


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


class FirstRunSetupTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(first_run=True)
        self.addCleanup(self.server.stop_later)
        self.server.start()

    def new_page(self, context):
        page = context.new_page()
        collector = PageCollector(page, self.server.origin)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        return page

    def new_context(self):
        context = _BROWSER.new_context(viewport={"width": 1280, "height": 900}, service_workers="block")
        self.addCleanup(context.close)
        return context

    def setup_state(self, context):
        response = context.request.get(self.server.origin + "/api/setup")
        self.assertEqual(response.status, 200, response.text())
        return response.json()["state"]

    def open_library(self, page):
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.wait_for_selector(".prks-folder-library")
        self.assertEqual(page.locator("#prks-setup-heading").count(), 0)
        self.assertEqual(page.locator("#prks-sign-in").count(), 0)

    def sign_in(self, page):
        page.fill("#prks-sign-in-login", OWNER_LOGIN)
        page.fill("#prks-sign-in-password", OWNER_PASSWORD)
        with page.expect_navigation(wait_until="domcontentloaded"):
            page.click("#prks-sign-in button[type=submit]")
        page.wait_for_selector(".prks-folder-library")
        self.assertEqual(page.locator("#prks-sign-in").count(), 0)

    def finish_setup(self, page):
        assert self.server.library is not None
        page.fill("#prks-setup-token", issue_setup_token(self.server.library))
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Owner and Library").wait_for()
        page.fill("#prks-setup-login", OWNER_LOGIN)
        page.fill("#prks-setup-password", OWNER_PASSWORD)
        page.fill("#prks-setup-password-again", OWNER_PASSWORD)
        page.fill("#prks-setup-library", LIBRARY_NAME)
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Review").wait_for()
        page.get_by_role("button", name="Create Library").click()

    def finish_setup_for_sign_in(self):
        page = self.new_page(self.new_context())
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        self.finish_setup(page)
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)

    def test_a_lost_enrollment_answer_then_a_passkey_sign_in_retires_the_handed_over_code(self):
        page = self.new_page(self.new_context())
        add_virtual_authenticator(page)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for()
        self.finish_setup(page)
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)
        handed = page.evaluate("() => sessionStorage.getItem('prks-setup-code')")
        self.assertTrue(handed)

        def cut_off(route):
            answer = route.fetch()
            route.fulfill(status=answer.status, headers=answer.headers, body=answer.text()[:40])

        page.route("**/api/account/setup", cut_off)
        page.click("#prks-setup-create-passkey")
        notice = page.locator("#prks-sign-in-notice")
        notice.wait_for(state="visible")
        self.assertTrue(notice.inner_text().startswith("PRKS may have finished the setup"))
        # Unsure of the spend, the tab keeps the code, and a reload keeps the notice.
        self.assertEqual(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"), handed)
        page.reload(wait_until="domcontentloaded")
        self.assert_lost_spend_notice(page)
        page.click("#prks-sign-in-use-code")
        self.assertEqual(page.input_value("#prks-sign-in-code"), handed)
        page.click("#prks-sign-in-back")
        lost = page.evaluate("() => JSON.parse(sessionStorage.getItem('prks-setup-lost'))")
        self.assertEqual(lost["code"], handed)
        # A sign-in with another passkey proves nothing about this spend.
        page.evaluate("id => sessionStorage.setItem('prks-setup-lost', JSON.stringify({code: id[0], passkeyId: id[1]}))",
                      [handed, "b3RoZXI"])
        page.reload(wait_until="domcontentloaded")
        self.assert_lost_spend_notice(page)
        self.sign_in(page)
        self.assertEqual(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"), handed)
        self.sign_out_and_reload(page)
        self.assert_lost_spend_notice(page)
        # The passkey the lost spend made proves it.
        page.evaluate("spend => sessionStorage.setItem('prks-setup-lost', JSON.stringify(spend))", lost)
        page.reload(wait_until="domcontentloaded")
        self.assert_lost_spend_notice(page)
        self.sign_in(page)
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"))
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-lost')"))
        # Signed out again, the same tab offers the sign-in form, not the spent code.
        self.sign_out_and_reload(page)
        page.locator("#prks-sign-in-login").wait_for(state="visible")
        self.assertEqual(page.locator("#prks-sign-in-code-form").count(), 0)
        self.assertFalse(page.locator("#prks-sign-in-notice").is_visible())

    def test_a_reload_while_the_first_passkey_commits_returns_to_sign_in(self):
        page = self.new_page(self.new_context())
        authenticator = add_virtual_authenticator(page)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for()
        self.finish_setup(page)
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)
        handed = page.evaluate("() => sessionStorage.getItem('prks-setup-code')")
        self.assertTrue(handed)
        committed = []

        def hold(route):
            # The server commits the spend; the page never gets the answer.
            committed.append(route.fetch().status)
            page.evaluate("() => { window.__prksSpendHeld = true; }")

        page.route("**/api/account/setup", hold)
        page.click("#prks-setup-create-passkey")
        page.wait_for_function("() => window.__prksSpendHeld === true")
        self.assertEqual(committed, [200])
        # With the answer still out, the tab already holds the spend and the passkey it sent.
        pending = page.evaluate("() => JSON.parse(sessionStorage.getItem('prks-setup-lost'))")
        self.assertEqual(pending["code"], handed)
        made = [base64.b64decode(c["credentialId"]) for c in virtual_credentials(authenticator)]
        self.assertEqual(made, [base64.urlsafe_b64decode(pending["passkeyId"] + "=" * (-len(pending["passkeyId"]) % 4))])
        page.unroute("**/api/account/setup")
        page.reload(wait_until="domcontentloaded")
        self.assert_lost_spend_notice(page)
        self.assertEqual(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"), handed)
        self.sign_in(page)
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"))
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-lost')"))

    def test_a_server_error_after_the_first_passkey_commits_keeps_the_lost_notice(self):
        page = self.new_page(self.new_context())
        add_virtual_authenticator(page)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for()
        self.finish_setup(page)
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)
        handed = page.evaluate("() => sessionStorage.getItem('prks-setup-code')")
        self.assertTrue(handed)
        committed = []

        def fail_after_commit(route):
            committed.append(route.fetch().status)
            route.fulfill(status=500, content_type="application/json", body='{"error": "internal_error"}')

        page.route("**/api/account/setup", fail_after_commit)
        page.click("#prks-setup-create-passkey")
        self.assert_lost_spend_notice(page)
        self.assertEqual(committed, [200])
        page.unroute("**/api/account/setup")
        page.reload(wait_until="domcontentloaded")
        self.assert_lost_spend_notice(page)
        self.assertEqual(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"), handed)
        self.sign_in(page)
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-lost')"))

    def test_a_cut_off_answer_to_a_passkey_sign_in_still_signs_in(self):
        page = self.new_page(self.new_context())
        add_virtual_authenticator(page)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for()
        self.finish_setup(page)
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)
        page.click("#prks-setup-create-passkey")
        page.locator("#prks-setup-recovery-code-list li").first.wait_for()
        page.click("#prks-setup-recovery-codes-done")
        page.locator("#prks-sign-in-login").wait_for()
        answered = []

        def cut_off(route):
            answer = route.fetch()
            answered.append(answer.status)
            route.fulfill(status=answer.status, headers=answer.headers, body=answer.text()[:10])

        page.route("**/api/login/passkey", cut_off)
        # The session cookie arrived with the cut-off 200: the reload shows the Library.
        self.sign_in(page)
        self.assertEqual(answered, [200])

    def assert_lost_spend_notice(self, page):
        notice = page.locator("#prks-sign-in-notice")
        notice.wait_for(state="visible")
        self.assertTrue(notice.inner_text().startswith("PRKS may have finished the setup"))
        self.assertTrue(page.locator("#prks-sign-in-login").is_visible())
        self.assertEqual(page.locator("#prks-sign-in-code-form").count(), 0)

    def sign_out_and_reload(self, page):
        self.assertEqual(page.evaluate(
            "async () => (await fetch('/api/logout', {method: 'POST', credentials: 'same-origin'})).status"), 200)
        page.reload(wait_until="domcontentloaded")

    def test_setup_in_the_browser_then_restart_and_a_new_browser_sign_in(self):
        context = self.new_context()
        self.assertEqual(self.setup_state(context), "unconfigured")
        # Every other route waits for setup.
        self.assertEqual(context.request.get(self.server.origin + "/api/works").status, 503)

        page = self.new_page(context)
        authenticator = add_virtual_authenticator(page)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        heading = page.locator("#prks-setup-heading")
        heading.wait_for()
        self.assertEqual(heading.inner_text(), "Set up PRKS")
        # A testing run's folder is set on the host (PRKS_STORAGE), so the page
        # offers no folder choice (#720).
        self.assertEqual(context.request.get(self.server.origin + "/api/setup").json()["storage"], "fixed")
        self.assertEqual(page.locator("#prks-setup-folder").count(), 0)
        page.locator(".prks-setup .prks-reading-room__picture").wait_for()

        self.finish_setup(page)

        # The page still holds the password, so the passkey step does not ask for it.
        create = page.locator("#prks-setup-create-passkey")
        create.wait_for(timeout=30000)
        self.assertEqual(page.locator("input[type=password]").count(), 0)
        self.assertEqual(page.locator("[aria-current=step]").inner_text(), "Passkey")
        self.assertEqual(self.setup_state(context), "ready")
        # A cancelled browser prompt keeps the step open.
        page.evaluate("""() => {
            const create = navigator.credentials.create.bind(navigator.credentials);
            navigator.credentials.create = async () => {
                navigator.credentials.create = create;
                throw new DOMException('cancelled', 'NotAllowedError');
            };
        }""")
        create.click()
        page.locator(".prks-setup [role=alert], .prks-setup [role=status]", has_text="No passkey was created").wait_for()
        create.click()
        page.locator("#prks-setup-recovery-code-list li").first.wait_for()
        self.assertEqual(page.locator("[aria-current=step]").inner_text(), "Recovery codes")
        codes = page.locator("#prks-setup-recovery-code-list li").all_inner_texts()
        assert_recovery_codes_can_be_saved(self, page, "prks-setup-recovery-codes", codes, OWNER_LOGIN)
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"))
        page.click("#prks-setup-recovery-codes-done")
        page.locator("#prks-sign-in-login").wait_for()
        self.assertNotIn(codes[0], page.content())
        self.sign_in(page)
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector(".prks-folder-library")

        # A second tab of the same browser goes straight to the Library.
        self.open_library(self.new_page(context))

        # A restart serves the Library, not setup; the session survives it.
        self.server._release_process()
        self.server.start()
        self.assertEqual(self.setup_state(context), "ready")
        self.open_library(self.new_page(context))

        # A new browser is a new device: it signs in, it never sees setup.
        # The owner's passkey is synced to it, as a platform passkey would be.
        passkey, = virtual_credentials(authenticator)
        other = self.new_context()
        page = self.new_page(other)
        add_virtual_authenticator(page, passkey)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.wait_for_selector("#prks-sign-in")
        self.assertEqual(page.locator("#prks-setup-heading").count(), 0)
        self.sign_in(page)
        self.open_library(self.new_page(other))

    def test_the_picture_beside_sign_in_never_moves_or_covers_the_form(self):
        self.finish_setup_for_sign_in()
        page = self.new_page(self.new_context())
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        form = page.locator("#prks-sign-in")
        picture = page.locator(".prks-reading-room__picture")
        for width, height in ((1440, 900), (820, 1180), (390, 844)):
            page.set_viewport_size({"width": width, "height": height})
            picture.wait_for(state="visible")
            with_picture = form.bounding_box()
            assert with_picture is not None
            self.assertGreaterEqual(with_picture["y"], 0)
            self.assertLessEqual(with_picture["y"] + with_picture["height"], height)
            room = picture.bounding_box()
            assert room is not None
            self.assertTrue(any(one[side] + one[size] <= other[side] for one, other in ((room, with_picture), (with_picture, room))
                                for side, size in (("x", "width"), ("y", "height"))), (width, room, with_picture))
            page.evaluate("() => { document.querySelector('.prks-reading-room').style.display = 'none'; }")
            self.assertEqual(form.bounding_box(), with_picture)
            page.evaluate("() => { document.querySelector('.prks-reading-room').style.display = ''; }")
        # An open keyboard or a low screen leaves the room to the form.
        page.set_viewport_size({"width": 390, "height": 480})
        page.locator(".prks-reading-room").wait_for(state="hidden")
        page.set_viewport_size({"width": 1440, "height": 900})

        self.assertEqual(page.get_by_role("main", name="Sign in to PRKS").get_attribute("id"), "prks-sign-in")
        page.locator("#prks-sign-in-use-code").focus()
        page.keyboard.press("Tab")
        stop = page.locator("#prks-sign-in-backdrop").get_by_role("button", name="Stop animations")
        self.assertTrue(stop.evaluate("(el) => el === document.activeElement"))
        self.assertGreater(page.locator(".room-turn").count(), 0)
        page.keyboard.press("Enter")
        page.locator(".room-turn").wait_for(state="detached")
        self.assertEqual(page.evaluate("() => document.activeElement.textContent"), "Animations are stopped.")

    def test_a_reload_before_the_passkey_finishes_setup_on_the_sign_in_page(self):
        page = self.new_page(self.new_context())
        add_virtual_authenticator(page)
        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for()
        self.finish_setup(page)
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)
        page.reload(wait_until="domcontentloaded")
        form = page.locator("#prks-sign-in-code-form")
        form.wait_for()
        # The text is for the owner, who has a password already.
        self.assertIn("the password you chose during setup", form.inner_text())
        self.assertNotIn("New password", form.inner_text())
        handed = page.input_value("#prks-sign-in-code")
        self.assertTrue(handed)
        # A refused other code and a reload before the spend keep the handed-over code in this tab.
        page.fill("#prks-sign-in-code", handed[:-1])
        page.fill("#prks-sign-in-new-password", OWNER_PASSWORD)
        page.fill("#prks-sign-in-new-again", OWNER_PASSWORD)
        with page.expect_response("**/api/account/setup/passkey") as refused:
            page.click("#prks-sign-in-code-form button[type=submit]")
        self.assertEqual(refused.value.status, 403)
        self.assertEqual(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"), handed)
        page.reload(wait_until="domcontentloaded")
        page.locator("#prks-sign-in-code-form").wait_for()
        self.assertEqual(page.input_value("#prks-sign-in-code"), handed)
        # The code exists nowhere else, so Back keeps it; it clears the passwords.
        page.fill("#prks-sign-in-new-password", "typed before going back")
        page.click("#prks-sign-in-back")
        page.click("#prks-sign-in-use-code")
        self.assertEqual(page.input_value("#prks-sign-in-code"), handed)
        self.assertEqual(page.input_value("#prks-sign-in-new-password"), "")
        page.fill("#prks-sign-in-new-password", OWNER_PASSWORD)
        page.fill("#prks-sign-in-new-again", OWNER_PASSWORD)
        page.click("#prks-sign-in-code-form button[type=submit]")
        page.locator("#prks-sign-in-recovery-code-list li").first.wait_for()
        codes = page.locator("#prks-sign-in-recovery-code-list li").all_inner_texts()
        assert_recovery_codes_can_be_saved(self, page, "prks-sign-in-recovery-codes", codes, OWNER_LOGIN)
        self.assertIsNone(page.evaluate("() => sessionStorage.getItem('prks-setup-code')"))
        page.click("#prks-sign-in-recovery-codes-done")
        self.assertNotIn(codes[0], page.content())
        self.sign_in(page)


class ChooseFolderSetupTests(unittest.TestCase):
    def setUp(self):
        self.server = AppServer(first_run=True, choosable=True)
        self.addCleanup(self.server.stop_later)
        self.server.start()

    def setup_status(self, context):
        response = context.request.get(self.server.origin + "/api/setup")
        self.assertEqual(response.status, 200, response.text())
        return response.json()

    def test_choose_a_folder_restart_and_finish_setup_on_it(self):
        assert self.server.library is not None
        chosen = os.path.join(os.path.dirname(self.server.storage_root), "chosen-library")
        context = _BROWSER.new_context(viewport={"width": 1280, "height": 900}, service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        collector = PageCollector(page, self.server.origin)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        self.assertEqual(self.setup_status(context)["storage"], "choosable")

        page.goto(self.server.origin + "/", wait_until="domcontentloaded")
        page.locator("#prks-setup-heading").wait_for()
        token = issue_setup_token(self.server.library)
        page.fill("#prks-setup-token", token)
        page.click("#prks-setup-folder summary")
        page.fill("#prks-setup-folder-path", chosen)
        page.get_by_role("button", name="Use this folder").click()

        page.get_by_role("heading", name="Restart PRKS").wait_for()
        self.assertEqual(page.locator("#prks-setup-chosen-folder").inner_text(), chosen)
        # The choice is recorded for the next start; this process keeps its folder.
        self.assertEqual(self.setup_status(context)["storage"], "restart_required")
        with open(self.server.config_file, encoding="utf-8") as handle:
            self.assertEqual(json.load(handle)["storage"]["local_root"], chosen)
        page.reload(wait_until="domcontentloaded")
        page.get_by_role("heading", name="Restart PRKS").wait_for()

        self.server._release_process()
        self.server.start()
        status = self.setup_status(context)
        self.assertEqual((status["state"], status["storage"]), ("unconfigured", "choosable"))

        # The same token finishes setup on the chosen folder.
        page.reload(wait_until="domcontentloaded")
        page.fill("#prks-setup-token", token)
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Owner and Library").wait_for()
        page.fill("#prks-setup-login", OWNER_LOGIN)
        page.fill("#prks-setup-password", OWNER_PASSWORD)
        page.fill("#prks-setup-password-again", OWNER_PASSWORD)
        page.fill("#prks-setup-library", LIBRARY_NAME)
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Review").wait_for()
        page.get_by_role("button", name="Create Library").click()
        page.locator("#prks-setup-create-passkey").wait_for(timeout=30000)

        # Setup claimed the chosen folder, so it can no longer change.
        self.assertEqual(self.setup_status(context), {"state": "ready", "storage": "fixed"})
        # The database is paired with the chosen folder, not the one PRKS first ran on.
        # psycopg is imported here: the E2E planner discovers this module without it.
        import psycopg

        with psycopg.connect(self.server.library.fixture_conninfo) as conn:
            row = conn.execute("SELECT id, storage_root_id FROM prks.instance").fetchone()
        assert row is not None
        with open(os.path.join(chosen, "prks-root.json"), encoding="utf-8") as handle:
            marker = json.load(handle)
        self.assertEqual((marker.get("instance_id"), marker.get("storage_root_id")), row)
        with open(os.path.join(self.server.storage_root, "prks-root.json"), encoding="utf-8") as handle:
            self.assertIsNone(json.load(handle).get("instance_id"))


if __name__ == "__main__":
    unittest.main()
