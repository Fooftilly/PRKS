#!/usr/bin/env node
'use strict';

/**
 * Markup editing in an open Work PDF: when the viewer takes edits, what an
 * edit waits for, and what becomes of one that is not saved.
 */

const { createHash } = require('node:crypto');
const {
    WORK, assert, connect, held, highlight, holdWrites, managedWrite, ok, open, run, setLiveTabs, settle, snapshotOf, stubViewer, wait,
} = require('./lib/work_pdf_page.js');

/** `answer()` sends the saved annotations to each read that waits, and to each later one. */
async function openWithHeldSnapshot(options) {
    let world = null;
    const { wait: snapshot, answer } = held(() => ok(snapshotOf(world.server)));
    world = await open({ ...options, on: { snapshot } });
    return { world, answer };
}

async function editingStartsOnlyWhenAnEditCanBeSaved() {
    const { viewer, runtime } = await open();
    assert.equal(viewer.startedIn, 'preview');
    assert.equal(viewer.enabled, true);
    assert.equal(viewer.listenersWhenEnabled, 1, 'the save listener is there before the first edit');
    assert.equal(runtime.mode, 'work');
    assert.equal(runtime.annotationPersistence.paused, false);
}

async function editingWaitsForTheSavedAnnotations() {
    for (const cachedBase of [false, true]) {
        const { world, answer } = await openWithHeldSnapshot({ cachedBase });
        assert.equal(world.viewer.enabled, false);
        await answer();
        assert.equal(world.viewer.enabled, true);
        assert.equal(world.viewer.listenersWhenEnabled, 1);
    }
}

async function aLostConnectionKeepsTheViewerAndDurableEditing() {
    const { viewer, viewers, runtime, save, queued } = await open();
    const before = viewer.switches.length;
    connect('offline');
    await settle();
    assert.deepEqual(viewer.switches.slice(before).filter((on) => !on), [], 'the tools do not blink');
    assert.equal(viewer.enabled, true);
    assert.equal(runtime.annotationPersistence.paused, true, 'no upload offline');
    await save('a', 'offline text');
    assert.deepEqual(await queued(), ['SET_PDF_ANNOTATION a']);
    connect('online');
    await settle();
    assert.equal(runtime.annotationPersistence.paused, false);
    assert.equal(viewers.length, 1);
    assert.equal(viewer.destroyed, false);
    assert.equal(viewer.listeners.length, 1, 'one save listener');
}

async function anUncachedPdfIsReadOnlyOffline() {
    const { viewer, viewers, runtime } = await open({ cached: false });
    connect('offline');
    await settle();
    assert.equal(viewer.enabled, false);
    assert.equal(runtime.mode, 'preview');
    assert.equal(runtime.annotationPersistence.paused, true);
    connect('online');
    await settle();
    assert.equal(viewer.enabled, true);
    assert.equal(runtime.annotationPersistence.paused, false);
    assert.equal(viewers.length, 1);
    assert.equal(viewer.destroyed, false);
    assert.equal(viewer.listeners.length, 1);
}

async function everyOpenPdfFollowsTheConnection() {
    const unfocused = await open({ cached: false });
    const focused = await open({ cached: false });
    setLiveTabs([unfocused.ctx, focused.ctx]);
    for (const state of ['offline', 'online']) {
        connect(state);
        await settle();
        for (const [name, { viewer, runtime }] of Object.entries({ unfocused, focused })) {
            assert.equal(viewer.enabled, state === 'online', name + ' ' + state);
            assert.equal(runtime.annotationPersistence.paused, state === 'offline', name + ' ' + state);
        }
    }
}

async function aSetupThatLosesItsConnectionStartsAgain() {
    const { world, answer } = await openWithHeldSnapshot({ cached: false });
    connect('offline');
    await settle();
    await answer();
    assert.ok(!world.runtime.annotationPersistence, 'no worker after the connection is gone');
    assert.equal(world.viewer.listeners.length, 0);
    connect('online');
    await settle();
    assert.equal(world.viewer.enabled, true);
    assert.equal(world.viewer.listeners.length, 1);
    assert.equal(world.viewer.destroyed, false);
}

async function aSlowOfflineAnswerDoesNotLockTheReconnectedPage() {
    const { world, answer } = await openWithHeldSnapshot({ cached: false });
    const lookup = held(caches.open);
    global.caches = { open: lookup.wait };
    connect('offline');
    await answer();
    const again = held(async () => ok(snapshotOf(world.server)));
    world.on.snapshot = again.wait;
    connect('online');
    await settle();
    await lookup.answer();
    await again.answer();
    assert.equal(world.viewer.enabled, true);
    assert.equal(world.viewer.listeners.length, 1);
}

async function aSetupBelongsToOneViewer() {
    const { world, answer } = await openWithHeldSnapshot();
    world.runtime.viewer = stubViewer({ mode: 'preview' }, []);
    world.runtime.viewerSetupToken += 1;
    await answer();
    assert.ok(!world.runtime.annotationPersistence);
    assert.equal(world.viewer.listeners.length, 0);
}

async function aSavedCommentIsQueuedAndTheBaseStays() {
    const { runtime, viewer, save, queued, failed } = await open();
    const base = JSON.stringify(runtime.annotationCache.items);
    await save('a', 'second');
    assert.equal(viewer.text('a'), 'second');
    assert.deepEqual(await queued(), ['SET_PDF_ANNOTATION a']);
    assert.equal(JSON.stringify(runtime.annotationCache.items), base);
    assert.equal(failed(), false);
    assert.equal(runtime.annotationPopup.comment, 'second');
}

async function aRefusedCommentStaysUnsavedUntilItsPopupCloses() {
    for (const refusal of ['throws', 'locked']) {
        const { runtime, viewer, save, failed, status } = await open();
        if (refusal === 'throws') viewer.throws = true;
        else viewer.enabled = false;
        await save('a', 'lost');
        assert.equal(failed(), true, refusal);
        assert.equal(status(), 'Could not save locally');
        await runtime.flushAnnotations();
        await settle();
        assert.equal(failed(), true, refusal + ': an upload does not save the comment');
        runtime.closeAnnotationPopup('a');
        await settle();
        assert.equal(failed(), false, refusal);
        assert.equal(status(), 'work.annotations.saved');
    }
}

async function anEditTheViewerNeverCommitsIsReported() {
    const { viewer, save, failed } = await open();
    viewer.commits = false;
    await save('a', 'uncommitted');
    await wait(9900);
    assert.equal(failed(), false);
    await wait(200);
    assert.equal(failed(), true);
}

async function aCommittedEditIsNotReportedLater() {
    const { save, failed } = await open();
    await save('a', 'committed');
    await wait(10100);
    assert.equal(failed(), false);
}

async function aProjectionKeepsEditsThatStillWait() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    await world.save('b', 'b1');
    await release();
    assert.equal(world.viewer.text('b'), 'b1', 'another annotation waits');
    await release();
    assert.deepEqual([world.viewer.text('a'), world.viewer.text('b')], ['a1', 'b1']);
    assert.equal(world.failed(), false);
}

async function aSecondEditOfOneAnnotationSurvivesTheFirstWrite() {
    for (const outcome of ['save', 'fail']) {
        const world = await open();
        const release = holdWrites(world);
        await world.save('a', 'a1');
        await world.save('a', 'a2');
        await release(outcome);
        assert.equal(world.viewer.text('a'), 'a2', outcome);
        await release();
        assert.equal(world.viewer.text('a'), 'a2', outcome);
        assert.equal(world.failed(), false, outcome);
    }
}

async function aFailedWriteRollsBackOnlyItsOwnAnnotation() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    world.viewer.commits = false;
    await world.save('b', 'b1');
    await release('fail');
    assert.equal(world.viewer.text('a'), 'first');
    assert.equal(world.viewer.text('b'), 'b1', 'an edit without its commit yet');
}

async function aFailedCommentIsSavedOnlyByAWriteThatCarriesIt() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    await release('fail');
    assert.equal(world.failed(), true);
    await world.viewer.updateAnnotation('a', { color: '#00ff00' });
    await release();
    assert.equal(world.failed(), true, 'a colour change saves the old comment');
    await world.viewer.updateAnnotation('b', { color: '#00ff00' });
    await release();
    assert.equal(world.failed(), true, 'another annotation');
    await world.save('a', 'a1');
    await release();
    assert.equal(world.failed(), false);
}

async function aFailureAfterItsPopupClosedEndsWithTheNextSavedEdit() {
    const world = await open();
    const release = holdWrites(world);
    await world.save('a', 'a1');
    world.runtime.closeAnnotationPopup('a');
    await release('fail');
    assert.equal(world.failed(), true);
    await world.save('b', 'b1');
    await release();
    assert.equal(world.failed(), false);
}

async function markupThatWasNeverSavedStaysUnsavedWhileItIsOnThePage() {
    const imported = [highlight('imported', 'from the file')];
    const world = await open({ imported });
    const release = holdWrites(world);
    await world.save('imported', 'new text');
    await release('fail');
    world.runtime.closeAnnotationPopup('imported');
    assert.equal(world.runtime.annotationUnsaved('imported'), true);
    assert.equal(world.failed(), true);
    await world.viewer.deleteAnnotation('imported');
    await release();
    assert.equal(world.runtime.annotationUnsaved('imported'), false);
    assert.equal(world.failed(), false);
}

async function unsavedMarkupThatLeftThePageIsForgottenWhenItsDeleteFails() {
    const world = await open({ imported: [highlight('imported', 'from the file')] });
    const release = holdWrites(world);
    await world.save('imported', 'new text');
    await release('fail');
    world.runtime.closeAnnotationPopup('imported');
    await world.viewer.deleteAnnotation('imported');
    await release('fail');
    assert.equal(world.runtime.annotationUnsaved('imported'), false);
}

async function anEditOfMarkupThatIsQueuedIsNoCreate() {
    const world = await open();
    await world.viewer.createAnnotation(0, highlight('new', 'created'));
    await settle();
    assert.deepEqual(await world.queued(), ['CREATE_PDF_ANNOTATION new']);
    const release = holdWrites(world);
    await world.save('new', 'edited');
    await release('fail');
    assert.equal(world.viewer.text('new'), 'created');
    assert.equal(world.runtime.annotationUnsaved('new'), false);
}

async function aReconnectKeepsEditsThatStillWait() {
    const world = await open();
    holdWrites(world);
    await world.save('a', 'a1');
    connect('offline');
    await settle();
    connect('online');
    await wait(500);
    assert.equal(world.viewer.text('a'), 'a1');
}

async function aReplacedViewerSavesNothing() {
    const world = await open();
    const old = world.viewer;
    world.runtime.viewer = stubViewer({ mode: 'work' }, []);
    world.runtime.viewerSetupToken += 1;
    await old.updateAnnotation('a', { contents: 'late', custom: { prksComment: 'late' } });
    await settle();
    assert.deepEqual(await world.queued(), []);
}

async function anAcknowledgementKeepsEditsThatStillWait() {
    const world = await open();
    holdWrites(world);
    await world.save('a', 'a1');
    global.prksApplyPdfAnnotationAckToLiveRuntimes({
        work_id: WORK, annotation_id: 'b', present: true, annotation: highlight('b', 'from the server'),
        server_revision: 2, changed: true, canonical_annotation_set_revision: 2,
    });
    await settle();
    assert.equal(world.viewer.text('b'), 'from the server');
    assert.equal(world.viewer.text('a'), 'a1');
}

const CLAIM = { id: 'claim', name: 'Claim', icon: 'flag', color: '#86efac' };

const EDITS = {
    comment: (world) => { world.popup('a'); return window.savePdfAnnotationComment(world.ctx, 'edited', { annId: 'a' }); },
    meaning: (world) => { world.popup('a'); return window.savePdfAnnotationMeaning(world.ctx, CLAIM, { annId: 'a' }); },
    'popup delete': (world) => { world.popup('a'); return window.deletePdfAnnotationFromEditor(world.ctx, { annId: 'a' }); },
    'drawer delete': (world) => window.deletePdfAnnotationFromList(world.ctx, 'a'),
};

async function anEditWaitsForTheRunningExport() {
    for (const [name, edit] of Object.entries(EDITS)) {
        const world = await open();
        assert.equal(managedWrite.prksBeginAnnotationMaterializationGate(world.runtime), true);
        const done = edit(world);
        await wait(100);
        assert.deepEqual(world.viewer.userWrites, [], name);
        assert.equal(world.confirms, name.endsWith('delete') ? 1 : 0, name + ': the question does not wait');
        managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
        await wait(50);
        await done;
        assert.equal(world.viewer.userWrites.length, 1, name);
    }
}

/** An export can end and the next one begin in the few microtasks in which the edit resumes. */
async function anEditNeverWritesIntoAnExportThatBeginsAgain() {
    for (const [name, edit] of Object.entries(EDITS)) {
        for (let steps = 0; steps < 12; steps += 1) {
            const world = await open();
            const during = [];
            for (const write of ['updateAnnotation', 'deleteAnnotation']) {
                const real = world.viewer[write];
                world.viewer[write] = (...args) => {
                    const before = world.viewer.userWrites.length;
                    const answer = real(...args);
                    if (world.viewer.userWrites.length > before) during.push(world.runtime._annotationMaterializing);
                    return answer;
                };
            }
            managedWrite.prksBeginAnnotationMaterializationGate(world.runtime);
            const done = edit(world);
            await wait(5);
            managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
            for (let step = 0; step < steps; step += 1) await null;
            managedWrite.prksBeginAnnotationMaterializationGate(world.runtime);
            await wait(5);
            managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
            await done;
            assert.deepEqual(during, [false], name + ' after ' + steps + ' steps');
        }
    }
}

async function aNewMeaningKeepsTheCommentAndTheOtherFields() {
    const { viewer, ctx, popup, queued } = await open();
    const held = () => viewer.getAnnotation('a').raw;
    const comment = held().contents;
    const color = held().color;
    popup('a');
    await window.savePdfAnnotationMeaning(ctx, CLAIM, { annId: 'a' });
    assert.equal(held().custom.prksMeaning, 'claim');
    assert.deepEqual([held().color, held().strokeColor, held().contents], ['#86efac', '#86efac', comment]);
    await window.savePdfAnnotationMeaning(ctx, CLAIM, { annId: 'a' });
    assert.equal(viewer.userWrites.length, 1, 'the same meaning again writes nothing');
    await window.savePdfAnnotationMeaning(ctx, null, { annId: 'a' });
    assert.equal(Object.hasOwn(held().custom || {}, 'prksMeaning'), false);
    assert.equal(held().color, '#86efac', 'without a meaning the color stays');
    assert.notEqual(color, held().color);
    await settle();
    assert.deepEqual(await queued(), ['SET_PDF_ANNOTATION a']);
}

async function aReadOnlyPageRefusesEveryEdit() {
    const locks = {
        'not allowed': (runtime) => { runtime.annotationMutationAllowed = false; },
        'no durable queue': (runtime) => { runtime.annotationMutationDurable = false; },
        'a catch-up projection': (runtime) => { runtime._annotationCatchUpBlocksMutation = true; },
        'an export hand-off that never ends': (runtime) => { runtime._annotationMaterializationHandoff = true; },
        'an export that never ends': (runtime) => { runtime._annotationMaterializing = true; },
    };
    for (const [lock, set] of Object.entries(locks)) {
        for (const [name, edit] of Object.entries(EDITS)) {
            const world = await open();
            set(world.runtime);
            const done = edit(world);
            await wait(lock.endsWith('never ends') ? 30100 : 50);
            await done;
            assert.deepEqual(world.viewer.userWrites, [], name + ' with ' + lock);
        }
    }
}

async function aPageThatLocksWhileTheEditWaitsRefusesIt() {
    for (const [name, edit] of Object.entries(EDITS)) {
        const world = await open();
        managedWrite.prksBeginAnnotationMaterializationGate(world.runtime);
        const done = edit(world);
        await wait(50);
        world.runtime.annotationMutationAllowed = false;
        managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
        await wait(50);
        await done;
        assert.deepEqual(world.viewer.userWrites, [], name);
    }
}

async function aDeleteReachesOnlyTheViewerItWasAskedIn() {
    for (const name of ['popup delete', 'drawer delete']) {
        const world = await open();
        const next = stubViewer({ mode: 'work' }, [highlight('a', 'first')]);
        world.onConfirm = () => { world.runtime.viewer = next; return true; };
        await EDITS[name](world);
        assert.deepEqual([world.viewer.userWrites, next.userWrites], [[], []], name);
    }
}

/** The globals in `fakes` stand while `run` does. */
async function withGlobals(fakes, run) {
    const before = Object.keys(fakes).map((name) => [name, global[name]]);
    Object.assign(global, fakes);
    try {
        await run();
    } finally {
        for (const [name, value] of before) global[name] = value;
    }
}

const EXPORT_SHA256 = createHash('sha256').update(Buffer.from([37, 80, 68, 70])).digest('hex');
const PAGES = (assetId) => ({ value: { asset_id: assetId, content_url: '/api/assets/' + assetId + '/content' } });

/** Opens the PDF with annotations that its file does not have yet, then exports it. The server answers with `saved`. */
async function openAndExport(saved) {
    const world = await open({ server: { revision: 2 }, on: { pdf: () => ok({ pdf_missing_annotation_ids: [], ...saved }) } });
    global.prksOfflinePdfCacheName = async () => null;
    void world.runtime._flushAnnotationsImpl();
    await wait(1000);
    return world;
}

async function aReplacementViewerKeepsTheControlsOfTheReader() {
    const reads = [];
    const opened = [];
    const captured = [];
    await withGlobals({
        prksReadAssetPages: async (assetId) => { reads.push(assetId); return PAGES(assetId); },
        prksPageLabels: {
            watch: (_work, show) => { show(['i', 'ii']); return () => {}; },
            open: (work, info) => opened.push([work.id, info.pageNumber]),
        },
        prksPassageCaptureFromSelection: (work, source) => ({ work, asset_id: source.asset_id }),
        prksCreatePassageDurably: async (capture) => { captured.push([capture.work, capture.asset_id]); },
    }, async () => {
        const world = await openAndExport({ file_path: '/api/assets/AS-2/content' });
        assert.equal(world.viewers.length, 2, 'the file at the new key opens in a new viewer');
        assert.deepEqual(reads, ['AS-1', 'AS-2'], 'each viewer reads its own document once');
        for (const viewer of world.viewers) {
            assert.equal(viewer.options.passageCaptureLabel, 'passages.capture.action');
            assert.equal(viewer.options.passageCaptureBusyLabel, 'passages.capture.busy');
            assert.equal(viewer.options.toolbarLabels.nextPage, 'pdfViewer.nextPage');
            assert.deepEqual(viewer.labels, ['i', 'ii']);
            viewer.options.onPageLabelsRequest({ pageNumber: 3 });
            assert.deepEqual(opened.pop(), [WORK, 3]);
            assert.equal(await viewer.options.onPassageCaptureRequest()({ text: 'words' }), true);
            assert.deepEqual(captured.pop(), [WORK, 'AS-2'], 'a capture names the document the reader shows');
        }
    });
}

async function labelsThatChangeReachTheOpenReaderAndItsAnnotationList() {
    let show = null;
    await withGlobals({ prksPageLabels: { watch: (_work, fn) => { show = fn; return () => {}; } } }, async () => {
        const world = await open();
        const before = world.painted.length;
        show(['i', 'ii']);
        assert.deepEqual(world.viewer.labels, ['i', 'ii']);
        assert.equal(world.painted.length, before + 1);
        show(null);
        assert.equal(world.viewer.labels, null);
    });
}

async function aHiddenPageDoesNotMoveTheRememberedPosition() {
    const { viewer, runtime } = await open();
    viewer.options.onPageChange({ pageNumber: 3, pageCount: 9 });
    assert.equal(runtime.pageSession.pageNumber, 3);
    document.visibilityState = 'hidden';
    viewer.options.onPageChange({ pageNumber: 7, pageCount: 9 });
    document.visibilityState = 'visible';
    assert.equal(runtime.pageSession.pageNumber, 3);
}

async function aStoredExportKeepsTheDocumentUntilItIsReadAgain() {
    const answers = [];
    const read = () => new Promise((resolve) => { answers.push(resolve); });
    await withGlobals({
        prksReadAssetPages: async (assetId) => (answers.length ? read() : (answers.push(null), PAGES(assetId))),
    }, async () => {
        const world = await openAndExport({ file_path: '/api/assets/AS-2/content', export_sha256: EXPORT_SHA256 });
        assert.equal(world.viewers.length, 1, 'the viewer already shows these bytes');
        assert.equal(answers.length, 2, 'the document is read again after the export');
        assert.equal(world.runtime.passageSource.asset_id, 'AS-1');
        answers[1](PAGES('AS-2'));
        await settle();
        assert.equal(world.runtime.passageSource.asset_id, 'AS-2');
    });
}

void run('Work PDF editing', [
    editingStartsOnlyWhenAnEditCanBeSaved,
    editingWaitsForTheSavedAnnotations,
    aLostConnectionKeepsTheViewerAndDurableEditing,
    anUncachedPdfIsReadOnlyOffline,
    everyOpenPdfFollowsTheConnection,
    aSetupThatLosesItsConnectionStartsAgain,
    aSlowOfflineAnswerDoesNotLockTheReconnectedPage,
    aSetupBelongsToOneViewer,
    aSavedCommentIsQueuedAndTheBaseStays,
    aRefusedCommentStaysUnsavedUntilItsPopupCloses,
    anEditTheViewerNeverCommitsIsReported,
    aCommittedEditIsNotReportedLater,
    aProjectionKeepsEditsThatStillWait,
    aSecondEditOfOneAnnotationSurvivesTheFirstWrite,
    aFailedWriteRollsBackOnlyItsOwnAnnotation,
    aFailedCommentIsSavedOnlyByAWriteThatCarriesIt,
    aFailureAfterItsPopupClosedEndsWithTheNextSavedEdit,
    markupThatWasNeverSavedStaysUnsavedWhileItIsOnThePage,
    unsavedMarkupThatLeftThePageIsForgottenWhenItsDeleteFails,
    anEditOfMarkupThatIsQueuedIsNoCreate,
    anAcknowledgementKeepsEditsThatStillWait,
    aReconnectKeepsEditsThatStillWait,
    aReplacedViewerSavesNothing,
    anEditWaitsForTheRunningExport,
    anEditNeverWritesIntoAnExportThatBeginsAgain,
    aNewMeaningKeepsTheCommentAndTheOtherFields,
    aReadOnlyPageRefusesEveryEdit,
    aPageThatLocksWhileTheEditWaitsRefusesIt,
    aDeleteReachesOnlyTheViewerItWasAskedIn,
    aReplacementViewerKeepsTheControlsOfTheReader,
    labelsThatChangeReachTheOpenReaderAndItsAnnotationList,
    aHiddenPageDoesNotMoveTheRememberedPosition,
    aStoredExportKeepsTheDocumentUntilItIsReadAgain,
]);
