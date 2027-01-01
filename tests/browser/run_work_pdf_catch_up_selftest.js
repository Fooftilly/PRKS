#!/usr/bin/env node
'use strict';

/**
 * How an open Work PDF follows the server's annotation set and writes it into
 * its PDF file. The markup tools stay locked from the moment newer annotations
 * are read until the page shows them, and through the export that follows.
 */

const {
    FILE, SOURCE, WORK, assert, connect, held, highlight, holdWrites, managedWrite, ok, open, refused, run, serverOf, settle, snapshotOf, wait,
} = require('./lib/work_pdf_page.js');

/** The viewer lists the file's own annotations only after `show()`. */
function slowViewer() {
    let show = null;
    const loaded = new Promise((resolve) => { show = resolve; });
    return { whenAnnotationsLoaded: () => loaded, show: async () => { show(); await settle(); } };
}

/** Another device changes the set: the file still holds the older one. */
function changeElsewhere(world, items, fields) {
    Object.assign(world.server, { items, revision: world.server.revision + 1, ...fields });
}

function operation(kind, id, fields) {
    return { op_id: 'op-' + id, operation: kind + '_PDF_ANNOTATION', entity_type: 'work', entity_id: WORK, payload: { annotation_id: id }, base_revision: 1, ...fields };
}

function acknowledged(id, annotation, revision) {
    return {
        code: 'ACKNOWLEDGED', work_id: WORK, annotation_id: id, changed: true, annotation, present: !!annotation,
        server_revision: annotation ? revision : 2, canonical_annotation_set_revision: 2,
    };
}

async function theListShowsTheSavedSetBeforeTheViewerCanDrawIt() {
    for (const [items, shown] of [[[], ''], [[highlight('a', 'first')], 'a']]) {
        const viewer = slowViewer();
        const world = await open({ items, viewer });
        assert.equal(world.runtime.annotationList.published, true);
        assert.equal(world.painted.at(-1), shown);
        await viewer.show();
    }
}

async function aPendingDeleteStaysOutOfTheList() {
    const world = await open();
    await world.viewer.deleteAnnotation('a');
    await settle();
    assert.deepEqual(await world.queued(), ['DELETE_PDF_ANNOTATION a']);
    world.painted.length = 0;
    world.notify({});
    await settle();
    assert.ok(world.sent('snapshot').length > 1);
    assert.deepEqual([...new Set(world.painted)], ['b']);
}

async function theToolsStayLockedUntilNewerAnnotationsShow() {
    const world = await open({ cached: false });
    changeElsewhere(world, [highlight('a', 'theirs')], { materialized: 2 });
    const { whenAnnotationsLoaded, show } = slowViewer();
    world.viewer.whenAnnotationsLoaded = whenAnnotationsLoaded;
    world.notify({});
    await settle();
    connect('offline');
    await settle();
    connect('online');
    await settle();
    assert.equal(world.viewer.enabled, false, 'a reconnect meanwhile does not unlock');
    assert.equal(world.viewer.text('a'), 'first');
    await show();
    await wait(400);
    assert.equal(world.viewer.text('a'), 'theirs');
    assert.equal(world.viewer.text('b'), null);
    assert.equal(world.viewer.enabled, true);
}

async function aFailedReadGivesTheToolsBack() {
    const world = await open();
    world.on.snapshot = () => refused(503);
    world.notify({});
    await settle();
    assert.equal(world.viewer.switches.at(-2), false);
    assert.equal(world.viewer.enabled, true);
}

async function theToolsStayLockedBetweenCatchUpAndExport() {
    const world = await open({ cached: false });
    const release = holdWrites(world);
    const post = held(() => ok({ file_path: FILE }));
    world.on.pdf = post.wait;
    await world.save('b', 'mine');
    changeElsewhere(world, [highlight('a', 'theirs'), highlight('b', 'other')]);
    const before = world.viewer.switches.length;
    world.notify({});
    await settle();
    assert.equal(world.viewer.text('a'), 'theirs');
    connect('offline');
    await settle();
    connect('online');
    await settle();
    assert.equal(world.sent('pdf').length, 0, 'the export waits for the running save');
    assert.deepEqual(world.viewer.switches.slice(before).filter(Boolean), [], 'no gap in the lock');
    await release();
    assert.equal(world.sent('pdf').length, 0, 'a change the server does not have stays out of the file');
    assert.equal(world.viewer.enabled, true);
    assert.equal(world.viewer.text('b'), 'mine');
}

async function anAcknowledgementReachesThePageWhenTheReadFails() {
    const cases = [
        ['CREATE', 'c', highlight('c', 'new'), 1, 'a,b,c'],
        ['SET', 'a', highlight('a', 'saved'), 2, 'a,b'],
        ['DELETE', 'a', null, 2, 'b'],
    ];
    for (const [kind, id, annotation, revision, shown] of cases) {
        const world = await open();
        world.on.snapshot = () => refused(503);
        world.notify({ op: operation(kind, id), acknowledged: acknowledged(id, annotation, revision) });
        await settle();
        assert.equal(world.painted.at(-1).split(',').sort().join(), shown, kind);
        assert.equal(world.viewer.text(id), annotation && annotation.contents, kind);
    }
}

async function markupOfTheFileThatAnotherTabDeletedLeavesThePage() {
    const world = await open({ imported: [highlight('imported', 'from the file')] });
    world.on.snapshot = () => refused(503);
    world.notify({ op: operation('DELETE', 'imported'), acknowledged: acknowledged('imported', null) });
    await settle();
    assert.equal(world.viewer.text('imported'), null);
}

async function anotherWorksAcknowledgementStartsACatchUp() {
    const world = await open();
    await world.save('b', 'mine');
    const before = world.sent('snapshot').length;
    world.notify({ op: operation('SET', 'a'), acknowledged: acknowledged('a', highlight('a', 'saved'), 2) });
    await settle();
    assert.equal(world.sent('snapshot').length, before, 'this Work still has a change to send');
    world.notify({ op: operation('SET', 'z', { entity_id: 'W-2' }), acknowledged: { ...acknowledged('z', highlight('z', ''), 2), work_id: 'W-2' } });
    await settle();
    assert.equal(world.sent('snapshot').length, before + 1);
}

async function theReadSetIsKeptForAnOfflineReload() {
    global.prksOfflineReadMark = async () => 'before the read';
    const kept = [];
    const world = await open();
    global.prksOfflineCacheServerEntity = async (type, id, value, mark) => { kept.push([type, id, value, mark]); };
    world.notify({});
    await settle();
    delete global.prksOfflineReadMark;
    assert.deepEqual(kept, [['work-annotations-snapshot', WORK, snapshotOf(world.server), 'before the read']]);
    const first = await open();
    assert.deepEqual(first.published.value, snapshotOf(first.server), 'the first read too');
}

async function aFailedFirstReadIsTriedAgain() {
    const failures = {
        status: () => refused(503),
        network: () => { throw new TypeError('Failed to fetch'); },
    };
    for (const [name, answer] of Object.entries(failures)) {
        const world = await open({ on: { snapshot: answer } });
        assert.equal(world.viewer.enabled, false, name);
        delete world.on.snapshot;
        await wait(400);
        assert.equal(world.viewer.enabled, true, name);
        await world.save('a', 'after the retry');
        assert.deepEqual(await world.queued(), ['SET_PDF_ANNOTATION a'], name);
    }
}

async function anAnswerWithoutASetIsNoBase() {
    const world = await open({ on: { snapshot: () => ok({}) } });
    assert.equal(world.viewer.enabled, false);
    delete world.on.snapshot;
    await wait(400);
    assert.equal(world.viewer.enabled, true, 'the read is tried again');
}

async function aRefusedReadThenOfflineEditsTheCachedSet() {
    for (const cachedBase of [true, false]) {
        const world = await open({ cachedBase, on: { snapshot: () => refused(503) } });
        assert.equal(world.viewer.enabled, false, 'no edit before a base is held');
        connect('offline');
        await settle();
        assert.equal(world.viewer.enabled, cachedBase, 'offline, with a cached set: ' + cachedBase);
        if (!cachedBase) continue;
        await world.save('a', 'edited offline');
        const [edit] = await world.store.listOperations();
        assert.equal(edit.operation, 'SET_PDF_ANNOTATION', 'an existing annotation is not created again');
        assert.equal(edit.base_revision, 1);
    }
}

async function theCachedSetOfAnotherMainFileIsNoBase() {
    const world = await open({ cachedBase: true, on: { snapshot: () => refused(503) } });
    changeElsewhere(world, [highlight('a', 'of the file before')], { path: '/api/assets/AS-0/content' });
    connect('offline');
    await settle();
    assert.ok(!world.runtime.annotationBaseReady);
    assert.equal(world.viewer.enabled, false);
    assert.equal(world.viewer.text('a'), 'first');
}

async function aNewerCachedSetIsShownBeforeItIsEdited() {
    for (const shows of [true, false]) {
        const world = await open({ cachedBase: true, on: { snapshot: () => refused(503) } });
        changeElsewhere(world, [highlight('a', 'theirs')], { materialized: 2 });
        const { whenAnnotationsLoaded, show } = slowViewer();
        world.viewer.whenAnnotationsLoaded = shows ? whenAnnotationsLoaded
            : async () => { throw new Error('not drawn'); };
        connect('offline');
        await settle();
        assert.equal(world.viewer.enabled, false, 'no edit before the set shows');
        if (shows) await show();
        await settle();
        assert.equal(world.viewer.enabled, shows);
        if (shows) assert.equal(world.viewer.text('a'), 'theirs');
    }
}

async function anOfflineAnswerThatComesLateDoesNotEndTheEditingOnline() {
    const first = held(() => refused(503));
    const world = await open({ on: { snapshot: first.wait } });
    connect('offline');
    await first.answer();
    assert.equal(world.viewer.enabled, false);
    const openCache = global.caches.open;
    const slow = held(openCache);
    const second = held(() => ok(snapshotOf(world.server)));
    world.on.snapshot = second.wait;
    global.caches.open = slow.wait;
    connect('offline');
    await settle();
    connect('online');
    await settle();
    await slow.answer();
    global.caches.open = openCache;
    await second.answer();
    await wait(400);
    assert.equal(world.viewer.enabled, true);
}

async function anUnreadableQueueKeepsTheCachedSetReadOnly() {
    const world = await open({ cachedBase: true, on: { snapshot: () => refused(503) } });
    const list = world.store.listOperations;
    world.store.listOperations = async () => { throw new Error('unreadable'); };
    connect('offline');
    await settle();
    assert.equal(world.viewer.enabled, false, 'a change of another tab can be missing');
    world.store.listOperations = list;
    delete world.on.snapshot;
    connect('online');
    await wait(400);
    assert.equal(world.viewer.enabled, true);
}

async function aRecoveredSetIsShownBeforeItIsEdited() {
    for (const shows of [true, false]) {
        const world = await open({ on: { snapshot: () => refused(503) } });
        changeElsewhere(world, [highlight('a', 'theirs')], { materialized: 2 });
        const { whenAnnotationsLoaded, show } = slowViewer();
        world.viewer.whenAnnotationsLoaded = shows ? whenAnnotationsLoaded
            : async () => { throw new Error('not drawn'); };
        let reads = 0;
        world.on.snapshot = () => (reads++ ? refused(503) : ok(snapshotOf(world.server)));
        await wait(400);
        assert.equal(world.viewer.enabled, false, 'no edit before the set shows');
        if (shows) await show();
        await settle();
        assert.equal(world.viewer.enabled, shows, 'the read after the recovered one fails');
        if (shows) assert.equal(world.viewer.text('a'), 'theirs');
    }
}

async function aCachedSetThatDoesNotShowAtTheFirstOpenIsReadOnly() {
    const viewer = { whenAnnotationsLoaded: async () => { throw new Error('not drawn'); } };
    const world = await open({
        viewer,
        cachedBase: true,
        beforeTimer: () => connect('offline'),
        on: { snapshot: () => { throw new TypeError('Failed to fetch'); } },
    });
    assert.equal(world.viewer.enabled, false);
    delete world.on.snapshot;
    world.viewer.whenAnnotationsLoaded = async () => {};
    connect('online');
    await wait(400);
    assert.equal(world.viewer.enabled, true);
}

async function markupOfAnOlderFileIsNotAdopted() {
    const imported = [highlight('imported', 'from the file')];
    assert.equal((await open({ imported })).sent('adopt').length, 1, 'a file that holds the set');
    assert.equal((await open({ imported, server: { revision: 2 } })).sent('adopt').length, 0, 'an older file');
}

async function anAnnotationDeletedElsewhereLeavesThePage() {
    const imported = [highlight('gone', 'still in the file')];
    const world = await open({ imported, server: { knownAbsent: { gone: 2 } } });
    assert.equal(world.viewer.text('gone'), null);
    assert.equal(world.viewer.text('a'), 'first');
    const offline = await open({
        imported,
        cachedBase: true,
        server: { revision: 3, knownAbsent: { gone: 2 } },
        beforeTimer: () => connect('offline'),
        on: { snapshot: () => { throw new TypeError('Failed to fetch'); } },
    });
    assert.equal(offline.viewer.text('gone'), null, 'offline, from the cached set');
    assert.equal(offline.viewer.text('a'), 'first', 'offline, from the cached set');
}

/** Opens a page whose file is behind the set, with the export answered by `pdf`. */
async function openBehind(pdf, options = {}) {
    return open({ ...options, server: { revision: 2, ...options.server }, on: { pdf } });
}

async function theExportHoldsTheAcknowledgedSet() {
    const post = held(() => ok({ file_path: FILE }));
    const world = await openBehind(post.wait);
    const [request] = world.sent('pdf');
    assert.equal(request.url, `/api/works/${WORK}/pdf?materialized_annotation_set_revision=2&asset_id=AS-1&source_sha256=${SOURCE}`);
    assert.equal(world.viewer.enabled, false, 'no edit while the file is written');
    const list = world.runtime.annotationList;
    let gateHeld = null;
    const { setMutationEnabled } = world.viewer;
    world.viewer.setMutationEnabled = (on) => {
        setMutationEnabled(on);
        if (on) queueMicrotask(() => { gateHeld = world.runtime._annotationMaterializing; });
    };
    await post.answer();
    assert.equal(world.viewer.enabled, true);
    assert.equal(gateHeld, false, 'an edit never finds the tools on and the save refused');
    assert.equal(world.runtime.annotationList, list, 'the list is not drawn again');
    assert.equal(world.sent('pdf').length, 1);
}

async function theExportFollowsTheOneThatRuns() {
    const world = await open();
    const release = holdWrites(world);
    await world.viewer.updateAnnotation('a', { color: '#00ff00' });
    changeElsewhere(world, [highlight('a', 'theirs')]);
    world.notify({});
    await settle();
    managedWrite.prksBeginAnnotationMaterializationGate(world.runtime);
    await release('fail');
    assert.equal(world.sent('pdf').length, 0);
    managedWrite.prksEndAnnotationMaterializationGate(world.runtime);
    await wait(50);
    assert.equal(world.sent('pdf').length, 1);
    assert.equal(world.viewer.enabled, true);
}

async function aRepeatedExportLocksTheTools() {
    const post = held(() => ok({ file_path: FILE }));
    const world = await openBehind(() => refused(500));
    assert.equal(world.viewer.enabled, true, 'a refused file does not stop the reader');
    world.on.pdf = post.wait;
    await wait(3000);
    assert.equal(world.sent('pdf').length, 2);
    assert.equal(world.viewer.enabled, false);
    await post.answer();
    assert.equal(world.viewer.enabled, true);
}

function saveInAnotherTab(world) {
    return world.store.savePdfAnnotation(WORK, { annotation_id: 'a', annotation: highlight('a', 'other tab') },
        { annotation_id: 'a', present: true, revision: 1, annotation: highlight('a', 'first') });
}

async function aChangeOfAnotherTabStaysOutOfTheFile() {
    const world = await openBehind(() => refused(500));
    const { whenAnnotationsLoaded, show } = slowViewer();
    world.viewer.whenAnnotationsLoaded = whenAnnotationsLoaded;
    await wait(2500);
    assert.ok(await saveInAnotherTab(world));
    await show();
    assert.equal(world.sent('pdf').length, 1, 'no second file');
}

async function aFileIsNotWrittenFromAPageThatCannotShowTheSet() {
    const world = await open();
    const release = holdWrites(world);
    await world.viewer.updateAnnotation('b', { color: '#00ff00' });
    changeElsewhere(world, [highlight('a', 'theirs')]);
    world.notify({});
    await settle();
    world.viewer.whenAnnotationsLoaded = async () => { throw new Error('the file cannot be read'); };
    await release('fail');
    assert.equal(world.sent('pdf').length, 0);
}

const NEW_FILE = '/api/assets/AS-2/content';

async function aFileThatIsNotThisExportOpensAgain() {
    const world = await openBehind(() => ok({ file_path: NEW_FILE }), {
        server: { items: [highlight('a', 'theirs')], knownAbsent: { b: 2 } },
    });
    const [first, second] = world.viewers;
    assert.equal(world.runtime.viewer, second);
    assert.equal(world.runtime.work.file_path, NEW_FILE);
    assert.ok(second.options.src.startsWith(NEW_FILE + '?'));
    assert.equal(first.destroyed, true);
    assert.equal(first.listeners.length, 0);
    assert.equal(second.text('a'), 'theirs');
    assert.equal(second.text('b'), null);
    assert.equal(second.enabled, true);
    assert.equal(second.listeners.length, 1);
    await world.save('a', 'mine');
    assert.deepEqual(await world.queued(), ['SET_PDF_ANNOTATION a'], 'edits are still saved');
    second.options.onAnnotationDrawerToggle();
    assert.equal(world.runtime.readAnnotationDrawer().open, true);
    assert.equal(second.drawerOpen, true);
    first.options.onAnnotationDrawerToggle();
    assert.equal(world.runtime.readAnnotationDrawer().open, true, 'the replaced viewer has no say');
}

async function theReopenedFileKeepsThePageAndTheOpenList() {
    const post = held(() => ok({ file_path: NEW_FILE }));
    const world = await openBehind(post.wait);
    world.viewer.options.onAnnotationDrawerToggle();
    world.runtime.pageSession.pageNumber = 5;
    await post.answer();
    assert.equal(world.viewers.length, 2);
    assert.equal(world.viewers[1].startedIn, 'preview', 'the export still holds the tools');
    assert.equal(world.viewers[1].options.initialPage, 5);
    assert.equal(world.viewers[1].drawerOpen, true);
}

async function aFileThatDoesNotOpenKeepsThePageReadOnly() {
    const post = held(() => ok({ file_path: NEW_FILE }));
    const world = await openBehind(post.wait);
    world.onMount = () => { throw new Error('the file did not open'); };
    const before = world.viewer.switches.length;
    await post.answer();
    assert.equal(world.status(), 'Materialization failed');
    world.cached.clear();
    connect('offline');
    await settle();
    connect('online');
    await settle();
    assert.equal(world.runtime.viewer, world.viewer);
    assert.equal(world.viewer.destroyed, false);
    assert.deepEqual(world.viewer.switches.slice(before).filter(Boolean), [], 'an edit would reach the old file');
    world.onMount = null;
    await wait(500);
    assert.equal(world.runtime.viewer, world.viewers.at(-1));
    assert.equal(world.runtime.viewer.enabled, true);
}

async function aViewerMountedDuringACatchUpWaitsForTheSet() {
    const world = await open({
        onMount: (count) => { if (count === 1) throw new Error('the file did not open'); },
    });
    world.on.pdf = () => {
        world.server.path = NEW_FILE;
        return ok({ file_path: NEW_FILE });
    };
    changeElsewhere(world, [highlight('a', 'theirs')]);
    world.notify({});
    await settle();
    const old = slowViewer();
    const next = slowViewer();
    world.viewer.whenAnnotationsLoaded = old.whenAnnotationsLoaded;
    world.nextViewer = { whenAnnotationsLoaded: next.whenAnnotationsLoaded };
    world.server.materialized = 2;
    world.notify({});
    await wait(500);
    const [, mounted] = world.viewers;
    assert.equal(world.runtime.viewer, mounted);
    await old.show();
    assert.equal(mounted.text('a'), 'first');
    assert.equal(mounted.enabled, false);
    await next.show();
    await wait(800);
    assert.equal(mounted.text('a'), 'theirs');
    assert.equal(mounted.enabled, true);
}

async function aRefusedExportStillFollowsTheFile() {
    for (const code of ['ANNOTATION_MATERIALIZATION_STALE', 'STORAGE_FAILED']) {
        const answers = [refused(409, { code, file_path: NEW_FILE })];
        const world = await open();
        world.on.pdf = () => {
            world.server.path = NEW_FILE;
            return answers.shift() || refused(500);
        };
        changeElsewhere(world, [highlight('a', 'theirs')]);
        world.notify({});
        await wait(100);
        assert.equal(world.runtime.viewerFilePath, NEW_FILE, code);
        assert.equal(world.runtime.viewer.enabled, true, code);
    }
}

const OTHER_SOURCE = 'b'.repeat(64);
const DOCUMENT_B = '%PDF document B';

/** Another client replaces the PDF: the set stays, under a later revision that no file holds. */
function replaceElsewhere(world) {
    changeElsewhere(world, world.server.items, { materialized: 0, path: NEW_FILE, source: OTHER_SOURCE });
}

async function aReplacedDocumentOpensBeforeAnyExport() {
    const world = await open({ files: { [NEW_FILE]: DOCUMENT_B } });
    const [oldViewer] = world.viewers;
    oldViewer.saveCopy = async () => { throw new Error('the replaced document was exported'); };
    connect('offline');
    await settle();
    replaceElsewhere(world);
    connect('online');
    await wait(100);
    const [, next] = world.viewers;
    assert.equal(world.runtime.viewer, next);
    assert.equal(oldViewer.destroyed, true);
    assert.ok(next.options.src.startsWith(NEW_FILE + '?'));
    assert.deepEqual(world.sent('pdf').map((request) => request.url),
        [`/api/works/${WORK}/pdf?materialized_annotation_set_revision=2&asset_id=AS-2&source_sha256=${OTHER_SOURCE}`]);
    assert.equal(next.text('a'), 'first');
    assert.equal(next.enabled, true);
}

async function anotherMainFileOpensAlsoWithALowerRevision() {
    const world = await open({ files: { [NEW_FILE]: DOCUMENT_B }, server: { revision: 5, materialized: 5 } });
    replaceElsewhere(world);
    Object.assign(world.server, { items: [highlight('b', 'of the new main file')], revision: 0, materialized: 0 });
    world.notify({});
    await wait(1000);
    const [, next] = world.viewers;
    assert.ok(next, 'the new main file opens');
    assert.equal(world.runtime.viewer, next);
    assert.equal(next.text('b'), 'of the new main file');
    assert.equal(next.enabled, true);
}

async function aReplacementThatDoesNotOpenKeepsThePageReadOnlyAndTriesAgain() {
    const files = {};
    const world = await open({ files });
    replaceElsewhere(world);
    world.notify({});
    await wait(1000);
    assert.equal(world.runtime.viewer, world.viewer, 'the page still shows a document');
    assert.equal(world.viewer.enabled, false);
    assert.equal(world.status(), 'work.annotations.documentReplaced');
    assert.equal(world.sent('pdf').length, 0);
    files[NEW_FILE] = DOCUMENT_B;
    world.onMount = () => { throw new Error('the file did not open'); };
    await wait(5000);
    assert.equal(world.viewer.enabled, false);
    assert.equal(world.sent('pdf').length, 0);
    world.onMount = null;
    await wait(60000);
    assert.equal(world.runtime.viewer, world.viewers.at(-1));
    assert.equal(world.runtime.viewer.enabled, true);
    assert.equal(world.sent('pdf').length, 1);
}

async function aReplacementOpensWhenTheBrowserCannotCacheIt() {
    let downloads = 0;
    const world = await open({ files: { get [NEW_FILE]() { downloads += 1; return DOCUMENT_B; } } });
    world.cacheFull = true;
    replaceElsewhere(world);
    world.notify({});
    await wait(1000);
    assert.equal(world.viewers.length, 2);
    assert.equal(world.viewers[0].destroyed, true);
    assert.equal(world.runtime.viewer, world.viewers[1]);
    await wait(60000);
    assert.equal(world.viewers.length, 2);
    assert.equal(world.runtime.viewer.enabled, true);
    assert.equal(downloads, 1);
}

async function aReplacementWaitsForAnEditThatIsNotRecorded() {
    const world = await open({ files: { [NEW_FILE]: DOCUMENT_B } });
    const release = holdWrites(world);
    await world.viewer.updateAnnotation('a', { color: '#00ff00' });
    replaceElsewhere(world);
    world.notify({});
    await settle();
    assert.equal(world.runtime.viewer, world.viewer);
    await release();
    assert.deepEqual(await world.queued(), ['SET_PDF_ANNOTATION a']);
    await wait(2000);
    assert.equal(world.runtime.viewer, world.viewers[1]);
}

async function aReplacementKeepsACommentThatIsBeingWritten() {
    for (const typed of ['before the replacement', 'while the new file is read']) {
        let unsaved = typed === 'before the replacement';
        let typing = !unsaved;
        const world = await open({ files: {
            get [NEW_FILE]() {
                if (typing) unsaved = true;
                return DOCUMENT_B;
            },
        } });
        window.prksVueWorkPdfCommentUnsaved = () => unsaved;
        world.runtime.openAnnotationPopup({ annId: 'a', comment: 'first' });
        replaceElsewhere(world);
        world.notify({});
        await wait(1000);
        assert.equal(world.viewers.length, 1, typed + ': the old document stays');
        assert.equal(world.runtime.annotationPopup.open, true, typed);
        assert.equal(world.viewer.enabled, false, typed);
        assert.equal(world.status(), 'work.annotations.documentReplacedComment', typed);
        assert.equal(world.sent('pdf').length, 0, typed);

        unsaved = false;
        typing = false;
        world.runtime.closeAnnotationPopup('a');
        await settle();
        assert.equal(world.runtime.viewer, world.viewers[1], typed + ': the new document opens at once');
        delete window.prksVueWorkPdfCommentUnsaved;
    }
}

async function aCommentStartedLateKeepsTheOldDocument() {
    for (const started of ['while the file is cached', 'while the new viewer is made', 'after the new viewer failed']) {
        let unsaved = false;
        const world = await open({ files: { [NEW_FILE]: DOCUMENT_B } });
        window.prksVueWorkPdfCommentUnsaved = () => unsaved;
        const comment = { annId: 'a', comment: 'first' };
        world.runtime.openAnnotationPopup(comment);
        const type = () => {
            world.runtime.openAnnotationPopup(comment);
            unsaved = true;
        };
        if (started === 'while the file is cached') {
            const put = world.cached.set.bind(world.cached);
            world.cached.set = (...entry) => {
                type();
                return put(...entry);
            };
        } else {
            world.onMount = () => {
                world.onMount = null;
                type();
                if (started === 'after the new viewer failed') throw new Error('the file did not open');
            };
        }
        replaceElsewhere(world);
        world.notify({});
        await wait(30000);
        assert.equal(world.runtime.viewer, world.viewer, started + ': the old document stays');
        assert.equal(world.runtime.annotationPopup.open, true, started);
        assert.equal(world.viewer.enabled, false, started);
        assert.equal(world.status(), 'work.annotations.documentReplacedComment', started);
        assert.ok(world.viewers.slice(1).every((viewer) => viewer.destroyed), started);

        unsaved = false;
        world.runtime.closeAnnotationPopup('a');
        await wait(1000);
        assert.notEqual(world.runtime.viewer, world.viewer, started + ': the new document opens');
        assert.equal(world.runtime.viewer.enabled, true, started);
        delete window.prksVueWorkPdfCommentUnsaved;
    }
}

async function aReplacedDocumentReadsItsOwnPageLabels() {
    const watches = [];
    window.prksPageLabels = {
        watch: (work, show) => {
            const watch = { work, show, stopped: false };
            watches.push(watch);
            return () => { watch.stopped = true; };
        },
    };
    try {
        const world = await open({ files: { [NEW_FILE]: DOCUMENT_B } });
        watches[0].show(['old i', 'old ii']);
        replaceElsewhere(world);
        world.notify({});
        await wait(1000);
        const next = world.runtime.viewer;
        assert.equal(next, world.viewers[1]);
        assert.equal(next.labels, null, 'the old labels never show on the new document');
        assert.equal(world.runtime.pageLabels, null);
        assert.deepEqual(watches.map((watch) => [watch.work, watch.stopped]), [[WORK, true], [WORK, false]]);
        watches[1].show(['1', '2']);
        assert.deepEqual(next.labels, ['1', '2']);
    } finally {
        delete window.prksPageLabels;
    }
}

async function aRenderRefusedForItsDocumentReadsTheSetAgain() {
    const world = await open({ files: { [NEW_FILE]: DOCUMENT_B } });
    world.on.pdf = () => {
        replaceElsewhere(world);
        delete world.on.pdf;
        return refused(409, { code: 'ANNOTATION_DOCUMENT_REPLACED' });
    };
    changeElsewhere(world, [highlight('a', 'theirs')]);
    world.notify({});
    await wait(500);
    assert.equal(world.viewers.length, 2);
    assert.ok(world.sent('pdf').at(-1).url.endsWith('source_sha256=' + OTHER_SOURCE));
    assert.equal(world.runtime.viewer.enabled, true);
}

async function aNewFileOfTheSameDocumentKeepsTheViewer() {
    const world = await open();
    changeElsewhere(world, [highlight('a', 'theirs')], { materialized: 2, path: FILE + '?v=2' });
    world.notify({});
    await settle();
    assert.equal(world.viewers.length, 1);
    assert.equal(world.viewer.text('a'), 'theirs');
    assert.equal(world.viewer.enabled, true);
}

async function aReaderWithoutBrowserStorageSaysThatItIsReadOnly() {
    const world = await open({
        server: { path: NEW_FILE, source: OTHER_SOURCE },
        beforeTimer: () => { delete window.prksSync.store; },
    });
    assert.equal(world.viewer.enabled, false);
    assert.equal(world.status(), 'work.annotations.readOnlyNoStorage');
}

/** A Work without annotations, and two documents that each hold markup of their own. */
const MARKUP_PER_DOCUMENT = {
    items: [],
    imported: (mount) => [highlight(mount === 0 ? 'in-old-file' : 'in-new-file', 'from the file')],
    files: { [NEW_FILE]: DOCUMENT_B },
};

const adoptedIds = (world) => world.sent('adopt').map((request) => (
    JSON.parse(request.init.body).viewer_annotations.map((item) => item.id).join()));

async function aCachedSetShownLateLeavesTheLockToTheCatchUp() {
    const files = {};
    const world = await open({ cachedBase: true, files, on: { snapshot: () => refused(503) } });
    const { whenAnnotationsLoaded, show } = slowViewer();
    world.viewer.whenAnnotationsLoaded = whenAnnotationsLoaded;
    connect('offline');
    await settle();
    replaceElsewhere(world);
    delete world.on.snapshot;
    connect('online');
    await wait(100);
    await show();
    await wait(1000);
    assert.equal(world.runtime.viewer, world.viewer, 'the new file does not open yet');
    assert.equal(world.viewer.enabled, false, 'the old pages have no base');
    files[NEW_FILE] = DOCUMENT_B;
    await wait(60000);
    assert.equal(world.viewers.length, 2);
    assert.equal(world.runtime.viewer.enabled, true);
}

async function markupOfAReplacedDocumentIsNotAdopted() {
    const world = await open({ ...MARKUP_PER_DOCUMENT, server: { path: NEW_FILE, source: OTHER_SOURCE } });
    assert.deepEqual(adoptedIds(world), ['in-new-file']);
    assert.equal(world.viewers.length, 2);
}

async function markupOfACopyWithTheSameBytesIsNotAdopted() {
    const world = await open({ ...MARKUP_PER_DOCUMENT, server: { path: NEW_FILE } });
    assert.deepEqual(adoptedIds(world), ['in-new-file']);
    assert.deepEqual(world.sent('adopt').map((request) => JSON.parse(request.init.body).asset_id), ['AS-2']);
}

async function markupInADocumentThatOpensLaterIsAdopted() {
    const world = await open(MARKUP_PER_DOCUMENT);
    assert.deepEqual(adoptedIds(world), ['in-old-file']);
    changeElsewhere(world, [], { materialized: 2, path: NEW_FILE, source: OTHER_SOURCE });
    world.on.adopt = (_url, init) => {
        const { viewer_annotations: sent } = JSON.parse(init.body);
        changeElsewhere(world, sent);
        return ok({ adopted_count: sent.length });
    };
    world.notify({});
    await wait(1000);
    assert.deepEqual(adoptedIds(world), ['in-old-file', 'in-new-file']);
    assert.equal(world.painted.at(-1), 'in-new-file', 'the list shows it');
    assert.equal(world.published.value.items[0].id, 'in-new-file');
    assert.equal(world.runtime.viewer.enabled, true);
}

/** Another device replaces the PDF while the adoption request waits. */
function replacedDuringAdoption(world, change) {
    world.on.adopt = () => {
        delete world.on.adopt;
        change();
        return refused(409, { code: 'ANNOTATION_DOCUMENT_REPLACED' });
    };
}

async function aRefusedAdoptionKeepsMarkupLockedUntilTheNextDocumentOpens() {
    const world = await open(MARKUP_PER_DOCUMENT);
    changeElsewhere(world, [], { materialized: 2, path: NEW_FILE, source: OTHER_SOURCE });
    replacedDuringAdoption(world, () => {
        world.on.snapshot = () => refused(503);
    });
    world.notify({});
    await wait(1000);
    assert.equal(world.viewers.length, 2);
    assert.equal(world.runtime.viewer.enabled, false, 'locked while the read fails');
    delete world.on.snapshot;
    await wait(5000);
    assert.equal(world.runtime.viewer.enabled, true);
}

async function aRefusedAdoptionAtTheFirstOpenKeepsMarkupLocked() {
    let reads = 0;
    const world = await open({
        ...MARKUP_PER_DOCUMENT,
        on: {
            snapshot: () => {
                reads += 1;
                return reads === 1 ? ok(snapshotOf(serverOf([]))) : refused(503);
            },
            adopt: () => refused(409, { code: 'ANNOTATION_DOCUMENT_REPLACED' }),
        },
    });
    await wait(1000);
    assert.equal(world.viewer.enabled, false);
    replaceElsewhere(world);
    delete world.on.snapshot;
    delete world.on.adopt;
    await wait(5000);
    assert.equal(world.viewers.length, 2);
    assert.equal(world.runtime.viewer.enabled, true);
}

async function theOldDocumentStaysReadOnlyThroughFailedReads() {
    let reads = 0;
    const world = await open({
        files: { [NEW_FILE]: DOCUMENT_B },
        server: { path: NEW_FILE, source: OTHER_SOURCE },
        on: {
            snapshot: () => {
                reads += 1;
                return reads === 1
                    ? ok(snapshotOf(serverOf([highlight('a', 'first')], { path: NEW_FILE, source: OTHER_SOURCE })))
                    : refused(503);
            },
        },
    });
    await wait(1000);
    connect('offline');
    await settle();
    connect('online');
    await wait(1000);
    assert.ok(reads > 2);
    assert.equal(world.viewers.length, 1);
    assert.equal(world.viewer.switches.includes(true), false, 'the old document never takes an edit');
    assert.equal(world.viewer.enabled, false);
    assert.equal(world.status(), 'work.annotations.documentReplaced');
    delete world.on.snapshot;
    await wait(60000);
    assert.equal(world.runtime.viewer, world.viewers[1]);
    assert.equal(world.runtime.viewer.enabled, true);
}


async function toolsStayOffWhenEditingEndedDuringTheExport() {
    const post = held(() => refused(500));
    const world = await openBehind(post.wait, { cached: false });
    connect('offline');
    await settle();
    await post.answer();
    assert.equal(world.viewer.enabled, false);
}

/** The server refused the queued change, without the text it holds. */
async function refuseChange(world) {
    const [op] = await world.store.listOperations();
    await world.store.updateOperationSyncState(op.op_id, {
        status: 'conflict',
        server_result: { code: 'REVISION_CONFLICT', current_revision: 2, current_state: true },
    });
    world.notify({});
    await settle();
}

async function keepingTheServersCopyReadsItFirst() {
    const world = await open();
    await world.save('a', 'mine');
    await refuseChange(world);
    changeElsewhere(world, [highlight('a', 'theirs')], { materialized: 2 });
    world.on.snapshot = () => refused(503);
    void world.conflict('a')['work.annotations.keepServer']();
    await settle();
    assert.equal(world.viewer.enabled, false, 'the shown text is neither copy');
    connect('online');
    await settle();
    assert.equal(world.viewer.enabled, false);
    delete world.on.snapshot;
    await wait(800);
    assert.equal(world.viewer.text('a'), 'theirs');
    assert.equal(world.viewer.enabled, true);
    assert.deepEqual(await world.queued(), []);
}

async function anExportDoesNotEndTheWaitForTheServersCopy() {
    const post = held(() => ok({ file_path: FILE }));
    const world = await openBehind(post.wait);
    await saveInAnotherTab(world);
    await refuseChange(world);
    const read = held(() => ok(snapshotOf(world.server)));
    world.on.snapshot = read.wait;
    void world.conflict('a')['work.annotations.keepServer']();
    await settle();
    const before = world.viewer.switches.length;
    await post.answer();
    assert.deepEqual(world.viewer.switches.slice(before).filter(Boolean), []);
    await read.answer();
    await wait(400);
    assert.equal(world.viewer.enabled, true);
}

async function theCacheHoldsTheStoredFile() {
    const stored = '%PDF rewritten by the server';
    const { createHash } = require('node:crypto');
    const content_sha256 = createHash('sha256').update(stored).digest('hex');
    const export_sha256 = createHash('sha256').update('%PDF').digest('hex');
    const answers = {
        'the same path': { file_path: FILE, content_sha256, export_sha256 },
        'a new path of the same document': { file_path: NEW_FILE, content_sha256, export_sha256 },
        'another document': { file_path: NEW_FILE, content_sha256 },
    };
    for (const [name, answer] of Object.entries(answers)) {
        const world = await openBehind(() => ok(answer), { files: { [answer.file_path]: stored } });
        assert.equal(world.cached.get(answer.file_path), stored, name);
        assert.equal(world.viewers.length, name === 'another document' ? 2 : 1, name);
    }
}

async function aFullCacheKeepsTheExportDue() {
    const world = await open();
    world.cacheFull = true;
    changeElsewhere(world, [highlight('a', 'theirs')]);
    world.notify({});
    await settle();
    assert.equal(world.sent('pdf').length, 1);
    assert.equal(world.status(), 'Materialization failed');
    world.cacheFull = false;
    await wait(3000);
    assert.equal(world.sent('pdf').length, 2);
    assert.equal(world.status(), 'work.annotations.pdfUpdatedAt');
}

/** A service worker that stores the file it gets, or refuses it. */
function serviceWorker(stores) {
    const received = [];
    Object.defineProperty(global.navigator, 'serviceWorker', {
        configurable: true,
        value: { controller: { postMessage(message, [port]) { received.push(message.pathname); port.postMessage({ ok: stores }); } } },
    });
    return received;
}

async function theServiceWorkerStoresTheFile() {
    for (const stores of [true, false]) {
        const received = serviceWorker(stores);
        const world = await openBehind(() => ok({ file_path: FILE }), { cached: false });
        await new Promise((resolve) => setImmediate(resolve));
        await settle();
        delete global.navigator.serviceWorker;
        assert.deepEqual(received, [FILE]);
        assert.equal(world.cached.size, 0, 'the page leaves the cache to it');
        assert.equal(world.status(), stores ? 'work.annotations.pdfUpdatedAt' : 'Materialization failed');
    }
}

async function anExportMarksWhatShowsTheFile() {
    const marked = [];
    global.prksOfflineMarkEntityChanged = (...args) => { marked.push(args); };
    const world = await openBehind(() => ok({ file_path: FILE }));
    delete global.prksOfflineMarkEntityChanged;
    assert.equal(world.sent('pdf').length, 1);
    assert.deepEqual(marked, [['work', WORK, { refill: true }]]);
}

async function savesRunOneAtATime() {
    const world = await open();
    const started = [];
    const real = world.store.savePdfAnnotation.bind(world.store);
    const finish = [];
    world.store.savePdfAnnotation = async (...args) => {
        started.push(args[1].annotation_id);
        await new Promise((resolve) => finish.push(resolve));
        return real(...args);
    };
    await world.save('a', 'a1');
    await world.save('b', 'b1');
    assert.deepEqual(started, ['a']);
    finish.shift()();
    await settle();
    assert.deepEqual(started, ['a', 'b']);
}

async function anEditDoesNotWaitForAClosedOrPausedPage() {
    const { prksWaitOutAnnotationMaterialization: waitOut, prksBeginAnnotationMaterializationGate: begin } = managedWrite;
    for (const state of [{ destroyed: true }, { paused: true }]) {
        const page = { annotationPersistence: {} };
        begin(page);
        let over = false;
        waitOut(page).then(() => { over = true; });
        await wait(100);
        assert.equal(over, false);
        Object.assign(page.annotationPersistence, state);
        await wait(50);
        assert.equal(over, true, Object.keys(state)[0]);
    }
}

void run('Work PDF catch-up', [
    theListShowsTheSavedSetBeforeTheViewerCanDrawIt,
    aPendingDeleteStaysOutOfTheList,
    theToolsStayLockedUntilNewerAnnotationsShow,
    aFailedReadGivesTheToolsBack,
    theToolsStayLockedBetweenCatchUpAndExport,
    anAcknowledgementReachesThePageWhenTheReadFails,
    markupOfTheFileThatAnotherTabDeletedLeavesThePage,
    anotherWorksAcknowledgementStartsACatchUp,
    theReadSetIsKeptForAnOfflineReload,
    aFailedFirstReadIsTriedAgain,
    anAnswerWithoutASetIsNoBase,
    aRefusedReadThenOfflineEditsTheCachedSet,
    theCachedSetOfAnotherMainFileIsNoBase,
    aNewerCachedSetIsShownBeforeItIsEdited,
    anOfflineAnswerThatComesLateDoesNotEndTheEditingOnline,
    anUnreadableQueueKeepsTheCachedSetReadOnly,
    aRecoveredSetIsShownBeforeItIsEdited,
    aCachedSetThatDoesNotShowAtTheFirstOpenIsReadOnly,
    markupOfAnOlderFileIsNotAdopted,
    anAnnotationDeletedElsewhereLeavesThePage,
    theExportHoldsTheAcknowledgedSet,
    theExportFollowsTheOneThatRuns,
    aRepeatedExportLocksTheTools,
    aChangeOfAnotherTabStaysOutOfTheFile,
    aFileIsNotWrittenFromAPageThatCannotShowTheSet,
    aFileThatIsNotThisExportOpensAgain,
    theReopenedFileKeepsThePageAndTheOpenList,
    aFileThatDoesNotOpenKeepsThePageReadOnly,
    aViewerMountedDuringACatchUpWaitsForTheSet,
    aRefusedExportStillFollowsTheFile,
    aReplacedDocumentOpensBeforeAnyExport,
    anotherMainFileOpensAlsoWithALowerRevision,
    aReplacementThatDoesNotOpenKeepsThePageReadOnlyAndTriesAgain,
    aReplacementOpensWhenTheBrowserCannotCacheIt,
    aReplacementWaitsForAnEditThatIsNotRecorded,
    aReplacementKeepsACommentThatIsBeingWritten,
    aReplacedDocumentReadsItsOwnPageLabels,
    aRenderRefusedForItsDocumentReadsTheSetAgain,
    aNewFileOfTheSameDocumentKeepsTheViewer,
    aCommentStartedLateKeepsTheOldDocument,
    aCachedSetShownLateLeavesTheLockToTheCatchUp,
    markupOfAReplacedDocumentIsNotAdopted,
    markupOfACopyWithTheSameBytesIsNotAdopted,
    markupInADocumentThatOpensLaterIsAdopted,
    aRefusedAdoptionKeepsMarkupLockedUntilTheNextDocumentOpens,
    aRefusedAdoptionAtTheFirstOpenKeepsMarkupLocked,
    theOldDocumentStaysReadOnlyThroughFailedReads,
    aReaderWithoutBrowserStorageSaysThatItIsReadOnly,
    toolsStayOffWhenEditingEndedDuringTheExport,
    keepingTheServersCopyReadsItFirst,
    anExportDoesNotEndTheWaitForTheServersCopy,
    theCacheHoldsTheStoredFile,
    aFullCacheKeepsTheExportDue,
    theServiceWorkerStoresTheFile,
    anExportMarksWhatShowsTheFile,
    savesRunOneAtATime,
    anEditDoesNotWaitForAClosedOrPausedPage,
]);
