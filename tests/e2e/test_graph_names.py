"""The names on the map of the Research Graph: their size, their places, and the first view."""
from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import StorageConfig, current_context, open_library, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium

LINKED = 13
LOOSE = 22


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


def setUpModule():
    global _PW, _BROWSER
    _PW, _BROWSER = require_chromium()


def tearDownModule():
    _BROWSER.close()
    _PW.stop()


def _seed(storage_root: str) -> dict:
    from backend.domain.research import concept_commands

    ids = seed_library(storage_root)
    db = open_library(StorageConfig.for_testing(storage_root)).database
    ctx = current_context()
    made = []
    for i in range(LINKED + LOOSE):
        concept = concept_commands.create(db, ctx, f"Synthetic concept with a longer name {i}", "")
        if 0 < i < LINKED:
            concept_commands.replace_parents(db, ctx, concept["id"], [made[(i - 1) // 3]])
        made.append(concept["id"])
    ids["concepts"] = made
    return ids


_SETTLED = """() => {
    const cy = window.prksGetResearchGraphDebug?.()?.cy;
    return !!cy && cy.nodes('.graph-node').length > 0 && cy.width() > 0 && !cy.animated();
}"""
_FRAMES = "() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))"
_MAP = """() => {
    const cy = prksGetResearchGraphDebug().cy;
    const only = { includeNodes: false, includeEdges: false, includeOverlays: false, includeUnderlays: false };
    const plain = box => ({ x1: box.x1, x2: box.x2, y1: box.y1, y2: box.y2 });
    const nodes = cy.nodes('.graph-node');
    const loose = new Set(cy.getElementById('graph-loose').data('ids'));
    return {
        zoom: cy.zoom(), width: cy.width(), height: cy.height(),
        nodes: nodes.map(node => ({
            id: node.id(), loose: loose.has(node.id()), size: node.numericStyle('font-size') * cy.zoom(),
            named: Number(node.style('text-opacity')) > 0, label: node.style('label'), color: node.style('color'),
            at: node.renderedPosition(), r: node.renderedWidth() / 2, name: plain(node.renderedBoundingBox(only)),
        })),
    };
}"""


def _overlap(a: dict, b: dict) -> bool:
    return a["x1"] < b["x2"] and a["x2"] > b["x1"] and a["y1"] < b["y2"] and a["y2"] > b["y1"]


class GraphNameTests(unittest.TestCase):
    def _start(self, width=1440, height=900):
        server = AppServer(seed_fn=_seed)
        self.addCleanup(server.stop_later)
        server.start()
        page, context, collector = open_app_page(_BROWSER, server.origin, service_workers="allow")
        self.addCleanup(context.close)
        self.addCleanup(lambda: self.assertEqual(collector.pageerrors, []))
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("() => { void prksNavigate('#/graph'); }")
        page.locator("[data-prks-research-graph]").wait_for()
        return server, page

    def _map(self, page) -> dict:
        page.wait_for_function(_SETTLED)
        page.evaluate(_FRAMES)
        return page.evaluate(_MAP)

    def _check_names(self, shown: dict) -> list[dict]:
        named = [node for node in shown["nodes"] if node["named"]]
        for i, node in enumerate(named):
            self.assertGreaterEqual(round(node["size"], 3), 11)
            for other in named[i + 1:]:
                self.assertFalse(_overlap(node["name"], other["name"]), (node["label"], other["label"]))
            for other in shown["nodes"]:
                at, r = other["at"], other["r"]
                record = {"x1": at["x"] - r, "x2": at["x"] + r, "y1": at["y"] - r, "y2": at["y"] + r}
                self.assertFalse(other is not node and _overlap(node["name"], record), (node["label"], other["label"]))
        return named

    def test_names_can_be_read_at_the_first_view_and_at_every_zoom(self):
        _server, page = self._start()
        for layout in ("network", "hierarchy"):
            with self.subTest(layout=layout):
                if layout == "hierarchy":
                    page.locator('[data-prks-role="graph-layout"]').click()
                first = self._map(page)
                named = self._check_names(first)
                self.assertGreaterEqual(sum(not node["loose"] for node in named), LINKED // 2)
                for zoom in (0.2, 1, 2):
                    page.evaluate("zoom => { prksGetResearchGraphDebug().cy.zoom(zoom); }", zoom)
                    self.assertTrue(self._check_names(self._map(page)))

    def test_loose_records_add_at_most_one_row_to_the_first_view(self):
        _server, page = self._start()
        shown = self._map(page)
        linked = [node["at"] for node in shown["nodes"] if not node["loose"]]
        loose = [node["at"] for node in shown["nodes"] if node["loose"]]
        self.assertGreaterEqual(len(loose), LOOSE)
        for at in linked:
            self.assertTrue(0 < at["x"] < shown["width"] and 0 < at["y"] < shown["height"], at)
        side, size = ("x", "width") if min(p["x"] for p in loose) > max(p["x"] for p in linked) else ("y", "height")
        first = min(p[side] for p in loose)
        self.assertLess(first, shown[size])
        main = linked + [p for p in loose if p[side] < first + 1]
        room = [
            shown[length] - 2 * min(80, shown[length] / 6) - (max(p[axis] for p in main) - min(p[axis] for p in main))
            for axis, length in (("x", "width"), ("y", "height"))
        ]
        self.assertAlmostEqual(min(room), 0, delta=1)

    def test_a_record_under_the_pointer_shows_its_full_name(self):
        _server, page = self._start()
        self._map(page)
        page.locator('[data-prks-role="graph-layout"]').click()
        page.evaluate("() => { prksGetResearchGraphDebug().cy.zoom(0.3); }")
        hidden = next(node for node in self._map(page)["nodes"] if not node["named"])
        page.evaluate(
            """id => {
                const cy = prksGetResearchGraphDebug().cy;
                const at = cy.getElementById(id).renderedPosition();
                cy.panBy({ x: cy.width() / 2 - at.x, y: cy.height() / 2 - at.y });
            }""",
            hidden["id"],
        )
        box = page.locator('[data-prks-role="graph-canvas"]').bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.wait_for_function(
            """id => {
                const node = prksGetResearchGraphDebug().cy.getElementById(id);
                return Number(node.style('text-opacity')) === 1 && node.style('label') === node.data('label');
            }""",
            arg=hidden["id"],
        )

    def test_a_moved_record_covers_no_name(self):
        _server, page = self._start()
        linked = [node for node in self._map(page)["nodes"] if not node["loose"]]
        target = next(node for node in linked if node["named"])
        moved = next(node for node in linked if node is not target)
        box = page.locator('[data-prks-role="graph-canvas"]').bounding_box()
        page.mouse.move(box["x"] + moved["at"]["x"], box["y"] + moved["at"]["y"])
        page.mouse.down()
        name = target["name"]
        page.mouse.move(
            box["x"] + (name["x1"] + name["x2"]) / 2, box["y"] + (name["y1"] + name["y2"]) / 2, steps=8
        )
        page.mouse.up()
        # The record under the pointer shows its name in any case.
        page.mouse.move(box["x"] + 2, box["y"] + 2)
        shown = self._map(page)
        at = next(node["at"] for node in shown["nodes"] if node["id"] == moved["id"])
        self.assertAlmostEqual(at["x"], (name["x1"] + name["x2"]) / 2, delta=8)
        self._check_names(shown)

    def test_the_map_fits_when_a_phone_opens_it_after_connections(self):
        _server, page = self._start(390, 844)
        page.get_by_role("button", name="Map", exact=True).click()
        shown = self._map(page)
        linked = [node["at"] for node in shown["nodes"] if not node["loose"]]
        for at in linked:
            self.assertTrue(0 < at["x"] < shown["width"] and 0 < at["y"] < shown["height"], at)
        self.assertTrue(self._check_names(shown))

    def test_the_map_follows_a_change_to_the_dark_theme(self):
        _server, page = self._start()
        page.emulate_media(color_scheme="light")
        light = self._map(page)["nodes"][0]["color"]
        page.emulate_media(color_scheme="dark")
        page.wait_for_function(
            "light => prksGetResearchGraphDebug().cy.nodes('.graph-node')[0].style('color') !== light", arg=light
        )
        self._check_names(self._map(page))

    def test_the_map_follows_a_theme_chosen_in_prks(self):
        _server, page = self._start()
        page.emulate_media(color_scheme="light")
        light = self._map(page)["nodes"][0]["color"]
        page.evaluate("() => prksCommitTheme('dark')")
        page.wait_for_function(
            "light => prksGetResearchGraphDebug().cy.nodes('.graph-node')[0].style('color') !== light", arg=light
        )
