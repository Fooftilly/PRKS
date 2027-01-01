/**
 * Work lifecycle: CREATE_WORK (a video or no file) and DELETE_WORK.
 *
 * Construction is a video or a file without a PDF. PDF binary stays on POST /api/works.
 * Pending creations overlay Work detail; ACK fences the same coherence domains
 * the online create path published.
 *
 * CREATE/DELETE classification for the Work route uses:
 *   1. an in-memory live set updated at enqueue (same-session, synchronous)
 *   2. a persisted per-Work metadata marker written atomically with the
 *      CREATE_WORK / DELETE_WORK row as `{ kind, op_id }` (survives reload;
 *      one-key read — never a full listOperations scan on every cached open;
 *      a conflict, the acknowledgement of a CREATE and the retirement of a
 *      DELETE clear it, only when that op owns the current marker)
 *
 * Empty-ops Promise.race against the durable queue is forbidden: DELETE_WORK
 * intentionally retains the disposable cache until ACK.
 *
 * Browser-local note recovery drafts (#533) follow the same rule: a delete
 * that is only requested keeps them, since the request cancels never-sent
 * note rows and a draft may then be the only copy of that text if the delete
 * later conflicts. They are removed once this device sees the deletion
 * confirmed: by its acknowledgement, or by a never-sent creation folding
 * away. The Work stays marked in localStorage until a later load's retry
 * finds nothing of it left, so a shutdown, another tab's draft or an edit
 * another tab had not stored yet is retried; each retry also needs the
 * server's "Work not found". A Work
 * deleted elsewhere keeps its drafts: a 404 from the library this origin
 * serves now proves nothing about the one they were typed against. A draft
 * whose owner tab is not proven gone stays, and its Work stays marked: a
 * frozen tab still holding the text cannot be told from a crashed one.
 */
(function (root) {
    'use strict';

    const deletionAwaitsServer = root.prksDurableDeletionAwaitsServer ||
        function (op) {
            return !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
        };

    let livePendingDeletes = new Set();
    let livePendingCreates = new Set();
    let liveHydrationArmed = false;

    function pendingDeletions(operations) {
        return new Set((operations || []).filter(function (op) {
            return op && op.operation === 'DELETE_WORK' && deletionAwaitsServer(op);
        }).map(function (op) { return op.entity_id; }));
    }

    function pendingCreates(operations) {
        return (operations || []).filter(function (op) {
            return op && op.operation === 'CREATE_WORK' && deletionAwaitsServer(op);
        });
    }

    function applyLiveFromOperations(operations) {
        livePendingDeletes = pendingDeletions(operations);
        livePendingCreates = new Set(pendingCreates(operations).map(function (op) {
            return op.entity_id;
        }));
    }

    function noteLiveDelete(workId) {
        if (!workId) return;
        livePendingDeletes.add(workId);
        livePendingCreates.delete(workId);
    }

    function noteLiveCreate(workId) {
        if (!workId) return;
        livePendingCreates.add(workId);
        livePendingDeletes.delete(workId);
    }

    function clearLiveLifecycle(workId) {
        if (!workId) return;
        livePendingDeletes.delete(workId);
        livePendingCreates.delete(workId);
    }

    function isLivePendingDeletion(workId) {
        return !!workId && livePendingDeletes.has(workId);
    }

    function isLivePendingCreation(workId) {
        return !!workId && livePendingCreates.has(workId);
    }

    /**
     * Resolve CREATE/DELETE for one Work without scanning the durable queue.
     * Live memory first; otherwise the targeted metadata marker.
     * Returns `'create'`, `'delete'`, or `null`.
     */
    async function resolveWorkLifecycle(workId) {
        if (!workId) return null;
        if (isLivePendingDeletion(workId)) return 'delete';
        if (isLivePendingCreation(workId)) return 'create';
        try {
            if (root.prksSync && root.prksSync.store &&
                typeof root.prksSync.store.getWorkLifecycle === 'function') {
                const kind = await root.prksSync.store.getWorkLifecycle(workId);
                if (kind === 'delete') noteLiveDelete(workId);
                else if (kind === 'create') noteLiveCreate(workId);
                return kind || null;
            }
        } catch (_e) {
            /* Marker unreadable: fail open to prior ops-based paths. */
        }
        return null;
    }

    function armLiveHydration() {
        if (liveHydrationArmed) return true;
        if (!root.prksSync || !root.prksSync.store ||
            typeof root.prksSync.store.listOperations !== 'function') {
            return false;
        }
        liveHydrationArmed = true;
        const refresh = function () {
            return root.prksSync.store.listOperations().then(function (ops) {
                applyLiveFromOperations(ops);
            }).catch(function () { /* live set stays last-known */ });
        };
        void refresh();
        if (typeof root.prksSync.subscribe === 'function') {
            root.prksSync.subscribe(function (event) {
                /* Only the acknowledgement confirms the deletion; the tab
                 * that sends it hears it, whichever tab asked. */
                if (event && event.acknowledged &&
                    (event.operation === 'DELETE_WORK' || event.operation === 'DELETE_NOTE') &&
                    event.op && event.op.entity_id) {
                    markDeletedWork(event.op.entity_id);
                    void cleanupDeletedWorkRecovery(event.op.entity_id);
                }
                void refresh();
            });
        }
        armRecoveryRetry();
        return true;
    }

    /** Drop Works this device is waiting to delete from a list of rows. */
    function withoutPendingDeletedWorks(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const gone = pendingDeletions(operations);
        if (!gone.size) return rows;
        return rows.filter(function (row) { return row && !gone.has(row.id); });
    }

    /**
     * A Work detail synthesised from a pending CREATE_WORK envelope.
     *
     * Never written into the disposable cache. Enough for the detail
     * route to render before the server has heard of the id.
     */
    function pendingWorkDetail(op) {
        if (!op || op.operation !== 'CREATE_WORK' || !op.payload) return null;
        const p = op.payload;
        const url = p.source && p.source.url ? String(p.source.url) : '';
        const video = url && typeof root.prksCanonicalWorkSource === 'function'
            ? root.prksCanonicalWorkSource(url) : null;
        const folderId = (p.folder_id || '').trim() || null;
        const playlistId = (p.playlist_id || '').trim() || null;
        return {
            id: op.entity_id,
            title: (p.title || '').trim() || 'Untitled', // i18n-exempt: the stored default title
            status: p.status || 'Not Started',
            doc_type: p.doc_type || 'online',
            abstract: p.abstract || '',
            author_text: p.author_text || '',
            year: p.year || '',
            published_date: p.published_date || null,
            urldate: p.urldate || null,
            private_notes: p.private_notes || '',
            text_content: '',
            file_path: null,
            file_size_bytes: 0,
            thumb_url: p.thumb_url || '',
            thumb_page: null,
            source_kind: p.source ? 'video' : '',
            source_url: url || p.source_url || '',
            provider: video ? video.provider : '',
            provider_id: video ? video.provider_id : '',
            folder_id: folderId,
            folder_title: null,
            playlist_id: playlistId,
            playlist_title: null,
            tags: [],
            roles: Array.isArray(p.roles) ? p.roles.map(function (r) {
                return {
                    person_id: r.person_id,
                    role_type: r.role_type,
                    credit_name: r.credit_name || '',
                };
            }) : [],
            publisher: p.publisher || '',
            location: p.location || '',
            edition: p.edition || '',
            journal: p.journal || '',
            volume: p.volume || '',
            issue: p.issue || '',
            pages: p.pages || '',
            isbn: p.isbn || '',
            doi: p.doi || '',
            copy_kind: p.copy_kind || '',
            copy_place: p.copy_place || '',
            borrowed_until: p.borrowed_until || '',
            quote_permission: '',
            archive_name: '',
            archive_collection: '',
            archive_box: '',
            archive_folder: '',
            linked_authors: [],
            primary_author: null,
            primary_editor: null,
        };
    }

    const RECOVERY_KINDS = ['work-research-note', 'work-private-note'];
    /* The text of a free Note is a draft of the first kind, so its deletion is
     * marked and cleaned up like that of a Work. */
    const isFreeNote = id => typeof root.prksIsNoteId === 'function' && root.prksIsNoteId(id);
    const entityTypeOf = id => isFreeNote(id) ? 'note' : 'work';
    /* A Work this device saw confirmed deleted (its own DELETE_WORK
     * acknowledged, or its own creation folded away) whose drafts are not
     * all gone yet, as one key per Work holding { marked, tried }. Only this
     * provenance authorizes a retry: a bare 404 from whatever library this
     * origin serves now proves nothing about the one a draft was typed
     * against. One key per Work, so tabs marking and clearing different
     * Works never overwrite each other's marks. A mark goes only once
     * nothing of its Work is left, or the server holds the Work again;
     * never for its age, its count or how often a retry was inconclusive. */
    /* The key prefix is the signed-in browser scope's (editor-recovery
     * `RecoveryNames.deletedWorkPrefix`): another account in this browser
     * never reads or clears these marks. Without a scope there are none. */
    function recoveryNames() {
        const api = root.prksEditorRecovery;
        if (!api || typeof api.scopeNames !== 'function') return null;
        try {
            return api.scopeNames();
        } catch (_e) {
            return null;
        }
    }
    function deletedWorkPrefix() {
        const names = recoveryNames();
        return names && typeof names.deletedWorkPrefix === 'string' ? names.deletedWorkPrefix : null;
    }
    /* Works retried per page load, the least recently tried first; the rest
     * wait for a later load. */
    const RETRY_MAX_WORKS = 8;
    let retryStarted = false;

    function recoveryRuntime() {
        const api = root.prksEditorRecovery;
        if (!api || typeof api.runtime !== 'function') return null;
        try {
            const rt = api.runtime();
            return rt && typeof rt.cleanupDeletedEntity === 'function' ? rt : null;
        } catch (_e) {
            return null;
        }
    }

    function readDeletedWork(storage, prefix, key) {
        try {
            const value = JSON.parse(storage.getItem(key) || 'null');
            if (!value || typeof value.marked !== 'number' || typeof value.tried !== 'number') return null;
            return { id: key.slice(prefix.length), marked: value.marked, tried: value.tried };
        } catch (_e) {
            return null;
        }
    }
    /** Marked Works, the least recently tried first (never tried: the earliest marked first). */
    function readDeletedWorks() {
        const marks = [];
        const prefix = deletedWorkPrefix();
        if (!prefix) return marks;
        try {
            const storage = root.localStorage;
            for (let i = 0; i < storage.length; i += 1) {
                const key = storage.key(i);
                if (!key || key.indexOf(prefix) !== 0 || key.length === prefix.length) continue;
                const mark = readDeletedWork(storage, prefix, key);
                if (mark) marks.push(mark);
            }
        } catch (_e) {
            return [];
        }
        return marks.sort(function (a, b) {
            return a.tried - b.tried || a.marked - b.marked || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        });
    }
    function writeDeletedWork(workId, value) {
        const prefix = deletedWorkPrefix();
        if (!prefix) return;
        try {
            root.localStorage.setItem(prefix + workId, JSON.stringify(value));
        } catch (_e) {
            /* Storage unavailable: this load's cleanup still runs, only a retry is lost. */
        }
    }
    function markDeletedWork(workId) {
        writeDeletedWork(workId, { marked: Date.now(), tried: 0 });
    }
    /** Moves the mark behind every other one tried so far; a mark cleared meanwhile stays cleared. */
    function markTried(mark) {
        const later = readDeletedWorks().reduce(function (latest, other) {
            return Math.max(latest, other.tried + 1);
        }, Date.now());
        const prefix = deletedWorkPrefix();
        if (!prefix) return;
        let current = null;
        try {
            current = readDeletedWork(root.localStorage, prefix, prefix + mark.id);
        } catch (_e) {
            current = null;
        }
        if (current) writeDeletedWork(mark.id, { marked: current.marked, tried: later });
    }
    function unmarkDeletedWork(workId) {
        const prefix = deletedWorkPrefix();
        if (!prefix) return;
        try {
            root.localStorage.removeItem(prefix + workId);
        } catch (_e) {
            /* Left marked: a later retry finds nothing and clears it. */
        }
    }

    /**
     * Whether recovery storage may hold anything of `workId`, read without
     * building the recovery runtime: false only when the database is known
     * absent and no emergency key names the Work or may yet be read.
     */
    async function recoveryMayHold(workId) {
        const api = root.prksEditorRecovery;
        const names = recoveryNames();
        /* Without a scope this page has no recovery storage to look in. */
        if (!api || !names) return false;
        if (await recoveryStorageExists(api, names) !== false) return true;
        return emergencyMayHold(api, names, workId);
    }

    /** Whether an emergency key names `workId`, or may once a later read or a newer bundle reads it. */
    function emergencyMayHold(api, names, workId) {
        try {
            return api.readEmergencyKeys(root.localStorage, names).some(function (stored) {
                if (!stored.payload) return api.mayHoldUnreadable(stored);
                return stored.payload.entries.some(function (entry) {
                    return entry.entityType === entityTypeOf(workId) && entry.entityId === workId;
                });
            });
        } catch (_e) {
            return true;
        }
    }

    /** Whether this browser keeps unsaved note text of `workId`; true where that cannot be read. */
    async function workHasNoteDrafts(workId) {
        try {
            if (!await recoveryMayHold(workId)) return false;
            const rt = recoveryRuntime();
            if (!rt) return true;
            await rt.scanEmergency();
            const lists = await Promise.all(RECOVERY_KINDS.map(function (kind) {
                return rt.store.listByEntity(kind, workId);
            }));
            if (lists.flat().some(function (record) { return record.status !== 'discarded'; })) return true;
            /* The scan leaves the keys that it cannot read, and those of live pages. */
            return emergencyMayHold(root.prksEditorRecovery, recoveryNames(), workId);
        } catch (_e) {
            return true;
        }
    }

    /**
     * Removes the recovery drafts of a Work whose deletion is confirmed. This
     * page's note sessions of it that no pane shows give their lineages back
     * first; with `evenShown`, also those a pane of this page still shows.
     * Ownership-checked and generation-safe in the recovery runtime: a live
     * editor's lineage is kept, and so is one whose owner page is not proven
     * gone or that was adopted or written since it was read; one more pass
     * reclassifies those. The Work stays marked until a later load's retry
     * (`retry`) finds nothing of it left. Never throws.
     */
    async function cleanupDeletedWorkRecovery(workId, options) {
        if (!workId) return null;
        const entity = { entityType: entityTypeOf(workId), entityId: workId };
        try {
            /* Before anything else: a released writer may still commit its last
             * generation, which the check below must then see. */
            let retained = 0;
            if (typeof root.prksForgetDeletedWorkNotes === 'function') {
                retained = (await root.prksForgetDeletedWorkNotes(workId, {
                    evenShown: !!(options && options.evenShown),
                })).retained;
            }
            /* Only a later load's retry clears the mark: right after the
             * confirmation, another tab's editor of this Work may hold an edit
             * not yet in storage that nothing here can see. So does a pane of
             * this page that still shows the Work, so its mark stays even
             * then, until a load after that editor exits. */
            const keepMark = !(options && options.retry) || retained > 0;
            /* No recovery database and no emergency key naming this Work: no
             * drafts, and no runtime, database or channel is created. */
            if (!await recoveryMayHold(workId)) {
                if (!keepMark) unmarkDeletedWork(workId);
                return { removed: [], live: [], unknown: [], changed: [], unsupported: [], suppressed: [], restored: [] };
            }
            const rt = recoveryRuntime();
            if (!rt) return null;
            let report = await rt.cleanupDeletedEntity(entity, RECOVERY_KINDS);
            if (report.changed.length) report = await rt.cleanupDeletedEntity(entity, RECOVERY_KINDS);
            /* Only when nothing of the Work is left, readable or not, and no
             * editor of it remains on this page. A draft typed before a
             * restore stays for review, and the mark with it. */
            if (!keepMark && !report.live.length && !report.unknown.length && !report.changed.length &&
                !report.unsupported.length && !(report.restored && report.restored.length)) unmarkDeletedWork(workId);
            return report;
        } catch (_e) {
            /* Left in place and still marked: a later load retries. */
            return null;
        }
    }

    /** Whether the recovery database exists; null where that is unknown. Opens no database. */
    async function recoveryStorageExists(api, names) {
        if (typeof api.recoveryDatabaseExists !== 'function') return null;
        try {
            return await api.recoveryDatabaseExists({ name: names.dbName });
        } catch (_e) {
            return null;
        }
    }

    /**
     * 'gone' only on the server's own "not found" for this kind; 'present'
     * when it answers for the record; 'unknown' on anything else (offline, another 404).
     */
    async function workOnServer(workId) {
        if (typeof root.prksRequest !== 'function') return 'unknown';
        const free = isFreeNote(workId);
        const id = encodeURIComponent(workId);
        try {
            const response = await root.prksRequest(
                free ? '/api/notes/' + id : '/api/works/' + id + '/notes-state', {},
                { priority: 'background' });
            if (response && response.status >= 200 && response.status < 300) return 'present';
            if (!response || response.status !== 404) return 'unknown';
            const body = await response.json();
            return !!body && body.error === (free ? 'Note not found' : 'Work not found') ? 'gone' : 'unknown';
        } catch (_e) {
            return 'unknown';
        }
    }

    /**
     * Retries the cleanup of Works this device saw confirmed deleted: a
     * shutdown between the confirmation and the cleanup, a draft another tab
     * still held, or an owner not yet proven gone. At most RETRY_MAX_WORKS
     * per call, the least recently tried first, so marks that do not clear
     * never keep the others from their turn. Each retry also needs the
     * server's "Work not found"; a Work the server holds again (restored)
     * keeps its drafts and loses its mark. An inconclusive retry (no answer,
     * an owner still live or not proven gone) keeps the mark. Drafts of a
     * Work this device never saw deleted are never removed here, whatever
     * the server answers. Returns the Work ids it ran a cleanup for.
     */
    async function retryDeletedWorkRecovery() {
        return (await retryDeletedWorksOnce()).cleaned;
    }
    /* `unanswered`: the server gave no answer for some marked Work. */
    async function retryDeletedWorksOnce() {
        const cleaned = [];
        let unanswered = false;
        for (const mark of readDeletedWorks().slice(0, RETRY_MAX_WORKS)) {
            /* Moved behind the rest before the attempt, whatever it finds. */
            markTried(mark);
            const answer = await workOnServer(mark.id);
            if (answer === 'unknown') unanswered = true;
            if (answer === 'present') unmarkDeletedWork(mark.id);
            if (answer !== 'gone') continue;
            if (await cleanupDeletedWorkRecovery(mark.id, { retry: true })) cleaned.push(mark.id);
        }
        return { cleaned: cleaned, unanswered: unanswered };
    }

    /* Once per page load while the server is reachable, and only when a
     * confirmed deletion is still marked; a pass the server left unanswered
     * (offline, or online only by assumption) waits for the next time it is
     * reachable. The marks are the signed-in scope's, so they are read once
     * that scope is resolved. */
    function armRecoveryRetry() {
        const scope = root.prksBrowserScope;
        if (!scope || typeof scope.resolve !== 'function') return;
        scope.resolve().then(function (bound) {
            if (bound) armRecoveryRetryInScope();
        }, function () { /* no scope: no marks this load */ });
    }
    function armRecoveryRetryInScope() {
        if (retryStarted || !readDeletedWorks().length || typeof root.prksOfflineRuntimeSubscribe !== 'function' ||
            typeof root.prksOfflineRuntimeState !== 'function') return;
        let unsubscribe = null;
        let running = false;
        /* A transition heard during a pass: its answer may predate it. */
        let heardDuringPass = false;
        const check = function () {
            if (retryStarted) return;
            if (running) {
                heardDuringPass = true;
                return;
            }
            if (root.prksOfflineRuntimeState() !== 'online') return;
            running = true;
            heardDuringPass = false;
            void retryDeletedWorksOnce().then(function (result) {
                running = false;
                if (result.unanswered && readDeletedWorks().length) {
                    if (heardDuringPass) check();
                    return;
                }
                retryStarted = true;
                if (typeof unsubscribe === 'function') unsubscribe();
            });
        };
        unsubscribe = root.prksOfflineRuntimeSubscribe(check);
        /* Subscribers hear only transitions: the runtime may have gone online
         * before the scope resolved. */
        check();
    }

    async function createWorkDurably(fields, options) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.createWork !== 'function') {
            throw new Error('File creation is not available.');
        }
        /* One local transaction: any new `people`, CREATE_WORK and its
         * selected ADD_WORK_TAG rows. Wake sync only after that batch commits so create cannot retire
         * before its tag dependents exist. */
        const batch = await sync.store.createWork(fields, options);
        if (batch && batch.create && batch.create.entity_id) {
            noteLiveCreate(batch.create.entity_id);
        }
        if (typeof sync.changed === 'function') sync.changed();
        return batch;
    }

    /**
     * A creation that never left this device folded away: nothing can refuse
     * this deletion, and no pane can ever save that record, including the one
     * that is deleting it and still shows it.
     */
    function forgetFoldedAway(id) {
        markDeletedWork(id);
        void cleanupDeletedWorkRecovery(id, { evenShown: true });
    }

    async function deleteWorkDurably(workId) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.deleteWork !== 'function') {
            throw new Error('File deletion is not available.');
        }
        const op = await sync.store.deleteWork(workId);
        if (op && op.entity_id) noteLiveDelete(op.entity_id);
        else {
            clearLiveLifecycle(workId);
            forgetFoldedAway(workId);
        }
        if (typeof sync.changed === 'function') sync.changed();
        return op;
    }

    const createHandler = {
        isResult: function (data, op) {
            if (!data || data.work_id !== op.entity_id) return false;
            if (data.code === 'ACKNOWLEDGED') {
                return typeof data.changed === 'boolean' &&
                    typeof data.folder_id === 'string' &&
                    typeof data.playlist_id === 'string' &&
                    Number.isSafeInteger(data.role_count) && data.role_count >= 0;
            }
            return data.code === 'FOLDER_NOT_FOUND' || data.code === 'PLAYLIST_NOT_FOUND' ||
                data.code === 'PERSON_NOT_FOUND';
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileCreatedWork(data, op),
    };

    /* Work deletion follows outstanding Argument construction and citation
     * replacements that reference it, even when a never-sent source op has
     * already removed this Work from its payload. This is an ordering-only
     * barrier: a terminal refusal does not invalidate the user's separate
     * decision to delete the Work. Unlike hard depends_on, it survives
     * coalescing and cannot strand deletion behind a refused Argument. */
    const PDF_ANNOTATION_WRITES = ['CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION'];

    function workDeleteReadyToSend(deletion, byId) {
        for (const other of byId.values()) {
            if (other.status !== 'pending' && other.status !== 'syncing') continue;
            if (other.entity_type === 'passage') {
                if (other.local_context && other.local_context.work_id === deletion.entity_id) return false;
                continue;
            }
            if (other.entity_type === 'work' && other.entity_id === deletion.entity_id &&
                PDF_ANNOTATION_WRITES.indexOf(other.operation) !== -1) return false;
            if (other.operation !== 'CREATE_ARGUMENT' &&
                other.operation !== 'SET_ARGUMENT_SOURCES') continue;
            const citesWork = other.payload && Array.isArray(other.payload.sources) &&
                other.payload.sources.some(s => s && s.work_id === deletion.entity_id);
            const sourceEditedForDeletion = other.operation === 'SET_ARGUMENT_SOURCES' &&
                other.local_context &&
                Array.isArray(other.local_context.pending_work_deletions) &&
                other.local_context.pending_work_deletions.indexOf(deletion.entity_id) !== -1;
            if (citesWork || sourceEditedForDeletion) return false;
        }
        return true;
    }

    const deleteHandler = {
        isResult: function (data, op) {
            if (!data || data.work_id !== op.entity_id) return false;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean';
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileDeletedWork(data, op),
        readyToSend: workDeleteReadyToSend,
    };

    Object.assign(root, {
        prksPendingWorkDeletions: pendingDeletions,
        prksPendingWorkCreates: pendingCreates,
        prksPendingWorkDetail: pendingWorkDetail,
        prksWithoutPendingDeletedWorks: withoutPendingDeletedWorks,
        prksCreateWorkDurably: createWorkDurably,
        prksDeleteWorkDurably: deleteWorkDurably,
        prksWorkCreateSyncHandler: createHandler,
        prksWorkDeleteSyncHandler: deleteHandler,
        prksIsLivePendingWorkDeletion: isLivePendingDeletion,
        prksIsLivePendingWorkCreation: isLivePendingCreation,
        prksResolveWorkLifecycle: resolveWorkLifecycle,
        prksApplyLiveWorkLifecycleFromOperations: applyLiveFromOperations,
        prksArmLiveWorkLifecycleHydration: armLiveHydration,
        prksForgetFoldedAwayNotes: forgetFoldedAway,
        prksWorkHasNoteDrafts: workHasNoteDrafts,
        prksCleanupDeletedWorkRecovery: cleanupDeletedWorkRecovery,
        prksRetryDeletedWorkRecovery: retryDeletedWorkRecovery,
    });

    /* sync-runtime.js loads after this module; arm once it publishes prksSync. */
    if (!armLiveHydration() && root.document) {
        root.document.addEventListener('DOMContentLoaded', function () {
            armLiveHydration();
        });
    }
})(typeof window === 'undefined' ? globalThis : window);
