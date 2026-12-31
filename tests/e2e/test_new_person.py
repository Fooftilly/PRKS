"""New Person beside an open file, and the portrait a user gives a Person."""
import io
import os
import unittest

import psycopg
from PIL import Image

from tests.e2e.fixtures import PERSON_DISPLAY, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.narrowing import require


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close(); _PW.stop()


def _picture(color):
    held = io.BytesIO()
    Image.new('RGB', (600, 800), color).save(held, 'PNG')
    return {'name': 'face.png', 'mimeType': 'image/png', 'buffer': held.getvalue()}


LINKED = "async id => (await (await fetch('/api/persons/' + id)).json())"
STORE_ELSEWHERE = """async id => {
    const canvas = Object.assign(document.createElement('canvas'), {width: 20, height: 20});
    canvas.getContext('2d').fillRect(0, 0, 20, 20);
    const body = await new Promise(done => canvas.toBlob(done, 'image/png'));
    return (await (await prksRequest('/api/persons/' + id + '/portrait?base_revision=0',
        {method: 'PUT', body})).json()).portrait;
}"""
FAIL_ONE_SAVE = """() => {
    const save = window.savePersonProfileDraft;
    window.savePersonProfileDraft = async () => {
        window.savePersonProfileDraft = save;
        return {ok: false, message: 'Not saved this time'};
    };
}"""


class NewPersonTests(unittest.TestCase):

    def start(self, route='#/people'):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later); server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        page.evaluate('hash => prksNavigate(hash)', route.format(**server.ids))
        return server, page, context

    def open_work(self):
        server, page, context = self.start('#/works/{work_a}')
        page.wait_for_function("id => String(prksFocusedEntity('work')?.id) === id", arg=server.ids['work_a'])
        page.evaluate("() => { void openModal('person-modal'); }")
        page.locator('#person-modal[data-prks-dialog-ready]').wait_for()
        return server, page, context

    def person_id(self, page, name):
        wait_for_async(page, """async name => (await (await fetch('/api/persons')).json())
            .some(p => (p.first_name + ' ' + p.last_name).trim() === name)""", name)
        return page.evaluate("""async name => (await (await fetch('/api/persons')).json())
            .find(p => (p.first_name + ' ' + p.last_name).trim() === name).id""", name)

    def test_enter_creates_a_linked_person_with_a_portrait_and_the_file_stays_open(self):
        server, page, _context = self.open_work()
        before = page.evaluate('() => location.hash')
        page.set_input_files('#person-portrait', _picture('#336699'))
        page.locator('#person-modal .portrait-box__picture').wait_for()
        page.locator('#person-link-role label', has_text='Translator').click()
        page.locator('#person-name').fill('Cy de Invented')
        page.locator('#person-name').press('Enter')
        page.locator('#person-modal').wait_for(state='hidden')
        page.locator('[data-prks-role="change-message"]', has_text='1 person linked to the file').wait_for()
        page.locator('#panel-content', has_text='Cy de Invented').wait_for()
        self.assertEqual(page.evaluate('() => location.hash'), before)
        person = self.person_id(page, 'Cy de Invented')
        wait_for_async(page, "async id => !!(await (await fetch('/api/persons/' + id)).json()).portrait", person)
        # The link is an operation of its own, and can reach the server last.
        wait_for_async(page, "async id => (await (await fetch('/api/persons/' + id)).json()).works.length > 0", person)
        row = page.evaluate(LINKED, person)
        self.assertEqual((row['first_name'], row['last_name']), ('Cy', 'de Invented'))
        self.assertEqual([work['id'] for work in row['works']], [server.ids['work_a']])
        self.assertEqual(page.evaluate("""async id => (await fetch('/api/persons/' + id + '/profile-image'))
            .headers.get('content-type')""", person), 'image/webp')

    def test_control_enter_opens_the_person_in_front_of_the_file(self):
        _server, page, _context = self.open_work()
        tabs = page.locator('[role="tab"]').count()
        page.locator('#person-name').fill('Cy Invented')
        page.locator('#person-name').press('Control+Enter')
        page.locator('h1.prks-page-title', has_text='Cy Invented').wait_for()
        self.assertEqual(page.locator('[role="tab"]').count(), tabs + 1)

    def test_a_similar_name_links_the_person_who_exists(self):
        server, page, _context = self.open_work()
        count = "async () => (await (await fetch('/api/persons')).json()).length"
        before = page.evaluate(count)
        page.locator('#person-link-role label', has_text='Mentioned').click()
        page.locator('#person-name').fill(PERSON_DISPLAY[:-1])
        row = page.locator('.person-matches__row', has_text=PERSON_DISPLAY)
        row.locator('.person-matches__details', has_text='file').wait_for()
        row.get_by_role('button').press('Enter')
        page.locator('[data-prks-role="change-message"]', has_text='1 person linked to the file').wait_for()
        page.locator('#person-modal').wait_for(state='hidden')
        wait_for_async(page, """async ([id, work]) => (await (await fetch('/api/persons/' + id)).json()).works
            .some(w => w.id === work && w.role_type === 'Mentioned')""",
            [server.ids['person'], server.ids['work_a']])
        self.assertEqual(page.evaluate(count), before)

    def test_the_essentials_fit_one_screen(self):
        _server, page, _context = self.open_work()
        page.set_viewport_size({'width': 1280, 'height': 800})
        page.locator('#person-name').fill(PERSON_DISPLAY[:-1])
        page.locator('.person-matches__row').wait_for()
        self.assertTrue(page.locator('#person-modal .modal-body').evaluate(
            'body => body.scrollHeight <= body.clientHeight && body.scrollWidth <= body.clientWidth'))
        self.assertFalse(page.locator('#person-aliases').is_visible())
        # The rest of the form is not a keyboard stop while it is closed.
        page.locator('.person-more summary').focus()
        page.keyboard.press('Tab')
        self.assertEqual(page.evaluate('() => document.activeElement.closest(".modal-footer") !== null'), True)

    def test_a_portrait_is_added_replaced_and_removed_on_the_profile(self):
        server, page, _context = self.start('#/people/{person}')
        portrait = "async id => (await (await fetch('/api/persons/' + id)).json()).portrait"
        person = server.ids['person']
        page.locator('.person-portrait-add').click()
        page.wait_for_function("() => document.activeElement?.id === 'pd-portrait'")
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.get_by_role('button', name='Save profile').click()
        shown = page.locator('.person-profile__hero img')
        shown.wait_for()
        page.wait_for_function("() => document.querySelector('.person-profile__hero img').naturalWidth === 384")
        first = page.evaluate(portrait, person)
        self.assertTrue(first)

        page.reload()
        shown.wait_for()
        page.locator('[data-prks-role="person-edit-control"]').first.click()
        page.set_input_files('#pd-portrait', _picture('#993333'))
        page.get_by_role('button', name='Save profile').click()
        wait_for_async(page, "async ([id, was]) => { const now = (await (await fetch('/api/persons/' + id)).json())"
                       ".portrait; return !!now && now !== was }", [person, first])
        page.wait_for_function(
            "was => !document.querySelector('.person-profile__hero img')?.src.includes(was)"
            " && document.querySelector('.person-profile__hero img')?.naturalWidth === 384", arg=first)

        page.locator('[data-prks-role="person-edit-control"]').first.click()
        page.get_by_role('button', name='Remove portrait').click()
        page.get_by_role('button', name='Save profile').click()
        page.locator('.person-portrait-add').wait_for()
        self.assertIsNone(page.evaluate(portrait, person))

    def test_a_portrait_not_saved_asks_before_the_page_is_left(self):
        server, page, _context = self.start('#/people/{person}')
        page.locator('.person-portrait-add').click()
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.locator('#sidebar a.nav-link[href="#/people"]').click()
        page.locator('#prks-modal-confirm:not(.hidden), #prks-modal-unsaved-confirm:not(.hidden)').first.wait_for()
        self.assertIsNone(page.evaluate(
            "async id => (await (await fetch('/api/persons/' + id)).json()).portrait", server.ids['person']))

    def test_a_file_that_is_no_picture_is_refused_by_the_server_and_the_form_stays(self):
        _server, page, _context = self.start('#/people/{person}')
        page.locator('.person-portrait-add').click()
        page.set_input_files('#pd-portrait', {'name': 'a.png', 'mimeType': 'image/png', 'buffer': b'not a picture'})
        page.locator('[data-prks-role="portrait-error"]', has_text='cannot be read').wait_for()
        self.assertEqual(page.locator('.portrait-box__picture').count(), 0)

    def test_a_picture_the_browser_cannot_show_leaves_the_image_url_as_it_was(self):
        server, page, _context = self.start('#/people/{person}')
        broken = {'name': 'a.png', 'mimeType': 'image/png', 'buffer': b'not a picture'}
        link = 'https://portraits.invalid/face.png'
        page.locator('.person-portrait-add').click()
        page.get_by_role('button', name='Use image URL…').click()
        page.fill('#pd-image-url', link)
        page.set_input_files('#pd-portrait', broken)
        page.locator('[data-prks-role="portrait-error"]', has_text='cannot be read').wait_for()
        self.assertEqual(page.input_value('#pd-image-url'), link)
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.locator('.portrait-box__picture').wait_for()
        self.assertEqual(page.input_value('#pd-image-url'), '')

    def test_a_portrait_changed_elsewhere_after_edit_opened_is_not_replaced(self):
        server, page, _context = self.start('#/people/{person}')
        person = server.ids['person']
        page.locator('.person-portrait-add').click()
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.locator('.portrait-box__picture').wait_for()
        elsewhere = page.evaluate(STORE_ELSEWHERE, person)
        self.assertTrue(elsewhere)
        page.get_by_role('button', name='Save profile').click()
        page.locator('[data-prks-role="portrait-error"]', has_text='changed in another tab').wait_for()
        self.assertEqual(page.evaluate(LINKED, person)['portrait'], elsewhere)

    def test_a_portrait_changed_elsewhere_before_edit_opened_is_not_replaced(self):
        server, page, _context = self.start('#/people/{person}')
        person = server.ids['person']
        page.locator('.person-portrait-add').wait_for()
        elsewhere = page.evaluate(STORE_ELSEWHERE, person)
        page.locator('.person-portrait-add').click()
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.get_by_role('button', name='Save profile').click()
        page.locator('[data-prks-role="portrait-error"]', has_text='changed in another tab').wait_for()
        self.assertEqual(page.evaluate(LINKED, person)['portrait'], elsewhere)
        page.locator('[data-prks-person-cancel]').click()
        page.locator(f'.person-profile__hero img[src*="{elsewhere}"]').wait_for()

    def test_a_portrait_that_replaced_a_link_can_be_removed_in_the_same_session(self):
        server, page, _context = self.start('#/people/{person}')
        person = server.ids['person']
        page.locator('.person-portrait-add').click()
        page.get_by_role('button', name='Use image URL').click()
        page.fill('#pd-image-url', 'https://portraits.invalid/face.png')
        page.get_by_role('button', name='Save profile').click()
        wait_for_async(page, "async id => !!(await (await fetch('/api/persons/' + id)).json()).image_url", person)
        page.get_by_role('button', name='Edit profile').first.click()
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.fill('#pd-about', 'New text')
        page.evaluate(FAIL_ONE_SAVE)
        page.get_by_role('button', name='Save profile').click()
        page.get_by_text('Not saved this time').wait_for()
        self.assertTrue(page.evaluate(LINKED, person)['portrait'])
        page.get_by_role('button', name='Remove portrait').click()
        page.get_by_role('button', name='Save profile').click()
        page.locator('.person-portrait-add').wait_for()
        self.assertIsNone(page.evaluate(LINKED, person)['portrait'])

    def test_an_edit_session_can_store_a_second_portrait(self):
        server, page, _context = self.start('#/people/{person}')
        person = server.ids['person']
        page.locator('.person-portrait-add').click()
        page.set_input_files('#pd-portrait', _picture('#336699'))
        page.fill('#pd-about', 'New text')
        page.evaluate(FAIL_ONE_SAVE)
        page.get_by_role('button', name='Save profile').click()
        page.get_by_text('Not saved this time').wait_for()
        first = page.evaluate(LINKED, person)['portrait']
        self.assertTrue(first)
        page.set_input_files('#pd-portrait', _picture('#993333'))
        page.get_by_role('button', name='Save profile').click()
        page.locator('.person-profile__hero img').wait_for()
        now = page.evaluate(LINKED, person)
        self.assertNotEqual(now['portrait'], first)
        self.assertTrue(now['portrait'])

    def test_an_editor_opened_again_during_an_upload_keeps_its_own_base(self):
        server, page, _context = self.start('#/people/{person}')
        person = server.ids['person']
        held = []
        page.route('**/portrait?*', lambda route: held.append(route))
        page.locator('.person-portrait-add').click()
        page.set_input_files('#pd-portrait', _picture('#336699'))
        with page.expect_request('**/portrait?*'):
            page.get_by_role('button', name='Save profile').click()
        page.locator('[data-prks-person-cancel]').click()
        page.locator('.person-portrait-add').click()
        page.locator('#pd-portrait').wait_for(state='attached')
        page.evaluate("""async id => { await prksPersonPortraitBase(prksGetFocusedTabContext(), id); }""", person)
        page.unroute('**/portrait?*')
        with page.expect_response('**/portrait?*'):
            held[0].continue_()
        wait_for_async(page, "async id => !!(await (await fetch('/api/persons/' + id)).json()).portrait", person)
        first = page.evaluate(LINKED, person)['portrait']
        page.set_input_files('#pd-portrait', _picture('#993333'))
        page.get_by_role('button', name='Save profile').click()
        page.locator('[data-prks-role="portrait-error"]', has_text='changed in another tab').wait_for()
        self.assertEqual(page.evaluate(LINKED, person)['portrait'], first)

    def test_offline_the_person_is_made_and_the_portrait_says_why_not(self):
        server, page, context = self.open_work()
        # The links of the file have been read while there is a connection.
        wait_for_async(page, "async ([work, person]) => !!await prksWorkPersonRoleBase(work, person, 'Author')",
                       [server.ids['work_a'], server.ids['person']])
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.locator('.portrait-box', has_text='needs a connection').wait_for()
        self.assertTrue(page.locator('#person-portrait').is_disabled())
        page.locator('#person-name').fill('Cy Offline')
        page.locator('#person-name').press('Enter')
        page.locator('#person-modal').wait_for(state='hidden')
        page.locator('#panel-content', has_text='Cy Offline').wait_for()

    def test_a_reader_is_not_offered_a_portrait(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later); server.start()
        with psycopg.connect(require(server.library).fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page, context, _collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(context.close)
        page.evaluate('id => prksNavigate("#/people/" + id)', server.ids['person'])
        page.locator('h1.prks-page-title', has_text=PERSON_DISPLAY).wait_for()
        page.locator('.person-profile__hero').wait_for()
        self.assertFalse(page.locator('.person-portrait-add').is_visible())
