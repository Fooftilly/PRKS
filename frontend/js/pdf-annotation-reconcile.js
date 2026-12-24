/**
 * Viewer projection of effective PDF annotation state.
 *
 * Canonical / durable state is the authority. EmbedPDF is a projection:
 * create / update / delete PRKS-managed user annotations by ID only.
 * Never touch Links, widgets, watermarks, or other non-user artifacts.
 *
 * Reconciliation feedback must not look like user mutations (suppress depth).
 */
(function (root) {
    'use strict';

    const ID_KEYS = ['id', 'uuid', 'annotationId', '_id', 'annotation_id', 'ID'];
    const MANAGED_IDS = '__prksManagedAnnotationIds';
    const PROJECTION = '__prksAnnotationProjection';

    function annotationId(item) {
        if (!item || typeof item !== 'object') return '';
        if (typeof root.prksPdfAnnotationCanonicalId === 'function') {
            return root.prksPdfAnnotationCanonicalId(item) || '';
        }
        for (let i = 0; i < ID_KEYS.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(item, ID_KEYS[i])) continue;
            const value = item[ID_KEYS[i]];
            if (value == null || typeof value === 'boolean' || typeof value === 'object') continue;
            const text = String(value).trim();
            if (text) return text;
        }
        return '';
    }

    function pageIndexOf(item) {
        if (!item || typeof item !== 'object') return 0;
        const raw = item.pageIndex != null ? item.pageIndex
            : (item.page_index != null ? item.page_index
                : (item.page != null ? item.page : item.pageNumber));
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0 && Math.trunc(n) === n) return n;
        return 0;
    }

    /** Whether `desired` needs a load this reader cannot do: a new annotation, or another kind or page. */
    function cannotLoad(viewer, live, desired) {
        if (typeof viewer.canLoadAnnotation !== 'function') return false;
        if (live && Number(live.type) === Number(desired.type) && pageIndexOf(live) === pageIndexOf(desired)) return false;
        return !viewer.canLoadAnnotation(viewerAnnotationObject(desired));
    }

    function viewerRawObjects(viewer) {
        if (!viewer || typeof viewer.getAnnotations !== 'function') return [];
        const out = [];
        for (const a of viewer.getAnnotations() || []) {
            const obj = a && a.raw && typeof a.raw === 'object' ? a.raw : a;
            if (obj && typeof obj === 'object') out.push(obj);
        }
        return out;
    }

    function viewerRawObject(viewer, id) {
        const a = viewer.getAnnotation(id);
        return a && a.raw && typeof a.raw === 'object' ? a.raw : a;
    }

    /**
     * Conservative PRKS-managed user-markup classifier for reconcile.
     * Prefer a caller-supplied isManaged when works-pdf's richer filter is available.
     */
    function defaultIsManaged(item) {
        if (!item || typeof item !== 'object') return false;
        if (!annotationId(item)) return false;
        const typeNum = Number(item.type ?? item.annotationType);
        if (typeNum === 9 || typeNum === 10) return true;
        const typ = String(item.type || item.annotationType || item.subtype || '').toLowerCase();
        if (typ === 'highlight' || typ === 'underline') return true;
        const custom = item.custom && typeof item.custom === 'object' ? item.custom : null;
        if (custom && typeof custom.prksComment === 'string') return true;
        if (Array.isArray(item.segmentRects) && item.segmentRects.length > 0) return true;
        return false;
    }

    function isLinkLike(item) {
        if (!item || typeof item !== 'object') return false;
        if (Number(item.type ?? item.annotationType) === 2) return true;
        const blob = [item.type, item.annotationType, item.subtype, item.subType]
            .filter(Boolean).map(String).join(' ').toLowerCase();
        return blob.includes('link') || blob.includes('uri') || blob.includes('goto');
    }

    function managedIdSet(viewer) {
        const raw = viewer && viewer[MANAGED_IDS];
        if (raw instanceof Set) return raw;
        return new Set();
    }

    function roundTrip(item) {
        if (typeof root.prksRoundTripPdfAnnotation === 'function') {
            return root.prksRoundTripPdfAnnotation(item);
        }
        return item && typeof item === 'object' ? Object.assign({}, item) : null;
    }

    // EmbedPDF annotation fields typed `Date`. Acknowledged rows arrive through
    // JSON, so these are ISO strings by then. Handing a string to the viewer
    // makes its engine write never settle: the commit lock stays held and no
    // later edit in that document is ever committed or synced (#401).
    const DATE_KEYS = ['created', 'modified'];

    /** A copy of `desired` the viewer can commit: dates revived, bad ones dropped. */
    function viewerAnnotationObject(desired) {
        const out = Object.assign({}, desired);
        DATE_KEYS.forEach(function (key) {
            if (!Object.prototype.hasOwnProperty.call(out, key)) return;
            const value = out[key];
            if (value instanceof Date && !Number.isNaN(value.getTime())) return;
            const revived = typeof value === 'string' || typeof value === 'number'
                ? new Date(value)
                : null;
            if (revived && !Number.isNaN(revived.getTime())) out[key] = revived;
            else delete out[key];
        });
        return out;
    }

    // Fields a user edit can add that the viewer keeps unless a patch names
    // them, with the value that clears each one.
    const CLEARABLE_KEYS = { contents: '', custom: undefined };

    /**
     * The update that puts `live` back on `desired`. An update only merges, so
     * a comment the acknowledged row never had (an unsaved popup draft on a
     * highlight with no comment yet) is cleared explicitly; otherwise it
     * stays in the viewer and its next commit records the draft (#401).
     */
    function viewerUpdatePatch(live, desired) {
        const patch = viewerAnnotationObject(desired);
        delete patch.id;
        Object.keys(CLEARABLE_KEYS).forEach(function (key) {
            if (Object.prototype.hasOwnProperty.call(patch, key)) return;
            if (!live || live[key] === undefined) return;
            patch[key] = CLEARABLE_KEYS[key];
        });
        return patch;
    }

    function semanticallyEqual(left, right) {
        if (typeof root.prksPdfAnnotationsSemanticallyEqual === 'function') {
            return root.prksPdfAnnotationsSemanticallyEqual(left, right);
        }
        return JSON.stringify(left) === JSON.stringify(right);
    }

    /**
     * Align the viewer to effectiveAnnotations (present PRKS-managed set).
     *
     * @param {object} viewer EmbedPDF / PrksPdfViewer handle
     * @param {Array|function(): Array} effectiveAnnotations present annotations (ack + pending
     *   overlay); a function is read after the viewer's own annotation load, so a pass
     *   that waited projects the state of that moment
     * @param {object} [options]
     * @param {function} [options.isManaged] user-markup predicate
     * @param {Iterable<string>} [options.seedManagedIds] ids known managed before this pass
     *   (include known-absent tombstone ids so stale deleted markup is removed
     *   when the viewer opens a lagging PDF with an empty managed-ID set)
     * @param {object|function(): object} [options.knownAbsent] map of tombstone annotation id →
     *   revision; keys are merged into the managed seed (same role as seedManagedIds). A
     *   function is read together with a reader of effectiveAnnotations
     * @param {Iterable<string>|function(): Iterable<string>} [options.holdIds] ids with a user
     *   edit the host has not recorded yet; the pass writes none of them
     * @returns {Promise<{created:number,updated:number,deleted:number,skipped:number,held:number,unshowable:string[]}>}
     *   `held`: annotations the user changed while this pass waited; their own events record them.
     *   `unshowable`: annotations this viewer cannot draw; they stay out of the PDF.
     */
    function reconcileViewerAnnotations(viewer, effectiveAnnotations, options) {
        if (!viewer || typeof viewer.getAnnotations !== 'function') {
            return Promise.resolve({ created: 0, updated: 0, deleted: 0, skipped: 0, held: 0, unshowable: [] });
        }
        // One pass at a time per viewer: an overlapping pass would read the other pass's writes as
        // user edits and keep them. A waiting pass gives way to a later call, whose state is newer,
        // and settles with that call's result.
        const owner = viewer[PROJECTION] || (viewer[PROJECTION] = { running: false, next: null });
        // What the viewer showed when this state was submitted. A change after that is a user edit
        // the state cannot hold yet, however long the pass waits to start.
        const baseline = new Map();
        for (const item of viewerRawObjects(viewer)) {
            const id = annotationId(item);
            if (id) baseline.set(id, item);
        }
        if (!owner.running) return startProjection(viewer, owner, effectiveAnnotations, options, baseline);
        if (!owner.next) {
            const next = { effective: null, options: null };
            next.result = new Promise(function (resolve, reject) {
                next.resolve = resolve;
                next.reject = reject;
            });
            owner.next = next;
        }
        owner.next.effective = effectiveAnnotations;
        owner.next.options = withReplacedProtection(options, owner.next.options);
        owner.next.baseline = baseline;
        return owner.next.result;
    }

    function readIds(value) {
        const ids = typeof value === 'function' ? value() : value;
        const out = new Set();
        if (ids && typeof ids[Symbol.iterator] === 'function') {
            for (const id of ids) if (id) out.add(String(id));
        }
        return out;
    }

    /**
     * A replaced caller settles with the newer pass, so that pass keeps every id the replaced one
     * was told is deleted, and every user edit it was told to hold. A newer present row still
     * wins over a deletion seed: a pass never deletes an effective id.
     */
    function withReplacedProtection(options, replaced) {
        if (!replaced) return options;
        const merged = Object.assign({}, options || {});
        const seeds = new Set(merged.seedManagedIds || []);
        for (const id of replaced.seedManagedIds || []) seeds.add(id);
        if (seeds.size) merged.seedManagedIds = seeds;
        const read = (value) => {
            const known = typeof value === 'function' ? value() : value;
            return known && typeof known === 'object' && !Array.isArray(known) ? known : {};
        };
        const older = replaced.knownAbsent;
        const newer = merged.knownAbsent;
        if (older || newer) {
            // Ids are member text: a plain `{}` would take `__proto__` as its prototype and lose that id.
            merged.knownAbsent = () => {
                const out = Object.create(null);
                for (const known of [read(older), read(newer)]) {
                    for (const id of Object.keys(known)) out[id] = known[id];
                }
                return out;
            };
        }
        const olderHold = replaced.holdIds;
        const newerHold = merged.holdIds;
        if (olderHold || newerHold) {
            merged.holdIds = () => new Set([...readIds(olderHold), ...readIds(newerHold)]);
        }
        return merged;
    }

    function startProjection(viewer, owner, effectiveAnnotations, options, baseline) {
        owner.running = true;
        const pass = projectAnnotations(viewer, owner, effectiveAnnotations, options, baseline);
        const after = function () {
            owner.running = false;
            const next = owner.next;
            owner.next = null;
            if (next) {
                startProjection(viewer, owner, next.effective, next.options, next.baseline)
                    .then(next.resolve, next.reject);
            }
        };
        pass.then(after, after);
        return pass;
    }

    async function projectAnnotations(viewer, owner, effectiveAnnotations, options, baseline) {
        const opts = options || {};
        const stats = { created: 0, updated: 0, deleted: 0, skipped: 0, held: 0, unshowable: [] };
        // Until the viewer lists the PDF's own annotations, a known-absent one looks deleted already.
        if (typeof viewer.whenAnnotationsLoaded === 'function') await viewer.whenAnnotationsLoaded();

        const isManaged = typeof opts.isManaged === 'function' ? opts.isManaged : defaultIsManaged;
        // Bodies and tombstones are read in one turn, after the wait: one state.
        const effectiveRead = typeof effectiveAnnotations === 'function'
            ? effectiveAnnotations()
            : effectiveAnnotations;
        const knownAbsent = typeof opts.knownAbsent === 'function' ? opts.knownAbsent() : opts.knownAbsent;
        const holding = readIds(opts.holdIds);
        const effectiveList = Array.isArray(effectiveRead) ? effectiveRead : [];
        const effectiveById = new Map();
        for (let i = 0; i < effectiveList.length; i++) {
            const rt = roundTrip(effectiveList[i]);
            if (!rt) continue;
            const id = annotationId(rt);
            if (!id) continue;
            effectiveById.set(id, rt);
        }

        const previously = managedIdSet(viewer);
        const seeded = opts.seedManagedIds;
        if (seeded) {
            for (const id of seeded) {
                if (id) previously.add(String(id));
            }
        }
        if (knownAbsent && typeof knownAbsent === 'object' && !Array.isArray(knownAbsent)) {
            Object.keys(knownAbsent).forEach(function (id) {
                if (id) previously.add(String(id));
            });
        }
        const nextManaged = new Set(previously);
        // One refused write must not keep the reader from the others. The
        // reconcile still fails at the end, so materialization never exports
        // a projection with an annotation missing.
        const refused = [];
        const write = async function (id, run) {
            try {
                await Promise.resolve(run());
                // This pass's own write is no user edit to the waiting pass.
                const next = owner.next;
                if (next) {
                    const now = viewerRawObject(viewer, id);
                    if (now) next.baseline.set(id, now);
                    else next.baseline.delete(id);
                }
                return true;
            } catch (error) {
                refused.push({ id: id, error: error });
                return false;
            }
        };

        // The viewer drops the events of a write called inside this bracket. The bracket holds only
        // the call: a user write made while this reconcile waits MUST still reach the host.
        const programmatic = (call) => {
            const bracket = typeof viewer.beginProgrammaticAnnotationMutation === 'function' &&
                typeof viewer.endProgrammaticAnnotationMutation === 'function';
            if (bracket) viewer.beginProgrammaticAnnotationMutation();
            try {
                return call();
            } finally {
                if (bracket) viewer.endProgrammaticAnnotationMutation();
            }
        };

        const editedSinceSubmitted = (id, live) => {
            const seen = baseline.get(id);
            return !!seen && !semanticallyEqual(seen, live);
        };

        {
            const current = viewerRawObjects(viewer);
            const currentById = new Map();
            const excluded = new Set();
            for (let i = 0; i < current.length; i++) {
                const item = current[i];
                const id = annotationId(item);
                if (!id) continue;
                if (isLinkLike(item)) {
                    excluded.add(id);
                    continue;
                }
                if (!isManaged(item) && !previously.has(id) && !effectiveById.has(id)) continue;
                currentById.set(id, item);
            }

            // Deletes: only previously-known managed IDs absent from effective.
            for (const id of previously) {
                if (effectiveById.has(id)) continue;
                if (holding.has(id)) {
                    if (currentById.has(id)) stats.held += 1;
                    continue;
                }
                if (excluded.has(id)) {
                    nextManaged.delete(id);
                    continue;
                }
                if (!currentById.has(id)) {
                    // A load of this id may still be in flight: the viewer deletes after it, and ignores an id it never held.
                    if (typeof viewer.deleteAnnotation === 'function' &&
                        !(await write(id, () => programmatic(() => viewer.deleteAnnotation(id))))) continue;
                    nextManaged.delete(id);
                    continue;
                }
                const live = currentById.get(id);
                if (!isManaged(live) && !previously.has(id)) continue;
                // As for an update: a user edit made while earlier writes waited is not in this state yet.
                const now = viewerRawObject(viewer, id);
                if (!now) {
                    nextManaged.delete(id);
                    currentById.delete(id);
                    continue;
                }
                if (!semanticallyEqual(now, live) || editedSinceSubmitted(id, live)) {
                    stats.held += 1;
                    continue;
                }
                if (typeof viewer.deleteAnnotation === 'function') {
                    if (!(await write(id, () => programmatic(() => viewer.deleteAnnotation(id))))) continue;
                    stats.deleted += 1;
                }
                nextManaged.delete(id);
                currentById.delete(id);
            }

            for (const [id, desired] of effectiveById) {
                nextManaged.add(id);
                const live = currentById.get(id);
                if (holding.has(id)) {
                    if (!live || !semanticallyEqual(live, desired)) stats.held += 1;
                    continue;
                }
                if (excluded.has(id)) {
                    // A link holds the id: the annotation cannot be shown, so the projection is incomplete.
                    refused.push({ id: id, error: new Error('a link holds this annotation id') });
                    continue;
                }
                if (cannotLoad(viewer, live, desired)) {
                    // Stays stored and listed: no write of this reader can draw it, so it neither fails the
                    // projection nor keeps the other annotations out of the PDF. The PDF lacks it, so a
                    // copy of another kind or page under its id goes too.
                    if (live) {
                        const now = viewerRawObject(viewer, id);
                        if (now && (!semanticallyEqual(now, live) || editedSinceSubmitted(id, live))) {
                            stats.held += 1;
                            continue;
                        }
                        if (now && typeof viewer.deleteAnnotation === 'function' &&
                            !(await write(id, () => programmatic(() => viewer.deleteAnnotation(id))))) continue;
                        currentById.delete(id);
                    }
                    stats.unshowable.push(id);
                    continue;
                }
                if (!live) {
                    if (typeof viewer.createAnnotation === 'function') {
                        const page = pageIndexOf(desired);
                        if (await write(id, () => programmatic(() => viewer.createAnnotation(page, viewerAnnotationObject(desired))))) {
                            stats.created += 1;
                        }
                    }
                    continue;
                }
                if (semanticallyEqual(live, desired)) {
                    stats.skipped += 1;
                    continue;
                }
                // A user edit made while earlier writes waited is not in `desired` yet: writing would
                // undo it before its own event records it.
                const now = viewerRawObject(viewer, id);
                if (!now || !semanticallyEqual(now, live) || editedSinceSubmitted(id, live)) {
                    stats.held += 1;
                    continue;
                }
                // Prefer update; fall back to delete+create when update is absent.
                if (typeof viewer.updateAnnotation === 'function') {
                    const patch = viewerUpdatePatch(live, desired);
                    if (await write(id, () => programmatic(() => viewer.updateAnnotation(id, patch)))) stats.updated += 1;
                } else if (typeof viewer.deleteAnnotation === 'function' &&
                           typeof viewer.createAnnotation === 'function') {
                    const replaced = await write(id, async () => {
                        await programmatic(() => viewer.deleteAnnotation(id));
                        await programmatic(() => viewer.createAnnotation(pageIndexOf(desired), viewerAnnotationObject(desired)));
                    });
                    if (replaced) stats.updated += 1;
                }
            }

            viewer[MANAGED_IDS] = nextManaged;
        }
        if (refused.length) {
            const failure = new Error('PDF reader refused annotations ' +
                refused.map((item) => item.id).join(', ') + ': ' + String(refused[0].error && refused[0].error.message));
            failure.refusedIds = refused.map((item) => item.id);
            failure.stats = stats;
            throw failure;
        }
        return stats;
    }

    root.prksReconcileViewerAnnotations = reconcileViewerAnnotations;
    root.prksDefaultIsManagedPdfAnnotation = defaultIsManaged;
    root.prksViewerAnnotationObject = viewerAnnotationObject;
})(typeof window !== 'undefined' ? window : globalThis);
