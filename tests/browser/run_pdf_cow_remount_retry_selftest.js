#!/usr/bin/env node
'use strict';

/**
 * The shipped viewer replacement (pdf-viewer-replacement.js) after a
 * copy-on-write retarget. A failed staging mount keeps the old shared-URL
 * viewer locked and retries until the live viewer is bound to the exclusive
 * path; a retry never bails only because a viewer exists. A rebind to stored
 * export bytes applies only to the viewer that made the export.
 */

const strict = require('assert/strict');
const { loadViewerReplacement } = require('./pdf_module_loader.js');

let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); }, {
    get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); },
});

const { createPdfViewerReplacement } = loadViewerReplacement();
const SHARED = '/api/assets/AS-shared-pdf/content';
const EXCLUSIVE = '/api/assets/AS-exclusive-pdf/content';
const LATER = '/api/assets/AS-later-pdf/content';
const BYTES = new Uint8Array([37, 80, 68, 70]).buffer;

global.window = global;

function node(role) {
    return {
        role,
        hidden: false,
        className: 'pdf',
        removed: false,
        parentNode: { insertBefore() {} },
        setAttribute(name, value) { if (name === 'data-prks-role') this.role = value; },
        remove() { this.removed = true; },
        replaceWith(other) { this.replacedBy = other; },
    };
}
global.document = { createElement: () => node('') };

function makeViewer(label) {
    return {
        label,
        enabled: [],
        destroyCalls: 0,
        listeners: [],
        setMutationEnabled(on) { this.enabled.push(!!on); },
        onAnnotationEvent(fn) { this.listeners.push(fn); },
        offAnnotationEvent(fn) { this.listeners = this.listeners.filter((l) => l !== fn); },
        destroy() { this.destroyCalls += 1; },
    };
}

function harness(runtimeFields, createViewer, setupLive) {
    const oldViewer = makeViewer('shared');
    const runtime = Object.assign({
        viewer: oldViewer,
        viewerFilePath: SHARED,
        filePath: SHARED,
        mode: 'work',
        annotationMutationAllowed: true,
    }, runtimeFields || {});
    const calls = { restore: [], capability: 0, created: [], shown: 0, searched: 0 };
    let current = oldViewer;
    const onAnnotationEvent = () => {};
    oldViewer.onAnnotationEvent(onAnnotationEvent);
    const host = node('pdf-viewer');
    const replacement = createPdfViewerReplacement({
        runtime,
        stillLive: () => !runtime._destroyed && (!setupLive || setupLive()),
        liveViewer: () => runtime.viewer || current,
        onAnnotationEvent,
        restoreEffective: async (opts) => { calls.restore.push(opts); return true; },
        applyCapability: async () => { calls.capability += 1; },
        desiredMode: () => runtime.mode,
        viewerHost: () => host,
        closeAnnotationPopup() {},
        createViewer: async (staging, path, mode) => {
            calls.created.push({ path, mode, hidden: staging.hidden });
            return createViewer(calls.created.length);
        },
        viewerMounted(next) { current = next; },
        viewerDetached(old) { if (current === old) current = null; },
        showDocument() { calls.shown += 1; },
        attachSearch() { calls.searched += 1; },
    });
    return { runtime, oldViewer, host, replacement, calls, onAnnotationEvent };
}

function untilRetried(calls, count) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        (function poll() {
            if (calls.created.length >= count && calls.capability > 0) return resolve();
            if (Date.now() - started > 3000) return reject(new Error('no retry'));
            setTimeout(poll, 10);
        })();
    });
}

async function aFailedMountRetriesWhileTheOldViewerLives() {
    const newViewer = makeViewer('exclusive');
    const h = harness({}, (attempt) => {
        if (attempt === 1) throw new Error('staging mount failed');
        return newViewer;
    });
    await assert.rejects(h.replacement.replaceViewer(EXCLUSIVE, BYTES), /PDF_COW_REMOUNT_FAILED/);
    assert.equal(h.runtime.filePath, EXCLUSIVE, 'the Work path moves first');
    assert.equal(h.runtime.viewer, h.oldViewer, 'the shared-URL viewer stays mounted');
    assert.equal(h.oldViewer.destroyCalls, 0);
    assert.equal(h.runtime._cowRemountPendingPath, EXCLUSIVE);
    assert.equal(h.runtime.annotationMutationAllowed, false);
    assert.equal(h.runtime.annotationMutationReason, 'cow_remount_pending');

    await untilRetried(h.calls, 2);
    assert.equal(h.calls.created.length, 2, 'the retry mounts although a viewer exists');
    assert.equal(h.runtime.viewer, newViewer);
    assert.equal(h.runtime.viewerFilePath, EXCLUSIVE);
    assert.equal(h.runtime._cowRemountPendingPath, '');
    assert.equal(h.runtime._cowRemountRetryAttempt, 0);
    assert.equal(h.oldViewer.destroyCalls, 1);
    assert.deepEqual(h.oldViewer.listeners, [], 'the old viewer reports no more events');
    assert.equal(h.oldViewer.enabled.includes(true), false, 'the old viewer never unlocks');
    assert.deepEqual(newViewer.enabled, [true], 'the bound viewer follows work mode');
    assert.deepEqual(newViewer.listeners, [h.onAnnotationEvent]);
    assert.deepEqual(h.calls.restore, [{ paintList: true }], 'the set is projected into it');
    assert.equal(h.host.replacedBy.role, 'pdf-viewer', 'staging takes the viewer slot');
    assert.equal(h.calls.shown, 1);
    assert.equal(h.calls.searched, 1);

    assert.equal(await h.replacement.replaceViewer(EXCLUSIVE, BYTES), false,
        'a bound viewer is not mounted again');
    assert.equal(h.calls.created.length, 2);
}

async function aMountDuringMaterializationStaysLocked() {
    const newViewer = makeViewer('exclusive');
    const h = harness({ _annotationMaterializing: true }, () => newViewer);
    assert.equal(await h.replacement.replaceViewer(EXCLUSIVE, BYTES), true);
    assert.deepEqual(newViewer.enabled, [false], 'materialization owns the unlock');
}

async function aRuntimeDestroyedDuringTheMountKeepsNothing() {
    const newViewer = makeViewer('exclusive');
    let h = null;
    h = harness({}, () => {
        h.runtime._destroyed = true;
        return newViewer;
    });
    await assert.rejects(h.replacement.replaceViewer(EXCLUSIVE, BYTES), /PDF_COW_REMOUNT_FAILED/);
    assert.equal(newViewer.destroyCalls, 1, 'the late viewer is destroyed');
    assert.equal(h.runtime.viewer, h.oldViewer);
    assert.equal(h.host.replacedBy, undefined);
    assert.equal(h.runtime._cowRemountRetryScheduled, undefined, 'no retry for a destroyed runtime');
}

async function overlappingMountsKeepOneViewer() {
    const viewers = [makeViewer('first'), makeViewer('second')];
    const waits = [];
    const h = harness({ filePath: EXCLUSIVE }, (attempt) => new Promise((resolve) => {
        waits.push(() => resolve(viewers[attempt - 1]));
    }));
    const first = h.replacement.replaceViewer(EXCLUSIVE, BYTES);
    const second = h.replacement.replaceViewer(EXCLUSIVE, BYTES);
    while (waits.length < 2) await new Promise((resolve) => setImmediate(resolve));
    waits[0]();
    assert.equal(await first, true);
    waits[1]();
    assert.equal(await second, true, 'the path is bound by the other mount');
    assert.equal(h.runtime.viewer, viewers[0], 'the first mounted viewer stays live');
    assert.equal(viewers[1].destroyCalls, 1, 'the late viewer is destroyed');
    assert.deepEqual(viewers[1].listeners, [], 'and never reports events');
    assert.equal(viewers[0].destroyCalls, 0);
}

async function aFailedMountOvertakenByAnotherLeavesTheLiveViewerEditable() {
    const first = makeViewer('first');
    const waits = [];
    const h = harness({ filePath: EXCLUSIVE }, (attempt) => new Promise((resolve, reject) => {
        waits.push(attempt === 1 ? () => resolve(first) : () => reject(new Error('mount failed')));
    }));
    const mounted = h.replacement.replaceViewer(EXCLUSIVE, BYTES);
    const failed = h.replacement.replaceViewer(EXCLUSIVE, BYTES);
    while (waits.length < 2) await new Promise((resolve) => setImmediate(resolve));
    waits[0]();
    assert.equal(await mounted, true);
    waits[1]();
    assert.equal(await failed, true, 'the path is bound by the other mount');
    assert.equal(h.runtime.viewer, first);
    assert.equal(first.enabled.at(-1), true, 'the failed mount does not lock the live viewer');
    assert.equal(h.runtime._cowRemountPendingPath, '', 'no remount stays pending');
    assert.equal(!!h.runtime._cowRemountRetryScheduled, false, 'no retry is scheduled');
}

async function aRemountOvertakenByARebindToANewerKeyKeepsTheViewer() {
    const late = makeViewer('late');
    let finish = null;
    const h = harness({}, () => new Promise((resolve) => { finish = () => resolve(late); }));
    const pending = h.replacement.replaceViewer(EXCLUSIVE, BYTES);
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await h.replacement.rebindToStoredExport(LATER, BYTES, h.oldViewer), true);
    finish();
    assert.equal(await pending, false, 'the older target reports no mount');
    assert.equal(h.runtime.viewer, h.oldViewer, 'the rebound viewer stays live');
    assert.equal(h.oldViewer.destroyCalls, 0);
    assert.equal(late.destroyCalls, 1, 'the viewer for the older key is destroyed');
    assert.equal(h.runtime.filePath, LATER);
    assert.deepEqual(h.runtime.viewerStoredExport, { viewer: h.oldViewer, path: LATER });
    assert.equal(h.runtime._cowRemountPendingPath, '', 'nothing stays pending');
    assert.equal(!!h.runtime._cowRemountRetryScheduled, false, 'no retry is scheduled');
}

async function aRetryScheduledForAnOlderKeyMountsNothing() {
    const h = harness({ filePath: EXCLUSIVE }, () => makeViewer('late'));
    h.replacement.scheduleRemount(EXCLUSIVE);
    assert.equal(await h.replacement.rebindToStoredExport(LATER, BYTES, h.oldViewer), true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(h.calls.created.length, 0, 'the obsolete retry does not remount');
    assert.equal(h.runtime.viewer, h.oldViewer);
    assert.equal(h.runtime.filePath, LATER);
}

async function aRetryOfAReplacedSetupMountsNothing() {
    let live = true;
    const h = harness({}, () => makeViewer('late'), () => live);
    h.replacement.scheduleRemount(EXCLUSIVE);
    live = false;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(h.calls.created.length, 0, 'a replaced setup does not remount');
}

async function aStoredExportRebindsOnlyTheViewerThatMadeIt() {
    const h = harness({}, () => null);
    const other = makeViewer('replaced');
    assert.equal(await h.replacement.rebindToStoredExport(EXCLUSIVE, BYTES, other), false);
    assert.equal(h.runtime.filePath, SHARED, 'a replaced viewer moves nothing');
    assert.equal(await h.replacement.rebindToStoredExport(EXCLUSIVE, BYTES, h.oldViewer), true);
    assert.equal(h.runtime.filePath, EXCLUSIVE);
    assert.deepEqual(h.runtime.viewerStoredExport, { viewer: h.oldViewer, path: EXCLUSIVE });
    assert.equal(h.runtime.viewer, h.oldViewer, 'the viewer stays mounted');
}

(async function main() {
    await aFailedMountRetriesWhileTheOldViewerLives();
    await aMountDuringMaterializationStaysLocked();
    await aRuntimeDestroyedDuringTheMountKeepsNothing();
    await overlappingMountsKeepOneViewer();
    await aFailedMountOvertakenByAnotherLeavesTheLiveViewerEditable();
    await aRemountOvertakenByARebindToANewerKeyKeepsTheViewer();
    await aRetryScheduledForAnOlderKeyMountsNothing();
    await aRetryOfAReplacedSetupMountsNothing();
    await aStoredExportRebindsOnlyTheViewerThatMadeIt();
    console.log(`${checks} checks passed`);
})().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});
