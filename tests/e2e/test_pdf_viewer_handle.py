"""The PDF viewer handle's contract with the host, driven through the handle in a real app."""

from __future__ import annotations

import os
import unittest

from tests.e2e.fixtures import WORK_A_TITLE, seed_library
from tests.e2e.harness import AppServer, open_app_page, require_chromium, wait_for_async
from tests.e2e.pdf_readiness import _wait_pdf_viewer
from tests.e2e.test_app import (
    _FOCUSED_VIEWER,
    _SERVER_ANNOTATION_JS,
    _commit_pdf_highlight,
    _open_work_from_home,
    _viewer_annotation_ids,
    _wait_pdf_annotation_durable,
    _wait_pdf_annotation_ops_drained,
    _wait_pdf_materialized,
)

_SERVER_COLOR_JS = """(async ([workId, annId]) => {
    const res = await fetch('/api/works/' + workId + '/annotations-snapshot', { cache: 'no-store' });
    const body = await res.json();
    const row = ((body && body.items) || []).find(it => it && String(it.id) === annId);
    return row ? String(row.color || '').toLowerCase() : null;
})([workId, annId])"""

_PW = None
_BROWSER = None


def load_tests(loader, standard_tests, pattern):
    return standard_tests if os.environ.get("PRKS_E2E") == "1" else unittest.TestSuite()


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


class _HandleE2E(unittest.TestCase):
    def _start_app(self):
        server = AppServer(seed_fn=seed_library)
        self.addCleanup(server.stop_later)
        server.start()
        page, _context, collector = open_app_page(_BROWSER, server.origin)
        self.addCleanup(_context.close)
        self.addCleanup(collector.assert_clean)
        return server, page, collector

    def _excuse_console_error(self, collector, text):
        """Drops the one console error this test caused on purpose; any other stays for teardown."""
        caused = [e for e in collector.console_errors if text in e]
        self.assertEqual(len(caused), 1, collector.console_errors)
        collector.console_errors.remove(caused[0])


class PdfAnnotationEventOwnerTests(_HandleE2E):
    """The reader reports every annotation change except the writes of a reconcile."""

    def test_a_reconcile_write_that_waits_for_a_load_is_not_reported(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        events = page.evaluate(
            """async () => {
                const v = %s;
                await v.whenAnnotationsLoaded();
                const events = [];
                const off = v.onAnnotationEvent((event) => {
                    const held = v.getAnnotation(event.annotationId);
                    events.push([event.kind, event.annotationId, held ? held.raw.color : null]);
                });
                const id = crypto.randomUUID();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const stored = {
                    id, type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                };
                v.beginProgrammaticAnnotationMutation();
                const loaded = v.createAnnotation(0, stored);
                // Joins the load above, so it runs after this reconcile ended.
                const joined = v.createAnnotation(0, { ...stored, color: '#4aa3ff', strokeColor: '#4aa3ff' });
                v.endProgrammaticAnnotationMutation();
                await Promise.all([loaded, joined]);
                const programmatic = events.filter(([, eventId]) => eventId === id).map(([kind]) => kind);
                const mark = events.length;
                // A user change after it reports itself, with the color it wrote.
                await v.updateAnnotation(id, { color: '#7bd88f', strokeColor: '#7bd88f' });
                const deadline = Date.now() + 10000;
                while (!events.slice(mark).some(([kind, eventId]) => kind === 'update' && eventId === id) && Date.now() < deadline) {
                    await new Promise((resolve) => requestAnimationFrame(resolve));
                }
                off();
                const user = events.slice(mark).filter(([, eventId]) => eventId === id).map(([kind, , color]) => [kind, color]);
                return { programmatic, user };
            }"""
            % _FOCUSED_VIEWER
        )
        self.assertEqual(events, {"programmatic": [], "user": [["update", "#7bd88f"]]})
        _wait_pdf_annotation_ops_drained(page, work_id)

    def test_a_user_highlight_made_while_a_reconcile_runs_is_saved(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate(
            """() => {
                const v = %s;
                const create = v.createAnnotation;
                window.__heldReconcile = new Promise((release) => { window.__releaseReconcile = release; });
                v.createAnnotation = (pageIndex, object) => {
                    window.__fixtureCreateStarted = true;
                    // Released, it runs as the reconcile's own write, as it would unheld.
                    return window.__heldReconcile.then(() => {
                        v.beginProgrammaticAnnotationMutation();
                        try { return create.call(v, pageIndex, object); } finally { v.endProgrammaticAnnotationMutation(); }
                    });
                };
                window.__restoreCreate = () => { v.createAnnotation = create; };
                const rect = { origin: { x: 72, y: 640 }, size: { width: 120, height: 14 } };
                const stored = {
                    id: crypto.randomUUID(), type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                };
                const desired = v.getAnnotations().map((a) => a.raw).concat([stored]);
                window.__reconcileDone = window.prksReconcileViewerAnnotations(v, desired);
            }"""
            % _FOCUSED_VIEWER
        )
        page.wait_for_function("() => window.__fixtureCreateStarted === true")
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        added = sorted(set(_viewer_annotation_ids(page)) - before)
        self.assertEqual(len(added), 1, added)
        try:
            wait_for_async(
                page,
                "([workId, annId]) => (%s)([workId, annId]).then(row => !!row)"
                % _SERVER_ANNOTATION_JS,
                arg=[work_id, added[0]],
                timeout=30000,
                message="the highlight made during the reconcile never reached the server",
            )
        finally:
            page.evaluate(
                """async () => {
                    window.__restoreCreate();
                    window.__releaseReconcile();
                    await window.__reconcileDone;
                }"""
            )
        _wait_pdf_annotation_ops_drained(page, work_id)

    def test_a_user_edit_made_while_a_reconcile_runs_is_saved(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (ann_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        page.evaluate(
            """() => {
                const v = %s;
                const create = v.createAnnotation;
                window.__heldReconcile = new Promise((release) => { window.__releaseReconcile = release; });
                v.createAnnotation = (pageIndex, object) => {
                    window.__fixtureCreateStarted = true;
                    // Released, it runs as the reconcile's own write, as it would unheld.
                    return window.__heldReconcile.then(() => {
                        v.beginProgrammaticAnnotationMutation();
                        try { return create.call(v, pageIndex, object); } finally { v.endProgrammaticAnnotationMutation(); }
                    });
                };
                window.__restoreCreate = () => { v.createAnnotation = create; };
                const rect = { origin: { x: 72, y: 640 }, size: { width: 120, height: 14 } };
                const stored = {
                    id: crypto.randomUUID(), type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                };
                const desired = v.getAnnotations().map((a) => a.raw).concat([stored]);
                window.__reconcileDone = window.prksReconcileViewerAnnotations(v, desired);
            }"""
            % _FOCUSED_VIEWER
        )
        page.wait_for_function("() => window.__fixtureCreateStarted === true")
        try:
            # A user path calls the handle without the programmatic bracket.
            page.evaluate(
                "(id) => (%s).updateAnnotation(id, { color: '#4aa3ff', strokeColor: '#4aa3ff' })"
                % _FOCUSED_VIEWER,
                ann_id,
            )
            wait_for_async(
                page,
                "([workId, annId]) => "
                + _SERVER_COLOR_JS
                + ".then(color => color === '#4aa3ff')",
                arg=[work_id, ann_id],
                timeout=30000,
                message="the edit made during the reconcile never reached the server",
            )
        finally:
            page.evaluate(
                """async () => {
                    window.__restoreCreate();
                    window.__releaseReconcile();
                    await window.__reconcileDone;
                }"""
            )
        _wait_pdf_annotation_ops_drained(page, work_id)

    def test_a_user_edit_made_while_a_projection_waits_its_turn_is_kept(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (ann_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        page.evaluate(
            """() => {
                const v = %s;
                const create = v.createAnnotation;
                window.__heldReconcile = new Promise((release) => { window.__releaseReconcile = release; });
                v.createAnnotation = (pageIndex, object) => {
                    window.__fixtureCreateStarted = true;
                    // Released, it runs as the reconcile's own write, as it would unheld.
                    return window.__heldReconcile.then(() => {
                        v.beginProgrammaticAnnotationMutation();
                        try { return create.call(v, pageIndex, object); } finally { v.endProgrammaticAnnotationMutation(); }
                    });
                };
                window.__restoreCreate = () => { v.createAnnotation = create; };
                const rect = { origin: { x: 72, y: 640 }, size: { width: 120, height: 14 } };
                const stored = {
                    id: crypto.randomUUID(), type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                };
                const desired = v.getAnnotations().map((a) => a.raw).concat([stored]);
                window.__firstDone = window.prksReconcileViewerAnnotations(v, desired);
                // Submitted while the first pass runs: it starts only after the user's edit below.
                window.__queuedDone = window.prksReconcileViewerAnnotations(v, desired);
                // As behind an earlier durable write: the edit's intent is read once both passes end.
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                const earlier = new Promise((release) => { window.__releaseWrites = release; });
                pdf._annotationDurableWriteChain = earlier;
            }"""
            % _FOCUSED_VIEWER
        )
        page.wait_for_function("() => window.__fixtureCreateStarted === true")
        try:
            page.evaluate(
                "(id) => (%s).updateAnnotation(id, { color: '#4aa3ff', strokeColor: '#4aa3ff' })"
                % _FOCUSED_VIEWER,
                ann_id,
            )
        finally:
            page.evaluate(
                """async () => {
                    window.__restoreCreate();
                    window.__releaseReconcile();
                    try {
                        await window.__firstDone;
                        await window.__queuedDone;
                    } finally {
                        window.__releaseWrites();
                    }
                }"""
            )
        self.assertEqual(
            page.evaluate("(id) => (%s).getAnnotation(id).raw.color" % _FOCUSED_VIEWER, ann_id),
            "#4aa3ff",
        )
        wait_for_async(
            page,
            "([workId, annId]) => " + _SERVER_COLOR_JS + ".then(color => color === '#4aa3ff')",
            arg=[work_id, ann_id],
            timeout=30000,
            message="the edit made while a projection waited never reached the server",
        )
        _wait_pdf_annotation_ops_drained(page, work_id)
        self.assertEqual(
            page.evaluate("(id) => (%s).getAnnotation(id).raw.color" % _FOCUSED_VIEWER, ann_id),
            "#4aa3ff",
        )

    def test_an_ack_that_replaces_a_holding_projection_keeps_the_held_edit(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        before = set(_viewer_annotation_ids(page))
        _commit_pdf_highlight(page)
        (ann_id,) = sorted(set(_viewer_annotation_ids(page)) - before)
        _wait_pdf_annotation_ops_drained(page, work_id)
        _wait_pdf_materialized(page, work_id)
        _wait_pdf_annotation_durable(page)
        _wait_pdf_annotation_ops_drained(page, work_id)
        page.evaluate(
            """() => {
                const v = %s;
                const create = v.createAnnotation;
                window.__heldReconcile = new Promise((release) => { window.__releaseReconcile = release; });
                v.createAnnotation = (pageIndex, object) => {
                    window.__fixtureCreateStarted = true;
                    // Released, it runs as the reconcile's own write, as it would unheld.
                    return window.__heldReconcile.then(() => {
                        v.beginProgrammaticAnnotationMutation();
                        try { return create.call(v, pageIndex, object); } finally { v.endProgrammaticAnnotationMutation(); }
                    });
                };
                window.__restoreCreate = () => { v.createAnnotation = create; };
                const rect = { origin: { x: 72, y: 640 }, size: { width: 120, height: 14 } };
                const stored = {
                    id: crypto.randomUUID(), type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                };
                window.__stale = v.getAnnotations().map((a) => a.raw).concat([stored]);
                window.__firstDone = window.prksReconcileViewerAnnotations(v, window.__stale);
                // As behind an earlier durable write: the edit stays unrecorded until both passes end.
                const pdf = window.prksGetFocusedTabContext().getResource('pdf');
                pdf._annotationDurableWriteChain = new Promise((release) => { window.__releaseWrites = release; });
            }"""
            % _FOCUSED_VIEWER
        )
        page.wait_for_function("() => window.__fixtureCreateStarted === true")
        try:
            page.evaluate(
                "(id) => (%s).updateAnnotation(id, { color: '#4aa3ff', strokeColor: '#4aa3ff' })"
                % _FOCUSED_VIEWER,
                ann_id,
            )
            wait_for_async(
                page,
                "(id) => Promise.resolve(window.prksGetFocusedTabContext().getResource('pdf')"
                ".unrecordedAnnotationEditIds().has(id))",
                arg=ann_id,
                timeout=10000,
                message="the host never counted the edit as unrecorded",
            )
            page.evaluate(
                """(id) => {
                    const v = %s;
                    // The restore holds the edit. The ACK that replaces it before it starts holds nothing.
                    window.__restoreDone = window.prksReconcileViewerAnnotations(v, window.__stale, { holdIds: new Set([id]) });
                    window.__ackDone = window.prksReconcileViewerAnnotations(v, () => window.__stale);
                }"""
                % _FOCUSED_VIEWER,
                ann_id,
            )
        finally:
            page.evaluate(
                """async () => {
                    window.__restoreCreate();
                    window.__releaseReconcile();
                    try {
                        await window.__firstDone;
                        await window.__restoreDone;
                        await window.__ackDone;
                    } finally {
                        window.__releaseWrites();
                    }
                }"""
            )
        self.assertEqual(
            page.evaluate("(id) => (%s).getAnnotation(id).raw.color" % _FOCUSED_VIEWER, ann_id),
            "#4aa3ff",
        )
        wait_for_async(
            page,
            "([workId, annId]) => " + _SERVER_COLOR_JS + ".then(color => color === '#4aa3ff')",
            arg=[work_id, ann_id],
            timeout=30000,
            message="the edit an ACK projection replaced its hold for never reached the server",
        )
        _wait_pdf_annotation_ops_drained(page, work_id)


class PdfAnnotationLoadOrderTests(_HandleE2E):
    """A stored annotation counts as shown only once the reader holds it."""

    def test_a_pending_load_is_not_listed_and_a_failed_load_fails_later_writes(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        result = page.evaluate(
            """async () => {
                const v = %s;
                await v.whenAnnotationsLoaded();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const stored = (id) => ({
                    id, type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                });
                const id = crypto.randomUUID();
                v.beginProgrammaticAnnotationMutation();
                const loaded = v.createAnnotation(0, stored(id));
                const listedWhileLoading = v.getAnnotations().some((a) => a.id === id);
                v.endProgrammaticAnnotationMutation();
                await loaded;
                const listedAfter = v.getAnnotations().some((a) => a.id === id);
                // The reader already holds this name, so the engine refuses the second load.
                v.beginProgrammaticAnnotationMutation();
                const refused = v.createAnnotation(0, stored(id));
                const update = v.updateAnnotation(id, { color: '#4aa3ff', strokeColor: '#4aa3ff' });
                v.endProgrammaticAnnotationMutation();
                const [load, write] = await Promise.allSettled([refused, update]);
                const held = v.getAnnotations().find((a) => a.id === id);
                return {
                    id, listedWhileLoading, listedAfter, load: load.status, write: write.status,
                    color: held ? held.raw.color : null,
                };
            }"""
            % _FOCUSED_VIEWER
        )
        self._excuse_console_error(collector, "The reader left out annotation " + result["id"] + " or its fields: name-conflict")
        del result["id"]
        self.assertEqual(
            result,
            {
                "listedWhileLoading": False,
                "listedAfter": True,
                "load": "rejected",
                "write": "rejected",
                "color": "#ffcd45",
            },
        )
        _wait_pdf_annotation_ops_drained(page, work_id)

    def test_a_reconcile_deletes_an_annotation_whose_load_is_still_pending(self):
        server, page, collector = self._start_app()
        self.collector = collector
        work_id = server.ids["work_a"]
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        result = page.evaluate(
            """async () => {
                const v = %s;
                await v.whenAnnotationsLoaded();
                const id = crypto.randomUUID();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const desired = v.getAnnotations().map((a) => a.raw);
                v.beginProgrammaticAnnotationMutation();
                const loaded = v.createAnnotation(0, {
                    id, type: 9, pageIndex: 0, rect, segmentRects: [rect],
                    color: '#ffcd45', strokeColor: '#ffcd45', opacity: 1, blendMode: 1, contents: '',
                    author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                });
                v.endProgrammaticAnnotationMutation();
                const pendingWhenReconciled = !v.getAnnotations().some((a) => a.id === id);
                // A newer state deleted the annotation while its load is still in flight.
                await window.prksReconcileViewerAnnotations(v, desired, { knownAbsent: { [id]: 2 } });
                await loaded;
                return { pendingWhenReconciled, held: v.getAnnotations().some((a) => a.id === id) };
            }"""
            % _FOCUSED_VIEWER
        )
        self.assertEqual(result, {"pendingWhenReconciled": True, "held": False})
        _wait_pdf_annotation_ops_drained(page, work_id)


class PdfAnnotationLoadShapeTests(_HandleE2E):
    """The reader loads every kind PRKS writes, as stored, also without an author or bounds."""

    def test_annotations_without_an_author_or_a_rect_load(self):
        server, page, collector = self._start_app()
        self.collector = collector
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        result = page.evaluate(
            """async () => {
                const v = %s;
                await v.whenAnnotationsLoaded();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const shapes = {
                    highlight: { type: 9, rect, segmentRects: [rect], color: '#ffcd45' },
                    ink: { type: 15, inkList: [[{ x: 100, y: 100 }, { x: 150, y: 120 }]], strokeWidth: 2, color: '#2563eb' },
                    polygon: { type: 7, vertices: [{ x: 200, y: 200 }, { x: 240, y: 200 }, { x: 240, y: 250 }], strokeWidth: 1, color: '#2563eb', blendMode: 1 },
                    line: {
                        type: 4, linePoints: { start: { x: 100, y: 300 }, end: { x: 220, y: 300 } },
                        lineEndings: { start: 0, end: 5 }, strokeWidth: 2, strokeColor: '#e44234',
                    },
                    caret: { type: 14, rect: { origin: { x: 300, y: 400 }, size: { width: 12, height: 10 } }, color: '#e44234' },
                };
                const ids = {};
                v.beginProgrammaticAnnotationMutation();
                const loads = Object.entries(shapes).map(([kind, shape]) => {
                    ids[kind] = crypto.randomUUID();
                    return v.createAnnotation(0, { id: ids[kind], pageIndex: 0, contents: '', ...shape });
                });
                v.endProgrammaticAnnotationMutation();
                const settled = await Promise.allSettled(loads);
                const out = {};
                Object.keys(shapes).forEach((kind, i) => {
                    const held = v.getAnnotation(ids[kind]);
                    const r = held && held.raw.rect;
                    out[kind] = [settled[i].status, !!r && r.size.width > 0 && r.size.height > 0];
                });
                const line = v.getAnnotation(ids.line);
                out.lineShape = line ? [line.raw.type, line.raw.linePoints, line.raw.lineEndings] : null;
                out.polygonId = ids.polygon;
                return out;
            }"""
            % _FOCUSED_VIEWER
        )
        polygon_id = result.pop("polygonId")
        self.assertEqual(
            result,
            {
                "highlight": ["fulfilled", True],
                "ink": ["fulfilled", True],
                "polygon": ["fulfilled", True],
                "line": ["fulfilled", True],
                "caret": ["fulfilled", True],
                "lineShape": [
                    4,
                    {"start": {"x": 100, "y": 300}, "end": {"x": 220, "y": 300}},
                    {"start": 0, "end": 5},
                ],
            },
        )
        doc = _saved_document(page, _FOCUSED_VIEWER)
        blends = [
            annot.blendmode
            for annot in doc[0].annots()
            if annot.info.get("id") == polygon_id
        ]
        self.assertEqual(blends, ["Multiply"])

    def test_an_update_that_changes_the_kind_or_page_recreates_the_annotation(self):
        server, page, collector = self._start_app()
        self.collector = collector
        _open_work_from_home(page, WORK_A_TITLE)
        _wait_pdf_viewer(page)
        _wait_pdf_annotation_durable(page)
        page.evaluate(
            """async () => {
                const v = %s;
                await v.whenAnnotationsLoaded();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                const stored = {
                    id: 'kind-change', type: 9, pageIndex: 0, rect, segmentRects: [rect], color: '#ffcd45',
                    contents: '', author: 'Reader', created: '2020-01-02T03:04:05.000Z',
                };
                const write = (call) => {
                    v.beginProgrammaticAnnotationMutation();
                    try { return call(); } finally { v.endProgrammaticAnnotationMutation(); }
                };
                await write(() => v.createAnnotation(0, stored));
                window.__kindChange = { v, stored, write };
            }"""
            % _FOCUSED_VIEWER
        )
        page.evaluate(
            "() => { const t = window.__kindChange; return t.write(() => t.v.updateAnnotation(t.stored.id, { ...t.stored, type: 10 })); }"
        )
        self.assertEqual(
            _saved_annotations(page, "kind-change"), [(0, "Underline", "Reader")]
        )
        page.evaluate(
            "() => { const t = window.__kindChange; "
            "return t.write(() => t.v.updateAnnotation(t.stored.id, { ...t.stored, type: 10, pageIndex: 1 })); }"
        )
        self.assertEqual(
            _saved_annotations(page, "kind-change"), [(1, "Underline", "Reader")]
        )
        missing = page.evaluate(
            """async () => {
                const t = window.__kindChange;
                const pageIndex = t.v.getPageCount();
                try {
                    await t.write(() => t.v.updateAnnotation(t.stored.id, { ...t.stored, type: 10, pageIndex }));
                    return 'fulfilled';
                } catch (error) {
                    return String(error && error.message);
                }
            }"""
        )
        self.assertIn("on missing page", missing)
        self._excuse_console_error(collector, missing)
        self.assertEqual(
            _saved_annotations(page, "kind-change"), [(1, "Underline", "Reader")]
        )


class PdfViewerLockTests(_HandleE2E):
    def test_a_locked_viewer_drops_its_tool_and_takes_no_tool_undo_or_redo(self):
        from playwright.sync_api import expect

        server, page, _collector = self._start_app()
        page.evaluate(
            """async (workId) => {
                const work = await (await fetch('/api/works/' + workId)).json();
                const { createPrksPdfViewer } = await import('/js/pdf-viewer-runtime.js');
                const target = document.createElement('div');
                target.id = 'lock-test';
                target.style.cssText = 'position:fixed;inset:0;z-index:9999';
                document.body.append(target);
                const viewer = await createPrksPdfViewer({ target, src: work.file_path, mode: 'work' });
                await viewer.whenAnnotationsLoaded();
                const rect = { origin: { x: 72, y: 600 }, size: { width: 160, height: 14 } };
                for (const id of ['first', 'second']) {
                    await viewer.createAnnotation(0, { id, type: 9, pageIndex: 0, rect, segmentRects: [rect], color: '#ffcd45' });
                }
                // PRKS writes its own annotations while the user is locked out.
                const locked = (act) => {
                    viewer.setMutationEnabled(false);
                    viewer.beginProgrammaticAnnotationMutation();
                    act();
                    viewer.endProgrammaticAnnotationMutation();
                    viewer.setMutationEnabled(true);
                };
                window.__lock = { viewer, locked };
            }""",
            server.ids["work_a"],
        )

        def wait_for_highlights(count):
            page.wait_for_function(
                "(count) => window.__lock.viewer.getAnnotations().length === count", arg=count, timeout=10000
            )

        highlight = page.locator("#lock-test").get_by_role("button", name="Highlight", exact=True)
        page.evaluate("() => window.__lock.viewer.activateMarkupTool('highlight')")
        expect(highlight).to_have_attribute("aria-pressed", "true")
        page.evaluate("() => window.__lock.locked(() => {})")
        expect(highlight).to_have_attribute("aria-pressed", "false")
        page.evaluate("() => window.__lock.locked(() => window.__lock.viewer.activateMarkupTool('highlight'))")
        expect(highlight).to_have_attribute("aria-pressed", "false")

        def step(call, count):
            page.evaluate("() => { const { viewer, locked } = window.__lock; %s }" % call)
            wait_for_highlights(count)

        # A delete by the user is one step of the history. The opposite step shows how far the history had moved.
        step("viewer.deleteAnnotation('first');", 1)
        step("viewer.deleteAnnotation('second');", 0)
        step("locked(() => viewer.undo()); viewer.undo();", 1)
        step("viewer.redo();", 0)
        step("viewer.undo();", 1)
        step("viewer.undo();", 2)
        step("locked(() => viewer.redo()); viewer.redo();", 1)
        step("viewer.undo();", 2)
        page.evaluate("() => window.__lock.viewer.destroy()")


def _saved_document(page, viewer="window.__kindChange.v"):
    """The reader's own saved copy, opened with PyMuPDF."""
    import base64

    import pymupdf

    encoded = page.evaluate(
        """async () => {
            const bytes = new Uint8Array(await (%s).saveCopy());
            let text = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
                text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            }
            return btoa(text);
        }"""
        % viewer
    )
    return pymupdf.open(stream=base64.b64decode(encoded), filetype="pdf")


def _saved_annotation_ids(page):
    """The /NM of every annotation but links in the reader's own saved copy."""
    doc = _saved_document(page)
    try:
        return {
            str(annot.info.get("id"))
            for number in range(doc.page_count)
            for annot in doc[number].annots()
            if annot.type[1] != "Link"
        }
    finally:
        doc.close()


def _saved_annotations(page, name):
    """(page, subtype, author) of each annotation named `name` in the reader's own saved copy."""
    doc = _saved_document(page)
    try:
        return [
            (number, annot.type[1], annot.info.get("title"))
            for number in range(doc.page_count)
            for annot in doc[number].annots()
            if annot.info.get("id") == name
        ]
    finally:
        doc.close()
