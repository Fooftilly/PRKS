/**
 * Passages: the pending overlay of a Work's Passage list and the three
 * operation shapes.
 *
 * A projection over the durable operation list. Nothing here writes a pending
 * value into the disposable cache.
 */
(function (root) {
    'use strict';

    const CREATE_REFUSALS = Object.freeze([
        'SOURCE_CHANGED', 'SOURCE_NOT_FOUND', 'SOURCE_UNAVAILABLE', 'SOURCE_UNREADABLE',
        'CORRECTED_PASSAGE_NOT_FOUND', 'ANNOTATION_NOT_FOUND', 'TOO_MANY_PASSAGES', 'PAGE_OUT_OF_RANGE',
    ]);

    function isRevision(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    function unsettled(operations, operation) {
        return (operations || []).filter(op => op && op.entity_type === 'passage' &&
            op.operation === operation && op.status !== 'acknowledged');
    }

    /* A refused deletion stops hiding its entity: see
     * `prksDurableDeletionAwaitsServer` in local-store.js for why. */
    const awaitsServer = function (op) {
        const shared = root.prksDurableDeletionAwaitsServer;
        return typeof shared === 'function' ? shared(op)
            : !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
    };

    function workOf(op) {
        const context = op && op.local_context;
        return context && typeof context.work_id === 'string' ? context.work_id : null;
    }

    /* The server gives a time as UTC `YYYY-MM-DD HH:MM:SS`; rows are ordered by that text. */
    function serverTime(iso) {
        const at = new Date(typeof iso === 'string' ? iso : NaN);
        return Number.isNaN(at.getTime()) ? '' : at.toISOString().slice(0, 19).replace('T', ' ');
    }

    /** A capture that waits for the server, as a row of its Work's list. */
    function rowFromOp(op) {
        if (!op || op.operation !== 'CREATE_PASSAGE' || typeof op.entity_id !== 'string') return null;
        const payload = op.payload && typeof op.payload === 'object' ? op.payload : {};
        const context = op.local_context && typeof op.local_context === 'object' ? op.local_context : {};
        const label = name => (typeof context[name] === 'string' ? context[name] : '');
        const at = serverTime(op.created_at);
        return {
            id: op.entity_id, pending: true,
            work_id: workOf(op), manifestation_id: null, asset_id: payload.asset_id,
            asset_state: 'active', source_sha256: null, source_state: 'current',
            base_document_version: payload.base_document_version,
            page_index_start: payload.page_index_start, page_index_end: payload.page_index_end,
            page_label_start: label('page_label_start'), page_label_end: label('page_label_end'),
            current_page_label_start: label('page_label_start'),
            current_page_label_end: label('page_label_end'),
            quote: payload.quote, prefix: payload.prefix, suffix: payload.suffix,
            geometry: payload.geometry, capture_method: payload.capture_method,
            capture_detail: payload.capture_detail, annotation_id: payload.annotation_id,
            corrects_passage_id: payload.corrects_passage_id, corrected_by: [],
            title: payload.title, revision: 0, created_at: at, updated_at: at,
        };
    }

    /* `COLLATE "C"` on the server orders ids by code unit. */
    function byCodeUnit(a, b) {
        return a === b ? 0 : a < b ? -1 : 1;
    }

    /* The order of `GET /api/works/{id}/passages`. */
    function inServerOrder(a, b) {
        return byCodeUnit(String(a.asset_id), String(b.asset_id)) ||
            (a.page_index_start - b.page_index_start) ||
            byCodeUnit(String(a.created_at), String(b.created_at)) ||
            byCodeUnit(String(a.id), String(b.id));
    }

    /**
     * The Passages of a Work as the user should see them: the rows last read,
     * the captures that wait, the titles that wait, without the Passages
     * whose deletion waits. `rows` that were never read stay as they are.
     */
    function effectiveWorkPassages(rows, operations, workId) {
        if (!Array.isArray(rows)) return rows;
        const byId = new Map(rows.map(row => [row && row.id, row]));
        const creates = unsettled(operations, 'CREATE_PASSAGE').filter(awaitsServer);
        creates.forEach(function (op) {
            if (workOf(op) !== workId || byId.has(op.entity_id)) return;
            const row = rowFromOp(op);
            if (row) byId.set(row.id, row);
        });
        creates.forEach(function (op) {
            const corrected = byId.get(op.payload && op.payload.corrects_passage_id);
            if (!corrected || corrected.corrected_by.indexOf(op.entity_id) !== -1) return;
            byId.set(corrected.id, Object.assign({}, corrected,
                { corrected_by: corrected.corrected_by.concat([op.entity_id]) }));
        });
        const pending = pendingPassages(operations);
        pending.titles.forEach(function (title, id) {
            const row = byId.get(id);
            if (row) byId.set(id, Object.assign({}, row, { title: title }));
        });
        const gone = pending.gone;
        if (!gone.size) return Array.from(byId.values()).filter(Boolean).sort(inServerOrder);
        /* The server clears what names a deleted Passage. */
        return Array.from(byId.values()).filter(row => row && !gone.has(row.id)).map(function (row) {
            const by = Array.isArray(row.corrected_by) ? row.corrected_by : [];
            const corrects = gone.has(row.corrects_passage_id);
            if (!corrects && !by.some(id => gone.has(id))) return row;
            return Object.assign({}, row, { corrected_by: by.filter(id => !gone.has(id)) },
                corrects ? { corrects_passage_id: null } : {});
        }).sort(inServerOrder);
    }

    /** Unsent titles by Passage id. */
    function pendingTitles(operations) {
        const titles = new Map();
        unsettled(operations, 'SET_PASSAGE_FIELDS').filter(awaitsServer)
            .slice().sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const title = op.payload && op.payload.fields && op.payload.fields.title;
                if (typeof title === 'string') titles.set(op.entity_id, title);
            });
        return titles;
    }

    /** What waits for the server about Passages of any Work: the new titles, and which are deleted. */
    function pendingPassages(operations) {
        return {
            titles: pendingTitles(operations),
            gone: new Set(unsettled(operations, 'DELETE_PASSAGE').filter(awaitsServer).map(op => op.entity_id)),
        };
    }

    /** Source rows whose quoted Passages have the titles that wait on this device. */
    function sourcesWithPendingTitles(sources, operations) {
        if (!Array.isArray(sources)) return sources;
        const titles = pendingTitles(operations);
        return !titles.size ? sources : sources.map(row => (row && row.passage && titles.has(row.passage_id)
            ? Object.assign({}, row, { passage: Object.assign({}, row.passage, { title: titles.get(row.passage_id) }) })
            : row));
    }

    function isPassageList(value) {
        return Array.isArray(value) && value.every(row => row && typeof row === 'object' &&
            typeof row.id === 'string' && isRevision(row.revision));
    }

    /** The Passages of a Work from the server, or from the cache offline. */
    function readWorkPassages(workId, options) {
        return root.prksOfflineReadEntity('work-passages', workId,
            '/api/works/' + encodeURIComponent(workId) + '/passages',
            Object.assign({}, options || {}, { validate: isPassageList }));
    }

    function isAssetPages(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value) &&
            typeof value.asset_id === 'string' &&
            typeof value.document_version === 'string' && value.document_version !== '' &&
            typeof value.content_url === 'string' &&
            Array.isArray(value.page_labels) && value.page_labels.every(label => typeof label === 'string');
    }

    /** The document a PDF file holds and its page labels, or the last answer offline. */
    function readAssetPages(assetId, options) {
        return root.prksOfflineReadEntity('asset-pages', assetId,
            '/api/assets/' + encodeURIComponent(assetId) + '/pages',
            Object.assign({}, options || {}, { validate: isAssetPages }));
    }

    /** @type {Set<(workId: string) => void>} */
    const sourceWatchers = new Set();

    /**
     * A file of the Work changed: its page labels, its bytes or an annotation
     * that a Passage names. What was read of them is dropped and each list of
     * the Work reads again. `assetId` names the file when its bytes changed.
     */
    function passageSourceChanged(workId, assetId) {
        const mark = root.prksOfflineMarkEntityChanged;
        if (typeof mark === 'function') {
            mark('work-passages', String(workId));
            if (assetId) mark('asset-pages', String(assetId));
        }
        if (typeof root.prksOfflineMarkHighlightsChanged === 'function') root.prksOfflineMarkHighlightsChanged();
        Array.from(sourceWatchers).forEach(listener => {
            try { listener(String(workId)); } catch (_e) {}
        });
    }

    function watchPassageSources(listener) {
        sourceWatchers.add(listener);
        return () => { sourceWatchers.delete(listener); };
    }

    /**
     * True when `shown`, the `readAssetPages` answer for the bytes a reader
     * shows, is the document the Passage was captured on. A replacement keeps
     * the Asset and changes the pages.
     */
    function onDocument(row, shown) {
        if (!row || !shown || shown.asset_id !== row.asset_id) return false;
        const recorded = typeof row.source_sha256 === 'string' && row.source_sha256 !== '';
        const named = recorded ? row.source_sha256 : row.base_document_version;
        return typeof named === 'string' && named !== '' &&
            named === (recorded ? shown.source_sha256 : shown.document_version);
    }

    /**
     * Where the Passages on the document a reader shows are: one mark for each
     * page of a Passage, or its marked text in an e-book.
     */
    function markersOf(rows, assetId, shown) {
        const marks = [];
        (Array.isArray(rows) ? rows : []).forEach(function (row) {
            if (!row || row.asset_id !== assetId || row.source_state !== 'current' || !Array.isArray(row.geometry) ||
                !onDocument(row, shown)) return;
            const detail = row.capture_detail;
            if (row.capture_method === 'reader_text' && detail) {
                marks.push({ id: row.id, pageIndex: row.page_index_start, start: detail.start, end: detail.end,
                    cfi: detail.cfi || '', quote: row.quote, prefix: row.prefix || '' });
                return;
            }
            row.geometry.forEach(function (page) {
                if (!page || !Number.isSafeInteger(page.page_index) || !Array.isArray(page.rects)) return;
                marks.push({ id: row.id, pageIndex: page.page_index, rects: page.rects });
            });
        });
        return marks;
    }

    /**
     * Gives `show` the marks of the Work's Passages on one file, and again
     * when they change. The list is read from the server once, then only
     * when the server answered a Passage operation, a file changed or the
     * connection returned.
     * `shown()` gives the document of the reader; call `repaint` on the
     * returned stop function when it changes.
     */
    function watchPassageMarkers(workId, assetId, show, shown) {
        let held = null;
        let waiting = [];
        let run = 0;
        let owed = true;
        let fresh = false;
        let reading = 0;
        let stopped = false;
        const queued = () => Promise.resolve()
            .then(() => root.prksSync.store.listOperations())
            .then(rows => (Array.isArray(rows) ? rows : []), () => []);
        /* Only the title is editable, so a title write moves no mark. */
        const movesMarks = op => !!op && op.entity_type === 'passage' && op.operation !== 'SET_PASSAGE_FIELDS';
        /* A Work merge moves Passages without changing the Work their waiting writes name. */
        const names = op => !!op && op.entity_type === 'passage' && (workOf(op) === workId ||
            (!!op.payload && op.payload.asset_id === assetId) ||
            (Array.isArray(held) && held.some(row => row && row.id === op.entity_id)));
        const ours = op => movesMarks(op) && names(op);
        /* A title refused because the Passage is gone: another device deleted it. */
        const goneBy = op => !!op && !!op.server_result && op.server_result.code === 'ENTITY_NOT_FOUND' &&
            (names(op) || held === null || reading > 0);
        const unsettledIds = queue => queue
            .filter(op => ours(op) && (op.status === 'pending' || op.status === 'syncing'))
            .map(op => op.op_id);
        /* One list read per piece of evidence: a queue change alone waits for the read on its way. */
        let evidence = 0;
        let reader = null;
        function load(queue) {
            if (reader && reader.evidence === evidence) return reader.read;
            // A shared request can be one that started before the answer.
            const newer = fresh;
            const unrecorded = queue.some(op => op && op.operation === 'CREATE_WORK' &&
                op.entity_id === workId && op.status !== 'acknowledged');
            const read = unrecorded ? Promise.resolve([]) : (async () => {
                reading += 1;
                try {
                    const result = await readWorkPassages(workId, newer ? { requestPolicy: { dedupe: false } } : undefined);
                    return result && Array.isArray(result.value) ? result.value : null;
                } catch (_) {
                    return null;
                } finally {
                    reading -= 1;
                }
            })();
            const entry = { evidence, read };
            reader = entry;
            // A failed read is tried again on the next queue change.
            void read.then(list => { if (list === null && reader === entry) reader = null; });
            return read;
        }
        async function refresh(whole, answered) {
            if (whole) owed = true;
            if (answered) fresh = true;
            if (whole || answered) evidence += 1;
            const mine = ++run;
            let queue = await queued();
            if (stopped || mine !== run) return;
            const now = unsettledIds(queue);
            if (waiting.some(id => now.indexOf(id) === -1)) {
                owed = true;
                fresh = true;
                evidence += 1;
            }
            waiting = now;
            if (owed || held === null) {
                const basis = evidence;
                const read = await load(queue);
                if (stopped || mine !== run) return;
                if (read !== null && basis === evidence) {
                    owed = false;
                    fresh = false;
                }
                held = read;
                queue = await queued();
                if (stopped || mine !== run) return;
                waiting = unsettledIds(queue);
            }
            show(markersOf(effectiveWorkPassages(held || [], queue, workId), assetId,
                typeof shown === 'function' ? shown() : null));
        }
        const stops = [watchPassageSources(function (changed) { if (changed === workId) void refresh(true); })];
        if (root.prksSync && typeof root.prksSync.subscribe === 'function') {
            stops.push(root.prksSync.subscribe(function (event) {
                /* An answer from this tab or another one: a queue read that raced it may never have seen the operation. */
                const answer = event && (event.relayed || event);
                const op = answer && answer.acknowledged ? answer.op : null;
                // A list still on its way may hold a Passage that this answer names.
                const marked = ours(op) || (movesMarks(op) && (held === null || reading > 0)) ||
                    goneBy(event && event.refused);
                void refresh(marked, marked);
            }));
        }
        if (typeof root.prksOfflineRuntimeSubscribe === 'function') {
            /* Another device may have changed the list while this one was offline. */
            const online = state => state === undefined || state === 'online';
            let connected = online(typeof root.prksOfflineRuntimeState === 'function' ? root.prksOfflineRuntimeState() : undefined);
            stops.push(root.prksOfflineRuntimeSubscribe(function (state) {
                const was = connected;
                connected = online(state);
                if (!was && connected) void refresh(true, true);
            }));
        }
        void refresh(true);
        const stop = function () {
            stopped = true;
            stops.forEach(function (each) { if (typeof each === 'function') each(); });
        };
        stop.repaint = function () { if (!stopped) void refresh(false); };
        return stop;
    }

    /* A rectangle with its first corner before its second, as the server asks. */
    function cornered(rect) {
        if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return null;
        return [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]),
            Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
    }

    /**
     * The capture of a text selection in the reader, for `createPassage`.
     * `pages` is what `readAssetPages` gave for the file. `selection` holds
     * the selected text and, per page, its rectangles in the space that
     * annotations use. `annotationId` names the annotation that marks the
     * text. Null when there is no text or no place to anchor it.
     */
    function captureFromSelection(workId, pages, selection, annotationId) {
        if (!isAssetPages(pages) || !selection || !Array.isArray(selection.pages)) return null;
        const quote = typeof selection.text === 'string' && selection.text.trim() ? selection.text : '';
        const geometry = [];
        for (const page of selection.pages.slice().sort((a, b) => a.pageIndex - b.pageIndex)) {
            const rects = (page && Array.isArray(page.rects) ? page.rects : []).map(cornered).filter(Boolean);
            if (!page || !Number.isSafeInteger(page.pageIndex) || page.pageIndex < 0 || !rects.length) return null;
            if (Number.isSafeInteger(pages.page_count) && page.pageIndex >= pages.page_count) return null;
            geometry.push({ page_index: page.pageIndex, rects: rects });
        }
        if (!quote || !geometry.length) return null;
        const first = geometry[0].page_index;
        const last = geometry[geometry.length - 1].page_index;
        const label = index => pages.page_labels[index] || '';
        const capture = {
            work_id: workId, asset_id: pages.asset_id, base_document_version: pages.document_version,
            page_index_start: first, page_index_end: last, quote: quote, geometry: geometry,
            capture_method: 'pdf_text', page_label_start: label(first), page_label_end: label(last),
        };
        if (annotationId) capture.annotation_id = String(annotationId);
        return capture;
    }

    // PDF text markup subtypes: highlight, underline, squiggly, strikeout.
    const TEXT_MARKUP_TYPES = [9, 10, 11, 12];
    const TEXT_MARKUP_NAMES = /^(highlight|underline|squiggly|strike(out)?)$/;

    /* Whether the annotation marks text. A shape or ink only covers an area of the page. */
    function quotableAnnotation(raw) {
        if (!raw || typeof raw !== 'object') return false;
        if (Array.isArray(raw.segmentRects) && raw.segmentRects.length) return true;
        if (TEXT_MARKUP_TYPES.indexOf(Number(raw.type)) !== -1) return true;
        return [raw.type, raw.subtype].some(name => typeof name === 'string' && TEXT_MARKUP_NAMES.test(name.toLowerCase()));
    }

    /* The rectangles of a markup annotation as the viewer stores it, each as two corners. */
    function rectsOfAnnotation(raw) {
        if (!raw || typeof raw !== 'object') return [];
        const segments = Array.isArray(raw.segmentRects) && raw.segmentRects.length ? raw.segmentRects : [raw.rect];
        return segments.map(box => {
            const at = box && box.origin;
            const size = box && box.size;
            if (!at || !size || ![at.x, at.y, size.width, size.height].every(Number.isFinite)) return null;
            return size.width > 0 && size.height > 0 ? [at.x, at.y, at.x + size.width, at.y + size.height] : null;
        }).filter(Boolean);
    }

    /* ---- durable writers ---- */

    function sync() {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Passages are not available.');
        return runtime;
    }

    /**
     * How many Passages a delete of the Work removes, or null when only the
     * server can tell: a cached list can miss captures made elsewhere. The
     * server names their ids only, so no file of the Work is read.
     */
    async function countWorkPassages(workId) {
        try {
            const store = sync().store;
            const before = waitingPassageOps(await store.listOperations());
            const res = await root.prksRequest('/api/works/' + encodeURIComponent(workId) + '/passage-ids');
            const body = res && res.ok ? await res.json() : null;
            if (!body || !Array.isArray(body.ids) || !body.ids.every(id => typeof id === 'string')) return null;
            const operations = await store.listOperations();
            // An operation the server answered during the read may be in neither the list nor the queue.
            if (waitingPassageOps(operations) !== before) return null;
            const ids = new Set(body.ids);
            unsettled(operations, 'CREATE_PASSAGE').filter(awaitsServer)
                .forEach(op => { if (workOf(op) === workId) ids.add(op.entity_id); });
            unsettled(operations, 'DELETE_PASSAGE').filter(awaitsServer).forEach(op => ids.delete(op.entity_id));
            return ids.size;
        } catch (_) {
            return null;
        }
    }

    function waitingPassageOps(operations) {
        return (operations || []).filter(op => op && op.entity_type === 'passage' && awaitsServer(op))
            .map(op => op.op_id).sort().join(' ');
    }

    async function write(run) {
        const runtime = sync();
        const op = await run(runtime.store);
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    const createPassageDurably = capture => write(store => store.createPassage(capture));
    const savePassageTitleDurably = (passageId, title, observed, workId) =>
        write(store => store.savePassageTitle(passageId, title, observed, workId));
    const deletePassageDurably = (passageId, context) =>
        write(store => store.deletePassage(passageId, context));

    /* ---- sync handlers ---- */

    function names(data, op) {
        return !!data && data.passage_id === op.entity_id;
    }

    const waits = op => op.status === 'pending' || op.status === 'syncing';

    /* An edit of an unsent annotation write replaces it under another
     * operation id, so the capture is ordered by the annotation, not by an id.
     * A deletion queued after the capture waits for it instead. */
    function createReadyToSend(capture, byId) {
        const annotation = capture.payload && capture.payload.annotation_id;
        if (!annotation) return true;
        const workId = capture.local_context && capture.local_context.work_id;
        for (const other of byId.values()) {
            if (other.entity_type !== 'work' || other.entity_id !== workId || !other.payload ||
                other.payload.annotation_id !== annotation || !waits(other)) continue;
            // Another file of the Work can hold an annotation with the same id.
            if (other.payload.asset_id && other.payload.asset_id !== capture.payload.asset_id) continue;
            if (other.operation === 'DELETE_PDF_ANNOTATION' && (other.sequence || 0) > (capture.sequence || 0)) continue;
            return false;
        }
        return true;
    }

    /** Whether a citation list names the Passage, or replaces one that did: the deletion changes that list too. */
    function changesCitationOf(op, passageId) {
        const sources = (op.payload && op.payload.sources) || [];
        const replaced = (op.local_context && op.local_context.replaced_passages) || [];
        return sources.some(row => row && row.passage_id === passageId) || replaced.indexOf(passageId) !== -1;
    }

    /* Titles, corrections and citations that name the Passage settle before its
     * deletion. Their success is not needed: a refused one must not hold it. */
    function deleteReadyToSend(deletion, byId) {
        for (const other of byId.values()) {
            if (!waits(other)) continue;
            if ((other.operation === 'CREATE_ARGUMENT' || other.operation === 'SET_ARGUMENT_SOURCES') &&
                changesCitationOf(other, deletion.entity_id)) return false;
            if (other.entity_type !== 'passage') continue;
            if (other.operation === 'SET_PASSAGE_FIELDS' && other.entity_id === deletion.entity_id) return false;
            if (other.operation === 'CREATE_PASSAGE' && other.payload &&
                other.payload.corrects_passage_id === deletion.entity_id) return false;
        }
        return true;
    }

    const createHandler = {
        readyToSend: createReadyToSend,
        isResult: function (data, op) {
            if (!names(data, op)) return false;
            if (data.code !== 'ACKNOWLEDGED') return CREATE_REFUSALS.indexOf(data.code) !== -1;
            if (typeof data.changed !== 'boolean' || !isRevision(data.server_revision)) return false;
            return !data.changed || (!!data.passage && data.passage.id === data.passage_id &&
                typeof data.passage.work_id === 'string');
        },
        terminal: data => ({ conflict: { code: data.code } }),
        failDependentsOnConflict: true,
        reconcile: (data, op) => root.prksOfflineReconcileCreatedPassage(data, op),
    };

    const fieldsHandler = {
        isResult: function (data, op) {
            if (!names(data, op)) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' && isRevision(data.server_revision);
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return isRevision(data.current_revision);
                case 'ENTITY_NOT_FOUND':
                    return true;
                default: return false;
            }
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (isRevision(data.current_revision)) out.current_revision = data.current_revision;
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcilePassageFields(data, op),
    };

    const deleteHandler = {
        readyToSend: deleteReadyToSend,
        isResult: (data, op) => names(data, op) && data.code === 'ACKNOWLEDGED' &&
            typeof data.changed === 'boolean',
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileDeletedPassage(data, op),
    };

    /* `refusalMessage` in frontend-app/src/features/passages/model.ts holds the same table. */
    const REFUSAL_KEYS = {
        scope_busy: 'passages.blocked.busy',
        entity_deleted: 'passages.blocked.deleting',
        dependency_failed: 'passages.blocked.dependency',
        invalid_envelope: 'passages.blocked.invalid',
        invalid_base: 'passages.blocked.invalid',
    };

    /** The catalog key that tells the user why the durable store refused a change; `fallback` when it named no reason. */
    function refusalKey(error, fallback) {
        const code = error && error.prksLocalStoreCode;
        return typeof code === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_KEYS, code)
            ? REFUSAL_KEYS[code] : fallback;
    }

    Object.assign(root, {
        prksPassageRefusalKey: refusalKey,
        prksPassageRowFromOp: rowFromOp,
        prksPassagesInServerOrder: inServerOrder,
        prksEffectiveWorkPassages: effectiveWorkPassages,
        prksPendingPassages: pendingPassages,
        prksSourcesWithPendingPassageTitles: sourcesWithPendingTitles,
        prksIsPassageList: isPassageList,
        prksReadWorkPassages: readWorkPassages,
        prksReadAssetPages: readAssetPages,
        prksPassageSourceChanged: passageSourceChanged,
        prksWatchPassageSources: watchPassageSources,
        prksPassageMarkersOf: markersOf,
        prksWatchPassageMarkers: watchPassageMarkers,
        prksPassageCaptureFromSelection: captureFromSelection,
        prksPassageRectsOfAnnotation: rectsOfAnnotation,
        prksPassageQuotableAnnotation: quotableAnnotation,
        prksCountWorkPassages: countWorkPassages,
        prksCreatePassageDurably: createPassageDurably,
        prksSavePassageTitleDurably: savePassageTitleDurably,
        prksDeletePassageDurably: deletePassageDurably,
        prksPassageCreateSyncHandler: createHandler,
        prksPassageFieldsSyncHandler: fieldsHandler,
        prksPassageDeleteSyncHandler: deleteHandler,
    });
})(typeof window === 'undefined' ? globalThis : window);
