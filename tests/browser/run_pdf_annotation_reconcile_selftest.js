'use strict';

const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

require('../../frontend/js/pdf-annotation-state.js');
require('../../frontend/js/pdf-annotation-reconcile.js');

function highlight(id, comment, y) {
    return {
        id: id,
        type: 9,
        pageIndex: 0,
        contents: comment,
        color: '#FFCD45',
        strokeColor: '#FFCD45',
        opacity: 1,
        blendMode: 'Multiply',
        rect: { origin: { x: 72, y: y || 700 }, size: { width: 160, height: 14 } },
        segmentRects: [{ origin: { x: 72, y: y || 700 }, size: { width: 160, height: 14 } }],
        custom: { prksComment: comment },
    };
}

function linkAnn() {
    return {
        id: 'link-1',
        type: 2,
        pageIndex: 0,
        uri: 'https://example.test',
        rect: { origin: { x: 10, y: 10 }, size: { width: 40, height: 12 } },
    };
}

function fakeViewer(initial) {
    const store = new Map();
    (initial || []).forEach((a) => store.set(String(a.id), JSON.parse(JSON.stringify(a))));
    const events = [];
    return {
        events,
        getAnnotation(id) {
            const raw = store.get(String(id));
            return raw ? { raw: JSON.parse(JSON.stringify(raw)) } : null;
        },
        whenAnnotationsLoaded: () => Promise.resolve(),
        getAnnotations() {
            return Array.from(store.values()).map((raw) => ({ raw: JSON.parse(JSON.stringify(raw)) }));
        },
        createAnnotation(_page, ann) {
            const copy = JSON.parse(JSON.stringify(ann));
            store.set(String(copy.id), copy);
            events.push({ kind: 'create', id: copy.id });
        },
        updateAnnotation(id, patch) {
            const cur = store.get(String(id));
            if (!cur) throw new Error('missing ' + id);
            Object.assign(cur, patch);
            events.push({ kind: 'update', id: String(id) });
        },
        async deleteAnnotation(id) {
            store.delete(String(id));
            events.push({ kind: 'delete', id: String(id) });
        },
    };
}

async function createUpdateIdempotent() {
    const viewer = fakeViewer([linkAnn()]);
    const a = highlight('a', 'A');
    const b = highlight('b', 'B', 650);
    let stats = await globalThis.prksReconcileViewerAnnotations(viewer, [a, b]);
    assert.equal(stats.created, 2);
    assert.equal(stats.deleted, 0);
    assert.ok(viewer.getAnnotations().some((x) => x.raw.id === 'link-1'), 'link preserved');
    assert.equal(viewer.getAnnotations().length, 3);

    // Second pass: idempotent
    viewer.events.length = 0;
    stats = await globalThis.prksReconcileViewerAnnotations(viewer, [a, b]);
    assert.equal(stats.created, 0);
    assert.equal(stats.updated, 0);
    assert.equal(stats.deleted, 0);
    assert.equal(stats.skipped, 2);
    assert.equal(viewer.events.length, 0, 'no viewer ops on no-op reconcile');
}

async function updateAndManagedDelete() {
    const viewer = fakeViewer([]);
    const a = highlight('a', 'A');
    const b = highlight('b', 'B', 650);
    await globalThis.prksReconcileViewerAnnotations(viewer, [a, b]);

    const a2 = highlight('a', 'A2');
    let stats = await globalThis.prksReconcileViewerAnnotations(viewer, [a2, b]);
    assert.equal(stats.updated, 1);
    assert.equal(stats.skipped, 1);
    const liveA = viewer.getAnnotations().find((x) => x.raw.id === 'a').raw;
    assert.equal(liveA.contents, 'A2');

    // Drop b from effective: previously managed → delete. Keep unknown legacy.
    viewer.createAnnotation(0, highlight('legacy', 'L', 600));
    stats = await globalThis.prksReconcileViewerAnnotations(viewer, [a2]);
    assert.equal(stats.deleted, 1);
    const ids = viewer.getAnnotations().map((x) => x.raw.id).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(ids, ['a', 'legacy']);
}

async function writesAreProgrammatic() {
    const viewer = fakeViewer([]);
    let depth = 0;
    viewer.beginProgrammaticAnnotationMutation = () => { depth += 1; };
    viewer.endProgrammaticAnnotationMutation = () => { depth -= 1; };
    let sawInside = false;
    const origCreate = viewer.createAnnotation.bind(viewer);
    viewer.createAnnotation = function (page, ann) {
        sawInside = depth === 1;
        return origCreate(page, ann);
    };
    await globalThis.prksReconcileViewerAnnotations(viewer, [highlight('z', 'Z')]);
    assert.equal(sawInside, true);
    assert.equal(depth, 0);
}

async function neverTouchLink() {
    const viewer = fakeViewer([linkAnn(), highlight('a', 'A')]);
    await globalThis.prksReconcileViewerAnnotations(viewer, []);
    // 'a' was not previously managed on this viewer, so it stays (legacy).
    // Link always stays.
    const ids = viewer.getAnnotations().map((x) => x.raw.id).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(ids, ['a', 'link-1']);

    // Seed managed then empty effective deletes 'a' only.
    await globalThis.prksReconcileViewerAnnotations(viewer, [], {
        seedManagedIds: ['a'],
    });
    assert.deepEqual(
        viewer.getAnnotations().map((x) => x.raw.id),
        ['link-1']
    );
}

async function knownAbsentRemovesStaleDeletedMarkup() {
    // Stale PDF still embeds deleted managed markup; fresh viewer has empty
    // managed-ID set. knownAbsent must seed deletion without touching legacy.
    const viewer = fakeViewer([
        highlight('deleted-ann', 'Gone', 700),
        highlight('legacy-byte', 'Keep', 650),
        linkAnn(),
    ]);
    const stats = await globalThis.prksReconcileViewerAnnotations(viewer, [], {
        knownAbsent: { 'deleted-ann': 3 },
        isManaged: globalThis.prksDefaultIsManagedPdfAnnotation,
    });
    assert.equal(stats.deleted, 1);
    const ids = viewer.getAnnotations().map((x) => x.raw.id).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(ids, ['legacy-byte', 'link-1']);
}

async function aReconcileWaitsForThePdfsOwnAnnotations() {
    // The viewer lists the PDF's annotations only once they are loaded.
    const viewer = fakeViewer([highlight('deleted-ann', 'Gone', 700)]);
    const listed = viewer.getAnnotations;
    let loaded = false;
    viewer.getAnnotations = () => (loaded ? listed.call(viewer) : []);
    let release = () => {};
    viewer.whenAnnotationsLoaded = () => new Promise((resolve) => { release = resolve; });
    const done = globalThis.prksReconcileViewerAnnotations(viewer, [], {
        knownAbsent: { 'deleted-ann': 3 },
        isManaged: globalThis.prksDefaultIsManagedPdfAnnotation,
    });
    await new Promise((resolve) => setImmediate(resolve));
    loaded = true;
    release();
    const stats = await done;
    assert.equal(stats.deleted, 1);
    assert.deepEqual(viewer.getAnnotations().map((x) => x.raw.id), []);
}

async function acknowledgedDatesReachTheViewerAsDates() {
    // #401: acknowledged rows come through JSON, so EmbedPDF's `created` /
    // `modified` are ISO strings. A string makes the viewer's engine write
    // hang and wedges every later commit in the document.
    const seen = [];
    const viewer = fakeViewer([highlight('a', 'Live edit')]);
    const update = viewer.updateAnnotation;
    const create = viewer.createAnnotation;
    viewer.updateAnnotation = function (id, patch) {
        seen.push(['update', patch]);
        return update.call(this, id, patch);
    };
    viewer.createAnnotation = function (page, ann) {
        seen.push(['create', ann]);
        return create.call(this, page, ann);
    };
    const ackA = Object.assign(highlight('a', 'Stored'), {
        created: '2026-10-11T11:47:47.247Z',
        modified: 'not a date',
        updated_at: '2026-10-11 11:47:47',
    });
    const ackB = Object.assign(highlight('b', 'Other device'), { created: 1791719267247 });
    const frozen = JSON.stringify([ackA, ackB]);
    await globalThis.prksReconcileViewerAnnotations(viewer, [ackA, ackB], {});
    assert.equal(JSON.stringify([ackA, ackB]), frozen, 'effective rows are not mutated');
    const patch = seen.find((row) => row[0] === 'update')[1];
    assert.ok(patch.created instanceof Date);
    assert.equal(patch.created.toISOString(), '2026-10-11T11:47:47.247Z');
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'modified'), false, 'unparseable date dropped');
    assert.equal(patch.contents, 'Stored');
    assert.equal(Object.prototype.hasOwnProperty.call(patch, 'id'), false);
    const created = seen.find((row) => row[0] === 'create')[1];
    assert.ok(created.created instanceof Date);
    assert.equal(created.created.getTime(), 1791719267247);
}

async function rollbackClearsACommentTheStoredRowNeverHad() {
    // #401: a highlight saved without a comment has no `contents`/`custom`.
    // Rolling back a failed popup save must clear the draft from the viewer,
    // or its next commit records the draft that failed to save.
    const stored = highlight('a', '');
    delete stored.contents;
    delete stored.custom;
    const viewer = fakeViewer([highlight('a', 'Unsaved draft')]);
    const stats = await globalThis.prksReconcileViewerAnnotations(viewer, [stored], {});
    assert.equal(stats.updated, 1);
    const live = viewer.getAnnotations()[0].raw;
    assert.equal(live.contents, '');
    assert.equal(live.custom, undefined);
    assert.equal(globalThis.prksPdfAnnotationsSemanticallyEqual(live, stored), true);
    const again = await globalThis.prksReconcileViewerAnnotations(viewer, [stored], {});
    assert.equal(again.updated, 0, 'cleared viewer row matches the stored row');
}

async function aRefusedEngineWriteFailsTheReconcile() {
    // The engine writes in a worker: a refused write must fail the projection,
    // or materialization exports bytes without the canonical annotations.
    const refused = fakeViewer([highlight('a', 'Old')]);
    refused.createAnnotation = () => Promise.reject(new Error('engine refused create'));
    refused.updateAnnotation = () => Promise.reject(new Error('engine refused update'));
    await assert.rejects(
        globalThis.prksReconcileViewerAnnotations(refused, [highlight('b', 'B')]),
        /engine refused create/,
    );
    await assert.rejects(
        globalThis.prksReconcileViewerAnnotations(refused, [highlight('a', 'New')]),
        /engine refused update/,
    );
    // A note PRKS cannot write does not keep a later highlight out of the reader.
    const partial = fakeViewer([]);
    const create = partial.createAnnotation.bind(partial);
    partial.createAnnotation = (page, ann) => (ann.id === 'note'
        ? Promise.reject(new Error('PRKS cannot write annotation note'))
        : create(page, ann));
    const failure = await globalThis.prksReconcileViewerAnnotations(
        partial, [{ ...highlight('note', 'N'), type: 1 }, highlight('later', 'L')]).catch((error) => error);
    assert.deepEqual(failure.refusedIds, ['note']);
    assert.deepEqual(partial.getAnnotations().map((a) => a.raw.id), ['later']);
    const slow = fakeViewer([]);
    const order = [];
    slow.createAnnotation = (_page, ann) => new Promise((done) => setTimeout(() => {
        order.push('engine ' + ann.id);
        done();
    }, 5));
    await globalThis.prksReconcileViewerAnnotations(slow, [highlight('c', 'C')]);
    order.push('reconciled');
    assert.deepEqual(order, ['engine c', 'reconciled']);
}

async function anAnnotationTheReaderCannotDrawIsKeptOutWithoutFailing() {
    const stamp = { id: 'stamp', type: 13, pageIndex: 0, rect: { origin: { x: 1, y: 1 }, size: { width: 9, height: 9 } } };
    const viewer = fakeViewer([highlight('a', 'Old'), { ...stamp, contents: 'Loaded' }]);
    viewer.canLoadAnnotation = (ann) => ann.type !== 13;
    const stats = await globalThis.prksReconcileViewerAnnotations(viewer,
        [highlight('a', 'New'), highlight('b', 'B'), { ...stamp, id: 'stamp-2' }, { ...stamp, contents: 'Edited' }]);
    assert.deepEqual(stats.unshowable, ['stamp-2']);
    assert.deepEqual(viewer.getAnnotations().map((x) => [x.raw.id, x.raw.contents]).sort(),
        [['a', 'New'], ['b', 'B'], ['stamp', 'Edited']]);
    const kind = await globalThis.prksReconcileViewerAnnotations(viewer,
        [highlight('a', 'New'), highlight('b', 'B'), { ...highlight('stamp', 'Edited'), type: 13 }, { ...highlight('a2', 'x'), type: 13 }]);
    assert.deepEqual(kind.unshowable, ['a2']);
}

async function aCopyOfAnotherKindGoesWhenTheReaderCannotDrawTheStoredOne() {
    const viewer = fakeViewer([highlight('a', 'A'), highlight('b', 'B')]);
    viewer.canLoadAnnotation = (ann) => ann.type !== 13;
    const stats = await globalThis.prksReconcileViewerAnnotations(viewer,
        [highlight('a', 'A'), { ...highlight('b', 'B'), type: 13 }]);
    assert.deepEqual(stats.unshowable, ['b']);
    assert.deepEqual(viewer.getAnnotations().map((x) => x.raw.id), ['a']);
    const again = await globalThis.prksReconcileViewerAnnotations(viewer,
        [highlight('a', 'A'), { ...highlight('b', 'B'), type: 13 }]);
    assert.deepEqual([again.unshowable, again.deleted, again.created], [['b'], 0, 0]);
}

async function aViewerWithoutAnnotationsReportsNothingUnshowable() {
    const stats = await globalThis.prksReconcileViewerAnnotations(null, [highlight('a', 'A')]);
    assert.deepEqual(stats.unshowable, []);
}

async function aUserEditDuringTheReconcileIsNotUndone() {
    // The first write waits on the engine; the user edits `b` meanwhile. The
    // projection still holds the old `b`, so writing it would undo the edit.
    const viewer = fakeViewer([highlight('b', 'Old')]);
    let release = () => {};
    const create = viewer.createAnnotation.bind(viewer);
    viewer.createAnnotation = (page, ann) => new Promise((done) => { release = done; }).then(() => create(page, ann));
    const updates = [];
    const update = viewer.updateAnnotation.bind(viewer);
    viewer.updateAnnotation = (id, patch) => { updates.push(id); return update(id, patch); };
    const running = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A'), highlight('b', 'Server')]);
    await new Promise((done) => setImmediate(done));
    update('b', { contents: 'Mine', custom: { prksComment: 'Mine' } });
    release();
    const stats = await running;
    assert.deepEqual(updates, []);
    assert.equal(stats.held, 1);
    const held = viewer.getAnnotations().find((a) => a.raw.id === 'b').raw;
    assert.equal(held.contents, 'Mine');
}

/** Waits until `ready()`; fails when `pending` (a projection) ends first or the wait runs long. */
async function startedBefore(ready, pending, what) {
    let ended = false;
    Promise.resolve(pending).then(() => { ended = true; }, () => { ended = true; });
    const deadline = Date.now() + 5000;
    while (!ready()) {
        if (ended) throw new Error(what + ' never started: the projection ended first');
        if (Date.now() > deadline) throw new Error(what + ' never started');
        await new Promise((done) => setImmediate(done));
    }
}

/** A viewer whose writes to `held` wait until the test releases them, oldest first. */
function gatedViewer(initial, held) {
    const viewer = fakeViewer(initial);
    const gates = [];
    const written = [];
    const update = viewer.updateAnnotation.bind(viewer);
    viewer.updateAnnotation = (id, patch) => {
        written.push([String(id), patch.contents]);
        if (String(id) !== held) return update(id, patch);
        return new Promise((done) => gates.push(done)).then(() => update(id, patch));
    };
    viewer.release = async (pending) => {
        await startedBefore(() => gates.length > 0, pending, 'the update of ' + held);
        gates.shift()();
    };
    viewer.written = written;
    viewer.userUpdate = update;
    return viewer;
}

const contentsOf = (viewer) => Object.fromEntries(viewer.getAnnotations().map((a) => [a.raw.id, a.raw.contents]));

async function anOverlappingProjectionEndsOnTheNewerState() {
    // Two ACKs project one after the other while the engine holds the first write. The newer pass
    // must not read the older pass's write of `b` as a user edit.
    const viewer = gatedViewer([highlight('a', 'A0', 600), highlight('b', 'B0', 650)], 'a');
    const older = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600), highlight('b', 'B1', 650)]);
    const newer = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A2', 600), highlight('b', 'B2', 650)]);
    await viewer.release(older);
    await older;
    await viewer.release(newer);
    const stats = await newer;
    assert.deepEqual(contentsOf(viewer), { a: 'A2', b: 'B2' });
    assert.equal(stats.held, 0);
    assert.equal(stats.updated, 2);
}

async function aUserEditMadeWhileAProjectionWaitsIsKept() {
    // The second projection is submitted with B0. The user changes `b` before that pass starts:
    // the pass reads the change as its starting point, but the state it holds is older.
    const viewer = gatedViewer([highlight('a', 'A0', 600), highlight('b', 'B0', 650)], 'a');
    const first = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600), highlight('b', 'B0', 650)]);
    const queued = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600), highlight('b', 'B0', 650)]);
    viewer.userUpdate('b', { contents: 'Mine', custom: { prksComment: 'Mine' } });
    await viewer.release(first);
    await first;
    const stats = await queued;
    assert.deepEqual(contentsOf(viewer), { a: 'A1', b: 'Mine' });
    assert.equal(stats.held, 1);
    assert.deepEqual(viewer.written.filter(([id]) => id === 'b'), []);
}

async function aUserEditMadeWhileAProjectionWaitsIsNotDeleted() {
    const viewer = gatedViewer([highlight('a', 'A0', 600), highlight('b', 'B0', 650)], 'a');
    const first = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600), highlight('b', 'B0', 650)]);
    const queued = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)]);
    viewer.userUpdate('b', { contents: 'Mine', custom: { prksComment: 'Mine' } });
    await viewer.release(first);
    await first;
    const stats = await queued;
    assert.deepEqual(contentsOf(viewer), { a: 'A1', b: 'Mine' });
    assert.equal(stats.held, 1);
}

async function aUserEditMadeWhileAnEarlierDeleteWaitsIsNotDeleted() {
    const viewer = fakeViewer([highlight('a', 'A0', 600), highlight('b', 'B0', 650)]);
    let release = null;
    const remove = viewer.deleteAnnotation.bind(viewer);
    const update = viewer.updateAnnotation.bind(viewer);
    viewer.deleteAnnotation = (id) => (String(id) === 'a'
        ? new Promise((done) => { release = done; }).then(() => remove(id))
        : remove(id));
    await globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A0', 600), highlight('b', 'B0', 650)]);
    const running = globalThis.prksReconcileViewerAnnotations(viewer, []);
    await startedBefore(() => !!release, running, 'the delete of a');
    update('b', { contents: 'Mine', custom: { prksComment: 'Mine' } });
    release();
    const stats = await running;
    assert.deepEqual(contentsOf(viewer), { b: 'Mine' });
    assert.equal(stats.deleted, 1);
    assert.equal(stats.held, 1);
}

async function aReplacedProjectionKeepsItsDeletionSeeds() {
    // `g` is markup from the PDF bytes that PRKS never projected; only the required pass knows it is deleted.
    const viewer = gatedViewer([highlight('a', 'A0', 600), highlight('g', 'Stale', 700)], 'a');
    const first = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)]);
    const required = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)], { knownAbsent: { g: 3 } });
    const ack = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)]);
    await viewer.release(first);
    await first;
    const [requiredStats, ackStats] = await Promise.all([required, ack]);
    assert.deepEqual(contentsOf(viewer), { a: 'A1' });
    assert.equal(requiredStats.deleted, 1);
    assert.deepEqual(requiredStats, ackStats);
}

async function aReplacedProjectionKeepsADeletionSeedNamedLikeAPrototypeKey() {
    const viewer = gatedViewer([highlight('a', 'A0', 600), highlight('__proto__', 'Stale', 700)], 'a');
    const first = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)]);
    const required = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)],
        { knownAbsent: JSON.parse('{"__proto__": 3}') });
    const ack = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600)]);
    await viewer.release(first);
    await first;
    const [requiredStats] = await Promise.all([required, ack]);
    assert.deepEqual(contentsOf(viewer), { a: 'A1' });
    assert.equal(requiredStats.deleted, 1);
}

async function anAckReplacingAHoldingRestoreKeepsTheHold() {
    // The restore holds `b`: its edit waits behind the durable write of `a`. The ACK that replaces
    // the restore before it starts names no hold, and was submitted after the edit.
    const viewer = gatedViewer([highlight('a', 'A0', 600), highlight('b', 'B0', 650)], 'a');
    const first = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1', 600), highlight('b', 'B0', 650)]);
    viewer.userUpdate('b', { contents: 'Mine', custom: { prksComment: 'Mine' } });
    const restore = globalThis.prksReconcileViewerAnnotations(
        viewer, [highlight('a', 'A1', 600), highlight('b', 'B0', 650)], { holdIds: new Set(['b']) });
    const ack = globalThis.prksReconcileViewerAnnotations(viewer, () => [highlight('a', 'A1', 600), highlight('b', 'B0', 650)]);
    await viewer.release(first);
    await first;
    const [restoreStats, ackStats] = await Promise.all([restore, ack]);
    assert.deepEqual(contentsOf(viewer), { a: 'A1', b: 'Mine' });
    assert.deepEqual(viewer.written.filter(([id]) => id === 'b'), []);
    assert.equal(ackStats.held, 1);
    assert.deepEqual(restoreStats, ackStats);
}

async function aHeldEditIsNeitherWrittenNorDeleted() {
    const viewer = fakeViewer([highlight('a', 'Mine', 600), highlight('b', 'Mine', 650)]);
    viewer.__prksManagedAnnotationIds = new Set(['a', 'b']);
    const holdIds = () => ['a', 'b', 'c'];
    const stats = await globalThis.prksReconcileViewerAnnotations(
        viewer, [highlight('a', 'Stored', 600), highlight('c', 'Stored', 700)], { holdIds });
    assert.deepEqual(contentsOf(viewer), { a: 'Mine', b: 'Mine' });
    assert.deepEqual(viewer.events, []);
    assert.equal(stats.held, 3);
}

async function aLinkWithASeededIdIsNotDeleted() {
    // The adapter gives a link `target`, not `action`. Its id can match a tombstone: imported PDF bytes.
    const link = { id: 'link-id', type: 2, pageIndex: 0, target: { type: 'action', action: { type: 3, uri: 'https://example.test' } },
        rect: { origin: { x: 10, y: 10 }, size: { width: 40, height: 12 } } };
    const viewer = fakeViewer([link]);
    const stats = await globalThis.prksReconcileViewerAnnotations(viewer, [], { knownAbsent: { 'link-id': 2 } });
    assert.deepEqual(viewer.events, []);
    assert.equal(stats.deleted, 0);
    assert.equal(viewer.getAnnotations().length, 1);
    assert.equal(viewer.__prksManagedAnnotationIds.has('link-id'), false);
}

async function aRequiredAnnotationALinkHoldsIsRefused() {
    const link = { id: 'link-id', type: 2, pageIndex: 0, target: { type: 'action', action: { type: 3, uri: 'https://example.test' } },
        rect: { origin: { x: 10, y: 10 }, size: { width: 40, height: 12 } } };
    const viewer = fakeViewer([link]);
    await assert.rejects(
        globalThis.prksReconcileViewerAnnotations(viewer, [highlight('link-id', 'Stored')]),
        (error) => JSON.stringify(error.refusedIds) === JSON.stringify(['link-id']));
    assert.deepEqual(viewer.events, []);
    assert.equal(viewer.getAnnotation('link-id').raw.type, 2);
}

async function aWaitingProjectionGivesWayToANewerOne() {
    const viewer = gatedViewer([highlight('a', 'A0')], 'a');
    const first = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1')]);
    const stale = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'Stale')]);
    const latest = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'Latest')]);
    await viewer.release(first);
    await first;
    await viewer.release(latest);
    const [staleStats, latestStats] = await Promise.all([stale, latest]);
    assert.deepEqual(viewer.written.map(([, contents]) => contents), ['A1', 'Latest']);
    assert.deepEqual(staleStats, latestStats);
    assert.deepEqual(contentsOf(viewer), { a: 'Latest' });
}

async function aRefusedProjectionDoesNotStopTheNextOne() {
    const viewer = fakeViewer([highlight('a', 'A0')]);
    const update = viewer.updateAnnotation.bind(viewer);
    let refuse = true;
    viewer.updateAnnotation = (id, patch) => {
        if (refuse) { refuse = false; return Promise.reject(new Error('refused')); }
        return update(id, patch);
    };
    const refused = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1')]);
    const next = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A2')]);
    await assert.rejects(refused, /refused/);
    assert.equal((await next).updated, 1);
    assert.deepEqual(contentsOf(viewer), { a: 'A2' });
}

async function aNewerProjectionRestoresWhatAnOlderOneDeleted() {
    // The older ACK state lacks `c`, the newer one has it again: the older delete must land first.
    const viewer = fakeViewer([]);
    await globalThis.prksReconcileViewerAnnotations(viewer, [highlight('c', 'C')]);
    let release = () => {};
    const remove = viewer.deleteAnnotation.bind(viewer);
    viewer.deleteAnnotation = (id) => new Promise((done) => { release = done; }).then(() => remove(id));
    const older = globalThis.prksReconcileViewerAnnotations(viewer, []);
    const newer = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('c', 'C')]);
    await new Promise((done) => setImmediate(done));
    release();
    await older;
    await newer;
    assert.deepEqual(contentsOf(viewer), { c: 'C' });
}

async function aProjectionFailsWhileTheViewerCannotListItsAnnotations() {
    const viewer = fakeViewer([highlight('a', 'A0')]);
    let failed = true;
    viewer.whenAnnotationsLoaded = () => (failed ? Promise.reject(new Error('cannot list')) : Promise.resolve());
    const blocked = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1')]);
    await assert.rejects(blocked, /cannot list/);
    assert.deepEqual(viewer.events, []);
    failed = false;
    assert.equal((await globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A1')])).updated, 1);
}

async function projectionWaitsForTheViewersOwnLoad() {
    const viewer = fakeViewer([]);
    let loaded;
    // The viewer replaces its whole set when it reads the PDF.
    viewer.whenAnnotationsLoaded = () => new Promise((resolve) => {
        loaded = () => {
            viewer.getAnnotations().forEach((x) => viewer.deleteAnnotation(x.raw.id));
            resolve();
        };
    });
    const pass = globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A')]);
    await Promise.resolve();
    assert.equal(viewer.getAnnotations().length, 0, 'nothing projected before the load');
    loaded();
    const stats = await pass;
    assert.equal(stats.created, 1);
    assert.deepEqual(viewer.getAnnotations().map((x) => x.raw.id), ['a']);
}

async function aWaitingPassProjectsTheStateAfterTheLoad() {
    const viewer = fakeViewer([]);
    let loaded;
    viewer.whenAnnotationsLoaded = () => new Promise((resolve) => { loaded = resolve; });
    let held = [highlight('a', 'old')];
    const pass = globalThis.prksReconcileViewerAnnotations(viewer, () => held);
    await Promise.resolve();
    // An acknowledgement lands while the pass waits.
    held = [highlight('a', 'new')];
    loaded();
    await pass;
    assert.deepEqual(viewer.getAnnotations().map((x) => x.raw.contents), ['new']);
}

async function aDeletionAcknowledgedDuringTheLoadRemovesTheLaggingCopy() {
    const viewer = fakeViewer([]);
    let loaded;
    const load = new Promise((resolve) => {
        loaded = () => {
            // The PDF bytes lag: they still hold the deleted annotation.
            viewer.createAnnotation(0, highlight('a', 'A'));
            resolve();
        };
    });
    viewer.whenAnnotationsLoaded = () => load;
    let state = { annotations: [highlight('a', 'A')], knownAbsent: null };
    const options = { knownAbsent: () => state.knownAbsent };
    const startup = globalThis.prksReconcileViewerAnnotations(viewer, () => state.annotations, options);
    state = { annotations: [], knownAbsent: { a: 2 } };
    const ack = globalThis.prksReconcileViewerAnnotations(viewer, () => state.annotations, options);
    loaded();
    await Promise.all([startup, ack]);
    assert.deepEqual(viewer.getAnnotations().map((x) => x.raw.id), [], 'the deleted annotation is gone');
}

async function aViewerDestroyedBeforeItsLoadIsNotProjected() {
    const viewer = fakeViewer([]);
    viewer.whenAnnotationsLoaded = () => Promise.reject(new Error('viewer destroyed'));
    await assert.rejects(
        globalThis.prksReconcileViewerAnnotations(viewer, [highlight('a', 'A')]),
        /viewer destroyed/);
    assert.equal(viewer.getAnnotations().length, 0, 'nothing written');
}

(async () => {
    await aViewerDestroyedBeforeItsLoadIsNotProjected();
    await aProjectionFailsWhileTheViewerCannotListItsAnnotations();
    await aNewerProjectionRestoresWhatAnOlderOneDeleted();
    await anOverlappingProjectionEndsOnTheNewerState();
    await aUserEditMadeWhileAProjectionWaitsIsKept();
    await aUserEditMadeWhileAProjectionWaitsIsNotDeleted();
    await aUserEditMadeWhileAnEarlierDeleteWaitsIsNotDeleted();
    await aReplacedProjectionKeepsItsDeletionSeeds();
    await aReplacedProjectionKeepsADeletionSeedNamedLikeAPrototypeKey();
    await anAckReplacingAHoldingRestoreKeepsTheHold();
    await aHeldEditIsNeitherWrittenNorDeleted();
    await aLinkWithASeededIdIsNotDeleted();
    await aRequiredAnnotationALinkHoldsIsRefused();
    await aWaitingProjectionGivesWayToANewerOne();
    await aRefusedProjectionDoesNotStopTheNextOne();
    await aUserEditDuringTheReconcileIsNotUndone();
    await aRefusedEngineWriteFailsTheReconcile();
    await anAnnotationTheReaderCannotDrawIsKeptOutWithoutFailing();
    await aCopyOfAnotherKindGoesWhenTheReaderCannotDrawTheStoredOne();
    await aViewerWithoutAnnotationsReportsNothingUnshowable();
    await createUpdateIdempotent();
    await projectionWaitsForTheViewersOwnLoad();
    await aWaitingPassProjectsTheStateAfterTheLoad();
    await aDeletionAcknowledgedDuringTheLoadRemovesTheLaggingCopy();
    await updateAndManagedDelete();
    await writesAreProgrammatic();
    await neverTouchLink();
    await knownAbsentRemovesStaleDeletedMarkup();
    await aReconcileWaitsForThePdfsOwnAnnotations();
    await acknowledgedDatesReachTheViewerAsDates();
    await rollbackClearsACommentTheStoredRowNeverHad();
    console.log(checks + ' checks passed');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
