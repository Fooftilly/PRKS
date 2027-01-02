#!/usr/bin/env node
'use strict';

/**
 * The panels of an open Work PDF: the annotation list, the comment popup and
 * the search bar. They belong to the PDF on the page, so an answer that comes
 * after that PDF was closed or replaced changes nothing.
 */

const {
    assert, connect, held, highlight, ok, open, refused, run, settle, wait,
} = require('./lib/work_pdf_page.js');

let shown = [];
global.prksVueSyncWorkPdfAnnotationPopup = (owner) => { shown.push(['popup', owner]); };
global.prksVueDismissWorkPdfAnnotationPopup = (owner) => { shown.push(['popup closed', owner]); };
global.prksVueDismissWorkPdfAnnotationDrawer = (owner) => { shown.push(['list closed', owner]); };
global.prksApplyPdfAnnotationDrawerChrome = (pane, read) => { shown.push(['layout ' + read.placement, pane]); };
const names = () => shown.map(([name]) => name);

const NEW_FILE = '/api/assets/AS-2/content';

/** The page moves to a new file: its first viewer is replaced. */
async function openReplaced(options) {
    const world = await open({ ...options, server: { revision: 2 }, on: { pdf: () => ok({ file_path: NEW_FILE }) } });
    assert.equal(world.viewers.length, 2);
    return world;
}

const twoPages = () => [highlight('a', 'first'), { ...highlight('b', 'other'), pageIndex: 3 }];

async function theListDeletesOnlyWhatTheReaderConfirmed() {
    const world = await open();
    world.onConfirm = () => false;
    assert.equal(await window.deletePdfAnnotationFromList(world.ctx, 'a'), false);
    assert.equal(world.viewer.text('a'), 'first');
    world.onConfirm = null;
    world.popup('a');
    assert.equal(await window.deletePdfAnnotationFromList(world.ctx, 'a'), true);
    assert.equal(world.viewer.text('a'), null);
    assert.equal(world.runtime.readAnnotationPopup().open, false, 'its popup closes');
    await settle();
    assert.deepEqual(await world.queued(), ['DELETE_PDF_ANNOTATION a']);
}

const DELETES = {
    list: (world, id) => window.deletePdfAnnotationFromList(world.ctx, id),
    popup: (world, id) => window.deletePdfAnnotationFromEditor(world.ctx, { annId: id }),
};

async function aLockedAnnotationHasNoDelete() {
    for (const [name, remove] of Object.entries(DELETES)) {
        const world = await open();
        world.runtime.openAnnotationPopup({ annId: 'a', pageIndex: 0, generation: 1, deletable: false });
        await remove(world, 'a');
        assert.equal(world.confirms, 0, name);
        assert.equal(world.viewer.text('a'), 'first', name);
    }
}

async function thePopupDeletesOnlyWhatTheReaderConfirmed() {
    const world = await open();
    world.popup('a');
    world.onConfirm = () => false;
    await DELETES.popup(world, 'a');
    assert.equal(world.viewer.text('a'), 'first');
    assert.equal(world.runtime.readAnnotationPopup().open, true);
    world.onConfirm = null;
    await DELETES.popup(world, 'a');
    assert.equal(world.viewer.text('a'), null);
    assert.equal(world.runtime.readAnnotationPopup().open, false);
}

async function aConfirmedDeleteStaysWithItsPage() {
    for (const [name, remove] of Object.entries(DELETES)) {
        const left = await open();
        left.popup('a');
        left.onConfirm = () => { left.ctx.isCurrent = () => false; return true; };
        await remove(left, 'a');
        assert.equal(left.viewer.text('a'), 'first', name + ': another Work took the tab');

        const reopened = await open();
        reopened.popup('a');
        reopened.onConfirm = () => { reopened.runtime.viewerSetupToken += 1; return true; };
        await remove(reopened, 'a');
        assert.equal(reopened.viewer.text('a'), 'first', name + ': the PDF was opened again');
    }
}

async function theCopiedLinkNamesTheAnnotation() {
    const world = await open({ items: twoPages() });
    const copied = [];
    global.prksCopyTextToClipboard = async (text) => { copied.push(text); };
    assert.equal(await window.copyPdfAnnotationWikiLink(world.ctx, 'b'), true);
    assert.deepEqual(copied, ['[[pdf:b|other - p. 4]]']);
    global.prksCopyTextToClipboard = async () => { throw new Error('no permission'); };
    assert.equal(await window.copyPdfAnnotationWikiLink(world.ctx, 'b'), false);
}

async function theListOpensAnAnnotationOnItsPage() {
    const world = await open({ items: twoPages() });
    window.openPdfAnnotationEditorFromDrawer(world.ctx, 'b');
    assert.deepEqual(world.viewer.commands.splice(0), ['goToPage 4 {"jump":true}', 'selectAnnotation b']);
    const popup = world.runtime.readAnnotationPopup();
    assert.deepEqual([popup.open, popup.annId, popup.comment], [true, 'b', 'other']);
    window.closePdfAnnotationEditor(world.ctx, { annId: 'b' });
    assert.deepEqual(world.viewer.commands.splice(0), ['deselectAnnotation']);
    window.openPdfAnnotationEditorFromDrawer(world.ctx, 'b');
    await window.jumpToPdfAnnotationFromDrawer(world.ctx, 'a');
    assert.equal(world.runtime.readAnnotationPopup().open, false, 'the reader moved on');
}

/** Follows a notes link and returns where it led. `located` answers the server's lookup. */
async function follow(world, id, located, target) {
    const led = [];
    const lookup = global.prksRequest;
    global.prksRequest = async (url, init) => {
        if (!url.startsWith('/api/annotations/')) return lookup(url, init);
        led.push('asked ' + url.slice('/api/annotations/'.length).split('?')[0]);
        return located(url);
    };
    global.prksAlertMessage = async (message) => { led.push(message); };
    global.prksNavigate = async (hash, options) => { led.push('went ' + hash + ' in ' + options.tabId); };
    global.prksWorkspaceNavigate = async (hash, options) => { led.push(options.target + ' ' + hash); options.onTab('tile'); };
    global.prksWorkspaceOpenTab = async (hash) => { led.push('background ' + hash); return { id: 'new' }; };
    await window.prksJumpToPdfAnnotationFromNotes(id, world.ctx, target);
    global.prksRequest = lookup;
    return [...led, ...world.viewer.commands.splice(0)];
}

const elsewhere = () => ok({ locations: [{ work_id: 'W-2', page_index: 3 }] });

async function aNotesLinkOpensTheWorkThatHasTheAnnotation() {
    const world = await open({ items: twoPages() });
    assert.deepEqual(await follow(world, 'b', elsewhere), ['jumpToAnnotation b 3'], 'its own annotation needs no lookup');
    assert.deepEqual(await follow(world, 'far/1', elsewhere), ['asked far%2F1', 'went #/works/W-2 in t']);
    assert.deepEqual(await follow(world, 'far', elsewhere, 'background'), ['asked far', 'background #/works/W-2']);
    assert.deepEqual(await follow(world, 'far', elsewhere, 'tile'), ['asked far', 'tile #/works/W-2']);
    assert.deepEqual(await follow(world, 'late', () => ok({ locations: [{ work_id: 'W-1', page_index: 2 }] })),
        ['asked late', 'jumpToAnnotation late 2'], 'an annotation the reader has not listed yet');
}

/** The highlights of a book are read after its text, so the server can know one that the list still lacks. */
async function aNotesLinkUncoversTheBook() {
    const world = await open({ items: twoPages() });
    const led = [];
    const book = { workId: 'W-1', highlights: () => [], showHighlight: (id) => led.push('highlight ' + id) };
    const held = world.ctx.getResource;
    world.ctx.getResource = (name) => (name === 'book' ? book : held.call(world.ctx, name));
    const reveal = window.prksRevealWorkPdf;
    window.prksRevealWorkPdf = global.prksRevealWorkPdf = () => { led.push('reveal'); return null; };
    try {
        const here = () => ok({ locations: [{ work_id: 'W-1', page_index: 2 }] });
        await follow(world, 'late', here);
        assert.deepEqual(await follow(world, 'late', here, 'background'), ['asked late', 'background #/works/W-1']);
    } finally {
        window.prksRevealWorkPdf = global.prksRevealWorkPdf = reveal;
    }
    assert.deepEqual(led, ['reveal', 'highlight late']);
}

/** A link followed on a page of another Work: its annotation is on page 4 of W-1. */
async function followFromElsewhere(id, target) {
    const page = await open();
    page.runtime.workId = 'W-9';
    await follow(page, id, () => ok({ locations: [{ work_id: 'W-1', page_index: 3 }] }), target);
}

/** What a reader of W-1 does when it opens in a tab, on a visit of that tab. */
async function opens(tabId, generation, options = { items: [{ ...highlight('far', 'note'), pageIndex: 3 }] }) {
    const told = [];
    global.prksAlertMessage = async (message) => { told.push(message); };
    global.prksNavigate = async (hash) => { told.push('went ' + hash); };
    const world = await open({ ...options, tab: { tabId, generation } });
    return [...world.viewer.commands.filter((command) => command.startsWith('jumpToAnnotation')), ...told];
}

async function anAnnotationWaitsForItsOwnNavigation() {
    for (const [target, tab, visit] of [['background', 'new', 1], ['tile', 'tile', 1], ['current', 't', 2]]) {
        await followFromElsewhere('far', target);
        assert.deepEqual(await opens('other', visit), [], target + ': another reader of the same Work');
        assert.deepEqual(await opens(tab, visit), ['jumpToAnnotation far 3'], target);
        assert.deepEqual(await opens(tab, visit), [], target + ': only once');
        await followFromElsewhere('far', target);
        assert.deepEqual(await opens(tab, visit + 1), [], target + ': a later visit of the tab');
    }
    const kept = await open();
    const stay = () => { global.prksNavigate = async () => false; return ok({ locations: [{ work_id: 'W-2', page_index: 3 }] }); };
    await follow(kept, 'far', stay);
    assert.deepEqual(await opens('t', 2), [], 'the reader stayed on the page');
}

async function anAnnotationThatWentAwayWhileItsTabWaited() {
    const moved = () => ok({ locations: [{ work_id: 'W-3', page_index: 0 }] });
    for (const [lookup, expected, what] of [
        [() => refused(404), ['work.annotations.linkMissing'], 'deleted'],
        [moved, ['went #/works/W-3'], 'another file has it'],
        [() => { throw new Error('offline'); }, ['jumpToAnnotation far 3'], 'nothing newer is known'],
    ]) {
        await followFromElsewhere('far', 'background');
        assert.deepEqual(await opens('new', 1, { lookup }), expected, what);
    }
}

async function anUnsentAnnotationShowsWhenItsReaderHasIt() {
    await followFromElsewhere('far', 'background');
    let atJump = null;
    const unsent = { ...highlight('far', 'note'), pageIndex: 3 };
    const told = await opens('new', 1, {
        cachedBase: true, on: { snapshot: () => { throw new Error('offline'); } },
        async mounting() {
            await global.prksSync.store.savePdfAnnotation('W-1', { annotation_id: 'far', annotation: unsent }, { present: false, revision: 0 });
            connect('offline');
        },
        viewer: { jumpToAnnotation(id) { atJump = this.text(id); } },
    });
    assert.deepEqual(told, []);
    assert.equal(atJump, 'note', 'the reader has the annotation when it jumps');
}

async function aNotesLinkThatLeadsNowhereSaysWhy() {
    const world = await open();
    assert.deepEqual(await follow(world, 'gone', () => refused(404)), ['asked gone', 'work.annotations.linkMissing']);
    assert.deepEqual(await follow(world, 'far', () => { throw new Error('offline'); }), ['asked far', 'work.annotations.linkUnavailable']);
    assert.deepEqual(await follow(world, 'far', () => refused(503)), ['asked far', 'work.annotations.linkUnavailable']);
    assert.deepEqual(await follow(world, 'far', () => { world.ctx.isCurrent = () => false; return elsewhere(); }), ['asked far'],
        'the reader left the page while PRKS looked');
}

async function aNotesLinkKnowsTheUnsentChangesOfThisDevice() {
    const world = await open();
    await world.store.savePdfAnnotation('W-2', { annotation_id: 'mine', annotation: { ...highlight('mine', 'new'), pageIndex: 5 } },
        { present: false, revision: 0 });
    assert.deepEqual(await follow(world, 'mine', () => refused(404)), ['went #/works/W-2 in t']);

    await world.store.savePdfAnnotation('W-2', null, { annotation_id: 'copied', present: true, revision: 1 });
    const inBoth = () => ok({ locations: [{ work_id: 'W-2', page_index: 0 }, { work_id: 'W-3', page_index: 1 }] });
    assert.deepEqual(await follow(world, 'copied', inBoth), ['asked copied', 'went #/works/W-3 in t']);
    const inOne = () => ok({ locations: [{ work_id: 'W-2', page_index: 0 }] });
    assert.deepEqual(await follow(world, 'copied', inOne), ['asked copied', 'work.annotations.linkMissing']);
}

async function aLinkThatNamesItsWorkNeverOpensAnotherCopy() {
    const world = await open();
    const at = (...works) => () => ok({ locations: works.map(work => ({ work_id: work, page_index: 1 })) });
    const link = 'copied@W-3';
    assert.deepEqual(await follow(world, link, at('W-2', 'W-3')), ['asked copied', 'went #/works/W-3 in t']);
    assert.deepEqual(await follow(world, link, at('W-2')), ['asked copied', 'work.annotations.linkMissing']);
    const kept = (url) => ok({
        locations: [{ work_id: 'W-4', page_index: 1 }], named_work_id: url.endsWith('?work_id=W-3') ? 'W-4' : null,
    });
    assert.deepEqual(await follow(world, link, kept), ['asked copied', 'went #/works/W-4 in t'], 'W-3 was merged into W-4');
    await world.store.savePdfAnnotation('W-4', { annotation_id: 'copied', annotation: highlight('copied', 'new') },
        { present: true, revision: 1 });
    assert.deepEqual(await follow(world, link, kept), ['asked copied', 'went #/works/W-4 in t'], 'changed there, not sent yet');
    await world.store.savePdfAnnotation('W-4', null, { annotation_id: 'copied', present: true, revision: 1 });
    assert.deepEqual(await follow(world, link, kept), ['asked copied', 'work.annotations.linkMissing'], 'deleted there, not sent yet');
    await world.store.savePdfAnnotation('W-2', { annotation_id: 'copied', annotation: highlight('copied', 'new') },
        { present: false, revision: 0 });
    assert.deepEqual(await follow(world, link, () => refused(404)), ['asked copied', 'work.annotations.linkMissing'],
        'an unsent copy in another Work');
    await world.store.savePdfAnnotation('W-3', null, { annotation_id: 'copied', present: true, revision: 1 });
    assert.deepEqual(await follow(world, link, at('W-3', 'W-2')), ['work.annotations.linkMissing'], 'deleted here, not sent yet');
}

async function theViewerOpensAndClosesThePopupInPlace() {
    const world = await open({ items: twoPages() });
    const { onAnnotationCommentRequest: request, onAnnotationCommentDismiss: dismiss } = world.viewer.options;
    shown = [];
    world.painted.length = 0;
    request({ annotationId: 'b', pageIndex: 3, deletable: true });
    await settle();
    assert.equal(world.runtime.readAnnotationPopup().deletable, true);
    assert.deepEqual(names(), ['popup']);
    assert.equal(world.painted.length, 1, 'the list marks the open annotation');
    dismiss({ annotationId: 'b' });
    assert.equal(world.runtime.readAnnotationPopup().open, false);
    assert.deepEqual(names(), ['popup', 'popup']);
    assert.deepEqual(world.viewer.commands, [], 'the page does not jump and the selection stays');
}

async function aReadOnlyPageOpensNoPopup() {
    const world = await open({ cached: false });
    connect('offline');
    await settle();
    world.viewer.options.onAnnotationCommentRequest({ annotationId: 'a', pageIndex: 0 });
    window.openPdfAnnotationEditorFromDrawer(world.ctx, 'a');
    await settle();
    assert.equal(world.runtime.readAnnotationPopup().open, false);
}

async function aPopupClosesOnlyForItsOwnVisit() {
    const world = await open();
    world.popup('a');
    window.closePdfAnnotationEditor(world.ctx, { generation: 0 });
    assert.equal(world.runtime.readAnnotationPopup().open, true);
    window.closePdfAnnotationEditor(world.ctx, { generation: 1 });
    assert.equal(world.runtime.readAnnotationPopup().open, false);
}

async function aReplacedViewerHasNoSay() {
    const world = await openReplaced();
    const [old, current] = world.viewers;
    old.options.onAnnotationCommentRequest({ annotationId: 'a', pageIndex: 0 });
    await settle();
    assert.equal(world.runtime.readAnnotationPopup().open, false);
    old.options.onAnnotationDeleteRequest({ annotationId: 'a', pageIndex: 0 });
    await settle();
    assert.equal(world.confirms, 0);
    current.options.onAnnotationCommentRequest({ annotationId: 'a', pageIndex: 0 });
    await settle();
    old.options.onAnnotationCommentDismiss({ annotationId: 'a' });
    assert.equal(world.runtime.readAnnotationPopup().open, true);
    current.options.onAnnotationDeleteRequest({ annotationId: 'b', pageIndex: 0 });
    await settle();
    assert.equal(current.text('b'), null);
    world.ctx.isCurrent = () => false;
    current.options.onAnnotationDeleteRequest({ annotationId: 'a', pageIndex: 0 });
    await settle();
    assert.equal(current.text('a'), 'first', 'another Work took the tab');
    world.runtime.closeAnnotationPopup();
    current.options.onAnnotationCommentRequest({ annotationId: 'a', pageIndex: 0 });
    await settle();
    assert.equal(world.runtime.readAnnotationPopup().open, false);
}

async function aPinnedListTakesWidthFromThePdf() {
    const world = await open();
    const { runtime, viewer, ctx, pane } = world;
    const width = () => pane.style.getPropertyValue('--pdf-annotation-drawer-width');
    viewer.options.onAnnotationDrawerToggle();
    assert.equal(runtime.readAnnotationDrawer().placement, 'overlay');
    assert.deepEqual(viewer.commands, [], 'an overlay leaves the PDF as it is');
    runtime.setAnnotationDrawerPinned(true);
    shown = [];
    window.prksLayoutAnnotationDrawer(ctx);
    assert.deepEqual(shown, [['layout pinned', pane]]);
    assert.deepEqual(viewer.commands.splice(0), ['resize']);
    window.prksPreviewAnnotationDrawerWidth(ctx, 300);
    assert.equal(width(), '300px');
    assert.equal(runtime.readAnnotationDrawer().width, 352, 'a drag is not a choice yet');
    assert.deepEqual(viewer.commands.splice(0), ['resize']);
    shown = [];
    window.prksRestoreAnnotationDrawerWidth(ctx);
    assert.deepEqual(shown, [['layout pinned', pane]]);
    assert.deepEqual(viewer.commands.splice(0), ['resize']);
    window.prksCloseAnnotationDrawer(ctx);
    assert.deepEqual(viewer.commands.splice(0), ['resize']);
    window.prksOpenAnnotationDrawer(ctx);
    assert.deepEqual(viewer.commands.splice(0), ['resize']);
    assert.equal(world.viewers.length, 1);
}

async function theListFollowsTheSizeOfThePane() {
    let resized = null;
    let watched = null;
    global.ResizeObserver = class {
        constructor(fn) { resized = fn; }
        observe(node) { watched = node; }
        disconnect() { watched = null; }
    };
    const world = await open();
    delete global.ResizeObserver;
    assert.equal(watched, world.pane);
    world.runtime.setAnnotationDrawerPinned(true);
    window.prksOpenAnnotationDrawer(world.ctx);
    assert.equal(world.runtime.readAnnotationDrawer().placement, 'pinned');
    world.paneWidth = 500;
    resized();
    assert.equal(world.runtime.readAnnotationDrawer().paneWidth, 500);
    assert.notEqual(world.runtime.readAnnotationDrawer().placement, 'pinned');
    world.paneWidth = 1200;
    window.matchMedia = () => ({ matches: true });
    resized();
    delete window.matchMedia;
    assert.equal(world.runtime.readAnnotationDrawer().placement, 'sheet');
    world.runtime.destroy();
    assert.equal(watched, null);
}

async function aListOpenedWhileThePdfLoadsBelongsToIt() {
    const mounting = held(() => null);
    const world = await open({ mounting: mounting.wait, on: { snapshot: () => refused(503) } });
    window.prksOpenAnnotationDrawer(world.ctx);
    let token = null;
    global.prksVueSyncWorkPdfAnnotationDrawer = () => { token = world.runtime.readAnnotationDrawer().viewerToken; };
    await mounting.answer();
    assert.equal(world.viewers[0].drawerOpen, true);
    assert.equal(token, world.runtime.viewerSetupToken);
}

async function theSearchBarReachesOnlyItsOwnPdf() {
    const world = await openReplaced();
    const [old, viewer] = world.viewers;
    const { runtime } = world;
    for (const { options } of world.viewers) {
        assert.deepEqual(options.target.dataset, { prksOwnerTabId: 't', prksOwnerGeneration: '1' });
        assert.deepEqual([options.ownerTabId, options.ownerGeneration], ['t', 1]);
    }
    old.search.onOpen();
    assert.equal(runtime.readSearch().open, false);
    viewer.search.onOpen();
    viewer.search.onQuery('word');
    assert.deepEqual(viewer.commands, ['openSearch', 'commitSearch word ' + runtime.search.epoch]);
    old.search.onSettled({ epoch: runtime.search.epoch, total: 9, activeIndex: 0 });
    assert.equal(runtime.readSearch().status, 'pending');
    viewer.search.onSettled({ epoch: runtime.search.epoch, total: 3, activeIndex: 1 });
    assert.deepEqual([runtime.readSearch().total, runtime.readSearch().activeIndex], [3, 1]);
    old.search.onQuery('stale');
    old.search.onClose();
    assert.equal(runtime.readSearch().query, 'word');
    viewer.search.onClose();
    assert.equal(runtime.readSearch().open, false);
    world.ctx.isCurrent = () => false;
    viewer.search.onOpen();
    assert.equal(runtime.readSearch().open, false, 'another Work took the tab');
}

async function aSearchSurvivesAReplacedViewer() {
    const post = held(() => ok({ file_path: NEW_FILE }));
    const world = await open({ server: { revision: 2 }, on: { pdf: post.wait } });
    world.viewer.search.onOpen();
    world.viewer.search.onQuery('word');
    await post.answer();
    assert.deepEqual(world.viewers[1].commands, ['openSearch', 'commitSearch word ' + world.runtime.search.epoch]);
}

async function aClosedPdfLeavesNothingOnThePage() {
    const world = await open();
    shown = [];
    world.resource.suspend();
    assert.deepEqual(world.viewer.commands, ['cancelPassageRegion']);
    assert.deepEqual(names(), ['popup closed'], 'a hidden tab');
    shown = [];
    world.resource.resume();
    assert.deepEqual(names(), ['popup']);
    shown = [];
    world.resource.dispose();
    assert.equal(world.viewer.destroyed, true);
    assert.equal(world.viewer.listeners.length, 0);
    assert.deepEqual(names().sort(), ['layout closed', 'list closed', 'popup closed']);
}

async function aPdfThatOpensTooLateIsNotMounted() {
    const early = await open({ beforeTimer: (ctx) => { ctx.resourceRegistry.accepts = () => false; } });
    assert.equal(early.runtime, undefined, 'the tab moved on before the setup');
    const rejected = await open({ beforeTimer: (ctx) => { ctx.registerResource = () => 'rejected'; } });
    assert.equal(rejected.viewers.length, 0);
}

const unreadable = () => Promise.reject(Object.assign(new Error('unreadable'), { code: 'ANNOTATIONS_UNREADABLE' }));

async function anUnreadableFileIsReadOnlyAndSaysSo() {
    const world = await open({ viewer: { whenAnnotationsLoaded: unreadable } });
    assert.equal(world.viewer.enabled, false);
    assert.equal(world.status(), 'work.annotations.unreadable');
    const other = await open({ viewer: { whenAnnotationsLoaded: () => Promise.reject(new Error('the viewer closed')) } });
    assert.notEqual(other.status(), 'work.annotations.unreadable');
}

async function aFileThatTurnsOutUnreadableLocksThePage() {
    let fail = null;
    const loaded = new Promise((_resolve, reject) => { fail = reject; });
    const later = await open({ viewer: { whenAnnotationsLoaded: () => loaded } });
    fail(Object.assign(new Error('unreadable'), { code: 'ANNOTATIONS_UNREADABLE' }));
    await settle();
    assert.equal(later.viewer.enabled, false);
    assert.equal(later.status(), 'work.annotations.unreadable');
}

async function aPdfOpensOnTheLastPage() {
    global.prksReadingPlaces = { open: () => ({ page: 7 }), save() {} };
    global.prksGetPdfRememberLastPageEnabled = () => true;
    const world = await open();
    delete global.prksReadingPlaces;
    delete global.prksGetPdfRememberLastPageEnabled;
    assert.equal(world.viewer.options.initialPage, 7);
}

async function onlyATurnedPageIsAReading() {
    const saves = [];
    global.prksReadingPlaces = {
        open: () => ({ page: 7 }),
        save: (_asset, view, turnedAt) => saves.push([view.page, view.zoom, turnedAt && Date.now() - turnedAt >= 800]),
    };
    global.prksGetPdfRememberLastPageEnabled = () => true;
    const world = await open();
    const { onPageChange, onZoomChange } = world.viewer.options;
    onPageChange({ pageNumber: 7, pageCount: 20 });
    onZoomChange(2);
    await wait(950);
    onPageChange({ pageNumber: 9, pageCount: 20 });
    await wait(950);
    onZoomChange(3);
    await wait(950);
    delete global.prksReadingPlaces;
    delete global.prksGetPdfRememberLastPageEnabled;
    assert.deepEqual(saves, [[7, 2, null], [9, 2, true], [9, 3, null]]);
}

async function anUnreadableReplacementIsReadOnlyToo() {
    const post = held(() => ok({ file_path: NEW_FILE }));
    const world = await open({ server: { revision: 2 }, on: { pdf: post.wait } });
    world.nextViewer = { whenAnnotationsLoaded: unreadable };
    await post.answer();
    await wait(800);
    assert.equal(world.viewers.length, 2);
    assert.equal(world.runtime.viewer.enabled, false);
    assert.equal(world.status(), 'work.annotations.unreadable');
}

const conflictOf = (result) => ({ code: 'REVISION_CONFLICT', current_revision: 2, current_state: true, ...result });

/** The server refused the reader's comment on `a` with `result`. */
async function openConflict(result, theirs) {
    const world = await open();
    await world.save('a', 'mine');
    await world.save('b', 'also mine');
    const op = (await world.store.listOperations()).find((row) => row.payload.annotation_id === 'a');
    await world.store.updateOperationSyncState(op.op_id, { status: 'conflict', server_result: result });
    world.notify({});
    await settle();
    world.server.items = [theirs, highlight('b', 'other')].filter(Boolean);
    world.server.revision = 2;
    world.server.materialized = 2;
    return world;
}

async function keepingTheServersCopyShowsItAndKeepsOtherChanges() {
    const cached = [];
    global.prksOfflineReconcilePdfAnnotation = async (_answer, op) => { cached.push(op); return true; };
    for (const theirs of [highlight('a', 'theirs'), null]) {
        const result = conflictOf(theirs ? { current_value: JSON.stringify(theirs) } : { current_state: false, current_value: '' });
        const world = await openConflict(result, theirs);
        world.on.snapshot = () => refused(503);
        const before = world.sent('snapshot').length;
        const mine = (await world.store.listOperations()).find((row) => row.payload.annotation_id === 'a');
        await world.conflict('a')['work.annotations.keepServer']();
        await settle();
        // The stored copy can be the one of another PDF.
        assert.ok(mine.payload.asset_id);
        assert.equal(cached.at(-1).payload.asset_id, mine.payload.asset_id);
        assert.equal(world.viewer.text('a'), theirs && 'theirs');
        assert.equal(world.viewer.text('b'), 'also mine');
        assert.deepEqual(await world.queued(), ['SET_PDF_ANNOTATION b']);
        assert.equal(world.conflict('a'), undefined);
        assert.ok(world.sent('snapshot').length > before, 'the file can now follow');
        await world.save('a', 'again');
        if (theirs) {
            const [, op] = await world.store.listOperations();
            assert.equal(op.base_revision, 2, 'the next edit starts from the shown copy');
        }
    }
    delete global.prksOfflineReconcilePdfAnnotation;
}

async function applyingTheReadersCopySendsItAgain() {
    const world = await openConflict(conflictOf({ current_value: JSON.stringify(highlight('a', 'theirs')) }), highlight('a', 'theirs'));
    await world.conflict('a')['work.annotations.applyMine']();
    await settle();
    const op = (await world.store.listOperations()).find((row) => row.payload.annotation_id === 'a');
    assert.equal(op.status, 'pending');
    assert.equal(op.base_revision, 2);
    assert.equal(world.viewer.text('a'), 'mine');
}

void run('Work PDF panels', [
    theListDeletesOnlyWhatTheReaderConfirmed,
    aLockedAnnotationHasNoDelete,
    thePopupDeletesOnlyWhatTheReaderConfirmed,
    aConfirmedDeleteStaysWithItsPage,
    theCopiedLinkNamesTheAnnotation,
    theListOpensAnAnnotationOnItsPage,
    aNotesLinkOpensTheWorkThatHasTheAnnotation,
    aNotesLinkUncoversTheBook,
    anAnnotationWaitsForItsOwnNavigation,
    anAnnotationThatWentAwayWhileItsTabWaited,
    anUnsentAnnotationShowsWhenItsReaderHasIt,
    aNotesLinkThatLeadsNowhereSaysWhy,
    aNotesLinkKnowsTheUnsentChangesOfThisDevice,
    aLinkThatNamesItsWorkNeverOpensAnotherCopy,
    theViewerOpensAndClosesThePopupInPlace,
    aReadOnlyPageOpensNoPopup,
    aPopupClosesOnlyForItsOwnVisit,
    aReplacedViewerHasNoSay,
    aPinnedListTakesWidthFromThePdf,
    theListFollowsTheSizeOfThePane,
    aListOpenedWhileThePdfLoadsBelongsToIt,
    theSearchBarReachesOnlyItsOwnPdf,
    aSearchSurvivesAReplacedViewer,
    aClosedPdfLeavesNothingOnThePage,
    aPdfThatOpensTooLateIsNotMounted,
    anUnreadableFileIsReadOnlyAndSaysSo,
    aFileThatTurnsOutUnreadableLocksThePage,
    aPdfOpensOnTheLastPage,
    onlyATurnedPageIsAReading,
    anUnreadableReplacementIsReadOnlyToo,
    keepingTheServersCopyShowsItAndKeepsOtherChanges,
    applyingTheReadersCopySendsItAgain,
]);
