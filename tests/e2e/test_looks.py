"""The own color and symbol of folders and Research Projects."""
import os
import unittest

import psycopg

from backend.storage.config import StorageConfig
from tests.acting_context import current_context
from tests.e2e import test_offline as o
from tests.e2e.fixtures import open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.library_store import library_for
from tests.narrowing import require
from tests.request_keys import test_key

FOLDER_BUTTON = '[data-prks-role="folder-look"]'
PROJECT_BUTTON = '[data-prks-role="project-look"]'
WINDOW = '#look-modal[data-prks-dialog-ready]'
TAB_ICON = '.prks-workspace-tab__activate[aria-selected="true"] .prks-workspace-tab__icon'

_CONTRAST = """([within, names]) => {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    const light = (color) => {
        canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1)
        const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) => v / 255)
            .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const probe = document.querySelector(within).appendChild(document.createElement('span'))
    const surfaces = names.map((name) => {
        probe.style.background = `var(${name})`
        return light(getComputedStyle(probe).backgroundColor)
    })
    probe.style.background = ''
    const low = []
    for (const color of ['violet', 'green', 'orange', 'slate', 'crimson', 'blue', 'olive', 'purple']) {
        probe.dataset.prksColor = color
        const own = light(getComputedStyle(probe).color)
        for (const surface of surfaces) {
            const ratio = (Math.max(own, surface) + 0.05) / (Math.min(own, surface) + 0.05)
            if (ratio < 3) low.push([color, ratio])
        }
    }
    probe.remove()
    return low
}"""


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get('PRKS_E2E') == '1' else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


def seed(root):
    from backend.domain.organization import folder_commands
    from backend.domain.projects import commands as project_commands
    ids = seed_library(root)
    db, ctx = open_library(StorageConfig.for_testing(root)), current_context()
    ids['folder'] = folder_commands.create(db.database, ctx, 'Dissertation')
    ids['chapter'] = folder_commands.create(db.database, ctx, 'Chapter 1', '', ids['folder'])
    ids['sources'] = folder_commands.create(db.database, ctx, 'Sources', '', ids['chapter'])
    ids['other'] = folder_commands.create(db.database, ctx, 'Teaching')
    ids['project'] = project_commands.create(db.database, ctx, {'title': 'Ports'}, test_key('looks'))['id']
    return ids


class LookTests(unittest.TestCase):
    def start(self):
        server = AppServer(seed_fn=seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers='allow')
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        o._wait_sw_active(page)
        page.evaluate("() => prksNavigate('#/folders')")
        o._wait_list_cached(page, 'folders:index')
        return server, page, context

    def open_folder(self, page, folder_id):
        page.evaluate("id => prksNavigate('#/folders/' + id)", folder_id)
        page.locator(FOLDER_BUTTON).wait_for()

    def choose(self, page, button, *names, subfolders=False):
        page.locator(button).click()
        page.locator(WINDOW).wait_for()
        for name in names:
            page.get_by_role('radio', name=name, exact=True).check()
        if subfolders:
            page.locator('#look-modal').get_by_role('checkbox').check()
        page.locator('[data-prks-role="look-save"]').click()
        page.locator('#look-modal').wait_for(state='hidden')

    def pending(self, page, count):
        wait_for_async(page, "n => prksSync.store.listOperations().then(rows => rows.length === n)", arg=count, timeout=60000)

    def looks(self, server):
        rows = library_for(server).query('SELECT title, color, symbol FROM prks.folders')
        return {row['title']: (row['color'], row['symbol']) for row in rows}

    def test_a_folder_gets_its_look_offline_and_keeps_it(self):
        server, page, context = self.start()
        folder = server.ids['folder']
        self.open_folder(page, folder)
        o._wait_entity_cached(page, 'folder', folder)
        page.evaluate("id => { void Promise.resolve(prksReadFolderState(id)).catch(() => {}) }", folder)
        o._wait_entity_cached(page, 'folder-state', folder)
        context.set_offline(True)
        page.evaluate('() => prksOfflineNoteRequestFailure()')
        page.wait_for_function("() => prksOfflineRuntimeState() !== 'online'")

        self.choose(page, FOLDER_BUTTON, 'Green', 'Light bulb')
        title = page.locator('.prks-folder-detail .prks-page-title')
        title.locator('[data-prks-color="green"] .lucide-lightbulb').wait_for()
        page.locator(TAB_ICON + '[data-prks-color="green"] .lucide-lightbulb').wait_for()
        self.assertEqual(title.locator('[data-prks-color]').get_attribute('aria-hidden'), 'true')
        title_color = title.locator('.lucide-lightbulb').evaluate("el => getComputedStyle(el).color")

        page.reload()
        page.evaluate("() => prksNavigate('#/folders')")
        row = page.locator('.prks-folder-tree__row', has_text='Dissertation')
        row.locator('.lucide-lightbulb').wait_for()
        self.assertEqual(row.get_attribute('data-prks-color'), 'green')

        context.set_offline(False)
        page.evaluate("() => window.dispatchEvent(new Event('online'))")
        self.pending(page, 0)
        self.assertEqual(self.looks(server)['Dissertation'], ('green', 'lightbulb'))
        self.assertEqual(self.looks(server)['Chapter 1'], ('', ''))

        page.keyboard.press('Control+k')
        page.locator('#prks-command-palette-input').fill('Dissert')
        page.locator('.prks-command-palette__option', has_text='Dissertation') \
            .locator('[data-prks-color="green"] .lucide-lightbulb').first.wait_for()
        page.keyboard.press('Escape')

        page.evaluate("() => openModal('folder-modal')")
        page.locator('#folder-parent-search').click()
        icon = page.locator('#folder-parent-results .result-item', has_text='Dissertation').locator('.lucide-lightbulb').first
        icon.wait_for()
        self.assertEqual(icon.evaluate("el => getComputedStyle(el).color"), title_color)

    def test_subfolders_take_the_look_only_when_asked_and_it_can_go(self):
        server, page, _context = self.start()
        self.open_folder(page, server.ids['folder'])
        self.choose(page, FOLDER_BUTTON, 'Orange', 'Microphone', subfolders=True)
        self.pending(page, 0)
        own = ('orange', 'mic')
        self.assertEqual(self.looks(server), {
            'Dissertation': own, 'Chapter 1': own, 'Sources': own, 'Teaching': ('', '')})

        page.locator(FOLDER_BUTTON).click()
        page.locator(WINDOW).wait_for()
        for none in page.get_by_role('radio', name='None', exact=True).all():
            none.check()
        page.locator('[data-prks-role="look-save"]').click()
        page.locator('#look-modal').wait_for(state='hidden')
        page.locator('.prks-folder-detail .prks-page-title .lucide-folder').wait_for()
        page.locator(TAB_ICON + ':not([data-prks-color]) .lucide-folder').wait_for()
        self.pending(page, 0)
        self.assertEqual(self.looks(server)['Dissertation'], ('', ''))
        self.assertEqual(self.looks(server)['Sources'], own)

    def test_a_project_shows_its_look_on_the_page_and_the_tab(self):
        server, page, _context = self.start()
        page.evaluate("id => prksNavigate('#/projects/' + id)", server.ids['project'])
        page.locator('.prks-pin-button').click()
        place = page.locator('#sidebar .pinned-places__row')
        place.locator('.lucide-telescope').wait_for()
        self.choose(page, PROJECT_BUTTON, 'Crimson', 'Globe')
        page.locator('h1.prks-page-title [data-prks-color="crimson"] .lucide-globe').wait_for()
        page.locator(TAB_ICON + '[data-prks-color="crimson"] .lucide-globe').wait_for()
        self.pending(page, 0)
        rows = library_for(server).query('SELECT color, symbol FROM prks.research_projects')
        self.assertEqual([(row['color'], row['symbol']) for row in rows], [('crimson', 'globe')])
        icon = place.locator('[data-prks-color="crimson"] .lucide-globe')
        icon.wait_for()
        color = "el => getComputedStyle(el).color"
        self.assertNotEqual(icon.evaluate(color), place.locator('.nav-link').evaluate(color))
        page.set_viewport_size({'width': 820, 'height': 1180})
        page.reload()
        page.locator('.rail-pin [data-prks-color="crimson"] .lucide-globe').wait_for()

    def test_the_keyboard_chooses_and_escape_keeps_the_saved_look(self):
        server, page, _context = self.start()
        self.open_folder(page, server.ids['folder'])
        page.locator(FOLDER_BUTTON).press('Enter')
        page.locator(WINDOW).wait_for()
        page.keyboard.press('ArrowRight')
        page.locator('#look-modal input[type="search"]').fill('micros')
        page.keyboard.press('Enter')
        page.keyboard.press('Control+Enter')
        page.locator('#look-modal').wait_for(state='hidden')
        self.pending(page, 0)
        self.assertEqual(self.looks(server)['Dissertation'], ('violet', 'microscope'))
        page.locator(FOLDER_BUTTON).press('Enter')
        page.locator(WINDOW).wait_for()
        page.keyboard.press('Escape')
        page.locator('#look-modal').wait_for(state='hidden')

    def test_the_colors_stand_out_from_every_surface(self):
        _server, page, _context = self.start()
        for theme in ('light', 'dark'):
            page.evaluate("theme => document.documentElement.setAttribute('data-theme', theme)", theme)
            for within, surfaces in (('body', ['--surface', '--surface-muted', '--surface-selected', '--bg-color']),
                                     ('#sidebar', ['--nav-bg', '--surface-muted', '--surface-selected'])):
                self.assertEqual(page.evaluate(_CONTRAST, [within, surfaces]), [], (theme, within))

    def test_a_reader_sees_looks_without_the_control(self):
        server, page, _context = self.start()
        self.open_folder(page, server.ids['folder'])
        self.choose(page, FOLDER_BUTTON, 'Blue')
        self.pending(page, 0)
        with psycopg.connect(require(server.library).fixture_conninfo) as conn:
            conn.execute("UPDATE prks.library_memberships SET role = 'reader'")
        page.reload()
        page.locator('.prks-folder-detail .prks-page-title [data-prks-color="blue"]').wait_for()
        page.locator(FOLDER_BUTTON).wait_for(state='hidden')


if __name__ == '__main__':
    unittest.main()
