"""Shared modal lifecycle: Escape, unsaved confirmation, focus, New Person reset."""
from __future__ import annotations

import json
import os
import unittest
from urllib.parse import urlparse

from tests.e2e.fixtures import PERSON_DISPLAY, WORK_A_TITLE, seed_library, seed_person_profile_draft_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.test_app import _open_details_drawer_if_tiled, _open_work_from_home


def load_tests(loader, standard_tests, pattern):
    if os.environ.get("PRKS_E2E") != "1":
        return unittest.TestSuite()
    return standard_tests


_PW = None
_BROWSER = None


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    global _PW, _BROWSER
    try:
        if _BROWSER is not None:
            _BROWSER.close()
    finally:
        if _PW is not None:
            _PW.stop()
        _PW = None
        _BROWSER = None


def _wait_baseline(page, modal_id):
    page.wait_for_function(
        """(id) => {
            const modal = document.getElementById(id);
            return !!(modal && !modal.classList.contains('hidden')
                && modal.dataset.prksDialogReady === 'true');
        }""",
        arg=modal_id,
    )


def _modal_open(page, modal_id):
    return page.locator("#%s:not(.hidden)" % modal_id).count() == 1


def _active_matches(page, expression):
    return page.evaluate(expression)


class ModalLifecycleTests(unittest.TestCase):
    def _start(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        self.ids = server.ids
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector("#sidebar")
        return page

    def _open_menu_action(self, page, action_id):
        page.locator("#prks-ribbon-new-more").click()
        item = page.locator('#prks-create-menu [data-create-id="%s"]' % action_id)
        item.wait_for(state="visible")
        item.click()

    def _assert_focus(self, page, expression, message):
        self.assertTrue(_active_matches(page, expression), message)

    def test_document_type_keyboard_review_and_selection(self):
        page = self._start()
        page.locator('#prks-ribbon-new-file').click()
        _wait_baseline(page, 'work-modal')
        trigger = page.locator('#work-doc-type-trigger')
        page.get_by_role('button', name='Document type Article', exact=True).wait_for()
        trigger.press('ArrowDown')
        page.locator('#work-doc-type-listbox [aria-selected=true]:focus').wait_for()
        page.keyboard.press('ArrowDown')
        self.assertEqual(page.locator('#work-doc-type').input_value(), 'article')
        page.keyboard.press('Enter')
        page.get_by_role('button', name='Document type Book', exact=True).wait_for()
        self.assertTrue(trigger.evaluate("button => button === document.activeElement"))
        trigger.press('ArrowUp')
        page.keyboard.press('Home')
        page.keyboard.press('Escape')
        self.assertEqual(page.locator('#work-doc-type').input_value(), 'book')
        self.assertTrue(trigger.evaluate("button => button === document.activeElement"))

    def test_pristine_escape_closes_and_restores_focus(self):
        page = self._start()

        settings = page.locator("button.settings-btn")
        settings.click()
        page.locator("#settings-modal:not(.hidden)").wait_for()
        page.locator("#prks-settings-tab-general").focus()
        page.keyboard.press("Escape")
        page.locator("#settings-modal").wait_for(state="hidden")
        page.locator("#modal-backdrop").wait_for(state="hidden")
        self._assert_focus(
            page,
            "() => !!(document.activeElement && document.activeElement.classList.contains('settings-btn'))",
            "Escape should return focus to Settings",
        )

        settings.click()
        page.locator("#settings-modal:not(.hidden)").wait_for()
        backdrop = page.locator("#modal-backdrop")
        backdrop.click(position={"x": 8, "y": 8})
        page.locator("#settings-modal").wait_for(state="hidden")

        settings.click()
        page.locator("#settings-modal:not(.hidden)").wait_for()
        page.locator("#settings-modal .close-btn").click()
        page.locator("#settings-modal").wait_for(state="hidden")
        self._assert_focus(
            page,
            "() => !!(document.activeElement && document.activeElement.classList.contains('settings-btn'))",
            "Header close should return focus to Settings",
        )

        page.locator("#prks-ribbon-new-file").click()
        page.wait_for_function(
            """() => {
                const modal = document.getElementById('work-modal');
                const ae = document.activeElement;
                return !!(modal && !modal.classList.contains('hidden')
                    && modal.dataset.prksDialogReady === 'true'
                    && ae && ae.id === 'upload-drop-zone');
            }"""
        )
        page.locator("#work-doc-type-trigger").click()
        page.locator("#work-modal .prks-doc-type-menu__panel:not(.hidden)").wait_for()
        page.keyboard.press("Escape")
        page.locator("#work-modal .prks-doc-type-menu__panel:not(.hidden)").wait_for(state="hidden")
        self.assertTrue(_modal_open(page, "work-modal"))
        page.keyboard.press("Escape")
        page.locator("#work-modal").wait_for(state="hidden")
        self._assert_focus(
            page,
            "() => document.activeElement && document.activeElement.id === 'prks-ribbon-new-file'",
            "Escape should return focus to New File",
        )

        self._open_menu_action(page, "new-folder")
        _wait_baseline(page, "folder-modal")
        # The shared creation controls keep their target size on desktop too.
        for selector in ("#folder-modal .close-btn", "#save-folder-btn"):
            size = page.locator(selector).evaluate("el => Math.min(el.offsetWidth, el.offsetHeight)")
            self.assertGreaterEqual(size, 44, selector)
        page.locator("#folder-description").press("Tab")
        page.keyboard.press("Tab")
        # Leave room for the complete focus outline, including below the last control.
        self.assertTrue(page.locator("#save-folder-btn").evaluate("""button => {
            const style = getComputedStyle(button);
            if (!button.matches(':focus-visible') || !parseFloat(style.outlineWidth)) return false;
            const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            const box = button.getBoundingClientRect();
            for (let p = button.parentElement; p; p = p.parentElement) {
                const bounds = p.getBoundingClientRect();
                const clip = getComputedStyle(p);
                if (clip.overflowX !== 'visible' && box.left - ring < bounds.left) return false;
                if (clip.overflowY !== 'visible' && box.bottom + ring > bounds.bottom) return false;
            }
            return true;
        }"""), "The focused Create action must fit inside the dialog")
        page.keyboard.press("Escape")
        page.locator("#folder-modal").wait_for(state="hidden")
        self._assert_focus(
            page,
            "() => document.activeElement && document.activeElement.id === 'prks-ribbon-new-more'",
            "Escape should return focus to the create menu chevron",
        )

        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        create = page.locator('[data-prks-role="person-create-control"]', has_text="New Person")
        create.click()
        _wait_baseline(page, "person-modal")
        self.assertEqual(page.locator("#person-fname").input_value(), "")
        self.assertEqual(page.locator("#person-lname").input_value(), "")
        page.keyboard.press("Escape")
        page.locator("#person-modal").wait_for(state="hidden")
        self._assert_focus(
            page,
            """() => {
                const el = document.activeElement;
                return !!(el && el.getAttribute('data-prks-role') === 'person-create-control');
            }""",
            "Escape should return focus to New Person",
        )

    def test_new_person_keeps_the_tabbed_links_field_clear_of_create(self):
        page = self._start()
        for width, height in ((390, 460), (320, 568), (390, 844)):
            with self.subTest(viewport=(width, height)):
                page.set_viewport_size({"width": width, "height": height})
                page.evaluate("() => { window.openModal('person-modal'); }")
                _wait_baseline(page, "person-modal")
                for _ in range(20):
                    if page.evaluate("document.activeElement.tagName") == "SUMMARY":
                        break
                    page.keyboard.press("Tab")
                page.keyboard.press("Enter")
                for _ in range(10):
                    if page.evaluate("document.activeElement.id") == "person-links-other":
                        break
                    page.keyboard.press("Tab")
                self.assertEqual(page.evaluate("document.activeElement.id"), "person-links-other")
                page.keyboard.type("https://example.org/a")
                hit = page.evaluate("""() => {
                    const field = document.activeElement.getBoundingClientRect();
                    const el = document.elementFromPoint(field.left + field.width / 2, field.top + 12);
                    return el && el.id;
                }""")
                self.assertEqual(hit, "person-links-other")
                page.evaluate("() => { window.closeModals(); }")
                page.locator("#person-modal").wait_for(state="hidden")

    def test_creation_dialogs_reopen_at_first_field_in_landscape(self):
        page = self._start()
        page.set_viewport_size({"width": 670, "height": 312})
        for modal_id, first_field in (
            ("folder-modal", "folder-title"),
            ("group-modal", "group-name"),
            ("playlist-modal", "playlist-title"),
            ("person-modal", "person-fname"),
        ):
            with self.subTest(dialog=modal_id):
                modal = page.locator("#" + modal_id)
                scrollport = modal.locator(".modal-body")
                page.evaluate("id => { window.openModal(id); }", modal_id)
                _wait_baseline(page, modal_id)
                scrollport.evaluate("el => { el.scrollTop = el.scrollHeight; }")
                self.assertGreater(scrollport.evaluate("el => el.scrollTop"), 0)
                page.keyboard.press("Escape")
                modal.wait_for(state="hidden")

                page.evaluate("id => { window.openModal(id); }", modal_id)
                _wait_baseline(page, modal_id)
                self.assertTrue(scrollport.evaluate("""(el, id) => {
                    const input = document.getElementById(id);
                    const field = input.getBoundingClientRect();
                    const top = el.getBoundingClientRect().top + el.clientTop;
                    return el.scrollTop === 0 && input.matches(':focus')
                        && field.top >= top && field.bottom <= top + el.clientHeight;
                }""", first_field), "The first field should be focused and fully visible on reopen")
                page.keyboard.press("Escape")
                modal.wait_for(state="hidden")

    def test_profile_template_opens_on_json_and_keeps_edits_through_the_guide(self):
        server = AppServer(seed_fn=seed_person_profile_draft_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector(".prks-folder-library__tabs")
        page.evaluate("id => { void prksNavigate('#/people/' + id); }", server.ids["person_a"])
        page.locator(".person-profile__summary").first.wait_for()
        page.set_viewport_size({"width": 320, "height": 720})

        def assert_editor_ready():
            field = page.locator("#pd-first-name")
            field.wait_for()
            self.assertFalse(page.evaluate("document.body.classList.contains('prks-right-panel-open')"))
            page.wait_for_function("""() => {
                const el = document.getElementById('pd-first-name');
                if (!el || document.activeElement !== el) return false;
                const box = el.getBoundingClientRect();
                return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el;
            }""")

        details = page.locator("#prks-mobile-details-btn")
        panel = page.locator(".person-sidebar-summary")
        details.click()
        panel.get_by_role("button", name="Edit profile").press("Enter")
        assert_editor_ready()
        page.locator(".person-panel-edit").get_by_role("button", name="Cancel").click()
        details.click()
        self.assertFalse(panel.locator("details").evaluate("el => el.open"))
        summary = panel.locator("summary")
        summary.press("Enter")
        delete = panel.get_by_role("button", name="Delete person")
        self.assertTrue(delete.is_enabled())
        delete.press("Escape")
        self.assertFalse(panel.locator("details").evaluate("el => el.open"))
        self.assertTrue(summary.evaluate("el => el.matches(':focus')"))
        self.assertTrue(page.evaluate("document.body.classList.contains('prks-right-panel-open')"))
        template = panel.get_by_role("button", name="Edit using template")
        self.assertGreaterEqual(template.evaluate("el => el.offsetHeight"), 44)
        template.click()
        _wait_baseline(page, "person-template-modal")
        modal = page.locator("#person-template-modal")
        field = modal.locator("textarea")
        self.assertEqual(page.evaluate("document.activeElement.id"), "person-template-json")
        self.assertTrue(modal.evaluate("""m => {
            const bounds = m.getBoundingClientRect();
            return m.scrollWidth <= m.clientWidth && [...m.querySelectorAll('textarea, button')].every(el => {
                const box = el.getBoundingClientRect();
                return el.offsetHeight >= 44 && box.top >= bounds.top && box.bottom <= bounds.bottom;
            });
        }"""))
        modal.get_by_role("radio", name="Field guide").click()
        page.keyboard.press("Escape")
        modal.wait_for(state="hidden")
        template.click()
        _wait_baseline(page, "person-template-modal")
        self.assertEqual(page.evaluate("document.activeElement.id"), "person-template-json")
        draft = json.loads(field.input_value())
        draft["first_name"] = "Revised"
        field.fill(json.dumps(draft))
        modal.get_by_role("radio", name="Field guide").click()
        guide = modal.get_by_role("region", name="Field guide")
        self.assertTrue(guide.evaluate("el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight"))
        page.keyboard.press("ArrowLeft")
        field.wait_for()
        self.assertEqual(json.loads(field.input_value()), draft)
        modal.get_by_role("button", name="Apply template").press("Enter")
        modal.wait_for(state="hidden")
        assert_editor_ready()
        self.assertEqual(page.locator("#pd-first-name").input_value(), "Revised")

    def test_link_person_keeps_the_keyboard_file_above_the_action_footer(self):
        server = AppServer(seed_fn=seed_person_profile_draft_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector("#sidebar")
        page.set_viewport_size({"width": 820, "height": 390})
        page.evaluate("""() => {
            const rows = Array.from({ length: 8 }, (_, i) => ({ id: 'W' + i, title: 'Harbour survey ' + i }));
            window.prksOfflineWorksBrowseFetch = async () => ({ value: rows });
        }""")
        page.evaluate("id => { window.openModal('role-modal', { personId: id }); }", server.ids["person_a"])
        _wait_baseline(page, "role-modal")
        page.locator("#role-work-search").fill("harbour")
        page.locator("#role-work-results .result-item").nth(4).wait_for()
        clear = page.locator("#role-work-search + button")
        mark = clear.evaluate("""button => {
            button.querySelector('svg').outerHTML = '<i data-lucide="x" class="prks-icon prks-icon--sm"></i>';
            const icon = button.querySelector('i[data-lucide]');
            return { content: getComputedStyle(icon, '::before').content, width: icon.getBoundingClientRect().width };
        }""")
        self.assertEqual(mark["content"], '"×"', "an unrendered Clear icon still shows its mark")
        self.assertGreater(mark["width"], 0)
        bar = page.locator("#role-modal-footer")
        for presses in range(1, 6):
            page.keyboard.press("ArrowDown")
            active = page.locator("#role-work-results .result-item--active")
            self.assertLessEqual(
                active.evaluate("el => el.getBoundingClientRect().bottom"),
                bar.evaluate("el => el.getBoundingClientRect().top") + 0.5,
                presses,
            )

    def test_the_footer_of_a_create_dialog_stays_visible_in_a_short_window(self):
        page = self._start()
        page.set_viewport_size({"width": 700, "height": 340})
        for modal, save in (
            ("folder-modal", "Create Folder"),
            ("group-modal", "Create Group"),
            ("playlist-modal", "Create Playlist"),
            ("saved-view-modal", "Save View"),
        ):
            with self.subTest(modal=modal):
                page.evaluate("id => { window.openModal(id); }", modal)
                _wait_baseline(page, modal)
                dialog = page.locator("#" + modal)
                dialog.evaluate("el => Promise.all(el.getAnimations().map((a) => a.finished))")
                body = dialog.locator(".modal-body")
                for top in (0, 10_000):
                    body.evaluate("(el, top) => { el.scrollTop = top; }", top)
                    box = dialog.get_by_role("button", name=save, exact=True).bounding_box()
                    self.assertLessEqual(box["y"] + box["height"], 340)
                self.assertEqual(dialog.evaluate("el => el.scrollHeight - el.clientHeight"), 0)
                self.assertGreater(body.evaluate("el => el.scrollTop"), 0)
                page.evaluate("() => { window.closeModals(); }")
                dialog.wait_for(state="hidden")

    def test_link_person_from_a_person_shows_the_focused_file_field_in_a_short_window(self):
        server = AppServer(seed_fn=seed_person_profile_draft_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector("#sidebar")
        for width, height in ((640, 256), (740, 240)):
            with self.subTest(viewport=(width, height)):
                page.set_viewport_size({"width": width, "height": height})
                page.evaluate("id => { window.openModal('role-modal', { personId: id }); }", server.ids["person_a"])
                _wait_baseline(page, "role-modal")
                self.assertEqual(page.evaluate("document.activeElement.id"), "role-work-search")
                hit = page.evaluate("""() => {
                    const r = document.activeElement.getBoundingClientRect();
                    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    return el && el.id;
                }""")
                self.assertEqual(hit, "role-work-search")
                page.evaluate("() => { window.closeModals(); }")
                page.locator("#role-modal").wait_for(state="hidden")

    def test_link_person_starts_in_file_and_keeps_credit_with_the_selected_person(self):
        server = AppServer(seed_fn=seed_person_profile_draft_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector("#sidebar")
        page.set_viewport_size({"width": 320, "height": 720})
        page.evaluate("id => { window.openModal('role-modal', { personId: id }); }", server.ids["person_a"])
        _wait_baseline(page, "role-modal")
        self.assertEqual(page.evaluate("document.activeElement.id"), "role-work-search")
        self.assertFalse(page.locator("#role-work-results").is_visible())
        page.locator("#role-work-search").click()
        page.locator("#role-work-results .result-item", has_text=server.ids["work_a_title"]).first.wait_for()
        page.keyboard.press("Escape")
        page.locator("#role-work-results").wait_for(state="hidden")
        self.assertTrue(_modal_open(page, "role-modal"))
        roles = page.locator('#role-modal [role="radio"]')
        self.assertEqual(roles.count(), 8)
        self.assertTrue(roles.evaluate_all("""buttons => buttons.every(b =>
            b.offsetHeight >= 44 && b.scrollWidth <= b.clientWidth + 1
        )"""))
        credit = page.locator("#role-link-credit-input")
        self.assertFalse(credit.is_visible())
        page.locator('#role-link-credit-aliases [data-alias="A. Alpha"]').click()
        self.assertTrue(credit.is_visible())
        self.assertEqual(credit.input_value(), "A. Alpha")
        page.locator("#role-person-search").fill("Bea")
        self.assertFalse(page.locator("#role-link-credit-wrap").is_visible())
        page.locator("#role-person-results .result-item--person-pick").first.click()
        page.locator('label[for="role-link-credit-enable"]').click()
        self.assertTrue(credit.is_visible())
        self.assertEqual(credit.input_value(), "")

    def test_dirty_escape_confirms_and_does_not_fall_through(self):
        page = self._start()

        self._open_menu_action(page, "new-folder")
        _wait_baseline(page, "folder-modal")
        page.locator("#folder-title").fill("Draft folder")
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        self.assertTrue(_modal_open(page, "folder-modal"))
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm").wait_for(state="hidden")
        self.assertTrue(_modal_open(page, "folder-modal"))
        page.locator("#modal-backdrop").click(position={"x": 8, "y": 8})
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        self.assertTrue(_modal_open(page, "folder-modal"))
        page.locator("#prks-modal-unsaved-confirm-cancel").click()
        page.locator("#prks-modal-unsaved-confirm").wait_for(state="hidden")
        self.assertTrue(_modal_open(page, "folder-modal"))
        page.locator("#folder-modal .close-btn").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#folder-modal").wait_for(state="hidden")
        page.locator("#modal-backdrop").wait_for(state="hidden")
        self._assert_focus(
            page,
            "() => document.activeElement && document.activeElement.id === 'prks-ribbon-new-more'",
            "Discard should return focus to the create menu chevron",
        )

        page.locator("#prks-ribbon-new-file").click()
        _wait_baseline(page, "work-modal")
        page.locator("#work-title").fill("Draft file")
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        self.assertTrue(_modal_open(page, "work-modal"))
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm").wait_for(state="hidden")
        self.assertTrue(_modal_open(page, "work-modal"))
        page.locator("#work-modal .close-btn").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")

        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator('[data-prks-role="person-create-control"]', has_text="New Person").click()
        _wait_baseline(page, "person-modal")
        page.locator("#person-lname").fill("Ada")
        page.locator("#person-birth-date").fill("not-a-date")
        page.locator("#save-person-btn").click()
        page.locator("#person-birth-date-error").wait_for()
        self.assertTrue(page.locator("#person-birth-date").evaluate(
            "field => field === document.activeElement && field.getAttribute('aria-invalid') === 'true'"
        ))
        self.assertFalse(page.locator("#prks-modal-confirm").is_visible())
        self.assertTrue(_modal_open(page, "person-modal"))
        self.assertEqual(page.locator("#person-lname").input_value(), "Ada")
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        self.assertTrue(_modal_open(page, "person-modal"))
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm").wait_for(state="hidden")
        self.assertTrue(_modal_open(page, "person-modal"))
        page.locator("#person-modal .close-btn").click()
        page.locator("#prks-modal-unsaved-confirm:not(.hidden)").wait_for()
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#person-modal").wait_for(state="hidden")

        page.locator('[data-prks-role="person-create-control"]', has_text="New Person").click()
        _wait_baseline(page, "person-modal")
        self.assertEqual(page.locator("#person-fname").input_value(), "")
        self.assertEqual(page.locator("#person-lname").input_value(), "")
        self.assertEqual(page.locator("#person-birth-date").input_value(), "")
        self.assertEqual(page.locator("#person-birth-date-error").count(), 0)
        page.keyboard.press("Escape")
        page.locator("#person-modal").wait_for(state="hidden")

    def test_the_create_menu_makes_an_argument_beside_an_open_work(self):
        from playwright.sync_api import expect

        page = self._start()
        _open_work_from_home(page, WORK_A_TITLE)
        tabs = page.locator("#prks-workspace-tabs [role='tab']")
        before = tabs.count()
        work_hash = page.evaluate("() => location.hash")
        self._open_menu_action(page, "new-argument")
        name = page.get_by_role("textbox", name="Name")
        page.locator("#prks-modal-confirm-ok").click()
        expect(page.locator("#prks-modal-confirm")).to_contain_text("Name is required.")
        name.fill("Alienation is structural")
        page.keyboard.press("Escape")
        page.locator("#prks-modal-unsaved-confirm-cancel").click()
        expect(name).to_have_value("Alienation is structural")
        name.press("Enter")
        # The form is open for the content, and what is typed at once is kept.
        expect(page.locator("#prks-arg-text")).to_be_focused()
        page.keyboard.type("A first draft.")
        wait_for_async(page, "() => prksSync.store.listOperations().then(rows => rows.length === 0)")
        expect(page.locator("#prks-arg-text")).to_have_value("A first draft.")
        page.locator("#prks-arg-form button[type=submit]").click()
        expect(page.locator("[data-prks-argument-detail-view]")).to_contain_text("A first draft.")
        self.assertEqual(tabs.count(), before + 1)
        self.assertIn(work_hash.lstrip("#").split("?")[0], page.evaluate(
            "() => prksWorkspaceSnapshot().tabs.map(tab => tab.route).join(' ')"))

    def test_typing_replaces_the_parent_that_a_new_subfolder_starts_with(self):
        page = self._start()
        parent, other = page.evaluate("""async () => {
            const parent = await createFolder('The hard problem', '');
            const other = await createFolder('Epistemology', '');
            await prksSync.settled(15000);
            prksNavigate('#/folders/' + parent);
            return [parent, other];
        }""")
        opener = page.get_by_role("button", name="New subfolder")
        search = page.locator("#folder-parent-search")
        rows = page.locator("#folder-parent-results.is-open .result-item")
        chosen = "() => [document.getElementById('folder-parent-id').value, document.getElementById('folder-parent-search').value]"

        def by_click():
            search.click()

        def by_tab():
            page.locator("#folder-title").focus()
            page.keyboard.press("Tab")

        for reach in (by_click, by_tab):
            with self.subTest(reach=reach.__name__):
                opener.click()
                _wait_baseline(page, "folder-modal")
                self.assertEqual(page.evaluate(chosen), [parent, "The hard problem"])
                reach()
                page.locator("#folder-parent-results [aria-current='true']", has_text="The hard problem").wait_for()
                self.assertGreater(rows.count(), 1)
                page.keyboard.type("Epi")
                self.assertEqual(search.input_value(), "Epi")
                rows.filter(has_text="Epistemology").wait_for()
                self.assertEqual(rows.count(), 1)
                page.locator("#folder-description").click()
                page.wait_for_function("id => document.getElementById('folder-parent-id').value === id", arg=parent)
                self.assertEqual(search.input_value(), "The hard problem")
                search.click()
                page.keyboard.type("Epi")
                page.keyboard.press("Enter")
                self.assertEqual(page.evaluate(chosen), [other, "Epistemology"])
                page.keyboard.type("hard")
                self.assertEqual(search.input_value(), "hard")
                page.keyboard.press("Escape")
                self.assertEqual(page.evaluate(chosen), [other, "Epistemology"])
                page.locator("#folder-modal .prks-parent-clear").click()
                page.locator("#folder-description").click()
                self.assertEqual(page.evaluate(chosen), ["", ""])
                page.locator("#folder-modal-cancel").click()
                page.locator("#prks-modal-unsaved-confirm-discard").click()
                page.locator("#folder-modal").wait_for(state="hidden")

    def test_work_new_folder_opens_while_the_folder_catalogue_loads(self):
        """New in a Work's folder editor works before the folder list arrives.

        The button is on screen as soon as the editor opens; a click while the
        catalogue read is still in flight must still open New Folder.
        """
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector("#sidebar")
        _open_work_from_home(page, server.ids["work_a_title"])
        _open_details_drawer_if_tiled(page)

        held = []

        def hold_catalogue(route):
            if route.request.method == "GET" and urlparse(route.request.url).path == "/api/folders":
                held.append(route)
                return
            route.fallback()

        page.route("**/api/folders*", hold_catalogue)
        edit = page.locator("#prks-work-folder-edit-btn")
        edit.wait_for(state="visible", timeout=10000)
        with page.expect_request(
            lambda r: r.method == "GET" and urlparse(r.url).path == "/api/folders",
            timeout=10000,
        ):
            edit.click()
        new_btn = page.locator("#prks-work-folder-new-btn")
        new_btn.wait_for(state="visible", timeout=10000)
        self.assertTrue(held, "the folder editor never read the catalogue")
        try:
            page.locator("#prks-work-folder-search").fill("Early Work Folder")
            new_btn.click()
            _wait_baseline(page, "folder-modal")
            self.assertEqual(page.locator("#folder-title").input_value(), "Early Work Folder")
            self.assertTrue(page.evaluate("() => !!window.__prksPendingWorkFolderAttach"))
        finally:
            for route in held:
                route.fallback()
            page.unroute("**/api/folders*", hold_catalogue)
        page.keyboard.press("Escape")
        page.locator("#folder-modal").wait_for(state="hidden")

    def test_cancelled_work_new_folder_does_not_claim_a_later_global_folder(self):
        """A Work's "New folder", cancelled, leaves no attach behind.

        The next New Folder from the global Add menu is an independent
        creation: the page stays, and a message leads to the new Folder.
        """
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(collector.assert_clean)
        page.wait_for_selector("#sidebar")
        work_id = server.ids["work_a"]
        folder_of = """async (id) => {
            const res = await prksRequest('/api/works/' + encodeURIComponent(id));
            const work = await res.json();
            return work.folder_id == null ? '' : String(work.folder_id);
        }"""
        folder_before = page.evaluate(folder_of, work_id)

        _open_work_from_home(page, server.ids["work_a_title"])
        _open_details_drawer_if_tiled(page)
        edit = page.locator("#prks-work-folder-edit-btn")
        edit.wait_for(state="visible", timeout=10000)
        edit.click()
        new_btn = page.locator("#prks-work-folder-new-btn")
        new_btn.wait_for(state="visible", timeout=10000)
        page.locator("#prks-work-folder-search").fill("Cancelled Work Folder")
        new_btn.click()
        _wait_baseline(page, "folder-modal")
        self.assertEqual(page.locator("#folder-title").input_value(), "Cancelled Work Folder")
        self.assertTrue(page.evaluate("() => !!window.__prksPendingWorkFolderAttach"))
        page.keyboard.press("Escape")
        page.locator("#folder-modal").wait_for(state="hidden")
        self.assertIsNone(page.evaluate("() => window.__prksPendingWorkFolderAttach || null"))

        self._open_menu_action(page, "new-folder")
        _wait_baseline(page, "folder-modal")
        # The cancelled draft went with its dialog (#373).
        self.assertEqual(page.locator("#folder-title").input_value(), "")
        page.locator("#folder-title").fill("Independent Global Folder")
        page.locator("#save-folder-btn").click()
        page.locator("#folder-modal").wait_for(state="hidden")

        # An independent create leaves the Work open (#827) and says so.
        message = page.locator('[data-prks-role="change-message"]')
        message.get_by_text("Folder Independent Global Folder created").wait_for()
        self.assertEqual(page.evaluate("() => prksFocusedEntity('work')?.id"), work_id)
        # The pointer on it keeps the message.
        message.hover()
        link = message.get_by_role("link", name="Open folder").get_attribute("href")
        wait_for_async(
            page,
            """async (link) => {
                const res = await prksRequest('/api/folders');
                if (!res.ok) return false;
                const rows = await res.json();
                const list = Array.isArray(rows) ? rows : (rows.folders || rows.items || []);
                const hit = list.find((f) => f.title === 'Independent Global Folder');
                return !!hit && link === '#/folders/' + encodeURIComponent(hit.id);
            }""",
            link,
            timeout=20000,
            message="the message did not lead to the new Folder",
        )
        # Give a stray attach every chance to land before checking the Work.
        wait_for_async(
            page,
            """async () => {
                const rows = await prksSync.store.listOperations();
                return !rows.some((op) => op.status !== 'conflict');
            }""",
            timeout=30000,
            message="durable operations never drained",
        )
        self.assertEqual(page.evaluate(folder_of, work_id), folder_before)
        message.get_by_role("link", name="Open folder").click()
        page.get_by_role("heading", name="Independent Global Folder").wait_for()
        self.assertEqual(page.evaluate("() => location.hash"), link)
        message.wait_for(state="detached")

        # Made from the second pane, it opens there.
        page.evaluate("(hash) => prksNavigate(hash, { target: 'tile' })", "#/works/" + work_id)
        page.wait_for_function("(id) => String(prksFocusedEntity('work')?.id) === id", arg=work_id)
        self._open_menu_action(page, "new-folder")
        _wait_baseline(page, "folder-modal")
        page.locator("#folder-title").fill("Folder Of The Second Pane")
        page.locator("#save-folder-btn").click()
        message.get_by_role("link", name="Open folder").click()
        page.locator(".prks-tile:not(.prks-tile--main)").get_by_role("heading", name="Folder Of The Second Pane").wait_for()
        self.assertEqual(page.evaluate("() => location.hash"), link)

    def test_new_person_create_reopens_blank_and_edit_keeps_existing(self):
        page = self._start()
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator('[data-prks-role="person-create-control"]', has_text="New Person").click()
        _wait_baseline(page, "person-modal")
        page.locator("#person-fname").fill("Ada")
        page.locator("#person-lname").fill("Lovelace")
        page.locator("#save-person-btn").click()
        page.locator("#person-modal").wait_for(state="hidden")
        page.wait_for_function(
            """() => {
                const hash = location.hash || '';
                return hash.indexOf('#/people/') === 0
                    && hash.indexOf('#/people/groups') !== 0
                    && hash.indexOf('#/people/role') !== 0;
            }"""
        )
        page.locator("h1.prks-page-title", has_text="Ada Lovelace").wait_for()

        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator('[data-prks-role="person-create-control"]', has_text="New Person").click()
        _wait_baseline(page, "person-modal")
        self.assertEqual(page.locator("#person-fname").input_value(), "")
        self.assertEqual(page.locator("#person-lname").input_value(), "")
        self.assertEqual(page.locator("#person-aliases").input_value(), "")
        page.keyboard.press("Escape")
        page.locator("#person-modal").wait_for(state="hidden")

        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).click()
        page.wait_for_function("() => location.hash.indexOf('#/people/') === 0")
        page.locator("h1.prks-page-title", has_text=PERSON_DISPLAY).wait_for()
        page.locator('[data-prks-role="person-edit-control"]', has_text="Edit profile").click()
        page.locator("#pd-first-name").wait_for()
        self.assertEqual(page.locator("#pd-first-name").input_value(), "E2E")
        self.assertEqual(page.locator("#pd-last-name").input_value(), "Author")
        page.locator("#pd-first-name").fill("E2E Edited")

        self._open_menu_action(page, "new-person")
        _wait_baseline(page, "person-modal")
        self.assertEqual(page.locator("#person-fname").input_value(), "")
        self.assertEqual(page.locator("#person-lname").input_value(), "")
        self.assertEqual(page.locator("#pd-first-name").input_value(), "E2E Edited")
        self.assertEqual(page.locator("#pd-last-name").input_value(), "Author")
        page.keyboard.press("Escape")
        page.locator("#person-modal").wait_for(state="hidden")
        self.assertEqual(page.locator("#pd-first-name").input_value(), "E2E Edited")
        self.assertEqual(page.locator("#pd-last-name").input_value(), "Author")

    def _warns_before_leave(self, page):
        return page.evaluate("""() => {
            const event = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(event);
            return event.defaultPrevented;
        }""")

    def test_a_create_dialog_with_text_asks_before_the_tab_closes(self):
        page = self._start()
        cases = (
            ("work-modal", "#work-title"),
            ("folder-modal", "#folder-title"),
            ("person-modal", "#person-lname"),
            ("group-modal", "#group-name"),
            ("playlist-modal", "#playlist-title"),
        )
        for modal, field in cases:
            with self.subTest(modal=modal):
                page.evaluate("id => openModal(id)", modal)
                _wait_baseline(page, modal)
                self.assertFalse(self._warns_before_leave(page), "an untouched dialog asked")
                page.locator(field).fill("Typed, not saved")
                with page.expect_event("dialog", timeout=10000) as prompt:
                    page.close(run_before_unload=True)
                self.assertEqual(prompt.value.type, "beforeunload")
                prompt.value.dismiss()
                self.assertEqual(page.locator(field).input_value(), "Typed, not saved")
                # The warning covers what is typed after a leave the user cancelled.
                page.locator(field).fill("")
                self.assertFalse(self._warns_before_leave(page), "a cleared dialog asked")
                page.locator(field).fill("Typed again")
                self.assertTrue(self._warns_before_leave(page))
                page.keyboard.press("Escape")
                confirm = page.locator("#prks-modal-unsaved-confirm:not(.hidden)")
                confirm.wait_for()
                self.assertEqual(
                    confirm.locator("h3, button").all_inner_texts(),
                    ["Discard unsaved changes?", "Keep editing", "Discard changes"],
                )
                page.locator("#prks-modal-unsaved-confirm-discard").click()
                page.locator("#" + modal).wait_for(state="hidden")
                self.assertFalse(self._warns_before_leave(page), "a discarded dialog asked")

        self._open_menu_action(page, "new-folder")
        _wait_baseline(page, "folder-modal")
        page.locator("#folder-title").fill("Saved folder")
        page.locator("#folder-title").press("Enter")
        page.locator("#folder-modal").wait_for(state="hidden")
        page.locator("#page-content a", has_text="Saved folder").first.wait_for()
        dialogs = []
        page.on("dialog", lambda dialog: (dialogs.append(dialog.type), dialog.dismiss()))
        page.reload()
        page.wait_for_selector("#sidebar")
        self.assertEqual(dialogs, [])
    # Back closes the topmost layer, and only then changes the page (#2222).
    HASH = "() => location.hash"

    def _back(self, page):
        page.evaluate("() => { history.back(); }")

    def _still_here(self, page, title):
        """No other page was shown and the address is the one of the page."""
        self.assertEqual(page.evaluate("() => window.__pages"), [])
        page.wait_for_function("hash => location.hash === hash", arg=self.here)
        self.assertEqual(page.locator(".prks-tile--main h1", has_text=title).count(), 1)

    def _on_a_person(self, page):
        page.set_viewport_size({"width": 390, "height": 844})
        page.evaluate("() => { prksNavigate('#/people'); }")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).click()
        page.locator(".prks-tile--main h1", has_text=PERSON_DISPLAY).wait_for()
        self.here = page.evaluate(self.HASH)
        self.length = page.evaluate("() => history.length")
        page.evaluate("""() => {
            window.__pages = [];
            const navigate = window.handleRoute;
            window.handleRoute = function (...args) { window.__pages.push(location.hash); return navigate.apply(this, args); };
        }""")

    def test_back_closes_panels_menus_and_dialogs_one_at_a_time(self):
        page = self._start()
        self._on_a_person(page)

        page.locator("#prks-mobile-details-btn").click()
        page.locator("body.prks-right-panel-open").wait_for()
        self._back(page)
        page.locator("body:not(.prks-right-panel-open)").wait_for()
        self._still_here(page, PERSON_DISPLAY)

        page.locator(".prks-quick-nav").get_by_role("button", name="More", exact=True).click()
        page.locator("body.prks-sidebar-open").wait_for()
        self._back(page)
        page.locator("body:not(.prks-sidebar-open)").wait_for()
        self._still_here(page, PERSON_DISPLAY)

        page.locator(".quick-new").click()
        page.locator("#prks-create-menu").wait_for()
        self._back(page)
        page.locator("#prks-create-menu").wait_for(state="detached")
        self._still_here(page, PERSON_DISPLAY)

        page.evaluate("() => { openModal('work-modal'); }")
        _wait_baseline(page, "work-modal")
        page.fill("#work-title", "A typed title")
        self._back(page)
        page.locator("#prks-modal-unsaved-confirm-cancel").wait_for()
        self._still_here(page, PERSON_DISPLAY)
        self._back(page)
        page.locator("#prks-modal-unsaved-confirm").wait_for(state="hidden")
        self.assertEqual(page.input_value("#work-title"), "A typed title")
        self._back(page)
        page.locator("#prks-modal-unsaved-confirm-discard").click()
        page.locator("#work-modal").wait_for(state="hidden")
        self._still_here(page, PERSON_DISPLAY)

        page.locator("#prks-mobile-details-btn").click()
        page.locator("body.prks-right-panel-open").wait_for()
        page.locator("#prks-right-panel-close").click()
        page.locator("body:not(.prks-right-panel-open)").wait_for()
        self.assertEqual(page.evaluate("() => history.length"), self.length)
        self._back(page)
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()
        self.assertEqual(page.evaluate(self.HASH), "#/people")

    def test_back_closes_a_dialog_on_the_first_page_of_the_browser_tab(self):
        page = self._start()
        page.set_viewport_size({"width": 390, "height": 844})
        self.assertEqual(page.evaluate("() => history.state.prksEntry"), 0)
        here = page.evaluate(self.HASH)
        for _ in range(2):
            page.evaluate("() => { openModal('work-modal'); }")
            _wait_baseline(page, "work-modal")
            page.wait_for_function("() => history.state.prksEntry === 1")
            self._back(page)
            page.locator("#work-modal").wait_for(state="hidden")
            page.wait_for_function("() => history.state.prksEntry === 1")
            self.assertEqual(page.evaluate(self.HASH), here)
        page.evaluate("() => { prksNavigate('#/people'); }")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()
        self._back(page)
        page.wait_for_function("hash => location.hash === hash", arg=here)

    def test_a_dialog_on_the_first_page_keeps_the_pages_that_forward_leads_to(self):
        opener = self._start()
        # A new browser tab has no page before PRKS, so Back can stop at its very first entry.
        with opener.expect_popup() as popup:
            opener.evaluate("() => { window.open(location.href); }")
        page = popup.value
        page.wait_for_function("() => history.state?.prksEntry === 0 && typeof openModal === 'function'")
        here = page.evaluate(self.HASH)
        page.evaluate("() => { prksNavigate('#/people'); }")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()
        for place in (1, 0):
            page.evaluate("place => { history.go(place - history.state.prksEntry); }", place)
            page.wait_for_function("place => history.state.prksEntry === place", arg=place)
            page.wait_for_function("hash => location.hash === hash", arg=here)
            page.evaluate("() => { openModal('work-modal'); }")
            _wait_baseline(page, "work-modal")
            page.wait_for_function("() => history.state.prksEntry === 1")
            self._back(page)
            page.locator("#work-modal").wait_for(state="hidden")
            page.wait_for_function("() => history.state.prksEntry === 1")
            self.assertEqual(page.evaluate(self.HASH), here)
        page.evaluate("() => { history.forward(); }")
        page.wait_for_function("() => location.hash === '#/people'")
        page.locator(".prks-people-list__title", has_text=PERSON_DISPLAY).wait_for()

    def test_back_closes_the_menus_and_the_outline_of_the_pdf_viewer(self):
        page = self._start()
        page.set_viewport_size({"width": 390, "height": 844})
        page.evaluate("id => { prksNavigate('#/works/' + id); }", self.ids["work_a"])
        toolbar = page.locator(".prks-pdf-toolbar")
        here = page.evaluate(self.HASH)
        for button, layer in (("More tools", ".prks-pdf-toolbar__menu"), ("Outline", ".prks-pdf-outline")):
            toolbar.get_by_role("button", name=button).click()
            page.locator(layer).wait_for()
            self._back(page)
            page.locator(layer).wait_for(state="hidden")
            page.wait_for_function("hash => location.hash === hash", arg=here)

    def test_back_closes_the_list_of_a_field_before_the_details_around_it(self):
        page = self._start()
        page.set_viewport_size({"width": 390, "height": 844})
        page.evaluate("id => { prksNavigate('#/works/' + id); }", self.ids["work_a"])
        page.locator(".prks-pdf-toolbar").wait_for()
        here = page.evaluate(self.HASH)
        page.locator("#prks-mobile-details-btn").click()
        page.locator("body.prks-right-panel-open").wait_for()
        page.locator("#prks-work-folder-edit-btn").click()
        page.locator("#prks-work-folder-search").click()
        page.locator("#prks-work-folder-results.is-open").wait_for()
        self._back(page)
        page.locator("#prks-work-folder-results").wait_for(state="hidden")
        self.assertTrue(page.evaluate("() => document.body.classList.contains('prks-right-panel-open')"))
        self._back(page)
        page.locator("body:not(.prks-right-panel-open)").wait_for()
        page.wait_for_function("hash => location.hash === hash", arg=here)

    def test_back_collapses_the_notes_of_a_pdf_on_a_phone(self):
        page = self._start()
        page.set_viewport_size({"width": 390, "height": 844})
        page.evaluate("id => { prksNavigate('#/works/' + id); }", self.ids["work_a"])
        page.locator(".work-workspace--notes-collapsed").wait_for()
        page.locator("[data-prks-role='work-notes-collapse-btn'][aria-expanded='false']").click()
        page.locator(".work-workspace--notes-drawer:not(.work-workspace--notes-collapsed)").wait_for()
        here = page.evaluate(self.HASH)
        self._back(page)
        page.locator(".work-workspace--notes-collapsed").wait_for()
        page.wait_for_function("hash => location.hash === hash", arg=here)
