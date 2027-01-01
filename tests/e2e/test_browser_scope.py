"""Browser storage per account and the sync auth hold (#629 L-F-1, PR 2).

Authoritative acceptance for the client half of §10.3–10.4 of
`docs/postgresql-architecture.md`: a session-mode PostgreSQL server with two
accounts of one Library, signed into one browser by `POST /api/login`.

- Two accounts in one browser never see each other's queue; each account's
  pending rows wait in its own database and are delivered when it signs in
  again.
- An expired session mid-queue holds the queue (rows stay pending, nothing
  is settled) and delivers once the account signs in again.
- An explicit sign-out in one tab retires every open page of that account:
  their stores refuse reads and writes and nothing more is sent, and the rows
  wait until the account signs in again.
- Another account signing in under an open page retires that page's stores:
  nothing more is sent from it.
- The sign-in dialog opens over a page whose session ended. The same account
  goes on in the same page, in every window; its text waits for the sign-in.
- Without a session the page opens no store at all.
- The service worker serves each tab its own account's PDF cache: offline,
  two tabs of two accounts asking for the same path get different bytes, and
  a retired tab gets none.

- Editor recovery drafts (#466) live in per-account storage: one account's
  drafts and emergency copies are never listed, merged or released for
  another account, and without a session recovery stores nothing.

The queue tests use the durable operation queue (`prksSync.store`).
"""

import json
import os
import re
import time
import unittest
import uuid
from datetime import datetime, timezone

import psycopg

from backend.storage.config import StorageConfig
from tests.e2e.fixtures import seed_folders_library, seed_library
from tests.e2e.harness import AppServer, PageCollector, require_chromium, wait_for_async
from tests.e2e.postgres_identity import (
    OWNER_LOGIN,
    PASSWORD,
    add_virtual_authenticator,
    sign_in,
    virtual_credentials,
)
from tests.e2e.pdf_readiness import _wait_pdf_viewer
from tests.e2e.recovery_codes import assert_recovery_codes_can_be_saved
from tests.e2e.test_app import _pdf_selection_geometry, _pdf_text_band_fractions, _wait_pdf_annotation_durable

READER = "reader"


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


def choose_sign_out(page):
    page.locator("#prks-account-btn").click()
    page.locator("#prks-sign-out-btn").click()


_ENQUEUE_OPEN = """
    async (workId) => {
        const op = await prksSync.store.recordWorkOpened(workId, new Date().toISOString());
        prksSync.changed();
        return op.op_id;
    }
"""

_TAB_ROUTES = "() => prksWorkspaceSnapshot().tabs.map((tab) => tab.route)"
_OPS = """
    async () => (await prksSync.store.listOperations()).map((r) => ({
        op_id: r.op_id, operation: r.operation, status: r.status,
        attempts: r.attempt_count, result: r.server_result || null,
    }))
"""

_DATABASES = """
    async () => (await indexedDB.databases()).map((d) => d.name).filter(Boolean).sort()
"""


_RECOVERY_READY = "() => !!window.prksEditorRecovery && !!window.prksEditorRecovery.runtime()"

_SEED_DRAFT = """
    async ({ workId, body }) => {
        const rt = window.prksEditorRecovery.runtime();
        const pageInstanceId = 'p-elsewhere-' + body.length;
        const outcome = await rt.store.writeGeneration({
            draftId: 'd-' + pageInstanceId, pageInstanceId, generation: 1, body,
            create: { kind: 'work-research-note', entityType: 'work', entityId: workId,
                      owner: { runtimeId: null, pageInstanceId, paneId: 'tab-1', claimedAt: Date.now() },
                      base: { revision: null, length: null, fingerprint: null, source: 'unknown', epoch: rt.epoch } },
        });
        // A copy only an emergency key holds, as a tab that closed before its commit leaves.
        const names = rt.names;
        localStorage.setItem(names.emergencyPrefix + 'p-emergency', JSON.stringify({
            v: 1, pageInstanceId: 'p-emergency', runtimeId: null, at: Date.now(),
            entries: [{ draftId: 'd-emergency', kind: 'work-research-note', entityType: 'work', entityId: workId,
                        generation: 1, committedGeneration: 0, body: body + ' (emergency)',
                        lineage: { createdAt: Date.now(), owner: { runtimeId: null, pageInstanceId: 'p-emergency', paneId: 'tab-1' },
                                   base: { revision: null, length: null, fingerprint: null, source: 'unknown', epoch: rt.epoch } } }],
        }));
        return { outcome, names: { ...names } };
    }
"""

_DRAFT_BODIES = """
    async () => {
        const store = window.prksEditorRecovery.runtime().store;
        const out = [];
        for (const row of await store.listAll()) {
            const body = await store.getBody(row.draftId);
            out.push(body ? body.body : null);
        }
        return out.sort();
    }
"""

_KEEP_RECOVERY_HANDLES = """
    () => {
        window.__heldRecovery = { rt: prksEditorRecovery.runtime(), diag: prksEditorRecovery.diagnostics() };
        return !!window.__heldRecovery.rt && !!window.__heldRecovery.diag;
    }
"""

_HELD_RECOVERY_ACCESS = """
    async () => {
        const held = window.__heldRecovery;
        const out = {
            runtime: prksEditorRecovery.runtime(),
            diagnostics: prksEditorRecovery.diagnostics(),
            names: prksEditorRecovery.scopeNames(),
            retired: held.rt.isRetired(),
        };
        try { await held.rt.store.listAll(); out.list = 'read'; } catch (err) { out.list = err.code || 'error'; }
        try { await held.rt.store.getBody('d-p-elsewhere-10'); out.body = 'read'; } catch (err) { out.body = err.code || 'error'; }
        try { held.rt.emergencyStorage.getItem('x'); out.local = 'read'; } catch (err) { out.local = 'refused'; }
        const inventory = await held.diag.inventory();
        out.inventory = JSON.stringify(inventory);
        return out;
    }
"""


# Lists every sync send made once the page's scope is retired, its retirement handlers included.
_RECORD_SENDS_ONCE_RETIRED = """
    () => {
        window.__sentOnceRetired = [];
        const send = window.fetch;
        window.fetch = function (input) {
            const url = String((input && input.url) || input);
            if (prksBrowserScope.isRetired() && url.endsWith('/api/sync/operations')) window.__sentOnceRetired.push(url);
            return send.apply(this, arguments);
        };
    }
"""


# sessionStorage names that hold routes the tab visited.
_TAB_ROUTE_NAMES = ["prks.routeStates.v1"]

_SERVER_SESSION = "async () => (await fetch('/api/session', { cache: 'no-store' })).status"


def _now():
    return datetime.now(timezone.utc).isoformat()


# True once the pointer database holds this browser's device choice as shared.
_DEVICE_RECORDED_SHARED = """async () => {
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('prks-browser-scope-v1');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        const rows = await new Promise((resolve, reject) => {
            const request = db.transaction('pointer').objectStore('pointer').getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const devices = rows.filter((row) => row.key.startsWith('device:'));
        return devices.length === 1 && devices[0].trusted === false;
    } finally {
        db.close();
    }
}"""


class _AccountPages(unittest.TestCase):
    """A server with an owner and one member, and one browser that signs in as either."""

    def setUp(self):
        self.server = AppServer(seed_fn=seed_folders_library, auth="session", members=(READER,))
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.work_id = self.server.ids["work_a"]
        self.context = _BROWSER.new_context(viewport={"width": 1400, "height": 900}, service_workers="block")
        self.addCleanup(self.context.close)
        self.trust_next_page = None

    def sign_in(self, login, trusted=True):
        """Signs in through the API. ``trusted``: the next page records the choice the sign-in dialog offers."""
        response = sign_in(self.context.request, self.server.origin, self.server.library, login)
        self.assertEqual(response.status, 200, response.text())
        self.assertTrue(response.json()["signed_in"])
        self.trust_next_page = response.json() if trusted else None

    def expire_session(self):
        """The session ends without this browser signing out (as on expiry)."""
        self.context.clear_cookies()

    def open_page(self, before_load=None, route="#/folders"):
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        if before_load:
            before_load(page)
        page.goto(self.server.origin + "/" + route, wait_until="domcontentloaded")
        if self.trust_next_page:
            answer, self.trust_next_page = self.trust_next_page, None
            # A page that restored another account's layout reloads once; confirm after that reload.
            page.wait_for_function("() => window.__prksWorkspaceScopeSettled === true")
            page.evaluate(
                "(answer) => prksBrowserScope.confirmSession({ trusted: true, signedIn: answer })", answer
            )
            page.reload(wait_until="domcontentloaded")
        # A page that restored another account's layout reloads once.
        page.wait_for_function("() => window.__prksWorkspaceScopeSettled === true")
        if route == "#/folders":
            page.wait_for_selector(".prks-folder-library")
        return page

    def scope_user(self, page):
        return page.evaluate("async () => { const s = await prksBrowserScope.resolve(); return s && s.userId; }")

    def hold_sync(self, page):
        """Every send answers 503, so queued rows stay pending (retried, never settled)."""
        page.route(
            "**/api/sync/operations",
            lambda route: route.fulfill(status=503, content_type="application/json", body="{}"),
        )

    def release_sync(self, page):
        page.unroute("**/api/sync/operations")

    def sends(self, page):
        sent = []
        page.on(
            "request",
            lambda request: sent.append(request.url)
            if request.method == "POST" and request.url.endswith("/api/sync/operations")
            else None,
        )
        return sent

    def queue_one_attempted_open(self, page):
        self.hold_sync(page)
        op_id = page.evaluate(_ENQUEUE_OPEN, self.work_id)
        wait_for_async(
            page,
            "async (id) => (await prksSync.store.listOperations()).some((r) => r.op_id === id && r.attempt_count >= 1)",
            arg=op_id,
            message="the queued open was never attempted",
        )
        return op_id

    def wait_delivered(self, page, timeout=45000):
        wait_for_async(
            page,
            "async () => { await prksSync.wake(); return (await prksSync.store.listOperations()).length === 0; }",
            timeout=timeout,
            message="the held operation was never delivered",
        )


class BrowserScopeTests(_AccountPages):
    def test_two_accounts_in_one_browser_never_see_each_others_queue(self):
        assert self.server.library is not None
        owner_id = self.server.library.accounts[OWNER_LOGIN]
        reader_id = self.server.library.accounts[READER]
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        self.assertEqual(self.scope_user(page), owner_id)
        owner_op = self.queue_one_attempted_open(page)
        owner_db = page.evaluate("() => prksBrowserScope.dbName('local')")
        self.assertTrue(owner_db.startswith("prks-local-v2:") and owner_db.endswith(owner_id), owner_db)
        page.close()

        self.sign_in(READER)
        page = self.open_page()
        self.hold_sync(page)
        self.assertEqual(self.scope_user(page), reader_id)
        self.assertEqual(page.evaluate(_OPS), [], "the reader must not see the owner's queue")
        reader_db = page.evaluate("() => prksBrowserScope.dbName('local')")
        self.assertNotEqual(reader_db, owner_db)
        reader_op = page.evaluate(_ENQUEUE_OPEN, self.work_id)
        self.assertEqual([r["op_id"] for r in page.evaluate(_OPS)], [reader_op])
        names = page.evaluate(_DATABASES)
        self.assertIn(owner_db, names, "the owner's queue must still exist, untouched")
        self.assertNotIn("prks-local-v1", names)
        self.assertNotIn("prks-offline-v1", names)
        page.close()

        # The owner signs in again: only the owner's row is there, and it is
        # delivered. Sends are held from the first load; a held send marks the
        # row in flight until its 503 returns it to pending, so wait for that.
        self.sign_in(OWNER_LOGIN)
        page = self.open_page(before_load=self.hold_sync)
        self.assertEqual([r["op_id"] for r in page.evaluate(_OPS)], [owner_op])
        wait_for_async(
            page,
            "async (id) => { const rows = await prksSync.store.listOperations();"
            " return rows.length === 1 && rows[0].op_id === id && rows[0].status === 'pending'; }",
            arg=owner_op,
            message="the owner's row did not wait as pending",
        )
        self.release_sync(page)
        self.wait_delivered(page)
        page.close()

        # And the reader's row is still waiting in the reader's own database.
        self.sign_in(READER)
        page = self.open_page(before_load=self.hold_sync)
        self.assertEqual([r["op_id"] for r in page.evaluate(_OPS)], [reader_op])

    def test_two_accounts_in_one_browser_never_see_each_others_workspaces(self):
        assert self.server.library is not None
        owner_id = self.server.library.accounts[OWNER_LOGIN]
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.goto(self.server.origin + "/#/works/" + self.work_id)
        page.wait_for_function("(id) => location.hash === '#/works/' + id", arg=self.work_id)
        saved = page.evaluate(
            "async () => (await prksSaveNamedWorkspace('Owner layout', prksWorkspaceSnapshot())).ok")
        self.assertTrue(saved)
        page.evaluate("() => prksFlushWorkspacePersistence()")
        owner_key = page.evaluate("() => prksLastConfirmedScopeKey()")
        self.assertTrue(owner_key.endswith("." + owner_id), owner_key)
        page.close()

        self.sign_in(READER)
        page = self.open_page()
        self.assertEqual(page.evaluate(_TAB_ROUTES), ["#/folders"], "the reader must not get the owner's tabs")
        self.assertEqual(page.evaluate("() => prksListNamedWorkspaces().length"), 0)
        self.assertIsNotNone(
            page.evaluate("(key) => localStorage.getItem('prks.workspace.v1:' + key)", owner_key),
            "the owner's layout must still exist, untouched")
        page.close()

        # The startup URL replaces Main and the linked named workspace follows it, so open the saved route.
        self.sign_in(OWNER_LOGIN)
        page = self.open_page(route="#/works/" + self.work_id)
        self.assertEqual(page.evaluate("() => prksLastConfirmedScopeKey()"), owner_key)
        wait_for_async(page, "() => prksListNamedWorkspaces().length === 1",
                       message="the owner's named workspace did not come back")
        self.assertEqual(page.evaluate("() => prksListNamedWorkspaces()[0].name"), "Owner layout")
        routes = page.evaluate(
            "async () => (await prksReadNamedWorkspace(prksListNamedWorkspaces()[0].id)).workspace.tabs"
            ".map((tab) => tab.route)")
        self.assertIn("#/works/" + self.work_id, routes)

    def seed_account_data(self, page):
        """A held queued change, a recovery draft, a saved layout and a PDF cache of the page's account."""
        self.queue_one_attempted_open(page)
        page.wait_for_function(_RECOVERY_READY)
        self.assertEqual(page.evaluate(_SEED_DRAFT, {"workId": self.work_id, "body": "Draft text"})["outcome"], "ok")
        self.assertTrue(page.evaluate(
            "async () => (await prksSaveNamedWorkspace('Layout', prksWorkspaceSnapshot())).ok"))
        page.evaluate("() => prksFlushWorkspacePersistence()")
        key = page.evaluate("() => prksLastConfirmedScopeKey()")
        page.evaluate("async (key) => { await caches.open('prks-pdf-v3:' + key + ':1'); }", key)
        return key

    def held_names(self, page, key):
        """Every database, cache and localStorage name in this browser that holds data of scope `key`.

        The removal generation holds no data: it stays so that a tab of the ended session stores nothing again.
        """
        return page.evaluate(
            """async (key) => {
                const carries = (name) => name.includes(key);
                return {
                    databases: (await indexedDB.databases()).map((d) => d.name).filter(carries).sort(),
                    caches: (await caches.keys()).filter(carries).sort(),
                    keys: Object.keys(localStorage)
                        .filter((name) => carries(name) && name !== PRKS_SCOPE_REMOVED_PREFIX + key).sort(),
                };
            }""",
            key,
        )

    def removal_generation(self, page, key):
        return page.evaluate("(key) => prksScopeRemovalGeneration(key)", key)

    def test_sign_out_with_removal_deletes_this_accounts_data_and_keeps_anothers(self):
        self.sign_in(READER)
        page = self.open_page()
        reader_key = self.seed_account_data(page)
        reader_held = self.held_names(page, reader_key)
        page.close()

        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        owner_key = self.seed_account_data(page)
        held = self.held_names(page, owner_key)
        self.assertEqual(len(held["databases"]), 4, held)
        self.assertTrue(held["caches"] and held["keys"], held)
        # Visited routes live in the tab's sessionStorage, which the reload keeps.
        page.evaluate(
            """(names) => names.forEach((name) => sessionStorage.setItem(name, 'Confidential source'))""",
            _TAB_ROUTE_NAMES,
        )

        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-account").click()
        page.locator("#prks-account-remove-data").click()
        ask = page.locator("#prks-account-remove-data-ask")
        ask.wait_for(state="visible")
        self.assertEqual(page.locator("[data-remove-data-changes]").inner_text(),
                         "1 change was not sent to the server yet.")
        self.assertTrue(page.locator("[data-remove-data-drafts]").is_visible())
        confirm = page.locator("#prks-account-remove-data-confirm")
        self.assertEqual(confirm.inner_text().strip(), "Delete unsent work and sign out")
        self.assertTrue(ask.evaluate("question => question === document.activeElement"))

        # Cancel keeps everything.
        page.keyboard.press("Escape")
        page.locator("#prks-account-remove-data").wait_for(state="visible")
        self.assertTrue(page.locator("#settings-modal").is_visible())
        kept = self.held_names(page, owner_key)
        self.assertEqual((kept["databases"], kept["caches"]), (held["databases"], held["caches"]))
        self.assertTrue(kept["keys"], kept)

        page.locator("#prks-account-remove-data").click()
        confirm.click()
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        self.assertEqual(page.evaluate(_SERVER_SESSION), 401, "the removal left the server session")
        self.assertEqual(self.held_names(page, owner_key), {"databases": [], "caches": [], "keys": []},
                         "the owner's data must be gone from this browser")
        self.assertEqual(self.removal_generation(page, owner_key), 1, "open tabs of the owner must stop writing")
        self.assertEqual(self.held_names(page, reader_key), reader_held, "another account's data must stay")
        self.assertEqual(self.removal_generation(page, reader_key), 0, "the reader's tabs keep writing")
        self.assertIsNone(page.evaluate("() => prksLastConfirmedScopeKey()"))
        self.assertEqual(
            page.evaluate("(names) => names.filter((name) => sessionStorage.getItem(name) !== null)", _TAB_ROUTE_NAMES),
            [],
            "the next account must not see the visited routes",
        )

    def test_expired_session_mid_queue_holds_then_delivers(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        op_id = self.queue_one_attempted_open(page)

        self.expire_session()
        self.release_sync(page)
        wait_for_async(
            page,
            "async () => { await prksSync.wake(); return prksSync.held() === 'signed_out'; }",
            timeout=45000,
            message="an expired session did not hold the queue",
        )
        ops = page.evaluate(_OPS)
        self.assertEqual(len(ops), 1)
        self.assertEqual(ops[0]["op_id"], op_id)
        self.assertEqual(ops[0]["status"], "pending", ops)
        self.assertIsNone(ops[0]["result"], "a held row is never settled")
        # "Not now" gives the page back, and it stays usable.
        page.locator("#prks-sign-in-later").click()
        self.assertEqual(page.locator("#prks-sign-in").count(), 0)
        self.assertTrue(page.locator(".prks-folder-library").is_visible())
        self.assertFalse(page.evaluate("() => document.getElementById('page-content').closest('[inert]') !== null"))

        self.sign_in(OWNER_LOGIN)
        self.wait_delivered(page)
        self.assertIsNone(page.evaluate("() => prksSync.held()"))

    def open_work_with_reminders(self, before_load=None):
        page = self.open_page(route="#/works/" + self.work_id, before_load=before_load)
        page.locator(self.reminders).wait_for()
        page.evaluate("() => { window.__sameLoad = true; }")
        return page

    @property
    def reminders(self):
        return "#prks-private-notes-work-" + self.work_id

    def lose_session(self, page):
        """The session ends, and the page learns it from the next refused request."""
        self.expire_session()
        page.evaluate("() => { void prksRequest('/api/persons', { cache: 'no-store' }, { dedupe: false }).catch(() => {}); }")
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=10000)

    def continue_as(self, page, login):
        library = self.server.library
        assert library is not None
        add_virtual_authenticator(page, library.passkeys[login])
        page.fill("#prks-sign-in-login", login)
        page.fill("#prks-sign-in-password", PASSWORD)
        page.click("#prks-sign-in button[type=submit]")

    def saved_reminders(self, page):
        return page.evaluate("async (id) => (await (await fetch('/api/works/' + id)).json()).private_notes", self.work_id)

    def test_a_page_whose_session_ended_goes_on_after_the_same_account_signs_in(self):
        """#2294: the text of before and after the end is sent, and the page is the same one."""
        self.sign_in(OWNER_LOGIN)
        page = self.open_work_with_reminders()
        self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=self.server.origin)
        page.evaluate("() => { prksNavigate('#/folders', { target: 'new-tab' }); }")
        page.wait_for_function("() => prksWorkspaceSnapshot().tabs.length === 2")
        tabs = page.evaluate(_TAB_ROUTES)
        # Any request can find the end of the session. More text follows before its answer is there.
        held = []
        page.route("**/api/**", held.append)
        self.expire_session()
        page.fill(self.reminders, "Typed before the end.")
        page.locator(self.reminders).press("End")
        page.locator(self.reminders).press_sequentially(" Typed after it.")
        page.unroute("**/api/**")
        for route in held:
            route.continue_()
        dialog = page.locator("#prks-sign-in")
        dialog.wait_for(state="visible", timeout=10000)
        text = page.input_value(self.reminders)
        self.assertEqual(text, "Typed before the end. Typed after it.")
        self.assertEqual(page.input_value("#prks-sign-in-password"), "", "the note's keys went to the password")
        self.assertEqual(page.input_value("#prks-sign-in-login"), OWNER_LOGIN)
        self.assertTrue(page.is_checked("#prks-sign-in-trusted"), "the device keeps its choice")
        self.assertEqual(page.evaluate("() => document.activeElement.id"), "prks-sign-in-password")
        page.locator("#prks-sign-in-copy-text").click()
        page.locator("#prks-sign-in-notice", has_text="copied").wait_for()
        self.assertIn(text, page.evaluate("() => navigator.clipboard.readText()"))

        self.continue_as(page, OWNER_LOGIN)
        dialog.wait_for(state="detached")
        self.assertTrue(page.evaluate("() => window.__sameLoad"), "the page loaded again")
        self.assertEqual(page.evaluate(_TAB_ROUTES), tabs)
        self.assertEqual(page.input_value(self.reminders), text)
        self.assertEqual(page.locator("body > [inert]").count(), 0)
        self.wait_delivered(page)
        self.assertEqual(self.saved_reminders(page), text)

    def test_not_now_keeps_the_page_and_the_top_bar_offers_the_sign_in_again(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_work_with_reminders()
        page.locator(self.reminders).focus()
        self.lose_session(page)
        page.keyboard.press("Escape")
        self.assertEqual(page.locator("#prks-sign-in").count(), 0)
        self.assertEqual(page.evaluate("() => '#' + document.activeElement.id"), self.reminders)
        page.fill(self.reminders, "Written while signed out")
        self.assertIn("Signed out", page.locator("#prks-signed-out").inner_text())
        page.locator("#prks-sync-queue-cue").click()
        page.locator("#settings-modal", has_text="Signed out · saved locally").wait_for()
        page.locator("#settings-modal .close-btn").click()
        # A page that cannot load now loads after the sign-in, without Retry.
        other = self.server.ids["work_b"]
        with page.expect_response(lambda answer: answer.status == 401 and other in answer.url):
            page.evaluate("(id) => { prksNavigate('#/works/' + id, { target: 'new-tab', activate: true }); }", other)
        page.wait_for_function("() => !prksGetFocusedTabContext().root.querySelector('[aria-busy=true]')")
        self.assertEqual(page.locator("#prks-private-notes-work-" + other).count(), 0)

        page.locator("#prks-signed-out button").click()
        self.continue_as(page, OWNER_LOGIN)
        page.locator("#prks-sign-in").wait_for(state="detached")
        page.locator("#prks-private-notes-work-" + other).wait_for()
        self.assertEqual(page.locator("#prks-signed-out").count(), 0)
        self.wait_delivered(page)
        self.assertEqual(self.saved_reminders(page), "Written while signed out")

    def test_one_sign_in_ends_the_wait_of_every_window(self):
        self.sign_in(OWNER_LOGIN)
        first = self.open_work_with_reminders()
        second = self.open_work_with_reminders()
        self.lose_session(first)
        self.lose_session(second)
        started = self.context.new_page()
        PageCollector(started, self.server.origin)
        started.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        started.locator("#prks-sign-in").wait_for(state="visible")
        self.assertEqual([page.locator("#prks-sign-in").count() for page in (first, second, started)], [1, 1, 1])

        first.bring_to_front()
        self.continue_as(first, OWNER_LOGIN)
        for page in (first, second, started):
            page.locator("#prks-sign-in").wait_for(state="detached")
        self.assertTrue(first.evaluate("() => window.__sameLoad"))
        self.assertTrue(second.evaluate("() => window.__sameLoad"))
        started.wait_for_selector(".prks-folder-library")

    def test_another_account_that_signs_in_neither_sends_nor_shows_the_waiting_text(self):
        assert self.server.library is not None
        self.sign_in(OWNER_LOGIN)
        page = self.open_work_with_reminders()
        self.lose_session(page)
        page.locator("#prks-sign-in-later").click()
        page.fill(self.reminders, "Only for the owner")
        wait_for_async(page, "async () => (await prksSync.store.listOperations()).length === 1",
                       message="the text was not kept")
        sent = self.sends(page)
        page.locator("#prks-signed-out button").click()
        with page.expect_navigation(wait_until="domcontentloaded"):
            self.continue_as(page, READER)
        page.locator(self.reminders).wait_for()
        self.assertEqual(self.scope_user(page), self.server.library.accounts[READER])
        self.assertEqual(page.input_value(self.reminders), "")
        # The page itself records that this account opened the Work.
        self.assertEqual([op["operation"] for op in page.evaluate(_OPS) if op["operation"] != "MARK_WORK_OPENED"], [])
        self.assertEqual(sent, [])
        self.assertNotIn("Only for the owner", self.saved_reminders(page) or "")

    def test_the_copied_text_has_what_was_typed_into_an_open_editor(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_work_with_reminders()
        self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=self.server.origin)
        page.locator("#panel-content button", has_text="Edit metadata").click()
        page.fill("#meta-title", "A title nobody saved")
        self.lose_session(page)
        page.locator("#prks-sign-in-copy-text").click()
        page.locator("#prks-sign-in-notice", has_text="copied").wait_for()
        copied = page.evaluate("() => navigator.clipboard.readText()")
        self.assertEqual(copied.splitlines(), ["Title", "A title nobody saved"])

    def test_a_disabled_member_is_told_whom_to_ask_and_can_copy_the_text(self):
        library = self.server.library
        assert library is not None
        self.sign_in(READER)
        page = self.open_work_with_reminders()
        self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=self.server.origin)
        with psycopg.connect(library.fixture_conninfo, autocommit=True) as conn:
            conn.execute("UPDATE prks.users SET disabled_at = now() WHERE id = %s", (library.accounts[READER],))
        page.fill(self.reminders, "The only copy")
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=10000)
        self.continue_as(page, READER)
        page.locator("#prks-sign-in-error", has_text="ask your Library owner").wait_for()
        page.locator("#prks-sign-in-copy-text").click()
        page.locator("#prks-sign-in-notice", has_text="copied").wait_for()
        self.assertIn("The only copy", page.evaluate("() => navigator.clipboard.readText()"))

    def test_explicit_sign_out_retires_every_open_page_of_the_account(self):
        self.sign_in(OWNER_LOGIN)
        first = self.open_page()
        op_id = self.queue_one_attempted_open(first)
        second = self.open_page(before_load=self.hold_sync)
        second.evaluate(_RECORD_SENDS_ONCE_RETIRED)

        choose_sign_out(first)
        first.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        self.assertEqual(first.evaluate(_SERVER_SESSION), 401, "the sign-out left the server session")
        for page in (second,):
            wait_for_async(
                page,
                "async () => prksBrowserScope.isRetired() && prksBrowserScope.retiredReason() === 'logged_out'",
                message="an explicit sign-out did not retire the page",
            )
            wait_for_async(
                page,
                "async () => { await prksSync.wake(); return prksSync.held() === 'logged_out'; }",
                message="an explicit sign-out did not stop delivery",
            )
            refused = page.evaluate(
                """async () => {
                    try { await prksSync.store.listOperations(); return null; }
                    catch (err) { return err.prksLocalStoreCode || 'error'; }
                }"""
            )
            self.assertEqual(refused, "unavailable", "a signed-out page must not read the account's queue")
        self.assertEqual(second.evaluate("() => window.__sentOnceRetired"), [],
                         "nothing may be sent after an explicit sign-out")
        first.close()
        second.close()

        # Nothing was deleted: the same account signing in again delivers it.
        self.sign_in(OWNER_LOGIN)
        page = self.open_page(before_load=self.hold_sync)
        self.assertEqual([r["op_id"] for r in page.evaluate(_OPS)], [op_id])
        self.release_sync(page)
        self.wait_delivered(page)

    def test_the_account_menu_works_with_the_keyboard_and_in_the_phone_drawer(self):
        from playwright.sync_api import expect

        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        account = page.locator("#prks-account-btn")
        menu = page.locator("#prks-account-menu")
        account.focus()
        page.keyboard.press("Enter")
        menu.wait_for(state="visible")
        menu.get_by_text("Signed in as ").wait_for()
        page.keyboard.press("Escape")
        menu.wait_for(state="hidden")
        page.wait_for_function("() => document.activeElement?.id === 'prks-account-btn'")
        for key in ("Tab", "Shift+Tab"):
            page.keyboard.press("Enter")
            menu.wait_for(state="visible")
            page.keyboard.press(key)
            menu.wait_for(state="hidden")
            if key == "Tab":
                expect(account).not_to_be_focused()
            else:
                expect(account).to_be_focused()
            self.assertTrue(page.evaluate("() => document.activeElement !== document.body"))
            account.focus()
        page.keyboard.press("Enter")
        menu.wait_for(state="visible")
        page.keyboard.press("Home")
        page.keyboard.press("Enter")
        page.locator("#prks-settings-tab-account[aria-selected='true']").wait_for()
        self.assertEqual(page.evaluate(_SERVER_SESSION), 200)
        page.keyboard.press("Escape")

        page.set_viewport_size({"width": 390, "height": 844})
        page.locator(".prks-quick-nav button[aria-controls='sidebar']").click()
        page.locator("#prks-account-btn").click()
        menu.wait_for(state="visible")
        heights = menu.get_by_role("menuitem").evaluate_all("rows => rows.map(row => row.offsetHeight)")
        self.assertEqual([height >= 44 for height in heights], [True, True], heights)
        page.locator("#prks-sign-out-btn").click()
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        self.assertEqual(page.evaluate(_SERVER_SESSION), 401)

    def test_an_open_tab_that_refuses_to_leave_keeps_the_session(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        # Stands in for a dirty editor: the leave check every tab close also asks.
        page.evaluate(
            """() => {
                window.__leaveAsked = 0;
                window.__stay = true;
                prksTabLeave.registerProbe({
                    id: 'e2e-stay', order: 0,
                    assess: () => { window.__leaveAsked += 1; return !window.__stay; },
                });
            }"""
        )
        choose_sign_out(page)
        page.wait_for_function("() => window.__leaveAsked > 0")
        page.wait_for_function("() => !document.querySelector('#prks-account-btn').disabled")
        self.assertFalse(page.evaluate("() => prksBrowserScope.isRetired()"))
        self.assertEqual(page.evaluate(_SERVER_SESSION), 200, "a refused sign-out ended the session")
        self.assertTrue(page.locator(".prks-folder-library").is_visible())

        page.evaluate("() => { window.__stay = false; }")
        choose_sign_out(page)
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        self.assertEqual(page.evaluate(_SERVER_SESSION), 401)

    def test_settings_lists_the_sessions_and_ends_another_one(self):
        self.sign_in(OWNER_LOGIN)
        other = _PW.request.new_context(base_url=self.server.origin)
        self.addCleanup(other.dispose)
        response = sign_in(other, self.server.origin, self.server.library, OWNER_LOGIN)
        self.assertEqual(response.status, 200, response.text())
        self.assertEqual(other.get("/api/session").status, 200)

        # Keep a third session so accidentally submitting "all others" is observable.
        extra = _PW.request.new_context(base_url=self.server.origin)
        self.addCleanup(extra.dispose)
        self.assertEqual(sign_in(extra, self.server.origin, self.server.library, OWNER_LOGIN).status, 200)

        page = self.open_page()
        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-account").click()
        rows = page.locator("#prks-account-sessions li")
        rows.nth(1).wait_for(state="visible")
        listed = rows.count()
        self.assertGreaterEqual(listed, 3)
        self.assertEqual(page.locator('#prks-account-sessions li[data-session-current="true"]').count(), 1)

        chosen = page.locator('#prks-account-sessions [id^="prks-account-end-"]').first
        password = page.locator("#prks-account-sessions-current")
        # Escape drops a chosen session and keeps Settings open.
        chosen.click()
        page.locator("#prks-account-end-selected").wait_for(state="visible")
        page.keyboard.press("Escape")
        page.locator("#prks-account-end-others").wait_for(state="visible")
        self.assertTrue(page.locator("#settings-modal").is_visible())
        self.assertTrue(chosen.evaluate("button => button === document.activeElement"))

        chosen.click()
        page.wait_for_function("() => document.activeElement.id === 'prks-account-sessions-current'")
        password.fill(PASSWORD)
        password.press("Enter")
        page.wait_for_function(
            "(n) => document.querySelectorAll('#prks-account-sessions li').length === n", arg=listed - 1
        )
        password.fill(PASSWORD)
        page.locator("#prks-account-end-others").click()
        page.wait_for_function("() => document.querySelectorAll('#prks-account-sessions li').length === 1")
        self.assertEqual(extra.get("/api/session").status, 401)
        self.assertEqual(other.get("/api/session").status, 401, "the ended session still answers")
        self.assertEqual(page.evaluate(_SERVER_SESSION), 200, "ending another session ended this one")

        page.locator("#prks-account-sign-out").click()
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        self.assertEqual(page.evaluate(_SERVER_SESSION), 401)

    def test_settings_of_an_editor_has_no_owner_pages(self):
        from playwright.sync_api import expect

        self.sign_in(READER)
        page = self.open_page()
        page.locator("button.settings-btn").click()
        expect(page.locator("#prks-settings-nav").get_by_role("tab")).to_have_text(
            ["General", "Account", "Reading & layout", "Export", "Players", "Maintenance", "Diagnostics"]
        )
        page.locator("#prks-settings-tab-export").click()
        expect(page.locator("#prks-citation-style input:enabled")).to_have_count(0)
        expect(page.locator("#prks-settings-panel-export")).to_contain_text("Only an owner of this Library can change this.")

    def _member_code(self, page, login, action=None):
        member = page.locator(f'[data-prks-member="{login}"]')
        code = member.locator("[data-prks-member-code]")
        earlier = code.inner_text() if action and code.count() else "\0"
        if action:
            member.locator(f'[data-prks-member-action="{action}"]').click()
        code.filter(has_not_text=earlier).wait_for(state="visible")
        return code.inner_text().strip()

    def _set_password_with_code(self, code, password, *, first_passkey):
        """Spends ``code`` on the sign-in page of a new browser with a passkey authenticator.

        Returns the page and its authenticator.
        """
        context = _BROWSER.new_context(viewport={"width": 1000, "height": 800}, service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        PageCollector(page, self.server.origin)
        authenticator = add_virtual_authenticator(page)
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.locator("#prks-sign-in").wait_for(state="visible")
        page.locator("#prks-sign-in-use-code").click()
        self.assertEqual(page.evaluate("() => document.activeElement.id"), "prks-sign-in-code")
        self.assertEqual(page.locator("#prks-sign-in-password").count(), 0)
        page.fill("#prks-sign-in-code", code)
        page.fill("#prks-sign-in-new-password", password)
        page.fill("#prks-sign-in-new-again", password)
        held = []
        page.route("**/api/account/setup/passkey", lambda route: held.append(route))
        with page.expect_request("**/api/account/setup/passkey"):
            page.locator("#prks-sign-in-code-form button[type=submit]").click()
        page.wait_for_function("() => document.querySelector('#prks-sign-in-back').disabled")
        self.assertEqual(len(held), 1)
        held[0].continue_()
        page.unroute("**/api/account/setup/passkey")
        if first_passkey:
            codes = page.locator("#prks-sign-in-recovery-code-list li")
            codes.first.wait_for(state="visible")
            self.assertEqual(codes.count(), 10)
            self.assertEqual(len(set(codes.all_inner_texts())), 10)
            self.assertEqual(len(virtual_credentials(authenticator)), 1, "the browser created no passkey")
            page.locator("#prks-sign-in-recovery-codes-done").click()
            self.assertEqual(page.locator("#prks-sign-in-recovery-code-list").count(), 0)
        notice = page.locator("#prks-sign-in-notice")
        notice.wait_for(state="visible")
        self.assertEqual(notice.inner_text(), "Done. Sign in with your login, your password and your passkey.")
        return page, authenticator

    def _signs_in(self, login, password):
        """The status of the password step alone."""
        response = _PW.request.new_context(base_url=self.server.origin)
        self.addCleanup(response.dispose)
        answer = response.post("/api/login", data=json.dumps({"login": login, "password": password}),
                               headers={"Content-Type": "application/json", "Origin": self.server.origin})
        return answer.status

    def test_the_owner_adds_a_member_and_resets_a_forgotten_password_with_one_time_codes(self):
        """#1791: only the code holder chooses the password, for a new account and for a reset."""
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-members").click()
        page.locator('[data-prks-member="reader"]').wait_for(state="visible")

        reader = page.locator('[data-prks-member="reader"]')
        for action in ("role", "disable"):
            opener = reader.locator(f'[data-prks-member-action="{action}"]')
            opener.click()
            cancel = reader.locator('[data-prks-member-action="cancel"]')
            cancel.wait_for(state="visible")
            page.keyboard.press("Escape")
            cancel.wait_for(state="detached")
            self.assertTrue(opener.is_visible())
            self.assertTrue(opener.evaluate("button => button === document.activeElement"))

        page.fill("#prks-member-login", "newcomer")
        page.locator('#prks-member-new-role input[value="editor"]').check()
        page.locator("#prks-members-create").click()
        first = self._member_code(page, "newcomer")
        self.assertIn("No password yet", page.locator('[data-prks-member="newcomer"]').inner_text())

        password = "a newcomer passphrase of words"
        holder, _authenticator = self._set_password_with_code(first, password, first_passkey=True)
        holder.fill("#prks-sign-in-login", "newcomer")
        holder.fill("#prks-sign-in-password", password)
        with holder.expect_response("**/api/login/passkey") as finished:
            holder.keyboard.press("Enter")
        self.assertEqual(finished.value.status, 200)
        holder.wait_for_selector(".prks-folder-library", timeout=20000)

        reset = self._member_code(page, "newcomer", "code")
        self.assertNotEqual(reset, first)
        self.assertEqual(self._signs_in("newcomer", password), 200, "an issued code locked the member out")
        renewed = "another newcomer passphrase"
        self._set_password_with_code(reset, renewed, first_passkey=False)
        self.assertEqual(self._signs_in("newcomer", password), 401)
        self.assertEqual(self._signs_in("newcomer", renewed), 200)
        wait_for_async(holder, "async () => (await fetch('/api/session')).status === 401",
                       message="the reset left the member's earlier session signed in")

    def _end_step_up(self):
        """The owner's sessions lose their step-up, as five minutes after the last passkey."""
        assert self.server.library is not None
        with psycopg.connect(self.server.library.fixture_conninfo, autocommit=True) as conn:
            conn.execute("UPDATE prks.sessions SET stepped_up_at = NULL WHERE user_id = %s",
                         (self.server.library.accounts[OWNER_LOGIN],))

    def test_the_owner_manages_passkeys_and_proves_one_before_a_member_change(self):
        """#1782: adding or removing a passkey and changing a member ask for a passkey first."""
        assert self.server.library is not None
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        # A new device: the sign-in used the account's passkey from elsewhere.
        authenticator = add_virtual_authenticator(page)
        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-account").click()
        passkeys = page.locator("#prks-account-passkeys > li")
        passkeys.first.wait_for(state="visible")
        self.assertEqual(passkeys.count(), 1)
        self.assertTrue(page.get_by_role("button", name="Remove E2E").is_disabled())

        # The sign-in has just proved a passkey, so adding one asks for nothing more.
        page.fill("#prks-passkey-new-name", "Laptop")
        with page.expect_response(lambda r: r.request.method == "POST"
                                  and r.url.endswith("/api/account/passkeys")) as added:
            page.locator("#prks-passkey-add").click()
        self.assertEqual(added.value.status, 201)
        page.locator("#prks-account-passkeys > li", has_text="Laptop").wait_for(state="visible")
        self.assertEqual(len(virtual_credentials(authenticator)), 1)
        # The same device cannot hold a second passkey of the account.
        page.locator("#prks-passkey-add").click()
        page.get_by_text("already holds a passkey for this account").wait_for(state="visible")
        self.assertEqual(passkeys.count(), 2)

        # Escape closes an open rename or removal in the row and keeps Settings open.
        for opener_name, inner in (("Rename Laptop", "#prks-account-passkeys input"),
                                   ("Remove E2E", "#prks-account-passkeys [id^='prks-passkey-remove-confirm-']")):
            opener = page.get_by_role("button", name=opener_name)
            opener.click()
            page.locator(inner).wait_for(state="visible")
            page.keyboard.press("Escape")
            page.locator(inner).wait_for(state="detached")
            self.assertTrue(page.locator("#settings-modal").is_visible())
            opener.wait_for(state="visible")
            page.wait_for_function("name => document.activeElement?.getAttribute('aria-label') === name", arg=opener_name)

        step_ups = []
        page.on("response", lambda response: step_ups.append(response.status)
                if response.url.endswith("/api/account/step-up") else None)
        self._end_step_up()
        page.get_by_role("button", name="Remove E2E").click()
        with page.expect_response(lambda r: r.request.method == "DELETE" and r.status == 200):
            page.locator("#prks-account-passkeys > li", has_text="E2E").get_by_role("button", name="Remove", exact=True).click()
        page.locator("#prks-account-passkeys > li", has_text="E2E").wait_for(state="detached")
        self.assertEqual(step_ups, [200])
        self.assertEqual(passkeys.count(), 1)
        self.assertTrue(page.get_by_role("button", name="Remove Laptop").is_disabled())

        # New recovery codes show once, can be saved, and leave the page with Settings,
        # also when another dialog takes its place.
        for hide in ("() => closeModals()", "() => openModal('prks-restore-confirm-modal')"):
            page.locator("#prks-recovery-codes-new").click()
            page.locator("#prks-recovery-codes-confirm").click()
            shown = page.locator("#prks-account-recovery-codes li")
            shown.first.wait_for(state="visible")
            codes = shown.all_inner_texts()
            assert_recovery_codes_can_be_saved(self, page, "prks-recovery-codes", codes, OWNER_LOGIN)
            page.evaluate(hide)
            page.locator("#settings-modal").wait_for(state="hidden")
            page.wait_for_function("code => !document.documentElement.outerHTML.includes(code)", arg=codes[0])
            page.evaluate("() => closeModals()")
            page.locator("button.settings-btn").click()
            page.locator("#prks-recovery-codes-new").wait_for(state="visible")

        # Without a step-up the server refuses a member change and changes nothing.
        self._end_step_up()
        reader_id = self.server.library.accounts[READER]
        refused = page.evaluate(
            """async (id) => {
                const headers = Object.assign({ 'Content-Type': 'application/json' },
                    await prksLibraryEpochHeaders(), { 'PRKS-Request-Key': crypto.randomUUID() });
                const res = await fetch('/api/members/' + id, { method: 'PATCH', headers, body: JSON.stringify({ role: 'reader' }) });
                return { status: res.status, error: (await res.json()).error };
            }""",
            reader_id,
        )
        self.assertEqual(refused, {"status": 403, "error": "step_up_required"})

        # Members asks the browser for the passkey, then sends the change again.
        page.locator("#prks-settings-tab-members").click()
        member = page.locator('[data-prks-member="reader"]')
        member.wait_for(state="visible")
        member.locator('[data-prks-member-action="role"]').click()
        member.locator('input[value="reader"]').check()
        with page.expect_response(lambda r: r.request.method == "PATCH" and r.status == 200):
            member.locator('[data-prks-member-action="apply-role"]').click()
        self.assertEqual(step_ups, [200, 200])
        page.get_by_text("is now Reader").wait_for(state="visible")

    def test_a_lost_setup_answer_points_to_sign_in_not_to_a_new_code(self):
        """The spend committed, but its answer with the recovery codes did not arrive."""
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-members").click()
        page.locator('[data-prks-member="reader"]').wait_for(state="visible")

        def cut_off(route):
            answer = route.fetch()
            route.fulfill(status=answer.status, headers=answer.headers, body=answer.text()[:40])

        def connection_lost(route):
            route.fetch()
            route.abort("connectionreset")

        password = "a latecomer passphrase of words"
        passkeys = {}
        for login, lose in (("cutoff", cut_off), ("reset", connection_lost)):
            with self.subTest(login=login):
                page.fill("#prks-member-login", login)
                page.locator('#prks-member-new-role input[value="editor"]').check()
                page.locator("#prks-members-create").click()
                page.locator(f'[data-prks-member="{login}"]').wait_for(state="visible")
                code = self._member_code(page, login)
                context = _BROWSER.new_context(viewport={"width": 1000, "height": 800}, service_workers="block")
                self.addCleanup(context.close)
                holder = context.new_page()
                PageCollector(holder, self.server.origin)
                authenticator = add_virtual_authenticator(holder)
                holder.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
                holder.locator("#prks-sign-in-use-code").click()
                holder.fill("#prks-sign-in-code", code)
                holder.fill("#prks-sign-in-new-password", password)
                holder.fill("#prks-sign-in-new-again", password)
                holder.route("**/api/account/setup", lose)
                holder.locator("#prks-sign-in-code-form button[type=submit]").click()
                notice = holder.locator("#prks-sign-in-notice")
                notice.wait_for(state="visible")
                self.assertTrue(notice.inner_text().startswith("PRKS may have finished the setup"))
                self.assertIn("reset-passkeys", notice.inner_text())
                self.assertEqual(len(virtual_credentials(authenticator)), 1)
                # The spend did commit: the new password and passkey sign in.
                holder.fill("#prks-sign-in-login", login)
                holder.fill("#prks-sign-in-password", password)
                with holder.expect_response("**/api/login/passkey") as finished:
                    holder.keyboard.press("Enter")
                self.assertEqual(finished.value.status, 200)
                holder.wait_for_selector(".prks-folder-library", timeout=20000)
                # Taken after the sign-in, so the copy's signature counter is current.
                passkeys[login], = virtual_credentials(authenticator)

        # A lost answer to a reset made no passkey: the existing passkey still signs in.
        reset = self._member_code(page, "cutoff", "code")
        context = _BROWSER.new_context(viewport={"width": 1000, "height": 800}, service_workers="block")
        self.addCleanup(context.close)
        holder = context.new_page()
        PageCollector(holder, self.server.origin)
        add_virtual_authenticator(holder, passkeys["cutoff"])
        holder.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        holder.locator("#prks-sign-in-use-code").click()
        renewed = "a renewed latecomer passphrase"
        holder.fill("#prks-sign-in-code", reset)
        holder.fill("#prks-sign-in-new-password", renewed)
        holder.fill("#prks-sign-in-new-again", renewed)
        holder.route("**/api/account/setup", cut_off)
        holder.locator("#prks-sign-in-code-form button[type=submit]").click()
        notice = holder.locator("#prks-sign-in-notice")
        notice.wait_for(state="visible")
        self.assertTrue(notice.inner_text().startswith("PRKS may have set the new password"))
        self.assertNotIn("reset-passkeys", notice.inner_text())
        holder.fill("#prks-sign-in-login", "cutoff")
        holder.fill("#prks-sign-in-password", renewed)
        with holder.expect_response("**/api/login/passkey") as finished:
            holder.keyboard.press("Enter")
        self.assertEqual(finished.value.status, 200)

    def test_a_session_answer_older_than_a_sign_out_never_restores_the_account(self):
        self.sign_in(OWNER_LOGIN)
        signer = self.open_page()
        # This tab misses the sign-out broadcast, so only the record can tell it.
        late = self.context.new_page()
        PageCollector(late, self.server.origin)
        late.add_init_script("window.BroadcastChannel = undefined;")
        late.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        late.wait_for_selector(".prks-folder-library")
        self.assertTrue(self.scope_user(late))

        # The late tab's session read is answered before the sign-out, but its
        # answer reaches the page only after it.
        held = []
        late.route("**/api/session", lambda route: held.append((route, route.fetch())))
        late.evaluate("() => { window.__verdict = prksBrowserScope.verify(); }")
        deadline = time.time() + 10
        while time.time() < deadline and not held:
            # prks-allow-wait-for-timeout: polling for a route handler to capture the held request
            late.wait_for_timeout(50)
        self.assertTrue(held, "the late tab never read its session")
        self.assertEqual(held[0][1].status, 200)

        signer.evaluate("() => prksBrowserScope.signOut()")
        route, response = held.pop()
        route.fulfill(response=response)
        late.unroute("**/api/session")

        self.assertEqual(late.evaluate("() => window.__verdict"), "logged_out")
        self.assertIsNone(
            late.evaluate(
                """() => new Promise((resolve, reject) => {
                    const open = indexedDB.open(PRKS_SCOPE_POINTER_DB_NAME);
                    open.onerror = () => reject(open.error);
                    open.onsuccess = () => {
                        const db = open.result;
                        const get = db.transaction(PRKS_SCOPE_POINTER_STORE).objectStore(PRKS_SCOPE_POINTER_STORE)
                            .get(PRKS_SCOPE_POINTER_KEY);
                        get.onsuccess = () => { db.close(); resolve((get.result && get.result.scope) || null); };
                        get.onerror = () => { db.close(); reject(get.error); };
                    };
                })"""
            ),
            "an answer older than the sign-out must not restore the last confirmed account",
        )
        # An offline reload finds no account to open.
        self.assertIsNone(
            late.evaluate(
                """async () => {
                    const offline = createPrksBrowserScope({ fetchImpl: () => Promise.reject(new TypeError('offline')) });
                    const scope = await offline.resolve();
                    return scope ? scope.key : (await offline.dbName('local'));
                }"""
            )
        )

    def test_an_older_refusal_never_forgets_a_newer_accounts_scope(self):
        assert self.server.library is not None
        reader_id = self.server.library.accounts[READER]
        self.sign_in(OWNER_LOGIN)
        stale = self.open_page()
        self.expire_session()
        # The stale tab's session read is refused, but the refusal reaches the
        # page only after another account has signed in and been confirmed.
        # Every refused read is held: one that got through would open the
        # sign-in, and the page would reload once the reader is signed in.
        # A read the page began before the session ended still carries the
        # old cookie (a 200).
        held = []

        def hold_refused(route):
            response = route.fetch()
            if response.status != 401:
                route.fulfill(response=response)
                return
            held.append((route, response))

        stale.route("**/api/session", hold_refused)
        stale.evaluate("() => { window.__verdict = prksBrowserScope.verify(); }")
        deadline = time.time() + 10
        while time.time() < deadline and not held:
            # prks-allow-wait-for-timeout: polling for a route handler to capture the held request
            stale.wait_for_timeout(50)
        self.assertTrue(held, "the stale tab never read its session")
        self.assertEqual(held[0][1].status, 401)

        self.sign_in(READER)
        reader = self.open_page()
        self.assertEqual(self.scope_user(reader), reader_id)

        for route, response in held:
            route.fulfill(response=response)
        # The older refusal is not acted on: the page reads again and finds
        # the reader's session.
        self.assertEqual(stale.evaluate("() => window.__verdict"), "changed")
        stale.unroute("**/api/session")

        # The reader's record survives, so an offline reload still binds it.
        self.assertEqual(
            reader.evaluate(
                """async () => {
                    const offline = createPrksBrowserScope({ fetchImpl: () => Promise.reject(new TypeError('offline')) });
                    const scope = await offline.resolve();
                    return scope && scope.userId;
                }"""
            ),
            reader_id,
            "an older refusal must not forget a newer account's last confirmed scope",
        )

    def test_a_superseded_first_answer_never_binds_the_older_account(self):
        assert self.server.library is not None
        owner_id = self.server.library.accounts[OWNER_LOGIN]
        reader_id = self.server.library.accounts[READER]
        self.sign_in(OWNER_LOGIN)
        late = self.open_page()
        # A page's first session read is answered for the owner, but the
        # answer reaches it only after another tab confirmed the reader.
        late.evaluate(
            """() => {
                let release;
                const gate = new Promise((r) => { release = r; });
                window.__releaseSession = release;
                window.__sessionAnswered = false;
                const fetchImpl = (url, init) => fetch(url, init).then((response) => {
                    if (url !== '/api/session' || window.__sessionAnswered) return response;
                    window.__sessionAnswered = true;
                    return gate.then(() => response);
                });
                window.__lateScope = createPrksBrowserScope({ fetchImpl });
                window.__lateBound = window.__lateScope.resolve();
            }"""
        )
        wait_for_async(late, "() => window.__sessionAnswered === true", timeout=10000)

        self.sign_in(READER)
        reader = self.open_page()
        self.assertEqual(self.scope_user(reader), reader_id)

        late.evaluate("() => window.__releaseSession()")
        bound = late.evaluate(
            """async () => {
                const scope = await window.__lateBound;
                return { user: scope && scope.userId, db: await window.__lateScope.dbName('local') };
            }"""
        )
        self.assertEqual(bound["user"], reader_id, "a superseded answer must not bind the older account")
        self.assertNotIn(owner_id, bound["db"] or "", "the page must not open the older account's store")
        self.assertEqual(self.scope_user(reader), reader_id)

    def test_an_older_confirmation_never_undoes_a_newer_refusal(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        # One reader's session read is answered 200 for the owner, but the
        # answer is delivered only after the session ended and a newer read
        # (another reader on the same browser storage) was refused.
        page.evaluate(
            """() => {
                let release;
                const gate = new Promise((r) => { release = r; });
                window.__releaseSession = release;
                window.__sessionAnswered = false;
                const fetchImpl = (url, init) => fetch(url, init).then((response) => {
                    if (url !== '/api/session' || window.__sessionAnswered) return response;
                    window.__sessionAnswered = true;
                    return gate.then(() => response);
                });
                window.__lateScope = createPrksBrowserScope({ fetchImpl });
                window.__lateBound = window.__lateScope.resolve();
            }"""
        )
        wait_for_async(page, "() => window.__sessionAnswered === true", timeout=10000)

        self.expire_session()
        self.assertIsNone(
            page.evaluate("async () => { const s = await createPrksBrowserScope().resolve(); return s && s.key; }"),
            "the newer read is refused",
        )

        page.evaluate("() => window.__releaseSession()")
        bound = page.evaluate(
            """async () => {
                const scope = await window.__lateBound;
                return { key: scope && scope.key, db: await window.__lateScope.dbName('local') };
            }"""
        )
        self.assertEqual(bound, {"key": None, "db": None}, "an older confirmation must not undo a newer refusal")
        self.assertIsNone(
            page.evaluate(
                """async () => {
                    const offline = createPrksBrowserScope({ fetchImpl: () => Promise.reject(new TypeError('offline')) });
                    const scope = await offline.resolve();
                    return scope ? scope.key : (await offline.dbName('local'));
                }"""
            ),
            "an offline reload must not reopen the refused account",
        )

    def test_another_account_signing_in_retires_the_open_page(self):
        assert self.server.library is not None
        reader_id = self.server.library.accounts[READER]
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        op_id = self.queue_one_attempted_open(page)
        owner_db = page.evaluate("() => prksBrowserScope.dbName('local')")

        self.sign_in(READER)
        sent = self.sends(page)
        self.release_sync(page)
        wait_for_async(
            page,
            "async () => { await prksSync.wake(); return prksSync.held() === 'changed'; }",
            timeout=45000,
            message="the page kept its scope after another account signed in",
        )
        self.assertEqual(sent, [], "nothing may be sent under the other account")
        self.assertTrue(page.evaluate("() => prksBrowserScope.isRetired()"))
        refused = page.evaluate(
            """async (workId) => {
                try { await prksSync.store.recordWorkOpened(workId, new Date().toISOString()); return null; }
                catch (err) { return err.prksLocalStoreCode || 'error'; }
            }""",
            self.work_id,
        )
        self.assertEqual(refused, "unavailable", "a retired page must not write the old account's queue")
        page.close()

        # A reload binds the new account; the owner's row is still in the owner's database.
        page = self.open_page()
        self.hold_sync(page)
        self.assertEqual(self.scope_user(page), reader_id)
        self.assertEqual(page.evaluate(_OPS), [])
        self.assertIn(owner_db, page.evaluate(_DATABASES))
        page.close()
        self.sign_in(OWNER_LOGIN)
        page = self.open_page(before_load=self.hold_sync)
        self.assertEqual([r["op_id"] for r in page.evaluate(_OPS)], [op_id])
        self.release_sync(page)
        self.wait_delivered(page)

    def test_two_accounts_in_one_browser_never_see_each_others_recovery_drafts(self):
        assert self.server.library is not None
        owner_id = self.server.library.accounts[OWNER_LOGIN]
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.wait_for_function(_RECOVERY_READY)
        seeded = page.evaluate(_SEED_DRAFT, {"workId": self.work_id, "body": "Owner text"})
        self.assertEqual(seeded["outcome"], "ok")
        owner_names = seeded["names"]
        self.assertTrue(owner_names["dbName"].startswith("prks-editor-recovery-v2:"), owner_names)
        self.assertTrue(owner_names["dbName"].endswith("." + owner_id), owner_names)
        page.close()

        self.sign_in(READER)
        page = self.open_page()
        page.wait_for_function(_RECOVERY_READY)
        reader_names = page.evaluate("() => ({ ...prksEditorRecovery.scopeNames() })")
        for key in ("dbName", "emergencyPrefix", "reservationPrefix", "closedPagePrefix",
                    "supersededPrefix", "deletedWorkPrefix", "channel", "runtimeLockPrefix", "pageLockPrefix"):
            self.assertNotEqual(reader_names[key], owner_names[key], key)
        page.evaluate("() => prksEditorRecovery.runtime().scanEmergency().then(() => null)")
        self.assertEqual(page.evaluate(_DRAFT_BODIES), [], "the reader must not see the owner's drafts")
        # The reader's page never merges or removes the owner's emergency copy.
        self.assertIsNotNone(
            page.evaluate("(key) => localStorage.getItem(key)", owner_names["emergencyPrefix"] + "p-emergency"))
        page.evaluate(_SEED_DRAFT, {"workId": self.work_id, "body": "Reader text, longer"})
        self.assertIn(owner_names["dbName"], page.evaluate(_DATABASES), "the owner's drafts must still exist")
        page.close()

        # The owner signs in again: the owner's drafts are there, the emergency
        # copy merged, and nothing the reader wrote.
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.wait_for_function(_RECOVERY_READY)
        wait_for_async(
            page,
            "async () => { await prksEditorRecovery.runtime().scanEmergency();"
            " const b = await (" + _DRAFT_BODIES + ")(); return b.includes('Owner text (emergency)') && b; }",
            message="the owner's emergency copy was not merged into the owner's drafts",
        )
        bodies = page.evaluate(_DRAFT_BODIES)
        self.assertIn("Owner text", bodies)
        self.assertFalse([b for b in bodies if b and b.startswith("Reader text")], bodies)

    def assert_recovery_retired(self, page):
        access = page.evaluate(_HELD_RECOVERY_ACCESS)
        self.assertIsNone(access["runtime"])
        self.assertIsNone(access["diagnostics"])
        self.assertIsNone(access["names"])
        self.assertTrue(access["retired"])
        self.assertEqual(access["list"], "retired")
        self.assertEqual(access["body"], "retired")
        self.assertEqual(access["local"], "refused")
        self.assertNotIn("Owner text", access["inventory"])

    def assert_owner_draft_kept(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.wait_for_function(_RECOVERY_READY)
        self.assertIn("Owner text", page.evaluate(_DRAFT_BODIES))

    def test_signing_out_retires_recovery_also_through_handles_taken_before(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.wait_for_function(_RECOVERY_READY)
        self.assertEqual(page.evaluate(_SEED_DRAFT, {"workId": self.work_id, "body": "Owner text"})["outcome"], "ok")
        self.assertTrue(page.evaluate(_KEEP_RECOVERY_HANDLES))
        page.evaluate("() => prksBrowserScope.signOut()")
        page.wait_for_function("() => prksBrowserScope.isRetired()")
        self.assert_recovery_retired(page)
        page.close()
        self.assert_owner_draft_kept()

    def test_another_account_signing_in_retires_recovery_of_the_open_page(self):
        self.sign_in(OWNER_LOGIN)
        page = self.open_page()
        page.wait_for_function(_RECOVERY_READY)
        self.assertEqual(page.evaluate(_SEED_DRAFT, {"workId": self.work_id, "body": "Owner text"})["outcome"], "ok")
        self.assertTrue(page.evaluate(_KEEP_RECOVERY_HANDLES))
        self.sign_in(READER)
        wait_for_async(
            page,
            "async () => (await prksBrowserScope.verify()) === 'changed' && prksBrowserScope.isRetired()",
            message="the page kept its scope after another account signed in",
        )
        self.assert_recovery_retired(page)
        page.close()
        self.assert_owner_draft_kept()

    def test_a_browser_without_a_session_signs_in_on_the_page(self):
        """PG-C2 #641: the page offers sign-in; a wrong password is refused, the right one reloads signed in."""
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        page.goto(self.server.origin + "/#/people", wait_until="domcontentloaded")
        dialog = page.locator("#prks-sign-in")
        dialog.wait_for(state="visible")
        self.assertEqual(dialog.get_attribute("role"), "main")
        self.assertEqual(page.evaluate("() => document.activeElement && document.activeElement.id"), "prks-sign-in-login")
        self.assertTrue(page.evaluate(
            "() => Array.from(document.body.children)"
            ".filter((el) => !el.id.startsWith('prks-sign-in')).every((el) => el.inert)"))
        # Nothing of the page behind shows: its reads fail while nobody is signed in.
        seen = page.evaluate("""() => {
            const cover = document.getElementById('prks-sign-in-backdrop');
            const seen = new Set();
            for (let x = 5; x < innerWidth; x += 50) {
                for (let y = 5; y < innerHeight; y += 50) {
                    const top = document.elementFromPoint(x, y);
                    seen.add(top.closest('#prks-sign-in') ? 'dialog' : (top.closest('#prks-sign-in-backdrop') || top).id);
                }
            }
            return { on: [...seen].sort(), color: getComputedStyle(cover).backgroundColor };
        }""")
        self.assertEqual(seen["on"], ["dialog", "prks-sign-in-backdrop"])
        self.assertRegex(seen["color"], r"^rgb\(")
        page.keyboard.press("Escape")
        self.assertTrue(dialog.is_visible(), "Escape must not close the sign-in dialog")
        self.assertFalse(page.is_checked("#prks-sign-in-trusted"), "a device is shared unless the person says otherwise")

        page.fill("#prks-sign-in-login", OWNER_LOGIN)
        page.fill("#prks-sign-in-password", "not the password")
        held = []
        page.route("**/api/login", lambda route: held.append(route))
        with page.expect_request("**/api/login"):
            page.keyboard.press("Enter")
        button = page.locator("#prks-sign-in button[type=submit]")
        page.wait_for_function(
            "() => document.querySelector('#prks-sign-in button[type=submit]').getAttribute('aria-busy') === 'true'")
        self.assertTrue(button.is_disabled())
        self.assertTrue(page.locator("#prks-sign-in-use-code").is_disabled(), "the form switched during sign-in")
        self.assertEqual(button.inner_text().strip(), "Signing in…")
        self.assertEqual(len(held), 1)
        held[0].continue_()
        page.unroute("**/api/login")
        error = page.locator("#prks-sign-in-error")
        error.wait_for(state="visible")
        self.assertEqual(error.inner_text(), "The login or password is not right.")
        self.assertEqual(page.input_value("#prks-sign-in-password"), "")
        self.assertEqual(page.input_value("#prks-sign-in-login"), OWNER_LOGIN)
        self.assertIsNone(button.get_attribute("aria-busy"))
        self.assertTrue(button.is_enabled())
        self.assertEqual(button.inner_text().strip(), "Sign in")
        self.assertTrue(page.locator("#prks-sign-in-use-code").is_enabled())

        # A refused code answers in the code form, which stays until the answer came.
        page.locator("#prks-sign-in-use-code").click()
        page.fill("#prks-sign-in-code", "A" * 43)
        page.fill("#prks-sign-in-new-password", "a long new passphrase here")
        page.fill("#prks-sign-in-new-again", "a long new passphrase here")
        page.route("**/api/account/setup/passkey", lambda route: held.append(route))
        with page.expect_request("**/api/account/setup/passkey"):
            page.locator("#prks-sign-in-code-form button[type=submit]").click()
        page.wait_for_function("() => document.querySelector('#prks-sign-in-back').disabled")
        self.assertEqual(len(held), 2)
        held[1].continue_()
        page.unroute("**/api/account/setup/passkey")
        code_error = page.locator("#prks-sign-in-code-error")
        code_error.wait_for(state="visible")
        self.assertTrue(code_error.inner_text().startswith("This code does not work."))
        self.assertTrue(page.locator("#prks-sign-in-back").is_enabled())
        page.locator("#prks-sign-in-back").click()

        # The right password asks for the passkey, which the browser's authenticator gives.
        library = self.server.library
        assert library is not None
        add_virtual_authenticator(page, library.passkeys[OWNER_LOGIN])
        page.fill("#prks-sign-in-login", OWNER_LOGIN)
        page.fill("#prks-sign-in-password", PASSWORD)
        page.click("#prks-sign-in button[type=submit]")
        # The wrong password above is a security notice: the dialog shows it before the Library opens.
        page.locator("#prks-sign-in-notices").wait_for(state="visible")
        self.assertEqual(page.evaluate("() => document.activeElement.id"), "prks-sign-in-notices-title")
        lines = page.locator("#prks-sign-in-notice-list li").all_inner_texts()
        self.assertTrue(any(re.match(r"^\d+ sign-ins? failed at the password step\. Last: ", line) for line in lines),
                        lines)
        with page.expect_navigation(wait_until="domcontentloaded"):
            page.click("#prks-sign-in-notices-done")
        # The address asked for before the sign-in opens.
        page.wait_for_selector(".prks-people-library")
        self.assertEqual(page.evaluate("() => location.hash"), "#/people")
        self.assertEqual(page.locator("#prks-sign-in").count(), 0)
        kinds = page.evaluate("async () => (await (await fetch('/api/account/notices')).json()).notices"
                              ".map((n) => n.kind)")
        self.assertNotIn("sign_in_failed", kinds)
        owner = page.evaluate("async () => { const s = await prksBrowserScope.resolve(); return s && s.userId; }")
        self.assertTrue(owner)
        self.assertFalse(page.evaluate("() => prksBrowserScope.needsSignIn()"))
        self.assertIs(page.evaluate("() => prksBrowserScope.trustedDevice()"), False)

    def test_a_sign_in_on_a_trusted_device_records_the_choice(self):
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        library = self.server.library
        assert library is not None
        add_virtual_authenticator(page, library.passkeys[OWNER_LOGIN])
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.locator("#prks-sign-in").wait_for(state="visible")
        page.fill("#prks-sign-in-login", OWNER_LOGIN)
        page.fill("#prks-sign-in-password", PASSWORD)
        page.check("#prks-sign-in-trusted")
        with page.expect_navigation(wait_until="domcontentloaded"):
            page.click("#prks-sign-in button[type=submit]")
        page.wait_for_selector(".prks-folder-library")
        self.assertIs(page.evaluate("() => prksBrowserScope.trustedDevice()"), True)
        page.locator("button.settings-btn").click()
        page.wait_for_selector("#settings-modal:not(.hidden)")
        page.locator("#prks-settings-tab-account").click()
        self.assertEqual(page.locator("[data-device-trust]").get_attribute("data-trust"), "trusted")
        self.assertTrue(page.locator("#prks-account-sign-out").is_visible())

        own = page.locator('#prks-account-sessions li[data-session-current="true"]')
        own.wait_for(state="visible")
        self.assertIn("Chrome on ", own.locator("strong").inner_text())
        self.assertIn("This browser", own.inner_text())
        self.assertIn("Trusted device", own.inner_text())
        own.get_by_role("button", name="Rename").click()
        name = page.get_by_label("Device name", exact=True)
        name.wait_for(state="visible")
        page.wait_for_function("() => document.activeElement.id.startsWith('prks-account-session-name-')")
        page.keyboard.press("Escape")
        name.wait_for(state="detached")
        self.assertTrue(page.locator("#settings-modal").is_visible(), "Escape closed Settings with the field")
        page.wait_for_function("() => document.activeElement.id.startsWith('prks-account-name-')")
        page.keyboard.press("Enter")
        name.fill("Synthetic laptop")
        page.keyboard.press("Enter")
        own.get_by_text("Synthetic laptop", exact=True).wait_for(state="visible")
        self.assertIn("Chrome on ", own.inner_text())

    def test_a_shared_choice_holds_when_the_page_reloads_on_the_sign_in_notices(self):
        """The choice is recorded when the sign-in answers, not when the notices are dismissed."""
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        library = self.server.library
        assert library is not None
        add_virtual_authenticator(page, library.passkeys[OWNER_LOGIN])
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.locator("#prks-sign-in").wait_for(state="visible")
        page.fill("#prks-sign-in-login", OWNER_LOGIN)
        page.fill("#prks-sign-in-password", PASSWORD)
        page.check("#prks-sign-in-trusted")
        with page.expect_navigation(wait_until="domcontentloaded"):
            page.click("#prks-sign-in button[type=submit]")
        page.wait_for_selector(".prks-folder-library")
        self.assertIs(page.evaluate("() => prksBrowserScope.trustedDevice()"), True)

        # The session ends; a wrong password makes a notice for the next sign-in.
        self.expire_session()
        page.reload(wait_until="domcontentloaded")
        page.locator("#prks-sign-in").wait_for(state="visible")
        page.fill("#prks-sign-in-login", OWNER_LOGIN)
        page.fill("#prks-sign-in-password", "not the password")
        page.click("#prks-sign-in button[type=submit]")
        page.locator("#prks-sign-in-error").wait_for(state="visible")
        page.fill("#prks-sign-in-password", PASSWORD)
        self.assertFalse(page.is_checked("#prks-sign-in-trusted"))
        page.click("#prks-sign-in button[type=submit]")
        page.locator("#prks-sign-in-notices").wait_for(state="visible")

        # A reload before Continue keeps the shared choice.
        wait_for_async(page, _DEVICE_RECORDED_SHARED, timeout=10000,
                       message="the shared choice was not recorded")
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector(".prks-folder-library")
        self.assertIs(page.evaluate("() => prksBrowserScope.trustedDevice()"), False)

    def test_a_shared_device_that_starts_while_the_server_is_away_opens_the_account_when_it_answers(self):
        """A shared device opens nothing offline; the page reloads once the server answers, and binds then."""
        assert self.server.library is not None
        owner_id = self.server.library.accounts[OWNER_LOGIN]
        self.sign_in(OWNER_LOGIN, trusted=False)
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        page.route("**/api/session", lambda route: route.fulfill(status=502, content_type="application/json", body="{}"))
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.wait_for_function("() => !!window.prksBrowserScope")
        wait_for_async(
            page,
            "async () => (await prksBrowserScope.resolve()) === null",
            message="the page opened an account without the server",
        )
        # A 502 fires no `online` event: the page asks again by itself.
        with page.expect_navigation(wait_until="domcontentloaded", timeout=15000):
            page.unroute("**/api/session")
        page.wait_for_selector(".prks-folder-library")
        self.assertEqual(self.scope_user(page), owner_id)
        self.assertIs(page.evaluate("() => prksBrowserScope.trustedDevice()"), False)

    def test_a_shared_device_signs_out_by_removing_the_accounts_data(self):
        """#1784: unsent work is shown first; nothing is signed out until the person confirms."""
        self.sign_in(OWNER_LOGIN, trusted=False)
        page = self.open_page()
        self.assertIs(page.evaluate("() => prksBrowserScope.trustedDevice()"), False)
        key = self.seed_account_data(page)

        choose_sign_out(page)
        ask = page.locator("#prks-account-remove-data-ask")
        ask.wait_for(state="visible")
        self.assertTrue(page.locator("#settings-modal").is_visible())
        self.assertIn("This is a shared device", ask.inner_text())
        self.assertEqual(page.locator("[data-remove-data-changes]").inner_text(),
                         "1 change was not sent to the server yet.")
        self.assertEqual(page.locator("[data-remove-data-workspaces]").inner_text(),
                         "1 saved workspace is kept only in this browser. PRKS has no copy of it on the server.")
        self.assertEqual(page.locator("[data-device-trust]").get_attribute("data-trust"), "shared")
        self.assertEqual(page.locator("#prks-account-sign-out").count(), 0, "a shared device has no sign-out that keeps data")
        self.assertEqual(page.evaluate(_SERVER_SESSION), 200, "nothing is signed out before the person confirms")
        # The sections above the question load after it opened; it must still be in view, and
        # Enter must not confirm a removal the person has not seen.
        for loaded in ("#prks-account-passkeys", "#prks-account-sessions"):
            page.locator(loaded).wait_for(state="attached")
        page.wait_for_function(
            """() => {
                const pane = document.getElementById('prks-settings-content').getBoundingClientRect()
                const box = document.getElementById('prks-account-remove-data-confirm').getBoundingClientRect()
                return Math.round(box.top) >= Math.round(pane.top) && Math.round(box.bottom) <= Math.round(pane.bottom)
            }""",
            timeout=5000,
        )
        self.assertEqual(page.evaluate("() => document.activeElement.id"), "prks-account-remove-data-ask")
        page.keyboard.press("Enter")
        self.assertEqual(page.evaluate(_SERVER_SESSION), 200, "Enter on the question confirms nothing")
        self.assertTrue(ask.is_visible())

        page.locator("#prks-account-remove-data-confirm").click()
        page.locator("#prks-sign-in").wait_for(state="visible", timeout=20000)
        self.assertEqual(page.evaluate(_SERVER_SESSION), 401)
        self.assertEqual(self.held_names(page, key), {"databases": [], "caches": [], "keys": []},
                         "the account's data must be gone from this shared device")
        self.assertEqual(self.removal_generation(page, key), 1, "open tabs of the account must stop writing")

    def test_a_shared_device_whose_session_ended_keeps_the_unsent_work_and_the_saved_workspaces(self):
        self.sign_in(OWNER_LOGIN, trusted=False)
        page = self.open_page()
        key = self.seed_account_data(page)
        op_ids = [r["op_id"] for r in page.evaluate(_OPS)]
        page.close()

        # The next person finds nobody signed in.
        self.expire_session()
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.locator("#prks-sign-in").wait_for(state="visible")
        wait_for_async(
            page,
            """async (key) => !(await indexedDB.databases()).some((d) => d.name === 'prks-offline-v3:' + key)
                && !(await caches.keys()).some((name) => name.includes(key))""",
            arg=key,
            message="the shared account's caches stayed after its session ended",
        )
        held = self.held_names(page, key)
        self.assertEqual(held["databases"], sorted(["prks-editor-recovery-v2:" + key, "prks-local-v2:" + key,
                                                    "prks-workspaces-v1:" + key]), held)
        self.assertFalse([name for name in held["keys"]
                          if name.startswith(("prks.workspace.v1:", "prks.workspace.active.v1:"))],
                         "the autosaved layout goes: %s" % held)
        page.close()

        # The same account signing in again still has its unsent change and its saved workspace.
        self.sign_in(OWNER_LOGIN, trusted=False)
        page = self.open_page(before_load=self.hold_sync)
        self.assertEqual([r["op_id"] for r in page.evaluate(_OPS)], op_ids)
        page.evaluate("() => prksWorkspacePersistenceReady()")
        self.assertEqual(page.evaluate("() => prksListNamedWorkspaces().map((w) => w.name)"), ["Layout"])

    def test_without_a_session_recovery_stores_nothing(self):
        page = self.context.new_page()
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.wait_for_function("() => !!window.prksBrowserScope && !!window.prksEditorRecovery")
        self.assertIsNone(page.evaluate("() => prksBrowserScope.resolve()"))
        self.assertIsNone(page.evaluate("() => prksEditorRecovery.runtime()"))
        self.assertIsNone(page.evaluate("() => prksEditorRecovery.scopeNames()"))
        self.assertFalse([n for n in page.evaluate(_DATABASES) if n.startswith("prks-editor-recovery")])
        self.assertFalse(page.evaluate(
            "() => Object.keys(localStorage).some((k) => k.startsWith('prks.editorRecovery.'))"))

    def test_without_a_session_no_store_is_opened(self):
        page = self.context.new_page()
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.wait_for_function("() => !!window.prksBrowserScope && !!window.prksSync")
        self.assertIsNone(page.evaluate("() => prksBrowserScope.resolve()"))
        self.assertFalse(page.evaluate("() => prksSync.store.isAvailable()"))
        wait_for_async(
            page,
            "async () => { await prksSync.wake(); return prksSync.held() === 'unbound'; }",
            message="a page without a session did not hold its queue",
        )
        names = page.evaluate(_DATABASES)
        for name in names:
            self.assertFalse(
                name.startswith(("prks-local", "prks-offline")),
                "no queue or cache may be opened without a session: %s" % names,
            )



# Every visible control that names a change, and every field that takes one.
_EDITING = """() => {
    const change = /^(new|add|edit|delete|manage|move|rename|merge|import|remove|create|save|assign|attach|replace|upload)\\b/i;
    const search = /search|filter|find|page number/i;
    const found = [];
    for (const el of document.querySelectorAll(
        'button, [role=button], [role=menuitem], [role=switch], a, summary, input, select, textarea, [contenteditable=true]')) {
        if (!el.checkVisibility({ visibilityProperty: true })) continue;
        const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
        const name = (el.getAttribute('aria-label') || el.innerText || el.placeholder || label || el.title || '').trim();
        const field = el.matches('input, select, textarea, [contenteditable=true]');
        const names = field ? !el.readOnly && !search.test(name) : change.test(name);
        const workspace = el.closest('.prks-workspace-tabs, .prks-workspace-tabbar');
        // It saves a file on the device of the reader, nothing in PRKS.
        const file = el.closest(".prks-notes-export, [data-prks-role='project-document']");
        if (names && !workspace && !file) found.push(el.tagName.toLowerCase() + ' ' + (el.id || el.className) + ': ' + name);
    }
    return found;
}"""


def _set_role(server, role):
    library = server.library
    assert library is not None
    with psycopg.connect(library.fixture_conninfo, autocommit=True) as conn:
        conn.execute(
            "UPDATE prks.library_memberships SET role = %s WHERE library_id = %s AND user_id = %s",
            (role, library.library_id, library.accounts[READER]),
        )


class ReaderRoleTests(_AccountPages):
    """#2293: a Reader sees no control the server refuses, and loses no text when the role changes."""

    def set_role(self, role):
        _set_role(self.server, role)

    def open_as(self, role, route="#/folders"):
        self.set_role(role)
        self.sign_in(READER)
        page = self.open_page(route=route)
        self.wait_role(page, role)
        return page

    def wait_role(self, page, role):
        wait_for_async(page, "async (role) => { await prksBrowserScope.verify(); return prksBrowserScope.role() === role; }",
                       arg=role, message="the page never learned the role %s" % role)

    def create(self, path, body, **headers):
        response = self.context.request.post(
            self.server.origin + path, data=json.dumps(body),
            headers={"Content-Type": "application/json", "Origin": self.server.origin, **headers})
        self.assertIn(response.status, (200, 201), response.text())
        return response.json()

    def show(self, page, route, ready):
        page.evaluate("h => { prksNavigate(h); }", route)
        page.locator(ready).first.wait_for(state="attached")

    def main_pages(self):
        """Route -> one editing control of that page, in the page for every role."""
        ids = self.server.ids
        return (
            ("#/folders", "[data-prks-role='folder-library-new-folder']"),
            ("#/folders/%s" % ids["folder_parent"], "#prks-folder-library-edit-btn"),
            ("#/folders/%s" % ids["folder_child"], "[data-prks-role='folder-detail-edit']"),
            ("#/people", "#prks-people-header-new"),
            ("#/people/%s" % ids["person_a"], ".person-sidebar__cta"),
            ("#/people/groups/%s" % ids["person_group"], "[data-prks-group-edit]"),
            ("#/concepts", "#prks-concept-new"),
            ("#/concepts/%s" % ids["concept_parent"], "#prks-concept-add-parent"),
            ("#/positions", "#prks-position-new"),
            ("#/positions/%s" % ids["position_a"], "#prks-position-new-argument"),
            ("#/arguments", "#prks-argument-new"),
            ("#/arguments/%s" % ids["argument_a"], "#prks-arg-edit"),
            ("#/projects", "#prks-project-new"),
            ("#/tags", "[data-tag-merge]"),
            ("#/publishers", "#publishers-page-new"),
            ("#/playlists", "#prks-playlists-header-new"),
            ("#/playlists/%s" % ids["playlist_a"], "#prks-playlist-toggle-edit"),
            ("#/works/%s" % self.work_id, "[data-prks-action='work-details-mode']"),
        )

    def test_a_reader_sees_no_editing_control_on_the_main_pages(self):
        refused = []
        for role in ("editor", "reader"):
            page = self.open_as(role)
            page.on("response", lambda response: refused.append(response.url) if response.status == 403 else None)
            for route, control in self.main_pages():
                with self.subTest(role=role, route=route):
                    self.show(page, route, control)
                    self.assertEqual(page.locator(control).first.is_visible(), role == "editor")
                    found = page.evaluate(_EDITING)
                    if role == "reader":
                        self.assertEqual(found, [])
                    else:
                        self.assertTrue(found, "the scan must find the editing controls of an Editor")
            self.assertEqual(page.locator("[data-prks-role='library-role']").inner_text().strip() != "", role == "reader")
            page.close()
        self.assertEqual(refused, [], "reading must send nothing that the server refuses")

    def test_a_reader_saves_a_note_as_a_document_on_wide_and_narrow_pages(self):
        page = self.open_as("reader", route="#/works/%s" % self.work_id)
        toolbar = page.locator(".work-notes-pane .editor-toolbar")
        toolbar.wait_for()
        for width in (1440, 900):
            with self.subTest(width=width):
                page.set_viewport_size({"width": width, "height": 900})
                tool = page.locator(".prks-notes-export")
                if not tool.is_visible():
                    page.locator(".prks-notes-more").click()
                    self.assertFalse(page.locator(".work-notes-more-tools button.bold").is_visible())
                tool.click()
                panel = page.locator("[data-notes-export]")
                panel.get_by_role("button", name="Save", exact=True).wait_for()
                page.keyboard.press("Escape")
                panel.wait_for(state="hidden")

    def test_a_reader_saves_a_project_as_a_document(self):
        page = self.open_as("editor")
        epoch = page.evaluate("() => prksBrowserScope.pageEpoch()")

        def made(path, body):
            return self.create(path, body, **{"PRKS-Library-Epoch": epoch, "PRKS-Request-Key": str(uuid.uuid4())})

        project = made("/api/projects", {"title": "Coast"})["id"]
        made("/api/projects/%s/questions" % project, {"statement": "How fast?"})
        page.close()
        page = self.open_as("reader", route="#/projects/%s" % project)
        tool = page.locator("[data-prks-role='project-document']")
        tool.wait_for()
        self.assertEqual(page.evaluate(_EDITING), [])
        tool.click()
        with page.expect_download() as download:
            page.locator("[data-notes-export]").get_by_role("button", name="Save", exact=True).click()
        self.assertEqual(download.value.suggested_filename, "Coast.docx")

    def test_a_readers_selection_and_palette_offer_no_change(self):
        page = self.open_as("reader")
        self.show(page, "#/folders/%s" % self.server.ids["folder_parent"], ".project-card--work-card")
        page.locator(".prks-work-select-btn").click()
        page.locator(".project-card--work-card").first.click()
        page.locator("[data-bulk-open='cite']").first.wait_for()
        self.assertEqual(
            page.locator("[data-bulk-open]").evaluate_all(
                "(all) => all.filter((el) => el.checkVisibility()).map((el) => el.dataset.bulkOpen)"),
            ["review", "cite"])
        page.keyboard.press("Escape")
        page.locator(".project-card--work-card").first.click(button="right")
        self.assertEqual(
            page.locator("#prks-work-menu [data-work-menu]").evaluate_all("all => all.map(el => el.dataset.workMenu)"),
            ["open", "new-tab", "beside", "citation", "link", "select"])
        page.keyboard.press("Escape")
        page.locator("#prks-work-menu").wait_for(state="detached")
        page.keyboard.press("Control+k")
        page.keyboard.type("person")
        page.locator("#prks-command-palette [role='option']", has_text="People").first.wait_for()
        names = page.locator("#prks-command-palette [role='option']").all_inner_texts()
        self.assertEqual([name for name in names if re.match(r"(New|Add|Link|Import|Save)\b", name.strip())], [])

    def test_a_reader_reaches_the_comments_that_make_room_above_the_column(self):
        route = "#/works/%s" % self.work_id
        page = self.open_as("editor", route=route)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate("""() => {
            const box = (y) => ({ origin: { x: 60, y }, size: { width: 80, height: 5 } });
            const viewer = prksGetFocusedTabContext().getResource('pdf').viewer;
            return Promise.all(Array.from({ length: 14 }, (_, at) => viewer.createAnnotation(0, {
                id: crypto.randomUUID(), type: 5, rect: box(60 + at * 8), color: '#E44234', contents: 'Comment ' + (at + 1) })));
        }""")
        wait_for_async(
            page, "async (id) => (await (await fetch('/api/works/' + id + '/annotations-snapshot', { cache: 'no-store' })).json()).items.length === 14",
            arg=self.work_id, message="the server never held the comments")
        page.close()
        page = self.open_as("reader", route=route)
        page.get_by_role("button", name="Comments", exact=True).click()
        page.locator(".work-comments__list > li").nth(13).wait_for()
        page.evaluate("""() => { const { viewer } = prksGetFocusedTabContext().getResource('pdf');
            viewer.selectAnnotation(viewer.getAnnotations().find((a) => a.comment === 'Comment 14').id); }""")
        page.locator(".work-comment[aria-current=true]").wait_for()
        above = """() => document.querySelector('.work-comments').getBoundingClientRect().top
            - document.querySelector('.work-comments__list > li').getBoundingClientRect().top"""
        hidden = page.evaluate(above)
        self.assertGreater(hidden, 50)
        page.locator(".work-comments").hover(position={"x": 40, "y": 300})
        page.mouse.wheel(0, -hidden)
        page.wait_for_function("() => (%s)() <= 1" % above)
        self.assertTrue(page.locator(".work-comment", has_text="Comment 1").first.is_visible())

    def test_a_reader_reads_the_comments_beside_the_pages(self):
        route = "#/works/%s" % self.work_id
        page = self.open_as("editor", route=route)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate("""() => prksGetFocusedTabContext().getResource('pdf').viewer.createAnnotation(0, {
            id: crypto.randomUUID(), type: 9, pageIndex: 0, contents: 'A thought to read\\n'.repeat(80), color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1,
            rect: { origin: { x: 72, y: 60 }, size: { width: 60, height: 14 } },
            segmentRects: [{ origin: { x: 72, y: 60 }, size: { width: 60, height: 14 } }],
        })""")
        page.evaluate("""() => prksGetFocusedTabContext().getResource('pdf').viewer.createAnnotation(0, {
            id: crypto.randomUUID(), type: 9, pageIndex: 0, contents: '', color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1,
            rect: { origin: { x: 72, y: 160 }, size: { width: 60, height: 14 } },
            segmentRects: [{ origin: { x: 72, y: 160 }, size: { width: 60, height: 14 } }],
        })""")
        wait_for_async(
            page, "async (id) => (await (await fetch('/api/works/' + id + '/annotations-snapshot', { cache: 'no-store' })).json()).items.length === 2",
            arg=self.work_id, message="the server never held the comment")
        page.close()
        page = self.open_as("reader", route=route)
        page.get_by_role("button", name="Comments", exact=True).click()
        card = page.locator(".work-comment")
        card.wait_for()
        self.assertIn("A thought to read", card.inner_text())
        card.click()
        page.locator(".work-comment[aria-current=true]").wait_for()
        self.assertEqual(page.locator("[data-prks-role='pdf-annotation-popup']").count(), 0)
        self.assertEqual(page.evaluate(_EDITING), [])
        # A comment longer than the column scrolls in its card, and the card stays in view.
        self.assertTrue(card.evaluate("""(card) => {
            card.scrollTop = 1e6;
            const area = card.closest('.work-comments').getBoundingClientRect();
            const box = card.getBoundingClientRect();
            const end = card.querySelector('.work-comment__text').getBoundingClientRect().bottom;
            return card.scrollTop > 0 && box.top >= area.top - 1 && box.bottom <= area.bottom + 1 && end <= area.bottom;
        }"""))
        # A mark without a comment has no card for a reader, and so no line.
        page.evaluate("() => { const { viewer } = prksGetFocusedTabContext().getResource('pdf'); viewer.selectAnnotation(viewer.getAnnotations().find((a) => !a.comment).id); }")
        page.locator(".work-comment[aria-current=true]").wait_for(state="detached")
        self.assertEqual(page.locator(".prks-pdf-comment-lines path").count(), 1)

    def test_a_reader_looks_up_and_copies_a_selected_word(self):
        page = self.open_as("reader", route="#/works/%s" % self.work_id)
        _wait_pdf_viewer(page)
        geo = _pdf_selection_geometry(page)
        page.mouse.dblclick(geo["sx"] + 4, geo["sy"])
        menu = page.locator(".prks-pdf-selection-popup")
        menu.get_by_role("button", name="Look up").wait_for()
        self.assertTrue(menu.get_by_role("button", name="Copy", exact=True).is_visible())
        self.assertEqual(menu.get_by_role("button").count(), 2)
        menu.get_by_role("button", name="Look up").click()
        card = page.locator(".prks-pdf-floating-card")
        card.get_by_text("PRKS has no dictionary yet. The owner of the Library can download one in Settings.").wait_for()
        self.assertEqual(page.evaluate(_EDITING), [])
        self.assertEqual(card.get_by_role("button").count(), 1, "only Close")
        page.keyboard.press("Escape")
        page.keyboard.press("Escape")

        # Two lines are no word of a dictionary, and can be copied.
        upper, lower = _pdf_text_band_fractions(3, 6), _pdf_text_band_fractions()
        geo = _pdf_selection_geometry(page, upper)
        # The file holds the lower line first. A press near the word above would be a third click.
        page.mouse.move(geo["ex"] - 0.045 * geo["host"]["w"], geo["sy"])
        page.mouse.down()
        page.mouse.move(geo["sx"], geo["sy"] + (lower["fy"] - upper["fy"]) * geo["host"]["h"], steps=8)
        page.mouse.up()
        copy = menu.get_by_role("button", name="Copy", exact=True)
        copy.wait_for()
        page.wait_for_function("() => document.querySelectorAll('.prks-pdf-selection-popup button').length === 1")
        self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=self.server.origin)
        copy.click()
        wait_for_async(page, "async () => (await navigator.clipboard.readText()).includes('Selectable PRKS')")
        page.keyboard.press("Escape")
        page.locator(".prks-pdf-viewport").focus()
        page.keyboard.press("s")
        page.locator("[data-prks-role='pdf-sentence-said']:not(:empty)").wait_for(state="attached")
        page.keyboard.press("Enter")
        page.wait_for_function("() => document.activeElement?.closest('[data-prks-look-up]')")

    def test_an_open_menu_or_palette_closes_for_a_new_reader(self):
        page = self.open_as("editor")
        for opened, trigger in (
            ("#prks-create-menu", lambda: page.locator("#prks-ribbon-create [aria-haspopup='menu']").click()),
            ("#prks-command-palette", lambda: page.keyboard.press("Control+k")),
        ):
            with self.subTest(opened=opened):
                trigger()
                page.locator(opened).wait_for()
                self.set_role("reader")
                self.wait_role(page, "reader")
                page.locator(opened).wait_for(state="hidden")
                self.set_role("editor")
                self.wait_role(page, "editor")

    def test_an_empty_library_invites_a_reader_to_nothing(self):
        self.server.stop_later()
        self.server = AppServer(auth="session", members=(READER,))
        self.addCleanup(self.server.stop_later)
        self.server.start()
        page = self.open_as("reader")
        for route, control in (
            ("#/folders", "[data-prks-empty-library]"),
            ("#/recent", "[data-prks-empty-library]"),
            ("#/types", "[data-prks-empty-library]"),
            ("#/graph", "[data-prks-role='graph-empty']"),
            ("#/people", "#prks-people-empty-new"),
            ("#/concepts", "#prks-concept-new-empty"),
            ("#/positions", "#prks-position-new-empty"),
            ("#/arguments", "#prks-argument-new-empty"),
            ("#/projects", "#prks-project-new-empty"),
            ("#/playlists", "#prks-playlists-empty-new"),
            ("#/processing-files", "[data-prks-role='processing-read-only']"),
        ):
            with self.subTest(route=route):
                self.show(page, route, control)
                self.assertEqual(page.evaluate(_EDITING), [])

    def test_a_readers_opened_file_is_recent_on_this_device_and_queues_nothing(self):
        page = self.open_as("reader")
        sent = self.sends(page)
        self.show(page, "#/works/%s" % self.work_id, "[data-prks-action='work-details-mode']")
        wait_for_async(page, "async (id) => (await prksSync.store.listOpenedHere()).some((open) => open.entity_id === id)",
                       arg=self.work_id, message="the open was not kept on this device")
        self.assertEqual(page.evaluate(_OPS), [])
        self.assertEqual(sent, [])
        page.evaluate("() => { prksNavigate('#/recent'); }")
        card = page.locator(".project-card--work-card", has_text=self.server.ids["work_a_title"])
        card.first.wait_for()

        epoch = page.evaluate("() => prksBrowserScope.pageEpoch()")
        self.set_role("editor")
        deleted = self.context.request.delete(
            self.server.origin + "/api/works/%s" % self.work_id,
            headers={"Origin": self.server.origin, "PRKS-Library-Epoch": epoch})
        self.assertEqual(deleted.status, 200, deleted.text())
        self.set_role("reader")
        page.reload(wait_until="domcontentloaded")
        wait_for_async(page, "async () => !(await prksSync.store.listOpenedHere()).length",
                       message="the open of a deleted Work was kept")
        page.locator("#page-content h1").first.wait_for()
        self.assertEqual(card.count(), 0)

    def test_changes_of_a_new_reader_wait_for_a_question(self):
        """An Editor's unsent change is not sent, not lost, and not sent again without a question."""
        page = self.open_as("editor", route="#/works/%s" % self.work_id)
        self.hold_sync(page)
        words = "Typed before the role changed"
        reminder = page.locator("#prks-private-notes-work-%s" % self.work_id)
        reminder.fill(words)
        reminder.blur()
        edited = "async () => (await prksSync.store.listOperations()).some((op) => op.operation !== 'MARK_WORK_OPENED')"
        wait_for_async(page, edited, message="the reminder was never queued")
        self.set_role("reader")
        self.wait_role(page, "reader")
        waiting = page.locator("[data-prks-role='held-changes-open']")
        waiting.wait_for()
        # An attempt from before the role change can still be on its way until the change is held.
        self.release_sync(page)
        sent = self.sends(page)
        self.assertEqual(page.evaluate(_OPS), [])
        page.wait_for_function("([id]) => document.getElementById(id).value === ''", arg=["prks-private-notes-work-%s" % self.work_id])
        waiting.click()
        dialog = page.locator("#held-changes-modal")
        dialog.locator("[data-prks-role='held-change']").wait_for()
        self.assertEqual(dialog.locator("[data-prks-role='held-changes-send']").count(), 0)
        page.keyboard.press("Escape")
        dialog.wait_for(state="hidden")
        self.assertEqual(sent, [], "a Reader's change must not be sent")

        self.set_role("editor")
        self.wait_role(page, "editor")
        dialog.locator("[data-prks-role='held-changes-send']").wait_for()
        self.assertEqual(sent, [], "nothing may be sent before the answer")
        dialog.locator("[data-prks-role='held-changes-send']").click()
        self.wait_delivered(page)
        dialog.wait_for(state="hidden")
        answer = self.context.request.get(self.server.origin + "/api/works/" + self.work_id).json()
        self.assertEqual(answer["private_notes"], words)

    def test_a_note_opens_in_preview_and_unsaved_text_can_be_copied(self):
        route = "#/works/%s" % self.work_id
        self.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=self.server.origin)
        page = self.open_as("editor", route=route)
        editor = page.locator(".work-notes-editor-wrap .CodeMirror")
        editor.wait_for()
        page.route("**/api/works/*/notes**", lambda r: r.abort() if r.request.method != "GET" else r.continue_())
        self.hold_sync(page)
        page.evaluate("() => document.querySelector('.work-notes-editor-wrap .CodeMirror').CodeMirror.setValue('Words of mine')")
        self.set_role("reader")
        self.wait_role(page, "reader")
        page.locator(".work-notes-editor-wrap .editor-preview-active").wait_for()
        self.assertTrue(page.evaluate(
            "() => document.querySelector('.work-notes-editor-wrap .CodeMirror').CodeMirror.getOption('readOnly')"))
        notice = page.locator("[data-prks-role='notes-read-only']")
        notice.get_by_role("button").click()
        wait_for_async(page, "async () => (await navigator.clipboard.readText()) === 'Words of mine'",
                       message="the unsaved text was not copied")
        self.assertEqual(page.evaluate(_OPS), [])

    def test_a_hidden_tab_follows_the_role_when_it_is_shown_again(self):
        route = "#/works/%s" % self.work_id
        page = self.open_as("editor", route=route)
        page.locator(".work-notes-editor-wrap .CodeMirror").wait_for()
        page.wait_for_function("() => !!prksGetFocusedTabContext().getResource('pdf')?.viewer")
        page.evaluate("() => { prksNavigate('#/folders', { target: 'new-tab', activate: true }); }")
        page.wait_for_selector(".prks-folder-library")
        self.assertEqual(page.locator("#prks-workspace-tabs [role='tab']").count(), 2)
        self.set_role("reader")
        self.wait_role(page, "reader")
        page.locator("#prks-workspace-tabs [role='tab']").first.click()
        page.locator(".work-notes-editor-wrap .editor-preview-active").wait_for()
        self.assertTrue(page.evaluate(
            "() => document.querySelector('.work-notes-editor-wrap .CodeMirror').CodeMirror.getOption('readOnly')"))

    def test_an_open_form_closes_for_a_new_reader_and_typed_text_stays(self):
        page = self.open_as("editor", route="#/works/%s" % self.work_id)
        edit = page.locator("[data-prks-action='work-details-mode']").first
        title = page.locator("#meta-title")
        edit.click()
        title.wait_for()
        self.set_role("reader")
        self.wait_role(page, "reader")
        title.wait_for(state="detached")

        drawn = page.evaluate("() => prksGetFocusedTabContext().generation")
        self.set_role("editor")
        self.wait_role(page, "editor")
        page.wait_for_function(
            "(n) => { const ctx = prksGetFocusedTabContext(); return ctx.generation > n && !!ctx.getEntity('work'); }", arg=drawn)
        edit.click()
        title.fill("Typed by a former Editor")
        self.set_role("reader")
        self.wait_role(page, "reader")
        page.get_by_text("The text you typed cannot be saved").wait_for()
        page.keyboard.press("Escape")
        self.assertEqual(title.input_value(), "Typed by a former Editor")
        self.assertFalse(page.locator("#save-work-metadata-btn").is_visible())

    def test_an_open_dialog_closes_for_a_new_reader_and_typed_text_stays(self):
        page = self.open_as("editor")
        page.evaluate("() => { window.openModal('folder-modal'); }")
        dialog = page.locator("#folder-modal")
        page.locator("#folder-modal[data-prks-dialog-ready]").wait_for()
        self.set_role("reader")
        self.wait_role(page, "reader")
        dialog.wait_for(state="hidden")

        self.set_role("editor")
        self.wait_role(page, "editor")
        page.evaluate("() => { window.openModal('folder-modal'); }")
        page.locator("#folder-modal[data-prks-dialog-ready]").wait_for()
        name = page.locator("#folder-title")
        name.fill("Typed by a former Editor")
        self.set_role("reader")
        self.wait_role(page, "reader")
        page.get_by_text("The text you typed cannot be saved").wait_for()
        page.keyboard.press("Escape")
        self.assertEqual(name.input_value(), "Typed by a former Editor")
        page.locator("#save-folder-btn").wait_for(state="hidden")
        name.press("Enter")
        self.assertTrue(dialog.is_visible())
        self.assertEqual(name.input_value(), "Typed by a former Editor")


class BrowserScopePdfCacheTests(unittest.TestCase):
    """Offline, each tab reads its own account's PDF cache through the worker."""

    def setUp(self):
        self.server = AppServer(seed_fn=seed_library, auth="session", members=(READER,))
        self.addCleanup(self.server.stop_later)
        self.server.start()
        self.pdf_path = self.server.ids["pdf_path"]
        self.context = _BROWSER.new_context(viewport={"width": 1400, "height": 900})
        self.addCleanup(self.context.close)

    def sign_in(self, login):
        response = sign_in(self.context.request, self.server.origin, self.server.library, login)
        self.assertEqual(response.status, 200, response.text())
        self.assertTrue(response.json()["signed_in"])

    def open_controlled_page(self, bind=True):
        page = self.context.new_page()
        PageCollector(page, self.server.origin)
        if not bind:
            # This tab's binding never reaches the worker: a live, unbound page.
            page.add_init_script(
                """(() => {
                    const post = ServiceWorker.prototype.postMessage;
                    ServiceWorker.prototype.postMessage = function (message, ...rest) {
                        if (message && message.type === 'prks-scope-bind') return;
                        return post.call(this, message, ...rest);
                    };
                })()"""
            )
        page.goto(self.server.origin + "/#/folders", wait_until="domcontentloaded")
        page.wait_for_function("() => window.__prksWorkspaceScopeSettled === true")
        page.evaluate("() => navigator.serviceWorker.ready.then(() => true)")
        page.wait_for_function("() => !!(navigator.serviceWorker && navigator.serviceWorker.controller)")
        page.evaluate("() => prksBrowserScope.resolve()")
        return page

    def fetch_pdf(self, page):
        return page.evaluate(
            """async (path) => {
                try {
                    const res = await fetch(path, { cache: 'no-store' });
                    if (!res.ok) return { status: res.status };
                    const text = await res.text();
                    return { status: res.status, head: text.slice(0, 6) };
                } catch (err) { return { status: 0 }; }
            }""",
            self.pdf_path,
        )

    def test_each_tab_reads_its_own_account_pdf_cache_offline(self):
        self.sign_in(OWNER_LOGIN)
        tab_a = self.open_controlled_page()
        name_a = tab_a.evaluate("() => prksBrowserScope.dbName('pdf')")
        # Online, the worker caches the whole file into tab A's own cache.
        self.assertEqual(self.fetch_pdf(tab_a)["head"][:4], "%PDF")
        wait_for_async(
            tab_a,
            "async ([name, path]) => !!(await (await caches.open(name)).match(path))",
            arg=[name_a, self.pdf_path],
            message="tab A's PDF never reached its own cache",
        )

        # Account B signs in while tab A stays open, and has the same path
        # cached with different bytes.
        self.sign_in(READER)
        tab_b = self.open_controlled_page()
        name_b = tab_b.evaluate("() => prksBrowserScope.dbName('pdf')")
        self.assertNotEqual(name_a, name_b)
        tab_b.evaluate(
            """async ([name, path]) => {
                const cache = await caches.open(name);
                await cache.put(path, new Response('B-ONLY', { headers: { 'Content-Type': 'application/pdf' } }));
            }""",
            [name_b, self.pdf_path],
        )

        self.context.set_offline(True)
        self.assertEqual(self.fetch_pdf(tab_b), {"status": 200, "head": "B-ONLY"})
        a_offline = self.fetch_pdf(tab_a)
        self.assertEqual(a_offline["status"], 200, a_offline)
        self.assertEqual(a_offline["head"][:4], "%PDF", "tab A must never be served account B's bytes")

        # Back online, tab A notices the other account and retires: the
        # worker then serves it no cache at all.
        self.context.set_offline(False)
        self.assertEqual(tab_a.evaluate("() => prksBrowserScope.verify()"), "changed")
        self.context.set_offline(True)
        wait_for_async(
            tab_a,
            """async (path) => {
                try { return (await fetch(path, { cache: 'no-store' })).status === 503; }
                catch (err) { return false; }
            }""",
            arg=self.pdf_path,
            message="a retired tab was still served a PDF cache",
        )
        self.assertEqual(self.fetch_pdf(tab_b), {"status": 200, "head": "B-ONLY"})


    def cached_head(self, page, name):
        return page.evaluate(
            """async ([name, path]) => {
                const hit = await (await caches.open(name)).match(path);
                return hit ? (await hit.text()).slice(0, 8) : null;
            }""",
            [name, self.pdf_path],
        )

    def put_bytes(self, page, name, body):
        page.evaluate(
            """async ([name, path, body]) => {
                const cache = await caches.open(name);
                await cache.put(path, new Response(body, { headers: { 'Content-Type': 'application/pdf' } }));
            }""",
            [name, self.pdf_path, body],
        )

    def test_an_offline_reader_still_loads_the_saved_annotations(self):
        _set_role(self.server, "reader")
        self.sign_in(READER)
        page = self.open_controlled_page()
        loaded = """(reason) => {
            const ctx = prksGetFocusedTabContext();
            const pdf = ctx && ctx.getResource('pdf');
            return !!pdf && !!pdf.viewer && pdf.annotationBaseReady === true && pdf.annotationMutationReason === reason;
        }"""
        route = "#/works/%s" % self.server.ids["work_a"]
        page.evaluate("h => { prksNavigate(h); }", route)
        page.wait_for_function(loaded, arg="online_read_only")
        wait_for_async(
            page, "async (path) => !!(await (await caches.open(await prksBrowserScope.dbName('pdf'))).match(path))",
            arg=self.pdf_path, message="the PDF was never cached")
        page.evaluate("() => { prksNavigate('#/folders'); }")
        page.locator("[data-prks-folder-library-view]").wait_for()
        self.context.set_offline(True)
        page.evaluate("h => { prksNavigate(h); }", route)
        page.wait_for_function(loaded, arg="offline_read_only")

    def test_an_unbound_tab_is_never_served_the_last_confirmed_accounts_pdf(self):
        self.sign_in(READER)
        tab_b = self.open_controlled_page()
        name_b = tab_b.evaluate("() => prksBrowserScope.dbName('pdf')")
        self.put_bytes(tab_b, name_b, "B-ONLY")
        # Tab A is live under the same browser, but the worker never learns
        # its binding (still loading, or its message lost).
        tab_a = self.open_controlled_page(bind=False)

        self.context.set_offline(True)
        self.assertEqual(self.fetch_pdf(tab_b), {"status": 200, "head": "B-ONLY"})
        self.assertEqual(
            self.fetch_pdf(tab_a), {"status": 503},
            "an unbound tab must get the network only, never the last confirmed account's cache",
        )

    def test_an_old_tab_never_caches_the_new_accounts_pdf_bytes(self):
        self.sign_in(OWNER_LOGIN)
        tab_a = self.open_controlled_page()
        name_a = tab_a.evaluate("() => prksBrowserScope.dbName('pdf')")
        self.assertEqual(self.fetch_pdf(tab_a)["head"][:4], "%PDF")
        wait_for_async(
            tab_a,
            "async ([name, path]) => !!(await (await caches.open(name)).match(path))",
            arg=[name_a, self.pdf_path],
            message="tab A's PDF never reached its own cache",
        )
        original = self.cached_head(tab_a, name_a)
        self.assertTrue(original.startswith("%PDF-1"), original)

        # B signs in while tab A is still bound, and the same route now
        # answers different bytes.
        self.sign_in(READER)
        pdf_file = os.path.join(StorageConfig.for_testing(self.server.storage_root).pdfs_dir, self.server.ids["pdf_name"])
        with open(pdf_file, "wb") as fh:
            fh.write(b"%PDF-B-ONLY\n%%EOF\n")
        self.assertEqual(self.fetch_pdf(tab_a)["head"], "%PDF-B", "the online answer is served as is")
        # The worker's refused cache write leaves no observable event to wait on.
        # prks-allow-wait-for-timeout: asserting a cache write that must NOT happen needs a bounded window
        tab_a.wait_for_timeout(1500)
        self.assertEqual(
            self.cached_head(tab_a, name_a), original,
            "tab A's cache must never take bytes fetched under another account",
        )

    def install_saved_bytes(self, page, name, body):
        """Posts the worker the same install a successful PDF save sends."""
        return page.evaluate(
            """async ([name, path, body]) => {
                const bytes = new TextEncoder().encode(body).buffer;
                const channel = new MessageChannel();
                const answer = new Promise((resolve) => {
                    channel.port1.onmessage = (event) => resolve(!!(event.data && event.data.ok));
                });
                navigator.serviceWorker.controller.postMessage(
                    { type: 'prks-pdf-cache-install', pathname: path, cacheName: name, buffer: bytes },
                    [channel.port2, bytes],
                );
                return answer;
            }""",
            [name, self.pdf_path, body],
        )

    def test_an_old_tab_never_installs_saved_bytes_after_another_account_signs_in(self):
        self.sign_in(OWNER_LOGIN)
        tab_a = self.open_controlled_page()
        name_a = tab_a.evaluate("() => prksBrowserScope.dbName('pdf')")
        # Under its own session, a save's install still replaces the cached copy.
        self.assertTrue(self.install_saved_bytes(tab_a, name_a, "%PDF-A-SAVED"))
        self.assertEqual(self.cached_head(tab_a, name_a), "%PDF-A-S")

        # B signs in while tab A is still bound; A's next save runs under B's
        # session and its install must not touch A's cache.
        self.sign_in(READER)
        self.assertFalse(
            self.install_saved_bytes(tab_a, name_a, "%PDF-B-SAVED"),
            "the worker must refuse bytes saved under another account",
        )
        self.assertEqual(
            self.cached_head(tab_a, name_a), "%PDF-A-S",
            "tab A's cache must never take bytes saved under another account",
        )

        # Offline, A still reads the bytes it cached under its own session.
        self.context.set_offline(True)
        self.assertEqual(self.fetch_pdf(tab_a), {"status": 200, "head": "%PDF-A"})


if __name__ == "__main__":
    unittest.main()
