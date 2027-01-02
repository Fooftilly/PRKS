/**
 * PRKS local store -- DURABLE user-owned local state, IndexedDB only.
 *
 * This is NOT the offline cache. `offline-store.js` holds downloaded server
 * data in `prks-offline-v3:<scope key>`, which is deliberately disposable: it may be
 * discarded when corrupt, and "Clear offline cache" empties it. Unsynchronized
 * user work cannot share that lifecycle, so it lives in a **separate database**
 * (`prks-local-v2:<scope key>`). The separation is physical, not a convention: even a bug
 * in `offline-store.clearAll()` cannot reach another database.
 *
 * Scope:
 *   - Persistence only. No DOM, no routing, no connectivity policy, no HTTP,
 *     no server-specific mutation logic. Mirrors offline-store.js's discipline.
 *   - Stores semantic operation ENVELOPES describing domain intent, never
 *     serialized HTTP requests. Synchronization is not an HTTP replay queue.
 *
 * Failure contract -- deliberately the OPPOSITE of offline-store.js:
 *   offline-store degrades silently because a missing cache is survivable.
 *   Here a write that did not commit means the user's change does not exist,
 *   so every write either resolves with a committed result or REJECTS. Nothing
 *   may report "Saved locally" on a write this module did not commit.
 *
 * Commit semantics: a write resolves from the transaction's `oncomplete`, never
 * a request's `onsuccess` -- a request can succeed and its transaction still
 * abort, rolling the row back.
 *
 * One database per signed-in scope, `prks-local-v2:<scope key>`
 * (browser-scope.js): an account's queue is never opened by another.
 *
 * Schema (version 2):
 *   operations -- keyPath "op_id"  immutable semantic envelope + mutable sync state
 *   metadata   -- keyPath "key"    durable local identity/bookkeeping (device_id,
 *                                  sequence, the Library epoch of the operations)
 *   restored   -- keyPath "op_id"  review-only: operations made before the
 *                                  Library was restored (§10.4), never sent
 *
 * Library epoch (docs/postgresql-architecture.md §10.4, §11.4). Every
 * operation records the epoch it was made under (`library_epoch`), the page's
 * epoch, and is sent under it. The store keeps one epoch for all its
 * operations (metadata `library_epoch`): when a newer one is known
 * (`advanceEpoch`, or a write from a page of a newer epoch), every operation
 * of an older epoch leaves the queue in the same transaction for `restored`,
 * where its text is kept for review until the user discards it. Nothing there
 * is sent or reapplied. A page of an older epoch than the store's (loaded
 * before the restore) records nothing: its writes are refused
 * `library_restored` until a reload.
 *
 * Role. A Reader of the Library records no change: a write is refused
 * `read_only`. Changes that wait when the account becomes a Reader leave the
 * queue for `restored` too, marked `held_for: 'role'` (`holdForRole`). They
 * return to the queue only when the user asks for it (`resumeHeld`), and only
 * under the epoch they were made under. A Work a Reader opens is kept in
 * metadata (`opened-here:<work id>`) for the Recent list of this device.
 *
 * Milestone 2A: persistence foundation only. No mutation UI consumes this yet;
 * PRKS remains read-only while the server is unreachable.
 */
(function (root) {
    'use strict';

    const DB_VERSION = 2;
    const STORE_OPERATIONS = 'operations';
    const STORE_METADATA = 'metadata';
    const STORE_RESTORED = 'restored';
    const META_LIBRARY_EPOCH = 'library_epoch';
    // The server's grammar for an epoch: 1 to the largest bigint, in decimal.
    const EPOCH_PATTERN = /^[1-9][0-9]{0,18}$/;

    const META_DEVICE_ID = 'device_id';
    const META_SEQUENCE = 'op_sequence';
    /* The highest sequence ever claimed for sending. */
    const META_DISPATCHED = 'op_dispatched';
    /* Per-Work CREATE/DELETE tombstone. Keyed separately so a cached Work open
     * can ask about ONE id without scanning the durable operations queue.
     * Written in the same transaction as the CREATE_WORK / DELETE_WORK row.
     * Value is `{ kind, op_id }` so retirement/conflict clears only the marker
     * that operation owns — CREATE ACK must not erase a later DELETE tombstone. */
    const META_WORK_LIFECYCLE_PREFIX = 'work-lifecycle:';
    const META_OPENED_HERE_PREFIX = 'opened-here:';
    /* The Recent list shows this many (PRKS_RECENT_OVERLAY_LIMIT). */
    const OPENED_HERE_LIMIT = 30;
    const HELD_FOR_ROLE = 'role';
    const WORK_LIFECYCLE_CREATE = 'create';
    const WORK_LIFECYCLE_DELETE = 'delete';
    const WORK_LIFECYCLE_KINDS = Object.freeze([WORK_LIFECYCLE_CREATE, WORK_LIFECYCLE_DELETE]);
    /* A merge the server committed whose offline-cache repair has not
     * succeeded yet, keyed by the merged-away Work. The offline cache is
     * disposable, so the record that it still needs repair lives here. */
    const META_MERGE_REPAIR_PREFIX = 'merge-repair:';
    /* The last retired ACK of each field, written with the row's removal.
     * An editor pinned on that operation reads its revision here after the
     * row is gone, in the same transaction as its write. */
    const META_RETIRED_FIELD_ACK_PREFIX = 'retired-field-ack:';

    /** Operation lifecycle. Kept minimal: a retryable failure is `pending`
     *  plus `last_error`/`attempt_count`, not a separate persisted status. */
    const STATUS_PENDING = 'pending';
    const STATUS_SYNCING = 'syncing';
    const STATUS_ACKNOWLEDGED = 'acknowledged';
    const STATUS_CONFLICT = 'conflict';
    const STATUS_FAILED = 'failed';
    /* The result recorded on an operation whose prerequisite can never
     * succeed. Written in one place: the store owns the dependency graph, so
     * it owns what a broken link in that graph looks like. */
    const DEPENDENCY_FAILED = 'DEPENDENCY_FAILED';
    const STATUSES = Object.freeze([
        STATUS_PENDING, STATUS_SYNCING, STATUS_ACKNOWLEDGED, STATUS_CONFLICT, STATUS_FAILED,
    ]);

    /* Allow-list. An operation type reaches durable storage only if it is
     * registered here, so a typo or a half-built feature cannot persist an
     * envelope no coordinator knows how to send. */
    const OPERATION_TYPES = Object.freeze([
        'MARK_WORK_OPENED',
        'CREATE_FOLDER',
        'SET_FOLDER_FIELD',
        'DELETE_FOLDER',
        'SET_WORK_FOLDER',
        'CREATE_TAG',
        'SET_TAG_FIELD',
        'DELETE_TAG',
        'MERGE_TAG',
        'CREATE_WORK',
        'DELETE_WORK',
        'ADD_WORK_TAG',
        'REMOVE_WORK_TAG',
        'ADD_FOLDER_TAG',
        'REMOVE_FOLDER_TAG',
        'SET_WORK_METADATA_FIELD',
        'SET_WORK_SOURCE',
        'ADD_WORK_PERSON_ROLE',
        'REMOVE_WORK_PERSON_ROLE',
        'SET_WORK_PERSON_ROLE_CREDIT',
        'CREATE_PERSON',
        'DELETE_PERSON',
        'SET_PERSON_METADATA_FIELD',
        'CREATE_PERSON_GROUP',
        'SET_PERSON_GROUP_FIELD',
        'ADD_PERSON_GROUP_MEMBER',
        'REMOVE_PERSON_GROUP_MEMBER',
        'DELETE_PERSON_GROUP',
        'CREATE_PLAYLIST',
        'SET_PLAYLIST_FIELD',
        'REORDER_PLAYLIST_ITEMS',
        'DELETE_PLAYLIST',
        'SET_WORK_PLAYLIST',
        'CREATE_CONCEPT',
        'SET_CONCEPT_FIELD',
        'SET_CONCEPT_IDENTITY',
        'SET_CONCEPT_PARENTS',
        'DELETE_CONCEPT',
        'CREATE_POSITION',
        'SET_POSITION_FIELD',
        'DELETE_POSITION',
        'CREATE_ARGUMENT',
        'SET_ARGUMENT_FIELD',
        'SET_ARGUMENT_SOURCES',
        'SET_ARGUMENT_TARGETS',
        'DELETE_ARGUMENT',
        'CREATE_PROJECT',
        'SET_PROJECT_FIELDS',
        'DELETE_PROJECT',
        'CREATE_PROJECT_QUESTION',
        'SET_PROJECT_QUESTION_FIELDS',
        'MOVE_PROJECT_QUESTION',
        'DELETE_PROJECT_QUESTION',
        'CREATE_PROJECT_LINK',
        'SET_PROJECT_LINK_FIELDS',
        'DELETE_PROJECT_LINK',
        'MOVE_PROJECT_LINK',
        'SET_WORK_RESEARCH_NOTE',
        'SET_WORK_PRIVATE_NOTE',
        'CREATE_PDF_ANNOTATION',
        'SET_PDF_ANNOTATION',
        'DELETE_PDF_ANNOTATION',
        'CREATE_PASSAGE',
        'SET_PASSAGE_FIELDS',
        'DELETE_PASSAGE',
        'CREATE_NOTE',
        'SET_NOTE_FIELD',
        'DELETE_NOTE',
    ]);

    /* Bounds the ledger long before text/CRDT operations exist. A payload this
     * large is a bug, not a legitimate semantic operation. */
    const MAX_PAYLOAD_BYTES = 64 * 1024;

    /* The byte-limited Work metadata fields are allowed to be larger, and the
     * allowance is granted to an exact operation SHAPE rather than to a size
     * -- otherwise any future operation would inherit a large payload merely
     * by existing after this milestone.
     *
     * Mirrors `backend/domain/works/metadata_rules.BYTE_LIMITS`. The durable store is
     * the last place a value can be refused before it becomes durable user
     * data, so it has to know the same numbers the server and the editor use
     * -- a value the editor accepted and the store rejected would be an edit
     * the user was told was saved and was not. */
    /** @type {Readonly<Record<string, number>>} */
    const WORK_FIELD_VALUE_BYTES = Object.freeze({
        abstract: 1024 * 1024,
        author_text: 64 * 1024,
        title: 64 * 1024,
        source_url: 64 * 1024,
        my_summary: 64 * 1024,
    });
    const MAX_ABSTRACT_VALUE_BYTES = WORK_FIELD_VALUE_BYTES.abstract;
    /* Mirrors `backend/domain/works/source_rules.MAX_SOURCE_URL_UTF8_BYTES`. Deliberately
     * a separate constant from WORK_FIELD_VALUE_BYTES.source_url: that one
     * bounds PROVENANCE on a non-video Work, this one bounds the aggregate's
     * URL. They are equal today and are free to diverge. */
    const WORK_SOURCE_URL_BYTES = 64 * 1024;
    /* Mirrors `backend/domain/works/note_rules` body caps. Research Notes are the
     * large whole-document aggregate; Private Notes stay a reminder. Bounded
     * on the VALUE, not its JSON encoding, for the same reason abstracts are. */
    const WORK_RESEARCH_NOTE_BYTES = 32 * 1024 * 1024;
    const WORK_PRIVATE_NOTE_BYTES = 64 * 1024;
    /* A Research Project record holds several long texts in one operation.
     * FIELD_LIMITS bounds each text; this bounds their JSON encoding. */
    const PROJECT_RECORD_PAYLOAD_BYTES = 2 * 1024 * 1024;
    const PROJECT_RECORD_OPERATIONS = Object.freeze([
        'CREATE_PROJECT', 'SET_PROJECT_FIELDS', 'CREATE_PROJECT_QUESTION', 'SET_PROJECT_QUESTION_FIELDS',
        'CREATE_PROJECT_LINK', 'SET_PROJECT_LINK_FIELDS',
    ]);
    /* Mirrors `backend/domain/organization/playlist_rules.MAX_ITEMS`. An order travels as ONE
     * payload -- that is what makes it an aggregate -- so the number of videos
     * it can name is bounded by what an envelope may carry. */
    const PLAYLIST_MAX_ITEMS = 1000;
    const MAX_ERROR_CHARS = 500;

    /* The Work-Person role family. All three name one element's state, so they
     * coalesce against each other within one scope. */
    const PERSON_FIELDS = Object.freeze([
        'first_name', 'last_name', 'aliases', 'about', 'image_url',
        'link_wikipedia', 'link_stanford_encyclopedia', 'link_iep',
        'links_other', 'birth_date', 'death_date',
    ]);

    /**
     * @param {string} prefix
     * @param {() => string} uuidFn
     * @returns {string}
     */
    function generateEntityId(prefix, uuidFn) {
        const hex = String(uuidFn()).replace(/-/g, '').toUpperCase();
        if (!/^[0-9A-F]{32}$/.test(hex)) {
            throw localStoreError('invalid_envelope', 'Could not generate entity id.');
        }
        return prefix + '-' + hex;
    }

    /**
     * @param {unknown} input
     * @returns {Record<string, string>}
     */
    function canonicalPersonPayload(input) {
        /** @type {Record<string, unknown>} */
        const src = isPlainObject(input) ? input : {};
        /** @type {Record<string, string>} */
        const payload = {};
        PERSON_FIELDS.forEach(function (name) {
            const value = src[name];
            payload[name] = value == null ? '' : String(value);
        });
        return payload;
    }

    /** Every unsynchronized operation that NAMES one Person, whatever family it
     * belongs to: their own scalar edits, their group memberships, and the
     * links that credit them on a file. Deleting a Person has to reason about
     * all of them at once.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} personId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingPerson(rows, personId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            if (!row || row.status === STATUS_ACKNOWLEDGED) return false;
            if (row.entity_type === 'person' && row.entity_id === personId) return true;
            return !!row.payload && row.payload.person_id === personId;
        });
    }

    /** Two files of a Work can hold the same annotation id. A payload without a file means the main one, whichever that is.
     * @param {unknown} one
     * @param {unknown} other
     * @returns {boolean}
     */
    function sameAnnotationFile(one, other) {
        return !one || !other || one === other;
    }

    /** A capture made from the annotation: its id names it only within its file.
     * @param {PrksStoredOperation} row
     * @param {unknown} workId
     * @param {unknown} annotationId
     * @param {unknown} assetId
     * @returns {boolean}
     */
    function capturesAnnotation(row, workId, annotationId, assetId) {
        return row.operation === 'CREATE_PASSAGE' && isPlainObject(row.payload) &&
            row.payload.annotation_id === annotationId && sameAnnotationFile(row.payload.asset_id, assetId) && isPlainObject(row.local_context) &&
            row.local_context.work_id === workId;
    }

    /** Every unsynchronized operation that names one Work: its own field and
     * relationship intents, its Passages, and Argument constructions/source
     * replacements that cite it. Deletion has to reason about all of them at once.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} workId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingWork(rows, workId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            if (!row || row.status === STATUS_ACKNOWLEDGED) return false;
            if (row.entity_type === 'work' && row.entity_id === workId) return true;
            if (row.entity_type === 'passage' && isPlainObject(row.local_context) &&
                row.local_context.work_id === workId) return true;
            if ((row.operation === 'CREATE_ARGUMENT' || row.operation === 'SET_ARGUMENT_SOURCES') &&
                Array.isArray(row.payload && row.payload.sources) &&
                row.payload.sources.some(/** @param {unknown} s */ function (s) {
                    return isPlainObject(s) && s.work_id === workId;
                })) {
                return true;
            }
            return false;
        });
    }

    /* The editable columns on a Folder, in the server's vocabulary. */
    const FOLDER_CREATE_FIELDS = Object.freeze(['title', 'description', 'private_notes', 'parent_id']);
    const FOLDER_FIELDS = Object.freeze([...FOLDER_CREATE_FIELDS, 'color', 'symbol']);

    /** Every unsynchronized operation that names one folder, whatever it does to
     * it -- including the Works filed into it, which a deletion has to know
     * about because a folder holding files cannot be deleted.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} folderId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingFolder(rows, folderId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            if (!row || row.status === STATUS_ACKNOWLEDGED) return false;
            if (row.entity_type === 'folder' && row.entity_id === folderId) return true;
            return row.operation === 'SET_WORK_FOLDER' && !!row.payload &&
                row.payload.folder_id === folderId;
        });
    }

    /**
     * @param {unknown} input
     * @returns {Record<string, string>}
     */
    function canonicalFolderPayload(input) {
        /** @type {Record<string, unknown>} */
        const src = isPlainObject(input) ? input : {};
        /** @type {Record<string, string>} */
        const payload = {};
        FOLDER_CREATE_FIELDS.forEach(function (name) {
            const value = src[name];
            payload[name] = value == null ? '' : String(value).trim();
        });
        return payload;
    }

    /* The editable columns on a Playlist, in the server's vocabulary. A video's
     * own title is NOT among them: renaming a video from a playlist page
     * changes the Work, and goes on using the Work metadata family. */
    const PLAYLIST_FIELDS = Object.freeze(['title', 'description', 'original_url']);

    /** Every unsynchronized operation that names one playlist, whatever it does
     * to it -- including the videos filed into it, which a deletion has to know
     * about because sending "put this here" immediately before "delete this"
     * asks the server to do work the next operation destroys.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} playlistId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingPlaylist(rows, playlistId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            if (!row || row.status === STATUS_ACKNOWLEDGED) return false;
            if (row.entity_type === 'playlist' && row.entity_id === playlistId) return true;
            return row.operation === 'SET_WORK_PLAYLIST' && !!row.payload &&
                row.payload.playlist_id === playlistId;
        });
    }

    /**
     * @param {unknown} input
     * @returns {Record<string, string>}
     */
    function canonicalPlaylistPayload(input) {
        /** @type {Record<string, unknown>} */
        const src = isPlainObject(input) ? input : {};
        /** @type {Record<string, string>} */
        const payload = {};
        PLAYLIST_FIELDS.forEach(function (name) {
            const value = src[name];
            payload[name] = value == null ? '' : String(value).trim();
        });
        return payload;
    }

    /**
     * Whether a DESTRUCTIVE intent is still awaiting the server's answer.
     *
     * A deletion hides its entity locally -- a tombstone -- while it is
     * `pending` or `syncing`, and after a transport failure, which returns the
     * row to `pending` because the delete may still land. It must STOP hiding
     * it the moment the server terminally refuses: a `conflict` is the server
     * saying the entity is still there, so leaving it hidden would show the
     * user a library that disagrees with both the server and the Diagnostics
     * entry telling them why. `acknowledged` rows are retired, and their
     * entity is genuinely gone.
     *
     * Shared by every destructive family, because the contract they document
     * is the same one: nothing on this device is destroyed, and a refusal
     * brings the entity back.
     */
    /* Operations whose conflict only a discard ends, so nothing may wait on
     * them. Keep in sync with the families' `failDependentsOnConflict`. */
    const TERMINAL_CONFLICTS = Object.freeze(['CREATE_ARGUMENT', 'CREATE_FOLDER', 'CREATE_PASSAGE',
        'CREATE_PERSON', 'CREATE_PROJECT', 'CREATE_PROJECT_QUESTION', 'CREATE_PROJECT_LINK', 'MOVE_PROJECT_LINK']);

    /** An unsent or refused row changed nothing on the server, so a delete
     * of an entity made only of such rows folds it away locally.
     * @param {PrksSyncOperation} row
     * @returns {boolean}
     */
    function neverApplied(row) {
        return (row.status === STATUS_PENDING && !row.attempt_count) || row.status === STATUS_CONFLICT;
    }

    /**
     * @param {readonly PrksSyncOperation[]} rows
     * @param {readonly PrksSyncOperation[]} mine
     * @param {PrksSyncOperation} row
     * @returns {boolean}
     */
    function awaitedOutside(rows, mine, row) {
        return rows.some(r => r.status !== STATUS_ACKNOWLEDGED &&
            !mine.some(m => m.op_id === r.op_id) &&
            Array.isArray(r.depends_on) && r.depends_on.indexOf(row.op_id) !== -1);
    }

    /** A refused creation is doomed with everything that waits on it, so a
     * fold may remove it. An unsent one is not: its dependents still expect
     * it to be sent.
     * @param {readonly PrksSyncOperation[]} rows
     * @param {readonly PrksSyncOperation[]} mine
     * @param {PrksSyncOperation | null | undefined} creation
     * @returns {boolean}
     */
    function foldable(rows, mine, creation) {
        return !!creation && mine.every(neverApplied) &&
            (creation.status === STATUS_CONFLICT || !mine.some(r => awaitedOutside(rows, mine, r)));
    }

    /**
     * @param {PrksSyncOperation | null | undefined} op
     * @returns {boolean}
     */
    function deletionAwaitsServer(op) {
        return !!op && op.status !== STATUS_ACKNOWLEDGED && op.status !== STATUS_CONFLICT;
    }

    /* An edit the server refused by a rule: a taken name, or a parent that is
     * gone or would make a cycle. No retry can apply it, so no page shows its
     * value, and the next edit replaces it. Diagnostics and the page notice
     * keep it until then. */
    /** @type {Readonly<Record<string, readonly string[]>>} */
    const EDIT_REFUSALS = Object.freeze({
        SET_CONCEPT_IDENTITY: ['CONCEPT_EXISTS', 'AMBIGUOUS_CONCEPT', 'ALIAS_CONFLICT'],
        SET_CONCEPT_PARENTS: ['PARENT_NOT_FOUND', 'CONCEPT_CYCLE'],
        SET_PERSON_GROUP_FIELD: ['NAME_TAKEN'],
        SET_NOTE_FIELD: ['REVISION_CONFLICT', 'FUTURE_REVISION'],
        /* The Tags page has no form that resolves a conflict: the name or
         * colour of the server stays, and the user can choose again. */
        SET_TAG_FIELD: ['NAME_TAKEN', 'REVISION_CONFLICT', 'FUTURE_REVISION', 'TAG_DELETED', 'TAG_MERGED',
            'ENTITY_NOT_FOUND'],
    });
    /* The other fields of these keep their refused change for review. */
    /** @type {Readonly<Record<string, string>>} */
    const EDIT_REFUSAL_FIELD = Object.freeze({ SET_PERSON_GROUP_FIELD: 'name', SET_NOTE_FIELD: 'title' });

    /**
     * @param {PrksSyncOperation | null | undefined} op
     * @returns {boolean}
     */
    function refusedEdit(op) {
        if (!op || op.status !== STATUS_CONFLICT) return false;
        const codes = EDIT_REFUSALS[op.operation];
        if (!codes) return false;
        const field = EDIT_REFUSAL_FIELD[op.operation];
        if (field && !(op.payload && op.payload.field === field)) return false;
        const code = op.server_result && op.server_result.code;
        return typeof code === 'string' && codes.indexOf(code) !== -1;
    }

    /** Removes the refused edits a new edit replaces, unless a queued row
     * still waits on one.
     * @param {PrksIntentRequest} request
     * @param {readonly PrksStoredOperation[]} rows
     * @param {readonly PrksStoredOperation[]} refused
     * @returns {Promise<void>}
     */
    async function replaceRefusedEdits(request, rows, refused) {
        for (const row of refused) {
            if (rows.some(r => Array.isArray(r.depends_on) && r.depends_on.indexOf(row.op_id) !== -1)) {
                throw localStoreError('scope_busy', 'A change still waits on the refused edit.');
            }
        }
        for (const row of refused) await request(STORE_OPERATIONS, st => st.delete(row.op_id));
        if (refused.length) request.conflictsChanged();
    }

    /* The two editable Position columns. INDEPENDENT fields, not an aggregate:
     * `positions.name` carries no UNIQUE constraint, renaming one writes
     * nothing else, and joining them would make an unrelated description edit
     * conflict with a rename. */
    const POSITION_FIELDS = Object.freeze(['name', 'description']);

    /** Every unsynchronized operation that names one Position. A deletion has to
     * reason about all of them at once.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} positionId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingPosition(rows, positionId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            return !!row && row.status !== STATUS_ACKNOWLEDGED &&
                row.entity_type === 'position' && row.entity_id === positionId;
        });
    }

    /* An Argument's three independent columns. `kind` is one of them rather
     * than part of an identity: an Argument and a Stance are stored and
     * projected identically, so changing it writes nothing else. */
    const ARGUMENT_FIELDS = Object.freeze(['name', 'kind', 'main_text']);
    const ARGUMENT_KINDS = Object.freeze(['argument', 'stance']);

    /** What the server stores for one source or target row
     * (`argument_rules`: ids and pages stripped). The store writer and the
     * editor session both measure a list through these, so a row the store
     * canonicalized still proves the form that showed it.
     * @param {unknown} raw
     * @returns {PrksArgumentSourceRow}
     */
    function argumentSourceRow(raw) {
        /** @type {Record<string, unknown>} */
        const row = isPlainObject(raw) ? raw : {};
        /** @type {PrksArgumentSourceRow} */
        const out = {
            work_id: String(row.work_id == null ? '' : row.work_id).trim(),
            pages: String(row.pages == null ? '' : row.pages).trim(),
        };
        if (isNonBlankString(row.passage_id)) out.passage_id = row.passage_id.trim();
        return out;
    }

    /** What a citation list names once: a Passage, or else a Work at its pages.
     * @param {PrksArgumentSourceRow} row
     * @returns {string}
     */
    function argumentSourceKey(row) {
        return row.passage_id || row.work_id + '\n' + row.pages;
    }

    /** The list once the Passages it may quote are gone: each citation keeps its Work and its pages.
     * @param {readonly unknown[]} rows
     * @param {(passageId: string) => boolean} gone
     * @returns {unknown[]}
     */
    function argumentSourcesWithoutPassages(rows, gone) {
        const quotes = (/** @type {unknown} */ row) => {
            const quoted = argumentSourceRow(row).passage_id;
            return !!quoted && gone(quoted);
        };
        if (!rows.some(quotes)) return rows.slice();
        const kept = new Set(rows.filter(row => !quotes(row)).map(row => argumentSourceKey(argumentSourceRow(row))));
        /** @type {unknown[]} */
        const out = [];
        for (const row of rows) {
            if (!quotes(row)) { out.push(row); continue; }
            /** @type {Record<string, unknown>} */
            const plain = Object.assign({}, row);
            delete plain.passage_id;
            delete plain.passage;
            const key = argumentSourceKey(argumentSourceRow(plain));
            if (kept.has(key)) continue;
            kept.add(key);
            out.push(plain);
        }
        return out;
    }

    /**
     * @param {unknown} raw
     * @returns {PrksArgumentTargetRow}
     */
    function argumentTargetRow(raw) {
        /** @type {Record<string, unknown>} */
        const row = isPlainObject(raw) ? raw : {};
        return {
            type: String(row.type == null ? '' : row.type),
            id: String(row.id == null ? '' : row.id).trim(),
            verdict_id: String(row.verdict_id == null ? '' : row.verdict_id).trim(),
        };
    }

    /* Mirrors `backend/domain/research/argument_rules.MAX_SOURCES` / `MAX_TARGETS`. Each list
     * travels as ONE payload -- that is what makes it an aggregate -- so what
     * it can name is bounded by what an envelope may carry. */
    const ARGUMENT_MAX_SOURCES = 200;
    const ARGUMENT_MAX_TARGETS = 200;

    /** Every unsynchronized operation that names one Argument, whatever it does
     * to it -- including another Argument that has been given it as a TARGET,
     * which a deletion has to know about because the server refuses to delete
     * an Argument something still answers.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} argumentId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingArgument(rows, argumentId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            if (!row || row.status === STATUS_ACKNOWLEDGED) return false;
            if (row.entity_type === 'argument' && row.entity_id === argumentId) return true;
            return row.operation === 'SET_ARGUMENT_TARGETS' &&
                Array.isArray(row.payload && row.payload.targets) &&
                row.payload.targets.some((/** @type {unknown} */ t) => isPlainObject(t) && t.type === 'argument' && t.id === argumentId);
        });
    }

    /* The one editable Concept column that is not part of its identity. The
     * name and the aliases are NOT here: renaming writes an alias, so they are
     * one aggregate under `SET_CONCEPT_IDENTITY` rather than fields. */
    const CONCEPT_FIELDS = Object.freeze(['description']);

    /* Mirrors `backend/domain/research/concept_rules.MAX_ALIASES` / `MAX_PARENTS`. Both travel
     * as ONE payload -- that is what makes each an aggregate -- so what they
     * can name is bounded by what an envelope may carry. */
    const CONCEPT_MAX_ALIASES = 64;
    const CONCEPT_MAX_PARENTS = 64;

    /** The name and alias set as the server stores them
     * (`concepts.set_identity`): each name canonical, an alias whose key the
     * name or an earlier alias holds dropped, and the aliases in the server's
     * order (`concepts._ALIAS_ORDER`: ASCII-lowercased, then by code point,
     * as COLLATE "C" compares). The one thing it leaves to the
     * server is the old name a rename keeps as an alias. The store writer and
     * every identity editor session compare through this, so an unsent row
     * and its acknowledgement compare alike. Null when a name is blank.
     * @returns {PrksConceptNameRules}
     */
    function conceptNameRules() {
        if (typeof root.prksCanonicalConceptName === 'function' &&
            typeof root.prksNormalizeConceptKey === 'function') {
            return { name: root.prksCanonicalConceptName, key: root.prksNormalizeConceptKey };
        }
        const links = typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./research-links.js') : null;
        if (!links) throw new Error('Concept name rules are not loaded.');
        return { name: links.prksCanonicalConceptName, key: links.prksNormalizeConceptKey };
    }

    /**
     * @param {unknown} name
     * @param {unknown} aliases
     * @returns {PrksConceptIdentity | null}
     */
    function conceptIdentityRow(name, aliases) {
        const rules = conceptNameRules();
        const canonical = rules.name(String(name == null ? '' : name));
        if (!canonical) return null;
        const seen = [rules.key(canonical)];
        const kept = [];
        for (const alias of Array.isArray(aliases) ? aliases : []) {
            const text = rules.name(String(alias == null ? '' : alias));
            const key = rules.key(text);
            if (!text || seen.indexOf(key) !== -1) continue;
            seen.push(key);
            kept.push(text);
        }
        kept.sort((a, b) => codePointCompare(asciiLower(a), asciiLower(b)) || codePointCompare(a, b));
        return { name: canonical, aliases: kept };
    }

    /**
     * @param {string} text
     * @returns {string}
     */
    function asciiLower(text) {
        return text.replace(/[A-Z]/g, c => c.toLowerCase());
    }

    /**
     * @param {string} text
     * @returns {number[]}
     */
    function codePoints(text) {
        const out = [];
        for (const ch of text) {
            const cp = ch.codePointAt(0);
            if (cp !== undefined) out.push(cp);
        }
        return out;
    }

    /**
     * @param {string} a
     * @param {string} b
     * @returns {number}
     */
    function codePointCompare(a, b) {
        const x = codePoints(a);
        const y = codePoints(b);
        for (let i = 0; i < x.length && i < y.length; i += 1) {
            const d = x[i] - y[i];
            if (d) return d;
        }
        return x.length - y.length;
    }

    /** Every unsynchronized operation that names one Concept, whatever it does
     * to it -- including another Concept that has been given it as a PARENT,
     * which a deletion has to know about because the server would refuse a
     * parent it has just been told to destroy.
     * @param {readonly PrksStoredOperation[]} rows
     * @param {string} conceptId
     * @returns {PrksStoredOperation[]}
     */
    function operationsNamingConcept(rows, conceptId) {
        return (Array.isArray(rows) ? rows : []).filter(function (row) {
            if (!row || row.status === STATUS_ACKNOWLEDGED) return false;
            if (row.entity_type === 'concept' && row.entity_id === conceptId) return true;
            return row.operation === 'SET_CONCEPT_PARENTS' && !!row.payload &&
                Array.isArray(row.payload.parent_ids) &&
                row.payload.parent_ids.indexOf(conceptId) !== -1;
        });
    }

    /* The editable columns on a Person Group, in the server's vocabulary. */
    const PERSON_GROUP_FIELDS = Object.freeze(['name', 'description', 'parent_id']);

    const PERSON_GROUP_MEMBER_OPERATIONS = Object.freeze([
        'ADD_PERSON_GROUP_MEMBER', 'REMOVE_PERSON_GROUP_MEMBER',
    ]);

    /* Every unsynchronized operation that names one group, whatever it does to
     * it. Deleting a group has to reason about all of them at once. */
    const PERSON_GROUP_OPERATIONS = Object.freeze([
        'CREATE_PERSON_GROUP', 'SET_PERSON_GROUP_FIELD', 'DELETE_PERSON_GROUP',
    ].concat(PERSON_GROUP_MEMBER_OPERATIONS));

    /**
     * @param {unknown} input
     * @returns {Record<string, string>}
     */
    function canonicalPersonGroupPayload(input) {
        /** @type {Record<string, unknown>} */
        const src = isPlainObject(input) ? input : {};
        /** @type {Record<string, string>} */
        const payload = {};
        PERSON_GROUP_FIELDS.forEach(function (name) {
            const value = src[name];
            payload[name] = value == null ? '' : String(value).trim();
        });
        return payload;
    }

    const WORK_ROLE_OPERATIONS = Object.freeze([
        'ADD_WORK_PERSON_ROLE', 'REMOVE_WORK_PERSON_ROLE', 'SET_WORK_PERSON_ROLE_CREDIT',
    ]);

    /* One PRKS-managed PDF annotation = one revisioned aggregate under a Work. */
    const PDF_ANNOTATION_OPERATIONS = Object.freeze([
        'CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION',
    ]);
    /* Geometry for highlight/underline is small; still bound the annotation
     * object explicitly so a future kind cannot smuggle PDF bytes. */
    const PDF_ANNOTATION_PAYLOAD_BYTES = 256 * 1024;

    /* Mirrors `backend/domain/passages/rules.py`. A capture is sent after its
     * dialog closed, so one the server would refuse is refused here. */
    const PASSAGE_QUOTE_MAX = 10000;
    const PASSAGE_CONTEXT_MAX = 200;
    const PASSAGE_TITLE_MAX = 240;
    const PASSAGE_PAGES_MAX = 50;
    const PASSAGE_RECTS_MAX = 500;
    const PASSAGE_COORDINATE_MAX = 1000000;
    const PASSAGE_DETAIL_BYTES_MAX = 4000;
    /* Page labels have no length limit; the local context has 4,096 bytes. */
    const PASSAGE_LABEL_HINTS_BYTES_MAX = 1024;
    const PASSAGE_CAPTURE_METHODS = Object.freeze(['pdf_text', 'transcription', 'reader_text']);
    /** What `reader_text` records of its place in an e-book, as `backend/domain/passages/rules.py` has it. */
    const PASSAGE_PLACE_TEXTS = Object.freeze(['cfi', 'chapter', 'page_start', 'page_end']);
    const PASSAGE_PLACE_TEXT_MAX = 500;
    const PASSAGE_SECTION_CHARS_MAX = 1000000000;
    /* A quote of the largest size in four-byte characters, with the largest geometry. */
    const PASSAGE_PAYLOAD_BYTES = 256 * 1024;
    const PASSAGE_LINE_CONTROL = /[\x00-\x1f\x7f]/;

    /** The canonical state an enqueued role operation names.
     * @param {PrksSyncOperation} row
     * @returns {string | null}
     */
    function workPersonRoleState(row) {
        if (row.operation === 'REMOVE_WORK_PERSON_ROLE') return null;
        return typeof row.payload.credit_name === 'string' ? row.payload.credit_name : '';
    }

    /** @returns {IDBFactory | null} */
    function defaultIndexedDB() {
        // Reading indexedDB throws SecurityError where the browser denies storage.
        try {
            if (typeof indexedDB !== 'undefined') return indexedDB;
            if (root && root.indexedDB) return root.indexedDB;
        } catch (_e) {
            /* denied: the same as no factory */
        }
        return null;
    }

    /**
     * Whether this browser can open an IndexedDB database at all. A factory
     * that exists can still refuse every open (storage blocked by the user or
     * a policy), so the probe opens a database of its own and deletes it.
     * @param {IDBFactory | null} [factory]
     * @returns {Promise<boolean>}
     */
    function indexedDBUsable(factory = defaultIndexedDB()) {
        if (!factory) return Promise.resolve(false);
        const idb = factory;
        return new Promise(function (resolve) {
            const name = 'prks-feature-probe';
            /** @type {IDBOpenDBRequest} */
            let request;
            try {
                request = idb.open(name, 1);
            } catch (_e) {
                resolve(false);
                return;
            }
            request.onsuccess = function () {
                request.result.close();
                try {
                    idb.deleteDatabase(name);
                } catch (_e) {
                    /* the probe database is empty; a leftover costs nothing */
                }
                resolve(true);
            };
            request.onerror = function () {
                resolve(false);
            };
        });
    }

    /** @returns {number} */
    function defaultNow() {
        return Date.now();
    }

    /**
     * High-entropy operation id. Unlike PRKS entity ids (a prefix plus 32 bits)
     * these are generated independently on every device with no coordination,
     * so a full 122-bit UUID is the right size -- see docs/local-first-sync.md.
     * @returns {string}
     */
    function defaultUuid() {
        const c = (typeof crypto !== 'undefined' && crypto) || (root && root.crypto) || null;
        if (c && typeof c.randomUUID === 'function') return c.randomUUID();
        // No CSPRNG: refuse rather than mint a weak id that must stay unique
        // across devices forever.
        throw new Error('PRKS local store requires a cryptographic RNG for operation ids.');
    }

    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    /**
     * @param {unknown} v
     * @returns {v is string}
     */
    function isOperationId(v) {
        return typeof v === 'string' && UUID_RE.test(v);
    }

    /** A Library epoch as its canonical decimal string, or null.
     * @param {unknown} value
     * @returns {string | null}
     */
    function epochOf(value) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) value = String(value);
        return typeof value === 'string' && EPOCH_PATTERN.test(value) ? value : null;
    }

    /** Orders two canonical epochs (they may exceed a double's integers).
     * @param {string} a
     * @param {string} b
     * @returns {number}
     */
    function compareEpochs(a, b) {
        if (a.length !== b.length) return a.length < b.length ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    }

    /** An ISO-8601 string that names a real instant.
     * @param {unknown} v
     * @returns {v is string}
     */
    function isParsableTimestamp(v) {
        if (typeof v !== 'string' || !v.trim()) return false;
        return Number.isFinite(Date.parse(v));
    }

    /**
     * @param {unknown} v
     * @returns {v is string}
     */
    function isNonBlankString(v) {
        return typeof v === 'string' && v.trim().length > 0;
    }

    /**
     * @param {unknown} v
     * @returns {v is Record<string, unknown>}
     */
    function isPlainObject(v) {
        return !!v && typeof v === 'object' && !Array.isArray(v);
    }

    /**
     * UTF-8 byte length of the serialized value.
     *
     * String `.length` counts UTF-16 code units, which undercounts every
     * non-ASCII character -- a CJK payload measures ~2.1x larger on the wire
     * than `.length` reports. A limit documented in bytes has to be enforced
     * in bytes, or it silently does not exist for the users most likely to hit
     * it.
     * @param {unknown} value
     * @returns {number}
     */
    function jsonByteLength(value) {
        const json = JSON.stringify(value);
        if (!json) return 0;
        return utf8ByteLength(json);
    }

    /**
     * The longest start of `text` whose JSON takes at most `bytes`.
     * @param {string} text
     * @param {number} bytes
     * @returns {string}
     */
    function jsonPrefix(text, bytes) {
        let out = '';
        for (const char of text) {
            if (jsonByteLength(out + char) > bytes) break;
            out += char;
        }
        return out;
    }

    /**
     * @param {string} text
     * @param {number} bytes
     * @returns {string}
     */
    function shownPart(text, bytes) {
        return jsonByteLength(text) > bytes ? jsonPrefix(text, bytes - 10).trimEnd() + '\u2026' : text;
    }

    /**
     * What a Project page shows of a Passage until the server names it. A
     * quote, a Work title and page labels can each be longer than the
     * 4,096 bytes of a local context; the page shows less of each.
     * @param {Record<string, unknown>} place
     * @returns {Record<string, unknown>}
     */
    function passagePlaceHint(place) {
        const out = Object.assign({}, place);
        if (typeof out.quote === 'string') {
            // A Project page shows 280 characters of a quote: one more keeps its ellipsis.
            out.quote = Array.from(out.quote.replace(/\s+/g, ' ').trim()).slice(0, 282).join('');
        }
        if (typeof out.work_title === 'string') out.work_title = shownPart(out.work_title, 300);
        if (jsonByteLength([out.page_label_start, out.page_label_end]) > 256) {
            out.page_label_start = '';
            out.page_label_end = '';
        }
        return out;
    }

    /**
     * What a Project page shows of a moved link until the server names it.
     * The texts of the link, its Passage and its Project share the 4,096
     * bytes of a local context.
     * @param {Record<string, unknown>} context
     * @returns {Record<string, unknown>}
     */
    function movedLinkHint(context) {
        const passage = passagePlaceHint(/** @type {Record<string, unknown>} */ (context.passage));
        if (typeof passage.title === 'string') passage.title = shownPart(passage.title, 300);
        const out = Object.assign({}, context, { passage });
        if (typeof out.label === 'string') out.label = shownPart(out.label, 300);
        if (isPlainObject(out.reference)) {
            const reference = Object.assign({}, out.reference);
            if (typeof reference.project_title === 'string') reference.project_title = shownPart(reference.project_title, 300);
            if (typeof reference.question_statement === 'string') {
                reference.question_statement = shownPart(reference.question_statement, 900);
            }
            out.reference = reference;
        }
        return out;
    }

    /** UTF-8 bytes of a string as it stands -- no JSON escaping applied.
     * @param {unknown} json
     * @returns {number}
     */
    function utf8ByteLength(json) {
        if (typeof json !== 'string' || !json) return 0;
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(json).length;
        }
        if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
            return Buffer.byteLength(json, 'utf8');
        }
        // Exact manual fallback: count UTF-8 bytes per code point, pairing
        // surrogates so astral characters are 4 bytes rather than 2 x 3.
        let bytes = 0;
        for (let i = 0; i < json.length; i++) {
            const code = json.charCodeAt(i);
            if (code < 0x80) bytes += 1;
            else if (code < 0x800) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff && i + 1 < json.length) {
                const next = json.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4;
                    i += 1;
                    continue;
                }
                bytes += 3;
            } else bytes += 3;
        }
        return bytes;
    }

    /* The UNION of the structured-result keys every operation family persists.
     * An allowlist rather than "any small object" on purpose: a raw response
     * body must never end up in durable local storage, where it could carry
     * anything the server happened to say. A new family adds its keys here
     * deliberately, and the values stay scalar and bounded so an allowed key
     * name cannot smuggle a nested payload through.
     *
     *   all families        code
     *   Work Tags           current_revision, current_state, requested_state, target_tag_id
     *   Work metadata       current_revision, current_value, requested_value
     *   ...byte-limited      current_preview, current_bytes, requested_bytes
     *
     * A byte-limited field reports previews and sizes rather than its values:
     * two large values would blow the size bound below, and a conflict the
     * store cannot persist is a conflict the user never sees -- the settle
     * fails, the coordinator reads it as a failed sync, and the operation
     * returns to pending forever because the same result comes back each
     * retry. The SERVER guarantees the fit (`fit_terminal_result`), measuring
     * serialized bytes rather than characters: one control character is one
     * code point and six bytes as `\u0001`. This bound is the backstop that
     * makes that guarantee enforceable rather than assumed.
     */
    const STRUCTURED_RESULT_KEYS = Object.freeze([
        'code', 'current_revision', 'current_state', 'requested_state', 'target_tag_id',
        'current_value', 'requested_value',
        'current_preview', 'current_bytes', 'requested_bytes',
        /* The source aggregate's conflict reports the server's IDENTITY
         * exactly, alongside the bounded URL preview. The preview is display
         * text that may be shortened to keep the whole result inside
         * MAX_RESULT_BYTES; identity is what the next edit is measured
         * against, so it is carried as its own small, never-truncated pair. */
        'current_provider', 'current_provider_id',
        // WORK_MERGED: the Work the operation named, and the Work it now is.
        'work_id', 'target_work_id',
        // PERSON_MERGED: the same for a Person.
        'person_id', 'target_person_id',
        // A Research Project REVISION_CONFLICT: the field names, joined by commas.
        'changed_fields',
    ]);
    const MAX_RESULT_BYTES = 2048;

    /**
     * @param {unknown} value
     * @returns {value is PrksSyncAnswer}
     */
    function isValidStructuredResult(value) {
        if (!isPlainObject(value)) return false;
        const entries = Object.entries(value);
        if (entries.some(([key, entry]) => STRUCTURED_RESULT_KEYS.indexOf(key) === -1 ||
            (entry !== null && typeof entry === 'object'))) return false;
        return jsonByteLength(value) <= MAX_RESULT_BYTES;
    }

    /**
     * The payload bound for one operation.
     *
     * The ordinary limit is 64 KiB of serialized JSON and stays that way for
     * every family. A SET_WORK_METADATA_FIELD carrying exactly
     * `{field: <a byte-limited field>, value: <string>}` is the exception, and
     * what is bounded there is the VALUE ITSELF, not its JSON encoding: a
     * quote or a backslash doubles in length under escaping, so measuring the
     * serialized object would refuse a value that is exactly at the product's
     * stated limit -- an Author name full of quotation marks would fail for a
     * reason no user could see. The rest of the payload is two short keys, so
     * nothing meaningful is left unbounded.
     *
     * SET_WORK_SOURCE gets the same allowance for the same reason. The server
     * accepts a source URL of up to `MAX_SOURCE_URL_UTF8_BYTES`, so measuring
     * the serialized envelope here would refuse a URL the server would have
     * taken -- an edit impossible offline and possible online, which is the
     * split contract local-first exists to remove. Its payload is a fixed
     * two-key object around the URL.
     *
     * Whole-document notes are the same shape: `{text: <string>}` exactly,
     * bounded on the VALUE. Research Notes may be 32 MiB; the generic 64 KiB
     * envelope cap would make a note savable online and impossible offline.
     *
     * The shape is checked EXACTLY in every case. An envelope with an extra
     * key, a non-string value or a field outside the registry falls through to
     * the ordinary bound, so the exception cannot be used to smuggle an
     * unbounded payload.
     * @param {string} operation
     * @param {Readonly<Record<string, unknown>>} payload
     * @returns {boolean}
     */
    function payloadWithinLimit(operation, payload) {
        if (operation === 'SET_WORK_METADATA_FIELD') {
            const keys = Object.keys(payload);
            const field = payload.field;
            const limit = typeof field === 'string' && Object.prototype.hasOwnProperty.call(WORK_FIELD_VALUE_BYTES, field)
                ? WORK_FIELD_VALUE_BYTES[field] : undefined;
            if (keys.length === 2 && limit !== undefined &&
                Object.prototype.hasOwnProperty.call(payload, 'value') &&
                typeof payload.value === 'string') {
                return utf8ByteLength(payload.value) <= limit;
            }
        }
        if (operation === 'SET_WORK_SOURCE') {
            const source = payload.source;
            if (Object.keys(payload).length === 1 && isPlainObject(source) &&
                Object.keys(source).length === 2 && source.kind === 'video' &&
                typeof source.url === 'string') {
                return utf8ByteLength(source.url) <= WORK_SOURCE_URL_BYTES;
            }
        }
        if (operation === 'SET_WORK_RESEARCH_NOTE' || operation === 'SET_WORK_PRIVATE_NOTE') {
            const limit = operation === 'SET_WORK_RESEARCH_NOTE'
                ? WORK_RESEARCH_NOTE_BYTES : WORK_PRIVATE_NOTE_BYTES;
            if (Object.keys(payload).length === 1 && typeof payload.text === 'string') {
                return utf8ByteLength(payload.text) <= limit;
            }
        }
        if (operation === 'CREATE_PDF_ANNOTATION' || operation === 'SET_PDF_ANNOTATION') {
            if (Object.keys(payload).length === (payload.asset_id === undefined ? 2 : 3) &&
                typeof payload.annotation_id === 'string' &&
                isPlainObject(payload.annotation)) {
                return utf8ByteLength(JSON.stringify(payload.annotation)) <= PDF_ANNOTATION_PAYLOAD_BYTES;
            }
        }
        if ((operation === 'CREATE_NOTE' && typeof payload.text === 'string') ||
            (operation === 'SET_NOTE_FIELD' && payload.field === 'text' && typeof payload.value === 'string')) {
            const text = operation === 'CREATE_NOTE' ? payload.text : payload.value;
            return utf8ByteLength(String(text)) <= WORK_RESEARCH_NOTE_BYTES;
        }
        if (operation === 'CREATE_PASSAGE') return jsonByteLength(payload) <= PASSAGE_PAYLOAD_BYTES;
        if (PROJECT_RECORD_OPERATIONS.indexOf(operation) !== -1) {
            return jsonByteLength(payload) <= PROJECT_RECORD_PAYLOAD_BYTES;
        }
        return jsonByteLength(payload) <= MAX_PAYLOAD_BYTES;
    }

    /* Python's str.isspace set, which differs from JavaScript's \s. */
    const PY_SPACE = '\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
    const PY_SPACE_CHAR = new RegExp('[' + PY_SPACE + ']');
    const PY_SPACES = new RegExp('[' + PY_SPACE + ']+');
    /** An end-anchored regex rescans an inner run of spaces from every start.
     * @param {string} text
     * @returns {string}
     */
    function pyStrip(text) {
        let start = 0;
        let end = text.length;
        while (start < end && PY_SPACE_CHAR.test(text[start])) start += 1;
        while (end > start && PY_SPACE_CHAR.test(text[end - 1])) end -= 1;
        return text.slice(start, end);
    }
    const RESEARCH_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

    /* The server's text rules (tests/test_field_limits.py runs both on the same
     * values). A create is sent after its dialog closed, so a value the server
     * would refuse is refused here, before it becomes durable. Forms ask
     * prksServerRuleRefusal first to show the same message at the field.
     *
     * `read` is how the server reads the value before measuring it: `strip`
     * (str.strip), `words` (" ".join(value.split())), `nfc-words`, or `raw`.
     * `plain` refuses the control characters research text refuses. */
    const NAME_TOO_LONG = 'This name is too long. Make it shorter.';
    const TEXT_TOO_LONG = 'This text is too long. Make it shorter.';
    const NAME_REQUIRED = 'Enter a name.';
    const TEXT_UNSAVABLE = 'This text contains characters that cannot be saved. Remove them.';
    /** @type {(max: number, required?: boolean) => PrksFieldRule} */
    const bytesRule = (max, required) => Object.freeze({ max, unit: 'bytes', read: 'strip', required: !!required, plain: false });
    /** @type {(max: number) => PrksFieldRule} */
    const charsRule = max => Object.freeze({ max, unit: 'chars', read: 'strip', required: false, plain: false });
    /** @type {(max: number) => PrksFieldRule} */
    const rawBytesRule = max => Object.freeze({ max, unit: 'bytes', read: 'raw', required: false, plain: false });
    /** Markdown that the server checks as research text. @type {(max: number) => PrksFieldRule} */
    const noteTextRule = max => Object.freeze({ max, unit: 'bytes', read: 'raw', required: false, plain: true });
    /** @type {(max: number, read: PrksFieldRule['read']) => PrksFieldRule} */
    const nameRule = (max, read) => Object.freeze({ max, unit: 'chars', read, required: true, plain: true });
    /** @type {(max: number, plain: boolean) => PrksFieldRule} */
    const textRule = (max, plain) => Object.freeze({ max, unit: 'chars', read: 'raw', required: false, plain });
    /** @type {(max: number) => PrksFieldRule} */
    const lineRule = max => Object.freeze({ max, unit: 'chars', read: 'words', required: false, plain: true });
    /** What a new Work without a file names beside the fields every new Work has. */
    const WORK_REFERENCE_FIELDS = Object.freeze([
        'publisher', 'location', 'edition', 'journal', 'volume', 'issue', 'pages', 'isbn', 'doi',
        'copy_kind', 'copy_place', 'borrowed_until', 'source_url',
    ]);
    /** Of these, what a new Work from the Internet Archive names too: it can be a book. */
    const WORK_PUBLICATION_FIELDS = Object.freeze(WORK_REFERENCE_FIELDS.slice(0, 9));

    /** @type {Readonly<Record<string, Readonly<Record<string, PrksFieldRule>>>>} */
    const FIELD_LIMITS = Object.freeze({
        folder: { title: bytesRule(200), description: bytesRule(4000), private_notes: bytesRule(4000) },
        playlist: { title: bytesRule(300), description: bytesRule(4000), original_url: bytesRule(4000) },
        group: { name: bytesRule(200, true), description: bytesRule(2000) },
        tag: { name: bytesRule(200, true) },
        concept: { name: nameRule(160, 'nfc-words'), description: textRule(100000, true) },
        'concept-field': { description: textRule(100000, true) },
        position: { name: nameRule(240, 'words'), description: textRule(100000, true) },
        argument: { name: nameRule(200, 'words'), main_text: textRule(100000, true) },
        project: {
            title: nameRule(240, 'words'), purpose: textRule(4000, true), description: textRule(100000, true),
            scope: textRule(20000, true),
        },
        'project-question': {
            statement: nameRule(2000, 'words'), notes: textRule(100000, true), resolution: textRule(100000, true),
        },
        'project-link': { locator: lineRule(100), note: textRule(20000, true) },
        note: { title: lineRule(240), text: noteTextRule(WORK_RESEARCH_NOTE_BYTES) },
        work: {
            title: bytesRule(64 * 1024), abstract: bytesRule(1024 * 1024), author_text: bytesRule(64 * 1024),
            source_url: bytesRule(64 * 1024),
            year: charsRule(50), published_date: charsRule(40), thumb_url: rawBytesRule(2048),
            credit_name: rawBytesRule(500), private_notes: bytesRule(64 * 1024),
            publisher: charsRule(500), location: charsRule(500), edition: charsRule(200), journal: charsRule(500),
            volume: charsRule(100), issue: charsRule(100), pages: charsRule(200), isbn: charsRule(100), doi: charsRule(500),
            copy_place: charsRule(200),
        },
    });
    /** @type {Readonly<Record<string, string>>} */
    const LIMITED_OPERATIONS = Object.freeze({
        CREATE_FOLDER: 'folder', SET_FOLDER_FIELD: 'folder',
        CREATE_PLAYLIST: 'playlist', SET_PLAYLIST_FIELD: 'playlist',
        CREATE_PERSON_GROUP: 'group', SET_PERSON_GROUP_FIELD: 'group',
        CREATE_TAG: 'tag', SET_TAG_FIELD: 'tag',
        CREATE_CONCEPT: 'concept', SET_CONCEPT_IDENTITY: 'concept', SET_CONCEPT_FIELD: 'concept-field',
        CREATE_POSITION: 'position', SET_POSITION_FIELD: 'position',
        CREATE_ARGUMENT: 'argument', SET_ARGUMENT_FIELD: 'argument',
        CREATE_PROJECT: 'project', SET_PROJECT_FIELDS: 'project',
        CREATE_PROJECT_QUESTION: 'project-question', SET_PROJECT_QUESTION_FIELDS: 'project-question',
        CREATE_PROJECT_LINK: 'project-link', SET_PROJECT_LINK_FIELDS: 'project-link',
        CREATE_NOTE: 'note', SET_NOTE_FIELD: 'note',
        CREATE_WORK: 'work',
    });

    /**
     * @param {unknown} value
     * @param {PrksFieldRule['read']} read
     * @returns {string}
     */
    function serverReading(value, read) {
        const text = String(value);
        if (read === 'strip') return pyStrip(text);
        if (read === 'raw') return text;
        const spaced = read === 'nfc-words' ? text.normalize('NFC') : text;
        return spaced.split(PY_SPACES).filter(Boolean).join(' ');
    }

    /**
     * @param {string} field
     * @param {string} value
     * @param {PrksFieldRule} rule
     * @returns {string | null}
     */
    function fieldRefusal(field, value, rule) {
        if (rule.plain && RESEARCH_CONTROL.test(value)) return TEXT_UNSAVABLE;
        const text = serverReading(value, rule.read);
        if (rule.required && !text) return NAME_REQUIRED;
        const size = rule.unit === 'bytes' ? utf8ByteLength(text) : Array.from(text).length;
        if (size <= rule.max) return null;
        return field === 'name' || field === 'title' ? NAME_TOO_LONG : TEXT_TOO_LONG;
    }

    /**
     * @param {string} operation
     * @param {Readonly<Record<string, unknown>>} payload
     * @returns {Array<[unknown, unknown]>}
     */
    function limitedValues(operation, payload) {
        if (operation === 'SET_CONCEPT_IDENTITY') {
            const aliases = Array.isArray(payload.aliases) ? payload.aliases : [];
            return [['name', payload.name], ...aliases.map(/** @returns {[string, unknown]} */ alias => ['name', alias])];
        }
        if (PROJECT_RECORD_OPERATIONS.indexOf(operation) !== -1 && operation.indexOf('SET_') === 0) {
            const changed = isPlainObject(payload.fields) ? payload.fields : {};
            return Object.keys(changed).map(/** @returns {[unknown, unknown]} */ field => [field, changed[field]]);
        }
        if (operation.indexOf('SET_') === 0) return [[payload.field, payload.value]];
        const fields = Object.keys(payload).map(/** @returns {[unknown, unknown]} */ field => [field, payload[field]]);
        if (operation !== 'CREATE_WORK' || !Array.isArray(payload.roles)) return fields;
        return fields.concat(payload.roles.map(/** @returns {[unknown, unknown]} */ role =>
            ['credit_name', role && typeof role === 'object' ? role.credit_name : undefined]));
    }

    const PORTRAIT_URL_INVALID = 'Use a public web address that starts with https:// and has at most 2048 bytes.';

    /* The server's portrait URL rule (backend/media/person_image.py,
     * normalize_person_image_url), without its network checks. It follows
     * Python's urlsplit and ipaddress, not the WHATWG parser, which repairs
     * URLs the server refuses. tests/test_portrait_url_parity.py runs both on
     * the same URLs and pins these networks to Python's. */
    const PORTRAIT_IPV4 = Object.freeze({
        public: ['100.64.0.0/10'],
        private: ['0.0.0.0/8', '10.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
            '192.0.0.0/24', '192.0.0.170/31', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
            '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4', '255.255.255.255/32'],
        privateExceptions: ['192.0.0.9/32', '192.0.0.10/32'],
        multicast: ['224.0.0.0/4'],
        loopback: ['127.0.0.0/8'],
        linkLocal: ['169.254.0.0/16'],
        reserved: ['240.0.0.0/4'],
    });
    const PORTRAIT_IPV6 = Object.freeze({
        private: ['::1/128', '::/128', '::ffff:0.0.0.0/96', '64:ff9b:1::/48', '100::/64', '2001::/23',
            '2001:db8::/32', '2002::/16', '3fff::/20', 'fc00::/7', 'fe80::/10'],
        privateExceptions: ['2001:1::1/128', '2001:1::2/128', '2001:3::/32', '2001:4:112::/48',
            '2001:20::/28', '2001:30::/28'],
        multicast: ['ff00::/8'],
        siteLocal: ['fec0::/10'],
        linkLocal: ['fe80::/10'],
        reserved: ['::/8', '100::/8', '200::/7', '400::/6', '800::/5', '1000::/4', '4000::/3', '6000::/3',
            '8000::/3', 'a000::/3', 'c000::/3', 'e000::/4', 'f000::/5', 'f800::/6', 'fe00::/9'],
    });

    /** Python's IPv4Address: four decimal octets, no leading zeros.
     * @param {string} text
     * @returns {bigint | null}
     */
    function ipv4Value(text) {
        const parts = text.split('.');
        if (parts.length !== 4) return null;
        let value = 0n;
        for (const part of parts) {
            if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return null;
            value = value * 256n + BigInt(part);
        }
        return value;
    }

    /** Python's IPv6Address (`_ip_int_from_string`), without a scope id.
     * @param {string} text
     * @returns {bigint | null}
     */
    function ipv6Value(text) {
        if (!/^[0-9a-fA-F:.]*$/.test(text)) return null;
        const parts = text.split(':');
        if (parts.length < 3) return null;
        const tail = parts[parts.length - 1];
        if (tail.indexOf('.') !== -1) {
            parts.pop();
            const v4 = ipv4Value(tail);
            if (v4 === null) return null;
            parts.push((v4 >> 16n).toString(16), (v4 & 0xffffn).toString(16));
        }
        if (parts.length > 9) return null;
        let skip = -1;
        for (let i = 1; i < parts.length - 1; i += 1) {
            if (parts[i]) continue;
            if (skip !== -1) return null;
            skip = i;
        }
        let hi;
        let lo;
        let skipped;
        if (skip !== -1) {
            hi = skip;
            lo = parts.length - skip - 1;
            if (!parts[0] && --hi) return null;
            if (!parts[parts.length - 1] && --lo) return null;
            skipped = 8 - (hi + lo);
            if (skipped < 1) return null;
        } else {
            if (parts.length !== 8 || !parts[0] || !parts[parts.length - 1]) return null;
            hi = parts.length;
            lo = 0;
            skipped = 0;
        }
        const hextets = parts.slice(0, hi).concat(new Array(skipped).fill('0'), lo ? parts.slice(-lo) : []);
        let value = 0n;
        for (const hextet of hextets) {
            if (!/^[0-9a-fA-F]{1,4}$/.test(hextet)) return null;
            value = (value << 16n) | BigInt(Number.parseInt(hextet, 16));
        }
        return value;
    }

    /**
     * @param {bigint} value
     * @param {readonly string[]} networks
     * @param {32 | 128} bits
     * @returns {boolean}
     */
    function inNetworks(value, networks, bits) {
        return networks.some(function (network) {
            const [base, prefix] = network.split('/');
            const start = bits === 32 ? ipv4Value(base) : ipv6Value(base);
            if (start === null) throw new Error('Invalid network: ' + network);
            const shift = BigInt(bits - Number(prefix));
            return (value >> shift) === (start >> shift);
        });
    }

    /** `_is_public_unicast_address`: is_global and none of the special ranges.
     * @param {bigint} value
     * @param {32 | 128} bits
     * @returns {boolean}
     */
    function publicUnicast(value, bits) {
        if (bits === 128 && (value >> 32n) === 0xffffn) return publicUnicast(value & 0xffffffffn, 32);
        const n = bits === 32 ? PORTRAIT_IPV4 : PORTRAIT_IPV6;
        const within = (/** @type {readonly string[]} */ networks) => inNetworks(value, networks, bits);
        if (within(n.private) && !within(n.privateExceptions)) return false;
        if (value === 0n || within(n.multicast) || within(n.linkLocal) || within(n.reserved)) return false;
        if (bits === 32) return !within(PORTRAIT_IPV4.public) && !within(PORTRAIT_IPV4.loopback);
        return value !== 1n && !within(PORTRAIT_IPV6.siteLocal);
    }

    /* RFC 3454 tables as Python's stringprep holds them (Unicode 3.2), so the
     * store encodes a host exactly as Python's "idna" codec does. Range lists
     * hold base-36 gap-from-previous-end, then "+length". */
    const IDNA_TABLES = Object.freeze({
        unassigned: 'f5,j+r,2n+1,1s+g,29+f,h+3,3+3,2+2,2+4,8,2,l,19,14+8,3s,20,13+1,3+5,h+w,13+1,8,14,3+5,i,o,b+a,s+4,6+m' +
            ',2+d,2+2,2,r+4,n+9,3z+1,g,f,v+2,s+1g,1f+9a,4,1i+1,j+1,6+2,q+f,4,9+1,3+1,n,8,2+2,5+1,2,8+1,3+1,4+8,2+' +
            '3,3,6+1,m+6,2+1,7+3,3+1,n,8,3,3,3+1,2,6+3,3+1,4+a,5,2+6,g+b,4,8,2,4,n,8,3,6+1,b,4,4+1,2+e,2+4,b+g,4,' +
            '9+1,3+1,n,8,3+1,5+1,9+2,3+1,4+7,3+3,3,4+3,c+g,3,7+2,4,5+2,3,2,3+2,3+2,4+2,9,4+3,6+2,4,5+8,2+e,d+d,4,' +
            '9,4,o,b,6+3,8,4,5+6,3+8,3+3,b+h,3,9,4,o,b,6+3,8,4,5+6,3+6,2,3+3,b+h,3,9,4,o,h+3,7+1,4,5+8,2+7,3+3,b+' +
            'h,3,j+2,p,a,2+1,8+2,2+3,7,2,9+h,4+b,1n+3,u+10,3,2+1,3,2+1,2+5,5,8,4,2,2+1,3,e,4+1,6,2,7+1,b+1,3+x,21' +
            ',z+5,s+3,9,11,g+1,2+1b,z,6,3,8+2,5+5,r+1x,13+9,16+1,2+3,2j+4,1x+4,2b+5,8,1s,2,5+1,8,2,5+1,14,2,5+1,w' +
            ',2,5+1,8,2,5+1,8,8,o,w,2,5+1,8,14,k+5,t+y,2e+b,hj+8,u+2,2a+e,e,8+a,o+8,l+b,e,4,3+b,2m+2,b+l,g,b+5,2h' +
            '+7,17+11x,4d+3,2j+5,n+1,7+1,13+1,7+1,9,2,2,2,w+1,1i,g,f+1,7,k+1,4,a,2c+3,2+6,6+5,9+1,s+g,j+t,s+k,1o+' +
            '1,g+6,1e+b,g0+1c,14+o,c+k,4g,7p+1,3,2u+1,b+3a,5,5+1,t,10,2,5+2,2,8+1,1h+2,p,f+g,t+3,lt+ov,r,2i+b,5z+' +
            'p,d+3,1t,2f+1,2w+4,15+3,2n,15+1j,1a+2,11+c,18+2,26+3,1c,3c+3,2s+1,w,52v+21,g4n+2h,we+2,1k+1fc,8md+2j' +
            ',6r3+1,1o+44,8+b,6+4,r,6,2,3,3,31+w,a6+f,1t+1,1j+7,1a+2,h+f,5+b,o+1,b,k,5+3,6,3s+1,2,5b+2,7+1,7+1,7+' +
            '1,4+2,8,8+9,8+lb,w,5+b,s+50,13+1,13+148h,6v+9,14+2,51+f5,2e,20,3+1,2+1,3+1,5,d,2,5,3,1u,5+1,9,8,t,5,' +
            '6,2+2,8,9f+3,83+3,1f+7wd,wyi+g14,f3+15r,3+1ekd,3+1ekd,3+1ekd,3+1ekd,3+1ekd,3+1ekd,3+1ekd,3+1ekd,3+1e' +
            'kd,3+1ekd,3+1ekd,3,2+t,2p+1egt',
        nothing: '4t,iq,43b,5+2,1ku+2,2b,17s0+f,6o',
        prohibited: '3k+w,io+1,po,1e,31t,b2,1ki+f,p+7,1c+4,7+5,329+b,5,x6o+6in,y9+v,7k,6y+6,15dg+7,96s+1,1ekf+1,1ekf+1,1e' +
            'kf+1,1ekf+1,1ekf+1,1ekf+1,1ekf+1,1ekf+1,1ekf+1,1ekf+1,1ekf+1,1ekf+1,2,v+2n,1egv+2t4x',
        randAL: '14u,2,3,d+q,6+4,13,4,2+p,6+a,z+2,2+2s,8,8+1,k+4,2+d,3,2+q,2c+11,c,4ta,179q,2+9,2+c,2+4,2,2+1,2+1,2+2' +
            'z,y+a2,j+1r,3+1h,15+c,38+4,2+3q',
        leftToRight: '1t+p,7+p,1c,b,5,6+m,2+u,2+88,2+h,t+2l,3+8,3+6,f+1,f+4,a,3w,c,2+2,2,2+j,2+17,2+11,b+3m,8+1w,2+11,3+1,' +
            '7+f,y+11,3+6,2+12,2,oq,2+1g,4+3,9+3,4,8+9,3+c,i+1,2+7,3+1,3+l,2+6,2,4+3,5+2,7+1,3+1,b,5+1,2+2,5+b,3+' +
            '6,b+5,5+1,3+l,2+6,2+1,2+1,2+1,5+2,p+3,2,8+9,3+2,f,2+6,2,2+2,2+l,2+6,2+1,2+4,4+3,9,2+1,4,g,6+9,j+1,2+' +
            '7,3+1,3+l,2+6,2+1,3+3,4+1,2,7+1,3+1,b,5+1,2+2,5+a,j,2+5,4+2,2+3,4+1,2,2+1,4+1,4+2,4+7,2+2,5+1,2+1,4+' +
            '2,2+2,b,g+b,f+2,2+7,2+2,2+m,2+9,2+4,8+3,s+1,5+9,j+1,2+7,2+2,2+m,2+9,2+4,5,2+4,3+1,2+1,a+1,8,2+1,5+9,' +
            'j+1,2+7,2+2,2+m,2+f,5+2,6+2,2+2,b,9+1,5+9,j+1,2+h,4+n,2+8,2,3+6,9+2,7+7,j+2,d+1b,2+1,d+6,9+c,12+1,2,' +
            '3+1,2,3,7+3,2+6,2+2,2,2,3+1,2+3,2+1,a,3+4,2,a+9,3+1,z+n,3+q,2,2,6+9,2+x,l,6,3+3,1f+7,2+5,3,1d+x,2+4,' +
            '2+1,2,5,7,8+n,21+11,b+14,3,5+2h,6+1v,6+29,7+6,2+1q,2,2+3,3+6,2,2+3,3+12,2,2+3,3+u,2,2+3,3+6,2,2+3,3+' +
            '6,2+6,2+m,2+u,2,2+3,3+6,2+12,2+i,7+r,10+2c,d+hh,b+p,6+28,g+c,2+3,f+h,4+1,a+h,f+c,2+2,g+1i,8+7,2+1,c+' +
            '6,2,4+9,13+9,7+2f,9+14,120+4b,5+2h,7+l,3+5,3+11,3+5,3+7,2,2,2,2+u,3+1g,2+6,2,4+2,2+6,4+3,3+5,5+c,6+2' +
            ',2+6,i,2r,e,3n,5,3+9,2,4+4,7,2,2,2+3,2+2,2+6,4+2,6+4,n+z,c3+1w,r,7b+25,270+2,q+8,8+4,3+4,5+2d,7+2,2+' +
            '2h,2+3,6+13,5+2l,2+13,1l+18,4+z,t+r,4+1d,g+b,5+1a,2+3a,5+2q,3+u,2+52t,23+g4l,2j+wc,1h0+8mb,2l+6r1,3+' +
            '1m,46+6,d+4,sq+p,7+p,c+2g,4+5,3+5,3+5,3+2,mc+u,2+3,d+q,52+11,3+11,148j+6t,b+12,4+1o,4+8,h+1,8+t,5+1b' +
            ',f7+2c,2+1y,2+1,3,3+1,3+3,2+b,2,2+3,2+1,2+1s,2+3,3+7,2+6,2+r,2+3,2+4,2,4+6,2+9d,5+81,7xz+wye,g16+f1,' +
            'gvz7+1ekd,3+1ekd',
        /* Case folds (table B.2) that differ from toLowerCase. */
        folds: '51:qk,67:37.37,95:jg.32,an:37,ds:2y.lo,n9:qh,oq:w.qh,pc:qh.lk.ld,q8:qt.lk.ld,qq:qr,r4:qa,r5:qg,r6:qt' +
            ',r7:r1,r8:qz,r9:qu,ra:qo,s0:qi,s1:qp,s2:qr,s5:qd,13b:12d.136,61i:2w.mp,61j:38.lk,61k:3b.lm,61l:3d.lm' +
            ',61m:2p.ji,61n:601,66o:qt.lv,66q:qt.lv.lc,66s:qt.lv.ld,66u:qt.lv.n6,680:64g.qh,681:64h.qh,682:64i.qh' +
            ',683:64j.qh,684:64k.qh,685:64l.qh,686:64m.qh,687:64n.qh,688:64g.qh,689:64h.qh,68a:64i.qh,68b:64j.qh,' +
            '68c:64k.qh,68d:64l.qh,68e:64m.qh,68f:64n.qh,68g:65c.qh,68h:65d.qh,68i:65e.qh,68j:65f.qh,68k:65g.qh,6' +
            '8l:65h.qh,68m:65i.qh,68n:65j.qh,68o:65c.qh,68p:65d.qh,68q:65e.qh,68r:65f.qh,68s:65g.qh,68t:65h.qh,68' +
            'u:65i.qh,68v:65j.qh,68w:674.qh,68x:675.qh,68y:676.qh,68z:677.qh,690:678.qh,691:679.qh,692:67a.qh,693' +
            ':67b.qh,694:674.qh,695:675.qh,696:676.qh,697:677.qh,698:678.qh,699:679.qh,69a:67a.qh,69b:67b.qh,69e:' +
            '67k.qh,69f:q9.qh,69g:q4.qh,69i:q9.n6,69j:q9.n6.qh,69o:q9.qh,69q:qh,69u:67o.qh,69v:qf.qh,69w:q6.qh,69' +
            'y:qf.n6,69z:qf.n6.qh,6a4:qf.qh,6aa:qh.lk.lc,6ab:qh.lk.ld,6ae:qh.n6,6af:qh.lk.n6,6aq:qt.lk.lc,6ar:qt.' +
            'lk.ld,6as:qp.lv,6au:qt.n6,6av:qt.lk.n6,6b6:67w.qh,6b7:qx.qh,6b8:r2.qh,6ba:qx.n6,6bb:qx.n6.qh,6bg:qx.' +
            'qh,6g8:36.37,6iq:2r,6ir:4w.2r,6iv:gr,6ix:4w.2u,6iz:2w,6j0:2w,6j1:2w,6j4:2x,6j5:2x,6j6:30,6j9:32,6ja:' +
            '32.33,6jd:34,6je:35,6jf:36,6jg:36,6jh:36,6jk:37.31,6jl:38.2t.30,6jm:38.31,6jo:3e,6js:3e,6jw:2q,6jx:2' +
            'r,6k0:2t,6k1:2u,6k3:31,6ke:qb,6kf:qo,6kl:2s,a5t:2w.34.2p,a5v:2p.39,a5x:33.3a,a68:34.2p,a69:32.2p,a6a' +
            ':qk.2p,a6b:31.2p,a6c:2z.2p,a6d:2z.2q,a6e:31.2q,a6f:2v.2q,a6i:34.2u,a6j:32.2u,a6k:qk.2u,a6o:2w.3e,a6p' +
            ':2z.2w.3e,a6q:31.2w.3e,a6r:2v.2w.3e,a6s:38.2w.3e,a7d:34.2p,a7e:2z.34.2p,a7f:31.34.2p,a7g:2v.34.2p,a7' +
            'o:34.3a,a7p:32.3a,a7q:qk.3a,a7r:31.3a,a7s:2z.3a,a7t:31.3a,a7u:34.3b,a7v:32.3b,a7w:qk.3b,a7x:31.3b,a7' +
            'y:2z.3b,a7z:31.3b,a80:2z.qx,a81:31.qx,a83:2q.35,a86:2r.6qd.2z.2v,a87:2r.33.1a,a88:2s.2q,a89:2v.3d,a8' +
            'b:2w.34,a8d:2z.2z,a8e:2z.31,a8n:34.2w,a8p:34.34.31,a8q:34.36,a8s:37.3a,a8t:3b.2q,1dkw:2u.2u,1dkx:2u.' +
            '2x,1dky:2u.30,1dkz:2u.2u.2x,1dl0:2u.2u.30,1dl1:37.38,1dl2:37.38,1dlf:12s.12u,1dlg:12s.12d,1dlh:12s.1' +
            '2j,1dli:132.12u,1dlj:12s.12l,2kg0:2p,2kg1:2q,2kg2:2r,2kg3:2s,2kg4:2t,2kg5:2u,2kg6:2v,2kg7:2w,2kg8:2x' +
            ',2kg9:2y,2kga:2z,2kgb:30,2kgc:31,2kgd:32,2kge:33,2kgf:34,2kgg:35,2kgh:36,2kgi:37,2kgj:38,2kgk:39,2kg' +
            'l:3a,2kgm:3b,2kgn:3c,2kgo:3d,2kgp:3e,2khg:2p,2khh:2q,2khi:2r,2khj:2s,2khk:2t,2khl:2u,2khm:2v,2khn:2w' +
            ',2kho:2x,2khp:2y,2khq:2z,2khr:30,2khs:31,2kht:32,2khu:33,2khv:34,2khw:35,2khx:36,2khy:37,2khz:38,2ki' +
            '0:39,2ki1:3a,2ki2:3b,2ki3:3c,2ki4:3d,2ki5:3e,2kiw:2p,2kix:2q,2kiy:2r,2kiz:2s,2kj0:2t,2kj1:2u,2kj2:2v' +
            ',2kj3:2w,2kj4:2x,2kj5:2y,2kj6:2z,2kj7:30,2kj8:31,2kj9:32,2kja:33,2kjb:34,2kjc:35,2kjd:36,2kje:37,2kj' +
            'f:38,2kjg:39,2kjh:3a,2kji:3b,2kjj:3c,2kjk:3d,2kjl:3e,2kkc:2p,2kke:2r,2kkf:2s,2kki:2v,2kkl:2y,2kkm:2z' +
            ',2kkp:32,2kkq:33,2kkr:34,2kks:35,2kku:37,2kkv:38,2kkw:39,2kkx:3a,2kky:3b,2kkz:3c,2kl0:3d,2kl1:3e,2kl' +
            's:2p,2klt:2q,2klu:2r,2klv:2s,2klw:2t,2klx:2u,2kly:2v,2klz:2w,2km0:2x,2km1:2y,2km2:2z,2km3:30,2km4:31' +
            ',2km5:32,2km6:33,2km7:34,2km8:35,2km9:36,2kma:37,2kmb:38,2kmc:39,2kmd:3a,2kme:3b,2kmf:3c,2kmg:3d,2km' +
            'h:3e,2kn8:2p,2kn9:2q,2knb:2s,2knc:2t,2knd:2u,2kne:2v,2knh:2y,2kni:2z,2knj:30,2knk:31,2knl:32,2knm:33' +
            ',2knn:34,2kno:35,2knq:37,2knr:38,2kns:39,2knt:3a,2knu:3b,2knv:3c,2knw:3d,2koo:2p,2kop:2q,2kor:2s,2ko' +
            's:2t,2kot:2u,2kou:2v,2kow:2x,2kox:2y,2koy:2z,2koz:30,2kp0:31,2kp2:33,2kp6:37,2kp7:38,2kp8:39,2kp9:3a' +
            ',2kpa:3b,2kpb:3c,2kpc:3d,2kq4:2p,2kq5:2q,2kq6:2r,2kq7:2s,2kq8:2t,2kq9:2u,2kqa:2v,2kqb:2w,2kqc:2x,2kq' +
            'd:2y,2kqe:2z,2kqf:30,2kqg:31,2kqh:32,2kqi:33,2kqj:34,2kqk:35,2kql:36,2kqm:37,2kqn:38,2kqo:39,2kqp:3a' +
            ',2kqq:3b,2kqr:3c,2kqs:3d,2kqt:3e,2krk:2p,2krl:2q,2krm:2r,2krn:2s,2kro:2t,2krp:2u,2krq:2v,2krr:2w,2kr' +
            's:2x,2krt:2y,2kru:2z,2krv:30,2krw:31,2krx:32,2kry:33,2krz:34,2ks0:35,2ks1:36,2ks2:37,2ks3:38,2ks4:39' +
            ',2ks5:3a,2ks6:3b,2ks7:3c,2ks8:3d,2ks9:3e,2kt0:2p,2kt1:2q,2kt2:2r,2kt3:2s,2kt4:2t,2kt5:2u,2kt6:2v,2kt' +
            '7:2w,2kt8:2x,2kt9:2y,2kta:2z,2ktb:30,2ktc:31,2ktd:32,2kte:33,2ktf:34,2ktg:35,2kth:36,2kti:37,2ktj:38' +
            ',2ktk:39,2ktl:3a,2ktm:3b,2ktn:3c,2kto:3d,2ktp:3e,2kug:2p,2kuh:2q,2kui:2r,2kuj:2s,2kuk:2t,2kul:2u,2ku' +
            'm:2v,2kun:2w,2kuo:2x,2kup:2y,2kuq:2z,2kur:30,2kus:31,2kut:32,2kuu:33,2kuv:34,2kuw:35,2kux:36,2kuy:37' +
            ',2kuz:38,2kv0:39,2kv1:3a,2kv2:3b,2kv3:3c,2kv4:3d,2kv5:3e,2kvw:2p,2kvx:2q,2kvy:2r,2kvz:2s,2kw0:2t,2kw' +
            '1:2u,2kw2:2v,2kw3:2w,2kw4:2x,2kw5:2y,2kw6:2z,2kw7:30,2kw8:31,2kw9:32,2kwa:33,2kwb:34,2kwc:35,2kwd:36' +
            ',2kwe:37,2kwf:38,2kwg:39,2kwh:3a,2kwi:3b,2kwj:3c,2kwk:3d,2kwl:3e,2kxc:2p,2kxd:2q,2kxe:2r,2kxf:2s,2kx' +
            'g:2t,2kxh:2u,2kxi:2v,2kxj:2w,2kxk:2x,2kxl:2y,2kxm:2z,2kxn:30,2kxo:31,2kxp:32,2kxq:33,2kxr:34,2kxs:35' +
            ',2kxt:36,2kxu:37,2kxv:38,2kxw:39,2kxx:3a,2kxy:3b,2kxz:3c,2ky0:3d,2ky1:3e,2kyw:q9,2kyx:qa,2kyy:qb,2ky' +
            'z:qc,2kz0:qd,2kz1:qe,2kz2:qf,2kz3:qg,2kz4:qh,2kz5:qi,2kz6:qj,2kz7:qk,2kz8:ql,2kz9:qm,2kza:qn,2kzb:qo' +
            ',2kzc:qp,2kzd:qg,2kze:qr,2kzf:qs,2kzg:qt,2kzh:qu,2kzi:qv,2kzj:qw,2kzk:qx,2l03:qr,2l0i:q9,2l0j:qa,2l0' +
            'k:qb,2l0l:qc,2l0m:qd,2l0n:qe,2l0o:qf,2l0p:qg,2l0q:qh,2l0r:qi,2l0s:qj,2l0t:qk,2l0u:ql,2l0v:qm,2l0w:qn' +
            ',2l0x:qo,2l0y:qp,2l0z:qg,2l10:qr,2l11:qs,2l12:qt,2l13:qu,2l14:qv,2l15:qw,2l16:qx,2l1p:qr,2l24:q9,2l2' +
            '5:qa,2l26:qb,2l27:qc,2l28:qd,2l29:qe,2l2a:qf,2l2b:qg,2l2c:qh,2l2d:qi,2l2e:qj,2l2f:qk,2l2g:ql,2l2h:qm' +
            ',2l2i:qn,2l2j:qo,2l2k:qp,2l2l:qg,2l2m:qr,2l2n:qs,2l2o:qt,2l2p:qu,2l2q:qv,2l2r:qw,2l2s:qx,2l3b:qr,2l3' +
            'q:q9,2l3r:qa,2l3s:qb,2l3t:qc,2l3u:qd,2l3v:qe,2l3w:qf,2l3x:qg,2l3y:qh,2l3z:qi,2l40:qj,2l41:qk,2l42:ql' +
            ',2l43:qm,2l44:qn,2l45:qo,2l46:qp,2l47:qg,2l48:qr,2l49:qs,2l4a:qt,2l4b:qu,2l4c:qv,2l4d:qw,2l4e:qx,2l4' +
            'x:qr,2l5c:q9,2l5d:qa,2l5e:qb,2l5f:qc,2l5g:qd,2l5h:qe,2l5i:qf,2l5j:qg,2l5k:qh,2l5l:qi,2l5m:qj,2l5n:qk' +
            ',2l5o:ql,2l5p:qm,2l5q:qn,2l5r:qo,2l5s:qp,2l5t:qg,2l5u:qr,2l5v:qs,2l5w:qt,2l5x:qu,2l5y:qv,2l5z:qw,2l6' +
            '0:qx,2l6j:qr',
        /* Unicode 3.2 compatibility decompositions that later versions corrected. */
        nfkc32: '467c:2wyy,467o:isz,46cf:dd7,46e7:o8e,46gv:f9z',
    });

    /**
     * @param {string} text
     * @returns {Array<[number, number]>}
     */
    function idnaRanges(text) {
        let end = 0;
        return text.split(',').map(function (part) {
            const [gap, span] = part.split('+');
            const lo = end + Number.parseInt(gap, 36);
            end = lo + (span ? Number.parseInt(span, 36) : 0);
            return [lo, end];
        });
    }

    /**
     * @param {string} text
     * @returns {Map<number, string>}
     */
    function idnaMap(text) {
        return new Map(text.split(',').map(function (part) {
            const [from, to] = part.split(':');
            return [Number.parseInt(from, 36), String.fromCodePoint(...to.split('.').map(cp => Number.parseInt(cp, 36)))];
        }));
    }

    /** @type {{unassigned: Array<[number, number]>, nothing: Array<[number, number]>, prohibited: Array<[number, number]>, randAL: Array<[number, number]>, leftToRight: Array<[number, number]>, folds: Map<number, string>, nfkc32: Map<number, string>} | null} */
    let idnaData = null;
    function idna() {
        if (!idnaData) {
            idnaData = {
                unassigned: idnaRanges(IDNA_TABLES.unassigned),
                nothing: idnaRanges(IDNA_TABLES.nothing),
                prohibited: idnaRanges(IDNA_TABLES.prohibited),
                randAL: idnaRanges(IDNA_TABLES.randAL),
                leftToRight: idnaRanges(IDNA_TABLES.leftToRight),
                folds: idnaMap(IDNA_TABLES.folds),
                nfkc32: idnaMap(IDNA_TABLES.nfkc32),
            };
        }
        return idnaData;
    }

    /**
     * @param {ReadonlyArray<readonly [number, number]>} ranges
     * @param {number} cp
     * @returns {boolean}
     */
    function inIdnaRanges(ranges, cp) {
        let lo = 0;
        let hi = ranges.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (cp < ranges[mid][0]) hi = mid - 1;
            else if (cp > ranges[mid][1]) lo = mid + 1;
            else return true;
        }
        return false;
    }

    /** RFC 3491 nameprep, or null for a refused label. NFKC runs on Unicode 3.2
     * data: a code point unassigned there is a starter that never composes.
     * @param {string} label
     * @returns {string | null}
     */
    function nameprep(label) {
        const t = idna();
        let mapped = '';
        for (const ch of label) {
            const cp = ch.codePointAt(0);
            if (cp === undefined || inIdnaRanges(t.nothing, cp)) continue;
            if (t.folds.has(cp)) mapped += t.folds.get(cp);
            else mapped += inIdnaRanges(t.unassigned, cp) ? ch : ch.toLowerCase();
        }
        let prepped = '';
        let run = '';
        for (const ch of mapped) {
            const cp = ch.codePointAt(0);
            if (cp === undefined) continue;
            if (inIdnaRanges(t.unassigned, cp)) {
                prepped += run.normalize('NFKC') + ch;
                run = '';
            } else {
                run += t.nfkc32.get(cp) || ch;
            }
        }
        prepped += run.normalize('NFKC');
        const chars = codePoints(prepped);
        if (chars.some(cp => inIdnaRanges(t.prohibited, cp))) return null;
        if (chars.some(cp => inIdnaRanges(t.randAL, cp)) &&
            (chars.some(cp => inIdnaRanges(t.leftToRight, cp)) ||
             !inIdnaRanges(t.randAL, chars[0]) || !inIdnaRanges(t.randAL, chars[chars.length - 1]))) return null;
        return prepped;
    }

    /** RFC 3492 encoded length.
     * @param {string} text
     * @returns {number}
     */
    function punycodeLength(text) {
        const cps = codePoints(text);
        const basic = cps.filter(cp => cp < 0x80).length;
        let length = basic + (basic ? 1 : 0);
        let n = 0x80;
        let delta = 0;
        let bias = 72;
        let handled = basic;
        while (handled < cps.length) {
            const next = Math.min(...cps.filter(cp => cp >= n));
            delta += (next - n) * (handled + 1);
            n = next;
            for (const cp of cps) {
                if (cp < n) delta += 1;
                if (cp !== n) continue;
                let q = delta;
                for (let k = 36; ; k += 36) {
                    const threshold = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
                    length += 1;
                    if (q < threshold) break;
                    q = Math.floor((q - threshold) / (36 - threshold));
                }
                delta = Math.floor(delta / (handled === basic ? 700 : 2));
                delta += Math.floor(delta / (handled + 1));
                let k = 0;
                while (delta > 455) {
                    delta = Math.floor(delta / 35);
                    k += 36;
                }
                bias = k + Math.floor(36 * delta / (delta + 38));
                delta = 0;
                handled += 1;
            }
            delta += 1;
            n += 1;
        }
        return length;
    }

    /**
     * @param {string} label
     * @returns {boolean}
     */
    function idnaLabelAccepted(label) {
        if (/^[\x00-\x7f]*$/.test(label)) return label.length > 0 && label.length < 64;
        const prepped = nameprep(label);
        if (prepped === null) return false;
        if (/^[\x00-\x7f]*$/.test(prepped)) return prepped.length > 0 && prepped.length < 64;
        if (prepped.toLowerCase().startsWith('xn--')) return false;
        /* Punycode writes at least one character per code point. */
        if (Array.from(prepped).length > 59) return false;
        return 4 + punycodeLength(prepped) < 64;
    }

    /** Python's "idna" codec (IDNA 2003): no empty label but the last.
     * @param {string} host
     * @returns {boolean}
     */
    function idnaHostAccepted(host) {
        if (/^[\x00-\x7f]*$/.test(host)) {
            const labels = host.split('.');
            return labels.every((label, i) => label.length < 64 && (label.length > 0 || i === labels.length - 1));
        }
        const labels = host.split(/[.\u3002\uff0e\uff61]/);
        if (labels[labels.length - 1] === '') labels.pop();
        return labels.every(idnaLabelAccepted);
    }

    const PY_REFUSED = new RegExp('[' + PY_SPACE + '\\x00-\\x1f\\x7f#]');

    /** Python's ``len(text.encode('utf-8')) <= max``: a lone surrogate cannot be encoded.
     * @param {string} text
     * @param {number} max
     */
    function utf8Fits(text, max) {
        if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) return false;
        return new TextEncoder().encode(text).length <= max;
    }

    /**
     * @param {unknown} value
     * @returns {boolean}
     */
    function portraitUrlAccepted(value) {
        const text = pyStrip(String(value));
        if (!text) return true;
        if (PY_REFUSED.test(text) || !utf8Fits(text, 2048)) return false;
        if (!text.toLowerCase().startsWith('https://')) return false;
        const authority = text.slice(8).split(/[/?#]/, 1)[0];
        if (/[@\\]/.test(authority)) return false;
        if (!/^[\x00-\x7f]*$/.test(authority)) {
            const bare = authority.replace(/[@:#?]/g, '');
            const normalized = bare.normalize('NFKC');
            if (normalized !== bare && /[/?#@:]/.test(normalized)) return false;
        }
        const open = authority.indexOf('[');
        if ((open === -1) !== (authority.indexOf(']') === -1)) return false;
        let host;
        let port;
        let bracketed = null;
        if (open !== -1) {
            const close = authority.indexOf(']', open);
            const after = close === -1 ? '' : authority.slice(close + 1);
            if (open > 0 || close === -1 || (after && after[0] !== ':')) return false;
            host = authority.slice(open + 1, close);
            bracketed = host;
            port = after.slice(1);
        } else {
            const colon = authority.indexOf(':');
            host = colon === -1 ? authority : authority.slice(0, colon);
            port = colon === -1 ? null : authority.slice(colon + 1);
        }
        if (bracketed !== null && (bracketed[0] === 'v' ? !/^v[0-9a-fA-F]+\.[^]+$/.test(bracketed)
            : ipv6Value(bracketed) === null)) return false;
        host = host.toLowerCase();
        if (!host || host.indexOf('%') !== -1) return false;
        /* Python's int() refuses more than 4300 digits. */
        if (port && (port.length > 4300 || !/^[0-9]+$/.test(port) || Number(port) !== 443)) return false;
        const v4 = ipv4Value(host);
        if (v4 !== null) return publicUnicast(v4, 32);
        const v6 = ipv6Value(host);
        if (v6 !== null) return publicUnicast(v6, 128);
        return idnaHostAccepted(host);
    }

    /** The message for the first value the server would refuse, or null.
     * @param {string} operation
     * @param {Readonly<Record<string, unknown>>} payload
     * @returns {string | null}
     */
    function serverRuleRefusal(operation, payload) {
        if (operation === 'CREATE_PERSON' && typeof payload.image_url === 'string' &&
            !portraitUrlAccepted(payload.image_url)) return PORTRAIT_URL_INVALID;
        if (operation === 'SET_PERSON_METADATA_FIELD' && payload.field === 'image_url' &&
            typeof payload.value === 'string' && !portraitUrlAccepted(payload.value)) return PORTRAIT_URL_INVALID;
        if (operation === 'CREATE_WORK' &&
            Object.values(payload).some(value => typeof value === 'string' && value.indexOf('\0') !== -1)) {
            return TEXT_UNSAVABLE;
        }
        const family = LIMITED_OPERATIONS[operation];
        const rules = family ? FIELD_LIMITS[family] : undefined;
        if (!rules) return null;
        for (const [field, value] of limitedValues(operation, payload)) {
            if (typeof field !== 'string' || typeof value !== 'string' ||
                !Object.prototype.hasOwnProperty.call(rules, field)) continue;
            // A link locator is one line: the server refuses a tab or a line break in it.
            if (family === 'project-link' && field === 'locator' && /[\t\n\r]/.test(value)) return TEXT_UNSAVABLE;
            const refusal = fieldRefusal(field, value, rules[field]);
            if (refusal) return refusal;
        }
        return null;
    }

    /**
     * The terminal results a user may answer with "apply mine anyway".
     *
     * Reapplying re-sends the SAME intent against the revision the server
     * reported, so a code qualifies only when it names one: a stale base the
     * user can decide to overwrite. ENTITY_NOT_FOUND and
     * UNSUPPORTED_SOURCE_TRANSITION never do -- there is nothing to overwrite,
     * or the Work is no longer the kind of thing the operation applies to --
     * and offering reapply for them would loop forever.
     *
     * Keyed by FAMILY, because each names its own conflict: the field-scoped
     * code says which field is stale, the aggregate's says the whole source
     * is. One hard-coded string here made every source conflict silently
     * unresolvable -- the UI offered "Apply my source" and the store threw.
     */
    /** @type {Readonly<Record<string, readonly string[]>>} */
    const REAPPLIABLE_RESULTS = Object.freeze({
        ADD_WORK_PERSON_ROLE: Object.freeze(['REVISION_CONFLICT']),
        REMOVE_WORK_PERSON_ROLE: Object.freeze(['REVISION_CONFLICT']),
        SET_WORK_PERSON_ROLE_CREDIT: Object.freeze(['REVISION_CONFLICT']),
        ADD_WORK_TAG: Object.freeze(['REVISION_CONFLICT']),
        REMOVE_WORK_TAG: Object.freeze(['REVISION_CONFLICT']),
        ADD_FOLDER_TAG: Object.freeze(['REVISION_CONFLICT']),
        REMOVE_FOLDER_TAG: Object.freeze(['REVISION_CONFLICT']),
        SET_WORK_METADATA_FIELD: Object.freeze(['REVISION_CONFLICT']),
        SET_WORK_SOURCE: Object.freeze(['SOURCE_REVISION_CONFLICT']),
        SET_WORK_RESEARCH_NOTE: Object.freeze(['REVISION_CONFLICT']),
        SET_WORK_PRIVATE_NOTE: Object.freeze(['REVISION_CONFLICT']),
        SET_NOTE_FIELD: Object.freeze(['REVISION_CONFLICT']),
        SET_PROJECT_FIELDS: Object.freeze(['REVISION_CONFLICT']),
        SET_PROJECT_QUESTION_FIELDS: Object.freeze(['REVISION_CONFLICT']),
        SET_PROJECT_LINK_FIELDS: Object.freeze(['REVISION_CONFLICT']),
        CREATE_PDF_ANNOTATION: Object.freeze(['REVISION_CONFLICT']),
        SET_PDF_ANNOTATION: Object.freeze(['REVISION_CONFLICT']),
        DELETE_PDF_ANNOTATION: Object.freeze(['REVISION_CONFLICT']),
    });

    /**
     * Every UNRESOLVED operation that transitively depends on `opId`.
     *
     * Failure travels the whole graph, not one edge of it. A chain A -> B -> C
     * that stops at B leaves C waiting on a prerequisite that has itself become
     * unresolvable: C is never eligible to send, never surfaced as a decision,
     * and never retired -- durable state the user cannot see or clear.
     *
     * Breadth-first with a visited set, so a row appears at most once however
     * many paths reach it. A diamond (A -> B, A -> C, B -> D, C -> D) must not
     * mark D twice, and the visited set is also what bounds the walk if a cycle
     * ever became representable.
     *
     * `acknowledged` rows end their branch and are not returned. The server has
     * already spoken on them: if it applied the operation, its dependents are
     * legitimately unblocked and nothing below it is doomed; if it refused, the
     * refusal did its own walk from there. Either way there is nothing to
     * revisit. Rows already in `conflict` ARE traversed -- their own dependents
     * are still stranded -- but the caller leaves their recorded result alone,
     * because the reason they are unresolvable is already more specific than
     * "something upstream failed".
     * @param {readonly PrksSyncOperation[]} rows
     * @param {string} opId
     * @returns {PrksSyncOperation[]}
     */
    function unresolvedDependentClosure(rows, opId) {
        /** @type {Map<string, PrksSyncOperation[]>} */
        const dependents = new Map();
        (Array.isArray(rows) ? rows : []).forEach(function (row) {
            if (!row || !Array.isArray(row.depends_on)) return;
            row.depends_on.forEach(/** @param {string} dep */ function (dep) {
                const waiting = dependents.get(dep);
                if (waiting) waiting.push(row);
                else dependents.set(dep, [row]);
            });
        });
        const seen = new Set([opId]);
        const found = [];
        const queue = [opId];
        for (let next = 0; next < queue.length; next += 1) {
            const current = queue[next];
            const waiting = dependents.get(current) || [];
            for (let i = 0; i < waiting.length; i += 1) {
                const row = waiting[i];
                if (seen.has(row.op_id)) continue;
                seen.add(row.op_id);
                if (row.status === STATUS_ACKNOWLEDGED) continue;
                found.push(row);
                queue.push(row.op_id);
            }
        }
        return found;
    }

    /** @typedef {Error & {prksLocalStoreCode?: string, prksLocalStoreAbsent?: boolean}} LocalStoreError */

    /**
     * Thrown for anything the caller could have prevented; carries a code.
     * @returns {LocalStoreError}
     * @param {string} code
     * @param {string} message
     */
    function localStoreError(code, message) {
        /** @type {LocalStoreError} */
        const err = new Error(message);
        err.prksLocalStoreCode = code;
        return err;
    }

    /** Storage that does not exist here at all (no IndexedDB, nobody signed in),
     *  as opposed to a database that exists but failed to open: such a store has
     *  never held an operation, so a caller may take its queue as empty.
     * @param {string} message
     * @returns {LocalStoreError}
     */
    function absentStoreError(message) {
        const err = localStoreError('unavailable', message);
        err.prksLocalStoreAbsent = true;
        return err;
    }

    /**
     * Normalizes and validates an operation envelope before it can be
     * persisted. Deliberately strict: durable user data with a malformed
     * envelope is worse than a refused write, because the refusal is visible
     * and the malformed row is not.
     *
     * Generic fields only -- per-operation payload validation belongs to the
     * operation's own validator (server-side authoritative) and arrives with
     * Milestone 2B.
     * @param {unknown} input
     * @param {PrksEnvelopeContext} context
     * @returns {PrksStoredOperation}
     */
    function normalizeOperationEnvelope(input, context) {
        const ctx = context;
        if (!isPlainObject(input)) {
            throw localStoreError('invalid_envelope', 'Operation envelope must be an object.');
        }
        const operation = input.operation;
        if (!isNonBlankString(operation) || OPERATION_TYPES.indexOf(operation) === -1) {
            throw localStoreError(
                'unknown_operation',
                'Unknown operation type: ' + String(operation)
            );
        }
        if (!isNonBlankString(input.entity_type)) {
            throw localStoreError('invalid_envelope', 'entity_type is required.');
        }
        if (!isNonBlankString(input.entity_id)) {
            throw localStoreError('invalid_envelope', 'entity_id is required.');
        }
        const payload = Object.prototype.hasOwnProperty.call(input, 'payload') ? input.payload : {};
        if (!isPlainObject(payload)) {
            throw localStoreError('invalid_envelope', 'payload must be an object.');
        }
        let withinLimit;
        try {
            withinLimit = payloadWithinLimit(operation, payload);
        } catch (_e) {
            throw localStoreError('invalid_envelope', 'payload must be JSON-serializable.');
        }
        if (!withinLimit) {
            throw localStoreError('payload_too_large', 'Operation payload exceeds the local limit.');
        }
        const refusal = serverRuleRefusal(operation, payload);
        if (refusal) throw localStoreError('invalid_envelope', refusal);
        const dependsOn = Object.prototype.hasOwnProperty.call(input, 'depends_on')
            ? input.depends_on
            : [];
        // Dependencies name other operations, so they must look like op ids.
        // An arbitrary string here would silently never resolve, blocking its
        // dependent forever.
        if (!Array.isArray(dependsOn) || !dependsOn.every(isOperationId)) {
            throw localStoreError('invalid_envelope', 'depends_on must be an array of op ids.');
        }
        if (new Set(dependsOn).size !== dependsOn.length) {
            throw localStoreError('invalid_envelope', 'depends_on repeats an operation.');
        }
        const opId = Object.prototype.hasOwnProperty.call(input, 'op_id') ? input.op_id : ctx.opId;
        if (!isOperationId(opId)) {
            throw localStoreError('invalid_envelope', 'op_id must be a UUID.');
        }
        // An operation cannot wait for itself. Only reachable when a caller
        // supplies its own op_id, and it would be permanently unsendable.
        if (dependsOn.indexOf(opId) !== -1) {
            throw localStoreError('invalid_envelope', 'depends_on names the operation itself.');
        }
        // Durable state must never carry an anonymous operation: the store
        // supplies this, so its absence is an internal error, not user input.
        if (!isNonBlankString(ctx.deviceId)) {
            throw localStoreError('invalid_envelope', 'device_id is required.');
        }
        // Nor one that cannot be fenced: the store supplies the page's epoch.
        const libraryEpoch = epochOf(ctx.libraryEpoch);
        if (!libraryEpoch) {
            throw localStoreError('invalid_envelope', 'library_epoch is required.');
        }
        const baseRevision = Object.prototype.hasOwnProperty.call(input, 'base_revision')
            ? input.base_revision
            : null;
        // Revisions are monotonic counters starting at 0; a negative one is a
        // client bug, and sending it would make the server's staleness check
        // meaningless.
        if (baseRevision !== null && (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0)) {
            throw localStoreError(
                'invalid_envelope',
                'base_revision must be a non-negative integer or null.'
            );
        }
        const occurredAt = Object.prototype.hasOwnProperty.call(input, 'occurred_at')
            ? input.occurred_at
            : ctx.createdAt;
        // This becomes the ordering key for Recent once open events
        // synchronize, so it must be a real instant -- not merely non-blank.
        if (occurredAt != null && !isParsableTimestamp(occurredAt)) {
            throw localStoreError('invalid_envelope', 'occurred_at must be an ISO timestamp.');
        }
        return {
            // --- immutable semantic envelope ---
            op_id: opId,
            device_id: ctx.deviceId,
            operation: operation,
            entity_type: input.entity_type.trim(),
            entity_id: input.entity_id.trim(),
            payload: JSON.parse(JSON.stringify(payload)),
            base_revision: baseRevision,
            occurred_at: occurredAt || ctx.createdAt,
            created_at: ctx.createdAt,
            sequence: ctx.sequence,
            depends_on: dependsOn.slice(),
            library_epoch: libraryEpoch,
            // --- mutable synchronization state ---
            status: STATUS_PENDING,
            attempt_count: 0,
            last_attempt_at: null,
            last_error: null,
            acknowledged_at: null,
            server_revision: null,
        };
    }

    /** @param {PrksLocalStoreOptions} [deps] */
    function createPrksLocalStore(deps) {
        /** @type {PrksLocalStoreOptions} */
        const options = deps && typeof deps === 'object' ? deps : {};
        const idbFactory = Object.prototype.hasOwnProperty.call(options, 'indexedDB')
            ? options.indexedDB
            : defaultIndexedDB();
        const now = options.now || defaultNow;
        const uuid = options.uuid || defaultUuid;
        // A name the caller gives (tests), or the signed-in scope's database
        // (`prks-local-v2:<scope key>`, browser-scope.js). There is no
        // unscoped default: without a scope the store opens nothing.
        const scope = options.dbName ? null : (options.scope || root.prksBrowserScope || null);
        const dbVersion = options.dbVersion || DB_VERSION;
        // The Library epoch this page acts under: its scope's page epoch. A
        // caller naming its own database (tests) acts under epoch 1 unless it
        // names a function.
        const pageEpoch = typeof options.libraryEpoch === 'function'
            ? options.libraryEpoch
            : options.dbName
                ? function () { return '1'; }
                : function () { return scope && typeof scope.pageEpoch === 'function' ? scope.pageEpoch() : null; };
        const readOnly = function () { return !!scope && typeof scope.readOnly === 'function' && scope.readOnly(); };

        /** @type {Promise<IDBDatabase> | null} */
        let dbPromise = null;
        /** @type {IDBDatabase | null} */
        let openDbHandle = null;
        // Bumped when the scope retires: an open still in flight then closes
        // its connection on arrival instead of handing it to its caller.
        let openGeneration = 0;
        // The generation whose open waits for another tab's connection.
        /** @type {number | null} */
        let blockedOpen = null;

        /** @returns {void} */
        function closeHandle() {
            openGeneration += 1;
            if (openDbHandle) {
                try {
                    openDbHandle.close();
                } catch (_e) {
                    /* ignore */
                }
                openDbHandle = null;
            }
            dbPromise = null;
        }

        // Another account signed in: this page's database closes for good.
        if (scope && typeof scope.subscribe === 'function') {
            scope.subscribe(function (event) { if (event && event.type === 'retired') closeHandle(); });
        }

        /** @returns {Promise<string | null>} */
        function resolveDbName() {
            if (options.dbName) return Promise.resolve(options.dbName);
            if (!scope || typeof scope.dbName !== 'function') return Promise.resolve(null);
            return scope.dbName('local');
        }

        /**
         * @param {IDBDatabase} db
         * @returns {void}
         */
        function ensureStores(db) {
            if (!db.objectStoreNames.contains(STORE_OPERATIONS)) {
                db.createObjectStore(STORE_OPERATIONS, { keyPath: 'op_id' });
            }
            if (!db.objectStoreNames.contains(STORE_METADATA)) {
                db.createObjectStore(STORE_METADATA, { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(STORE_RESTORED)) {
                db.createObjectStore(STORE_RESTORED, { keyPath: 'op_id' });
            }
        }

        /* The database this page's operations live in. Ordering evidence
         * names it, so evidence from another scope never compares. */
        /** @type {string | null} */
        let orderScope = null;

        function blockedError() {
            return localStoreError('blocked', 'Local storage is blocked by another tab.');
        }

        /**
         * Opens the durable database. Unlike the offline cache this REJECTS
         * when storage is unusable: a caller about to record a user's change
         * must find out, not receive a silent "unavailable" and carry on.
         * @returns {Promise<IDBDatabase>}
         */
        function openDb() {
            if (dbPromise) return dbPromise;
            const generation = openGeneration;
            if (blockedOpen === generation) return Promise.reject(blockedError());
            dbPromise = resolveDbName().then(/** @returns {Promise<IDBDatabase>} */ function (dbName) { return new Promise(function (resolve, reject) {
                if (!dbName) {
                    reject(absentStoreError('Sign in to keep changes on this device.'));
                    return;
                }
                if (generation !== openGeneration) {
                    reject(localStoreError('unavailable', 'Sign in to keep changes on this device.'));
                    return;
                }
                if (!idbFactory) {
                    reject(absentStoreError('IndexedDB is unavailable.'));
                    return;
                }
                /** @type {IDBOpenDBRequest} */
                let req;
                try {
                    req = idbFactory.open(dbName, dbVersion);
                } catch (e) {
                    reject(localStoreError('unavailable', 'Could not open local storage.'));
                    return;
                }
                if (!req) {
                    reject(localStoreError('unavailable', 'Could not open local storage.'));
                    return;
                }
                req.onupgradeneeded = function () {
                    ensureStores(req.result);
                };
                req.onsuccess = function () {
                    const wasBlocked = blockedOpen === generation;
                    if (wasBlocked) blockedOpen = null;
                    const db = req.result;
                    if (!db) {
                        reject(localStoreError('unavailable', 'Could not open local storage.'));
                        return;
                    }
                    if (generation !== openGeneration) {
                        // The scope retired while this open was in flight.
                        try {
                            db.close();
                        } catch (_e) {
                            /* ignore */
                        }
                        reject(localStoreError('unavailable', 'Sign in to keep changes on this device.'));
                        return;
                    }
                    openDbHandle = db;
                    orderScope = db.name;
                    db.onversionchange = function () {
                        try {
                            db.close();
                        } catch (_e) {
                            /* ignore */
                        }
                        if (openDbHandle === db) openDbHandle = null;
                        dbPromise = null;
                    };
                    if (wasBlocked) dbPromise = Promise.resolve(db);
                    resolve(db);
                };
                req.onerror = function () {
                    if (blockedOpen === generation) blockedOpen = null;
                    reject(localStoreError('unavailable', 'Could not open local storage.'));
                };
                req.onblocked = function () {
                    // The request stays live and answers once the other tab
                    // closes, so this call fails and no second one is made.
                    blockedOpen = generation;
                    reject(blockedError());
                };
            }); });
            // A failed open must not be cached forever: a later attempt (after
            // quota is freed) should retry.
            const opened = dbPromise;
            opened.catch(function () {
                if (dbPromise === opened) dbPromise = null;
            });
            return opened;
        }

        /**
         * Runs `fn(store...)` in one transaction and resolves ONLY from
         * `oncomplete`, with whatever `fn` recorded via `setResult`. Rejects on
         * request error, transaction error, and transaction abort -- so a
         * request that succeeded inside a transaction that later aborted is
         * reported as the failure it is. `fn` MUST record a result on every
         * path that does not throw.
         * @template T
         * @param {keyof PrksLocalStores | Array<keyof PrksLocalStores>} storeNames
         * @param {IDBTransactionMode} mode
         * @param {(request: PrksStoreRequest, setResult: (value: T) => void) => unknown} fn
         * @returns {Promise<T>}
         */
        function runTransaction(storeNames, mode, fn) {
            return openDb().then(function (db) {
                return new Promise(function (resolve, reject) {
                    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
                    /** @type {IDBTransaction} */
                    let tx;
                    try {
                        tx = db.transaction(names, mode, { durability: 'strict' });
                    } catch (e) {
                        reject(localStoreError('transaction_failed', 'Could not start a local transaction.'));
                        return;
                    }
                    let settled = false;
                    /** @type {{value: T} | null} */
                    let recorded = null;
                    /** @type {unknown} */
                    let captured = null;
                    /**
                     * @param {string} code
                     * @param {string} message
                     */
                    function fail(code, message) {
                        if (settled) return;
                        settled = true;
                        // A domain error (bad envelope, duplicate op_id) is the
                        // real reason this transaction aborted, so report it
                        // rather than the generic rollback it triggered.
                        reject(captured || localStoreError(code, message));
                    }
                    tx.oncomplete = function () {
                        if (settled) return;
                        settled = true;
                        if (captured) {
                            reject(captured);
                            return;
                        }
                        if (!recorded) {
                            reject(localStoreError('no_result', 'The local transaction committed without a result.'));
                            return;
                        }
                        resolve(recorded.value);
                    };
                    tx.onerror = function () {
                        fail('write_failed', 'The local transaction failed.');
                    };
                    tx.onabort = function () {
                        fail('write_failed', 'The local transaction was rolled back.');
                    };

                    /** @type {PrksStoreRequest} */
                    const request = function (storeName, run) {
                        return new Promise(function (res, rej) {
                            let r;
                            try {
                                r = run(tx.objectStore(storeName));
                            } catch (e) {
                                rej(e);
                                return;
                            }
                            if (!r) {
                                rej(new Error('No request produced.'));
                                return;
                            }
                            r.onsuccess = function () {
                                res(r.result);
                            };
                            r.onerror = function () {
                                try {
                                    tx.abort();
                                } catch (_e) {
                                    /* ignore */
                                }
                                rej(new Error('The local request failed.'));
                            };
                        });
                    };

                    let outcome;
                    try {
                        outcome = fn(request, function setResult(v) {
                            recorded = { value: v };
                        });
                    } catch (e) {
                        captured = e;
                        try {
                            tx.abort();
                        } catch (_e) {
                            /* ignore */
                        }
                        return;
                    }
                    Promise.resolve(outcome).catch(function (e) {
                        captured = isPlainObject(e) && e.prksLocalStoreCode
                            ? e
                            : localStoreError('write_failed',
                                (isPlainObject(e) && typeof e.message === 'string' && e.message) || 'Local write failed.');
                        try {
                            tx.abort();
                        } catch (_e) {
                            /* ignore */
                        }
                    });
                });
            });
        }

        /**
         * Moves every operation of an epoch older than `epoch` to `restored`
         * and records `epoch` as the store's, inside the caller's transaction.
         * An acknowledged row is residue the server already answered and is
         * dropped; Work lifecycle markers belong to the rows that left.
         * Resolves the number of operations kept for review.
         * @param {PrksStoreRequest} request
         * @param {string} epoch
         * @returns {Promise<number>}
         */
        async function advanceEpochIn(request, epoch) {
            const at = nowIso();
            const rows = await request(STORE_OPERATIONS, s => s.getAll());
            let kept = 0;
            for (const row of (Array.isArray(rows) ? rows : [])) {
                if (!row) continue;
                const own = epochOf(row.library_epoch);
                if (own && compareEpochs(own, epoch) >= 0) continue;
                if (row.status !== STATUS_ACKNOWLEDGED) {
                    await request(STORE_RESTORED, s => s.put(Object.assign({}, row, {
                        restored_at: at, superseded_by_epoch: epoch,
                    })));
                    kept += 1;
                }
                await request(STORE_OPERATIONS, s => s.delete(row.op_id));
            }
            const held = await request(STORE_RESTORED, s => s.getAll());
            for (const row of (Array.isArray(held) ? held : [])) {
                if (!row || row.held_for !== HELD_FOR_ROLE) continue;
                if (isHeldOpen(row)) {
                    await request(STORE_RESTORED, s => s.delete(row.op_id));
                    continue;
                }
                const { held_for: _reason, held_at: _at, ...change } = row;
                await request(STORE_RESTORED, s => s.put(Object.assign(change, {
                    restored_at: at, superseded_by_epoch: epoch,
                })));
                kept += 1;
            }
            await dropOrphanLifecycleIn(request);
            await request(STORE_METADATA, s => s.put({ key: META_LIBRARY_EPOCH, value: epoch }));
            return kept;
        }

        /** Removes each Work lifecycle marker whose operation left the queue.
         * @param {PrksStoreRequest} request
         * @returns {Promise<void>}
         */
        async function dropOrphanLifecycleIn(request) {
            const meta = await request(STORE_METADATA, s => s.getAll());
            for (const entry of (Array.isArray(meta) ? meta : [])) {
                if (entry && typeof entry.key === 'string' && entry.key.indexOf(META_WORK_LIFECYCLE_PREFIX) === 0) {
                    const owner = isPlainObject(entry.value) ? entry.value.op_id : null;
                    if (typeof owner !== 'string' || !owner || !(await request(STORE_OPERATIONS, s => s.get(owner)))) {
                        await request(STORE_METADATA, s => s.delete(entry.key));
                    }
                }
            }
        }

        /**
         * The account is a Reader now: every change that waits leaves the
         * queue. A row a send holds stays until its answer or its lease ends.
         * An open is not a change of the user's, so it is dropped, unless a
         * change waits for it.
         * Resolves the number of changes held.
         * @returns {Promise<number>}
         */
        function holdForRole() {
            return runTransaction([STORE_OPERATIONS, STORE_METADATA, STORE_RESTORED], 'readwrite', async (request, setResult) => {
                const at = nowIso();
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const leaving = (Array.isArray(rows) ? rows : []).filter(row => row &&
                    row.status !== STATUS_ACKNOWLEDGED && row.status !== STATUS_SYNCING);
                const needed = prerequisitesOf(leaving);
                let held = 0;
                for (const row of leaving) {
                    const change = row.operation !== 'MARK_WORK_OPENED';
                    if (change || needed.has(row.op_id)) {
                        await request(STORE_RESTORED, s => s.put(Object.assign({}, row, {
                            held_for: HELD_FOR_ROLE, held_at: at,
                        })));
                    }
                    if (change) held += 1;
                    await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                }
                await dropOrphanLifecycleIn(request);
                setResult(held);
            }).then(held => { if (held) heldChanged(); return held; });
        }

        /** Stored rows in the order the user made them.
         * @param {unknown} rows
         * @returns {any[]}
         */
        function inSequence(rows) {
            const sequence = (/** @type {any} */ row) => (Number.isInteger(row.sequence) ? row.sequence : 0);
            return (Array.isArray(rows) ? rows : []).filter(Boolean).sort((a, b) =>
                sequence(a) - sequence(b) || String(a.op_id).localeCompare(String(b.op_id)));
        }

        /** An open held only because a held change waits for it.
         * @param {any} row
         */
        function isHeldOpen(row) {
            return !!row && row.held_for === HELD_FOR_ROLE && row.operation === 'MARK_WORK_OPENED';
        }

        /** The op ids that these changes wait for.
         * @param {any[]} rows
         * @returns {Set<string>}
         */
        function prerequisitesOf(rows) {
            return new Set(rows.flatMap(row => (row.operation !== 'MARK_WORK_OPENED' &&
                Array.isArray(row.depends_on) ? row.depends_on : [])));
        }

        /**
         * The user asked to send the changes held for the role. They return
         * to the queue as they were and in their own order: a change that
         * was sent before must be sent again unaltered.
         * Resolves the number of changes that returned.
         * @returns {Promise<number>}
         */
        function resumeHeld() {
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_RESTORED, s => s.getAll());
                let sent = 0;
                // The last lifecycle change of a Work owns its marker.
                for (const row of inSequence(rows)) {
                    if (row.held_for !== HELD_FOR_ROLE) continue;
                    const { held_for: _reason, held_at: _at, ...change } = row;
                    await request(STORE_OPERATIONS, s => s.put(Object.assign(change, { last_error: null })));
                    await request(STORE_RESTORED, s => s.delete(row.op_id));
                    if (change.operation === 'CREATE_WORK' && change.status !== STATUS_CONFLICT) {
                        await putWorkLifecycleIn(request, change.entity_id, WORK_LIFECYCLE_CREATE, change.op_id);
                    } else if (change.operation === 'DELETE_WORK' && change.status !== STATUS_CONFLICT) {
                        await putWorkLifecycleIn(request, change.entity_id, WORK_LIFECYCLE_DELETE, change.op_id);
                    }
                    if (change.operation !== 'MARK_WORK_OPENED') sent += 1;
                }
                setResult(sent);
            }).then(sent => { if (sent) heldChanged(); return sent; });
        }

        /** Keeps one open per Work on this device, for a Reader. A page loaded
         * before a restore keeps none: its Work can be gone, and the opens of
         * the restored Library stay.
         * @param {string} workId
         * @param {string} occurredAt
         * @param {Readonly<Record<string, unknown>> | null} [localContext]
         * @returns {Promise<boolean>}
         */
        function keepOpenedHere(workId, occurredAt, localContext) {
            if (localContext != null && jsonByteLength(localContext) > 4096) {
                return Promise.reject(localStoreError('invalid_context', 'Local context too large.'));
            }
            return runTransaction(STORE_METADATA, 'readwrite', async (request, setResult) => {
                const epoch = epochOf(pageEpoch());
                const before = await request(STORE_METADATA, s => s.getAll());
                const known = (Array.isArray(before) ? before : []).filter(isOpenedHere)
                    .map(entry => epochOf(isPlainObject(entry.value) ? entry.value.library_epoch : null))
                    .concat(await storeEpochIn(request));
                if (known.some(one => one && (!epoch || compareEpochs(epoch, one) < 0))) {
                    setResult(false);
                    return;
                }
                await request(STORE_METADATA, s => s.put({
                    key: META_OPENED_HERE_PREFIX + workId,
                    value: {
                        work_id: workId, occurred_at: occurredAt, local_context: localContext || null,
                        library_epoch: epoch,
                    },
                }));
                const meta = await request(STORE_METADATA, s => s.getAll());
                const kept = new Set(openedHereOf(meta).slice(0, OPENED_HERE_LIMIT)
                    .map(open => META_OPENED_HERE_PREFIX + open.entity_id));
                for (const entry of (Array.isArray(meta) ? meta : [])) {
                    if (isOpenedHere(entry) && !kept.has(entry.key)) {
                        await request(STORE_METADATA, s => s.delete(entry.key));
                    }
                }
                setResult(true);
            });
        }

        /** @param {any} entry */
        function isOpenedHere(entry) {
            return !!entry && typeof entry.key === 'string' && entry.key.indexOf(META_OPENED_HERE_PREFIX) === 0;
        }

        /** The opens kept here as open events, latest first. One made before
         * the Library was restored can name a Work that is gone.
         * @param {unknown} meta
         */
        function openedHereOf(meta) {
            const epoch = epochOf(pageEpoch());
            return (Array.isArray(meta) ? meta : [])
                .filter(entry => isOpenedHere(entry) && isPlainObject(entry.value) &&
                    epochOf(entry.value.library_epoch) === epoch)
                .map(entry => ({
                    operation: 'MARK_WORK_OPENED', entity_type: 'work', entity_id: String(entry.value.work_id),
                    occurred_at: String(entry.value.occurred_at), local_context: entry.value.local_context,
                }))
                .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at));
        }

        /** The Works a Reader opened on this device, as open events for the Recent list. */
        function listOpenedHere() {
            return runTransaction(STORE_METADATA, 'readonly', async (request, setResult) => {
                setResult(openedHereOf(await request(STORE_METADATA, s => s.getAll())));
            });
        }

        /** The card of a kept open as the server has it now; the open keeps its time.
         * @param {string} workId
         * @param {Readonly<Record<string, unknown>> | null} localContext
         * @returns {Promise<boolean>}
         */
        function refreshOpenedHere(workId, localContext) {
            if (localContext != null && jsonByteLength(localContext) > 4096) {
                return Promise.reject(localStoreError('invalid_context', 'Local context too large.'));
            }
            return runTransaction(STORE_METADATA, 'readwrite', async (request, setResult) => {
                const entry = await request(STORE_METADATA, s => s.get(META_OPENED_HERE_PREFIX + workId));
                if (entry && isPlainObject(entry.value)) {
                    const value = Object.assign({}, entry.value, { local_context: localContext });
                    await request(STORE_METADATA, s => s.put({ key: entry.key, value }));
                }
                setResult(!!entry);
            });
        }

        /** The server has no such Work any more: the Recent list must not name it.
         * @param {string} workId
         * @returns {Promise<boolean>}
         */
        function forgetOpenedHere(workId) {
            return runTransaction(STORE_METADATA, 'readwrite', async (request, setResult) => {
                await request(STORE_METADATA, s => s.delete(META_OPENED_HERE_PREFIX + workId));
                setResult(true);
            });
        }

        /**
         * @param {PrksStoreRequest} request
         * @returns {Promise<string | null>}
         */
        async function storeEpochIn(request) {
            const row = await request(STORE_METADATA, s => s.get(META_LIBRARY_EPOCH));
            return row ? epochOf(row.value) : null;
        }

        const conflictListeners = new Set();
        const heldListeners = new Set();
        /** The changes kept outside the queue are others now: each page that lists them reads them again.
         * @param {() => void} fn
         * @returns {() => boolean}
         */
        function onHeldChanged(fn) {
            heldListeners.add(fn);
            return () => heldListeners.delete(fn);
        }
        function heldChanged() {
            heldListeners.forEach(listener => { try { listener(); } catch (_) { /* the next read shows it */ } });
        }
        /** Another tab learns of a refusal made here only through this signal.
         * @param {() => void} fn
         * @returns {() => boolean}
         */
        function onConflictsChanged(fn) {
            conflictListeners.add(fn);
            return () => conflictListeners.delete(fn);
        }

        /** The name the user saw, so a refusal can say which item it was.
         * @param {unknown} label
         * @returns {{label: string} | null}
         */
        function deleteContext(label) {
            if (!isNonBlankString(label)) return null;
            return { label: Array.from(label.trim()).slice(0, 300).join('') };
        }

        /** @type {PrksUndoWrite | null} */
        let undoing = null;
        /**
         * Every change `write` starts before it first waits is an undo. A refusal
         * of one is dropped: an undo never asks the user to settle a conflict.
         * `holds` reads the queue in the transaction that writes. When it answers
         * false, nothing is written: another tab changed the queue since.
         * @template T
         * @param {() => T} write
         * @param {PrksUndoWrite} how
         * @returns {T}
         */
        function asUndo(write, how) {
            undoing = how;
            try { return write(); } finally { undoing = null; }
        }

        /**
         * A transaction that records the user's intent. It runs under the
         * page's epoch: a newer one first moves the older operations out of
         * the queue; an older one (a page loaded before a restore) is
         * refused. `request.libraryEpoch` names it for the rows written.
         * @template T
         * @param {(request: PrksIntentRequest, setResult: (value: T) => void) => unknown} fn
         * @returns {Promise<T>}
         */
        function runIntent(fn) {
            let conflictsChanged = false;
            const how = undoing;
            /** @type {PrksUndoContext | null} */
            const undo = how && !how.ordinary ? { undo: true, order: how.order } : null;
            return runTransaction([STORE_OPERATIONS, STORE_METADATA, STORE_RESTORED], 'readwrite', async (request, setResult) => {
                const epoch = epochOf(pageEpoch());
                if (!epoch) throw localStoreError('unavailable', 'Sign in to keep changes on this device.');
                if (readOnly()) throw localStoreError('read_only', 'You can only read this library.');
                const stored = await storeEpochIn(request);
                if (stored && compareEpochs(epoch, stored) < 0) {
                    throw localStoreError('library_restored',
                        'This library was restored on the server. Reload the page to keep working.');
                }
                if (!stored || compareEpochs(epoch, stored) > 0) await advanceEpochIn(request, epoch);
                if (how && !how.holds(await request(STORE_OPERATIONS, s => s.getAll()))) {
                    throw localStoreError('superseded', 'This change is not the one in the queue any more.');
                }
                const intent = Object.assign(request, {
                    libraryEpoch: epoch,
                    undo,
                    conflictsChanged: () => { conflictsChanged = true; },
                });
                return fn(intent, setResult);
            }).then(result => {
                if (conflictsChanged) conflictListeners.forEach(listener => { try { listener(); } catch (_) { /* the next read shows it */ } });
                return result;
            });
        }

        /**
         * The server named `epoch` for this Library. When it is newer than the
         * store's, every older operation leaves the queue for review.
         * Resolves the number of operations moved (0 when nothing changed).
         * @param {unknown} value
         * @returns {Promise<number>}
         */
        function advanceEpoch(value) {
            const epoch = epochOf(value);
            if (!epoch) return Promise.reject(localStoreError('invalid_epoch', 'Not a Library epoch.'));
            return runTransaction([STORE_OPERATIONS, STORE_METADATA, STORE_RESTORED], 'readwrite', async (request, setResult) => {
                const stored = await storeEpochIn(request);
                if (stored && compareEpochs(epoch, stored) <= 0) { setResult(0); return; }
                setResult(await advanceEpochIn(request, epoch));
            });
        }

        /** The changes kept for review, oldest first. A held open is not one.
         * @returns {Promise<PrksRestoredOperation[]>}
         */
        function listRestored() {
            return runTransaction(STORE_RESTORED, 'readonly', async (request, setResult) => {
                const rows = await request(STORE_RESTORED, s => s.getAll());
                setResult(inSequence(rows).filter(row => !isHeldOpen(row)));
            });
        }

        /** The user discarded one reviewed operation.
         * @param {unknown} opId
         * @returns {Promise<boolean>}
         */
        function discardRestored(opId) {
            return runTransaction([STORE_OPERATIONS, STORE_RESTORED], 'readwrite', async (request, setResult) => {
                const row = await request(STORE_RESTORED, s => s.get(String(opId)));
                if (!row) throw localStoreError('not_restored', 'That change is no longer kept.');
                await request(STORE_RESTORED, s => s.delete(row.op_id));
                if (row.held_for === HELD_FOR_ROLE) {
                    await failDependentsIn(request, row.op_id);
                    const left = await request(STORE_RESTORED, s => s.getAll());
                    const needed = prerequisitesOf(left);
                    for (const open of left.filter(isHeldOpen)) {
                        if (!needed.has(open.op_id)) await request(STORE_RESTORED, s => s.delete(open.op_id));
                    }
                }
                setResult(true);
            }).then(done => { heldChanged(); return done; });
        }

        /** The store's Library epoch, or null before the first write.
         * @returns {Promise<string | null>}
         */
        function libraryEpoch() {
            return runTransaction(STORE_METADATA, 'readonly', async (request, setResult) => {
                setResult(await storeEpochIn(request));
            });
        }

        /**
         * Stable per-device identity, created once and persisted durably.
         *
         * This is a SYNCHRONIZATION and DIAGNOSTICS identity only -- never
         * trust, login, or authorization. It is random, not derived from any
         * browser/hardware/network characteristic, so it identifies an install
         * rather than fingerprinting a user. It survives reload, browser
         * restart and "Clear offline cache"; only an explicit reset of durable
         * local state removes it.
         * @returns {Promise<string>}
         */
        function getOrCreateDeviceId() {
            return runTransaction(STORE_METADATA, 'readwrite', async (request, setResult) => {
                const value = await resolveDeviceIdIn(request);
                await dispatchedIn(request);
                setResult(value);
            });
        }

        /** The dispatch mark, started at the sequence when it is missing: an
         * operation queued before the mark existed may already have been sent.
         * @param {PrksStoreRequest} request
         * @returns {Promise<number>}
         */
        async function dispatchedIn(request) {
            const row = await request(STORE_METADATA, s => s.get(META_DISPATCHED));
            if (row && typeof row.value === 'number' && Number.isSafeInteger(row.value)) return row.value;
            const sequence = await request(STORE_METADATA, s => s.get(META_SEQUENCE));
            const value = sequence && typeof sequence.value === 'number' && Number.isSafeInteger(sequence.value)
                ? sequence.value : 0;
            await request(STORE_METADATA, s => s.put({ key: META_DISPATCHED, value }));
            return value;
        }

        /**
         * Ordering evidence for a server read: the highest operation sequence
         * claimed for sending, read (never advanced) after the response was
         * validated, with what fences it. An operation whose sequence is
         * higher was claimed in a readwrite transaction that started after
         * this one, so the server applied it after the response. Before the
         * mark exists, the last queued sequence stands in. A reset replaces
         * the device id; a restore moves the epoch. Resolves null when there
         * is nothing to fence with.
         * @returns {Promise<PrksSyncOrder | null>}
         */
        function readWatermark() {
            return runTransaction(STORE_METADATA, 'readonly', async (request, setResult) => {
                const [sequence, dispatched, device, stored] = await Promise.all([
                    request(STORE_METADATA, s => s.get(META_SEQUENCE)),
                    request(STORE_METADATA, s => s.get(META_DISPATCHED)),
                    request(STORE_METADATA, s => s.get(META_DEVICE_ID)),
                    storeEpochIn(request),
                ]);
                const epoch = epochOf(pageEpoch());
                const mark = dispatched && Number.isSafeInteger(dispatched.value) ? dispatched : sequence;
                const value = mark && typeof mark.value === 'number' && Number.isSafeInteger(mark.value) ? mark.value : 0;
                if (!orderScope || !epoch || (stored && compareEpochs(epoch, stored) !== 0) ||
                    !device || !isNonBlankString(device.value)) {
                    setResult(null);
                    return;
                }
                setResult({ scope: orderScope, epoch: epoch, device: device.value, sequence: value });
            });
        }

        /** The same evidence for a stored operation; null when it carries none.
         * @param {PrksSyncOperation | null | undefined} op
         * @returns {PrksSyncOrder | null}
         */
        function operationOrder(op) {
            if (!op || !orderScope || !Number.isSafeInteger(op.sequence) || !isNonBlankString(op.device_id)) {
                return null;
            }
            const epoch = epochOf(op.library_epoch);
            return epoch ? { scope: orderScope, epoch: epoch, device: op.device_id, sequence: op.sequence } : null;
        }

        /** @returns {string} */
        function nowIso() {
            return new Date(now()).toISOString();
        }

        /**
         * Persists one semantic operation. Resolves with the stored envelope
         * only after the transaction COMMITTED; rejects otherwise. A caller may
         * show "Saved locally" only on the resolved path.
         *
         * `op_id` is allocated here if absent, and the monotonic `sequence`
         * counter is advanced in the SAME transaction as the operation row, so
         * a crash cannot hand two operations the same sequence.
         */
        /**
         * Reads the durable device id inside an existing transaction,
         * creating it if this is the first write on this device. Sharing the
         * caller's transaction is what makes `device_id` unconditional: it
         * cannot be missing, and it cannot be half-written relative to the
         * operation that carries it.
         * @param {PrksStoreRequest} request
         * @returns {Promise<string>}
         */
        function resolveDeviceIdIn(request) {
            return request(STORE_METADATA, function (store) {
                return store.get(META_DEVICE_ID);
            }).then(function (row) {
                if (row && isNonBlankString(row.value)) return row.value;
                const value = uuid();
                return request(STORE_METADATA, function (store) {
                    return store.put({ key: META_DEVICE_ID, value: value, created_at: nowIso() });
                }).then(function () {
                    return value;
                });
            });
        }

        /**
         * Persists one semantic operation. Resolves with the stored envelope
         * only after the transaction COMMITTED; rejects otherwise. A caller may
         * show "Saved locally" only on the resolved path.
         *
         * The store owns device identity and sequence allocation -- callers
         * pass neither. Both are resolved in the SAME transaction as the
         * operation row, so a stored operation can never carry a null
         * `device_id`, and a crash cannot hand two operations one sequence.
         * @param {unknown} envelope
         * @returns {Promise<PrksStoredOperation>}
         */
        function enqueueOperation(envelope) {
            /** @type {PrksStoredOperation} */
            let prepared;
            const opId =
                isPlainObject(envelope) && isNonBlankString(envelope.op_id)
                    ? envelope.op_id
                    : uuid();
            return runIntent(
                function (request, setResult) {
                    return resolveDeviceIdIn(request)
                        .then(function (deviceId) {
                            return request(STORE_METADATA, function (store) {
                                return store.get(META_SEQUENCE);
                            }).then(function (row) {
                                const next = (row && typeof row.value === 'number' && Number.isInteger(row.value) ? row.value : 0) + 1;
                                prepared = normalizeOperationEnvelope(envelope, {
                                    opId: opId,
                                    deviceId: deviceId,
                                    createdAt: nowIso(),
                                    sequence: next,
                                    libraryEpoch: request.libraryEpoch,
                                });
                                return assertDependenciesUsableIn(request, prepared).then(function () {
                                    return request(STORE_OPERATIONS, function (store) {
                                        return store.get(prepared.op_id);
                                    });
                                }).then(function (existing) {
                                    if (existing) {
                                        throw localStoreError(
                                            'duplicate_op_id',
                                            'An operation with this op_id already exists.'
                                        );
                                    }
                                    return request(STORE_METADATA, function (store) {
                                        return store.put({ key: META_SEQUENCE, value: next });
                                    });
                                });
                            });
                        })
                        .then(function () {
                            return request(STORE_OPERATIONS, function (store) {
                                return store.put(prepared);
                            });
                        })
                        .then(function () {
                            setResult(prepared);
                        });
                }
            );
        }

        /**
         * Every prerequisite must already exist AND still be able to succeed.
         *
         * An unknown id is not a dependency, it is a permanent block: nothing
         * will ever acknowledge it, so its dependent can never be sent and the
         * user's change is stranded with no way to see why. An id that names an
         * operation the server already refused is the same block wearing a
         * different face, which is why existence alone is not the test.
         *
         * The single boundary for both enqueue paths. Writing a doomed row and
         * settling it afterwards would be strictly worse than refusing it: the
         * caller is inside a save the user is watching, so it can say so.
         *
         * This is also what makes cycles impossible without a graph walk. A
         * prerequisite has to exist before anything can name it, so a later
         * operation can only ever depend on an earlier one -- there is no
         * ordering in which two operations could name each other.
         * @param {PrksStoreRequest} request
         * @param {PrksSyncOperation} prepared
         * @returns {Promise<void>}
         */
        async function assertDependenciesUsableIn(request, prepared) {
            const deps = prepared.depends_on || [];
            if (!deps.length) return;
            const existing = await request(STORE_OPERATIONS, s => s.getAll());
            const byId = new Map((Array.isArray(existing) ? existing : [])
                .filter(Boolean).map(r => [r.op_id, r]));
            for (let i = 0; i < deps.length; i += 1) {
                const prerequisite = byId.get(deps[i]);
                if (!prerequisite) {
                    throw localStoreError('invalid_envelope', 'depends_on names an unknown operation.');
                }
                /* Existence is necessary but NOT sufficient. A terminally
                 * refused prerequisite is still in the store -- it is retained
                 * precisely because something already depends on it -- and
                 * naming it would mint an operation that is born unsendable:
                 * readiness can never be satisfied, so it would sit as
                 * `pending` forever with nothing to explain it. Refusing at
                 * enqueue is the only point where the user is still there to
                 * be told. */
                if (dependencyTerminallyFailed(prerequisite)) {
                    throw localStoreError('dependency_failed',
                        'depends_on names an operation that already failed: ' +
                        prerequisite.op_id + ' (' +
                        String((prerequisite.server_result || {}).code || 'unknown') + ').');
                }
            }
        }

        /**
         * @param {PrksEpochRequest} request
         * @param {PrksOperationEnvelope} envelope
         * @param {Readonly<Record<string, unknown>> | null} [localContext]
         * @param {PrksStillOwns} [stillOwns]
         * @returns {Promise<PrksStoredOperation>}
         */
        async function insertEnvelopeIn(request, envelope, localContext, stillOwns) {
            const deviceId = await resolveDeviceIdIn(request);
            /* Each await below can outlive the editor. A write that already
             * happened in this transaction must not return into setResult. */
            abandonUnownedWrite(stillOwns, true);
            const row = await request(STORE_METADATA, s => s.get(META_SEQUENCE));
            abandonUnownedWrite(stillOwns, true);
            const sequence = (row && typeof row.value === 'number' && Number.isInteger(row.value) ? row.value : 0) + 1;
            const prepared = normalizeOperationEnvelope(envelope, {
                opId: uuid(), deviceId, sequence, createdAt: nowIso(), libraryEpoch: request.libraryEpoch,
            });
            await assertDependenciesUsableIn(request, prepared);
            abandonUnownedWrite(stillOwns, true);
            if (request.undo) localContext = Object.assign({}, localContext, request.undo);
            if (localContext != null) {
                if (jsonByteLength(localContext) > 4096) throw localStoreError('invalid_context', 'Local context too large.');
                prepared.local_context = JSON.parse(JSON.stringify(localContext));
            }
            await request(STORE_METADATA, s => s.put({ key: META_SEQUENCE, value: sequence }));
            abandonUnownedWrite(stillOwns, true);
            if (await request(STORE_OPERATIONS, s => s.get(prepared.op_id))) {
                abandonUnownedWrite(stillOwns, true);
                throw localStoreError('duplicate_op_id', 'Duplicate operation id.');
            }
            abandonUnownedWrite(stillOwns, true);
            await request(STORE_OPERATIONS, s => s.put(prepared));
            abandonUnownedWrite(stillOwns, true);
            return prepared;
        }

        /**
         * @param {string} workId
         * @returns {string}
         */
        function workLifecycleKey(workId) {
            return META_WORK_LIFECYCLE_PREFIX + String(workId);
        }

        /** Extract `'create'`/`'delete'` from owned `{kind,op_id}` or legacy string.
         * @param {unknown} value
         * @returns {string | null}
         */
        function workLifecycleKindFromValue(value) {
            if (typeof value === 'string') {
                return WORK_LIFECYCLE_KINDS.indexOf(value) === -1 ? null : value;
            }
            if (isPlainObject(value) && typeof value.kind === 'string') {
                return WORK_LIFECYCLE_KINDS.indexOf(value.kind) === -1 ? null : value.kind;
            }
            return null;
        }

        /**
         * @param {PrksStoreRequest} request
         * @param {string} workId
         * @param {string} kind
         * @param {string} opId
         * @returns {Promise<void>}
         */
        async function putWorkLifecycleIn(request, workId, kind, opId) {
            if (!isNonBlankString(workId) || WORK_LIFECYCLE_KINDS.indexOf(kind) === -1) return;
            if (!isNonBlankString(opId)) return;
            await request(STORE_METADATA, s => s.put({
                key: workLifecycleKey(workId),
                value: { kind: kind, op_id: String(opId) },
            }));
        }

        /**
         * @param {PrksStoreRequest} request
         * @param {string} workId
         * @returns {Promise<void>}
         */
        async function clearWorkLifecycleIn(request, workId) {
            if (!isNonBlankString(workId)) return;
            await request(STORE_METADATA, s => s.delete(workLifecycleKey(workId)));
        }

        /**
         * Clear the lifecycle marker only when this operation owns it.
         * CREATE retirement must not erase a DELETE tombstone written later;
         * a conflicted DELETE must not erase a newer CREATE (or vice versa).
         * Legacy string values clear on kind match only.
         * @param {PrksStoreRequest} request
         * @param {string} workId
         * @param {string} kind
         * @param {string} opId
         * @returns {Promise<void>}
         */
        async function clearWorkLifecycleIfOwnedIn(request, workId, kind, opId) {
            if (!isNonBlankString(workId) || WORK_LIFECYCLE_KINDS.indexOf(kind) === -1) return;
            const key = workLifecycleKey(workId);
            const row = await request(STORE_METADATA, s => s.get(key));
            if (!row) return;
            const value = row.value;
            if (isPlainObject(value)) {
                if (value.kind === kind && String(value.op_id) === String(opId)) {
                    await request(STORE_METADATA, s => s.delete(key));
                }
                return;
            }
            if (value === kind) {
                await request(STORE_METADATA, s => s.delete(key));
            }
        }

        /**
         * Targeted CREATE/DELETE tombstone for one Work id.
         *
         * Returns `'create'`, `'delete'`, or `null`. A single metadata key
         * read — never a scan of the durable operations queue — so a cached
         * Work open can classify lifecycle without awaiting listOperations.
         * @param {unknown} workId
         * @returns {Promise<string | null>}
         */
        function getWorkLifecycle(workId) {
            if (!isNonBlankString(workId)) {
                return Promise.resolve(null);
            }
            return runTransaction(STORE_METADATA, 'readonly', function (request, setResult) {
                return request(STORE_METADATA, function (store) {
                    return store.get(workLifecycleKey(workId));
                }).then(function (row) {
                    setResult(workLifecycleKindFromValue(row ? row.value : null));
                });
            });
        }

        /* A repair names one merged pair, `<kind>_id` and `target_<kind>_id`.
         * Work and Person ids never collide, so the source id alone keys it.
         * An `attempt` is a merge request `attempt_id` sent at `at` whose
         * outcome is not known yet; each attempt has its own key. */
        const MERGE_REPAIR_KINDS = ['work', 'person'];
        /**
         * @param {unknown} value
         * @returns {PrksMergeRepair | null}
         */
        function mergeRepairOf(value) {
            if (!isPlainObject(value)) return null;
            for (const kind of MERGE_REPAIR_KINDS) {
                const source = value[kind + '_id'];
                const target = value['target_' + kind + '_id'];
                if (isNonBlankString(source) && isNonBlankString(target)) {
                    /** @type {PrksMergeRepair} */
                    const pair = kind === 'work'
                        ? { work_id: String(source), target_work_id: String(target) }
                        : { person_id: String(source), target_person_id: String(target) };
                    if (value.attempt !== true) return pair;
                    if (!isNonBlankString(value.attempt_id)) return null;
                    return Object.assign(pair, { attempt: true, attempt_id: String(value.attempt_id),
                        at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0 });
                }
            }
            return null;
        }
        const mergeRepairKey = (/** @type {PrksMergeRepair} */ value) => META_MERGE_REPAIR_PREFIX + (value.work_id || value.person_id) +
            (value.attempt ? ':' + value.attempt_id : '');
        const mergeRepairTarget = (/** @type {PrksMergeRepair} */ value) => value.target_work_id || value.target_person_id;

        /** Records that the offline cache still holds what a merge changed.
         * @param {unknown} repair
         * @returns {Promise<void>}
         */
        function recordMergeRepair(repair) {
            const value = mergeRepairOf(repair);
            if (!value) return Promise.reject(localStoreError('invalid_merge', 'Not a merge.'));
            return runTransaction(STORE_METADATA, 'readwrite', async (request, setResult) => {
                await request(STORE_METADATA, s => s.put({ key: mergeRepairKey(value), value }));
                setResult(undefined);
            });
        }

        /** The merges whose offline-cache repair has not succeeded yet.
         * @returns {Promise<PrksMergeRepair[]>}
         */
        function listMergeRepairs() {
            return runTransaction(STORE_METADATA, 'readonly', async (request, setResult) => {
                const rows = await request(STORE_METADATA, s => s.getAll());
                setResult((Array.isArray(rows) ? rows : []).filter(row => row && typeof row.key === 'string' &&
                    row.key.indexOf(META_MERGE_REPAIR_PREFIX) === 0).map(row => mergeRepairOf(row.value)).filter(repair => repair !== null));
            });
        }

        /** The offline cache was repaired for this merge, or this attempt was resolved.
         * @param {unknown} repair
         * @returns {Promise<void>}
         */
        function clearMergeRepair(repair) {
            const value = mergeRepairOf(repair);
            if (!value) return Promise.resolve();
            return runTransaction(STORE_METADATA, 'readwrite', async (request, setResult) => {
                const key = mergeRepairKey(value);
                const row = await request(STORE_METADATA, s => s.get(key));
                const held = row && mergeRepairOf(row.value);
                if (held && mergeRepairKey(held) === key && mergeRepairTarget(held) === mergeRepairTarget(value)) {
                    await request(STORE_METADATA, s => s.delete(key));
                }
                setResult(undefined);
            });
        }

        /* One desired state per relationship, checked and changed atomically.
         * Only NEVER SENT pending rows may be canceled. A pending retry may
         * already be ledgered by the server after a lost response; keep its id.
         * No immutable envelope is ever rewritten. */
        /** The `CREATE_TAG` a Tag-scoped operation must wait for, if any.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} tagId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function tagCreationDependency(rows, tagId, consequence) {
            return creationDependency(rows, 'CREATE_TAG', 'tag', tagId,
                'This tag could not be created on the server, so ' + consequence + '.');
        }

        /** A Tag already carrying a pending deletion accepts nothing else: every
         * later operation naming it could only come back TAG_DELETED.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} tagId
         * @param {string} verb
         * @returns {void}
         */
        function assertTagIsNotBeingDeleted(rows, tagId, verb) {
            const pendingDelete = (rows || []).find(r => r && r.operation === 'DELETE_TAG' &&
                r.entity_id === tagId && r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This tag is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /** A Tag already carrying a pending merge is a doomed identity: new
         * relationship intents must not target it, and a second merge of the
         * same source would rewrite an identity transform already in flight.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} tagId
         * @param {string} verb
         * @returns {void}
         */
        function assertTagIsNotBeingMerged(rows, tagId, verb) {
            const pendingMerge = (rows || []).find(r => r && r.operation === 'MERGE_TAG' &&
                r.entity_id === tagId && r.status !== STATUS_ACKNOWLEDGED);
            if (pendingMerge) {
                throw localStoreError('entity_merged',
                    'This tag is being merged, so it cannot be ' + verb + '.');
            }
        }

        /** Unsettled ops that name a Tag id as subject, relationship, or merge target.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} tagId
         * @returns {PrksStoredOperation[]}
         */
        function operationsNamingTag(rows, tagId) {
            return (rows || []).filter(r => r && r.status !== STATUS_ACKNOWLEDGED && (
                (r.entity_type === 'tag' && r.entity_id === tagId) ||
                (!!r.payload && r.payload.tag_id === tagId) ||
                (r.operation === 'MERGE_TAG' && r.payload && r.payload.target_tag_id === tagId)
            ));
        }

        /**
         * Create a Tag under an id this device mints.
         *
         * The NAME is unique across canonical names and aliases, and only the
         * server sees every Tag -- so this refuses an obvious local collision
         * early, as a better error sooner, while the authoritative answer stays
         * canonical. `known` is the effective catalogue the caller is showing.
         * @param {unknown} fields
         * @param {unknown} [known]
         * @returns {Promise<PrksStoredOperation>}
         */
        function createTag(fields, known) {
            const src = isPlainObject(fields) ? fields : {};
            const name = String(src.name == null ? '' : src.name).trim();
            if (!name) {
                return Promise.reject(localStoreError('invalid_envelope', 'A tag needs a name.'));
            }
            const clash = (Array.isArray(known) ? known : []).find(row => row &&
                String(row.name || '').toLowerCase() === name.toLowerCase());
            if (clash) {
                return Promise.reject(localStoreError('name_taken',
                    'A tag called ' + name + ' already exists.'));
            }
            return runIntent(
                async (request, setResult) => {
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_TAG', entity_type: 'tag',
                        entity_id: generateEntityId('T', uuid),
                        payload: { name: name, color: String(src.color || '#6d6cf7') },
                        base_revision: null,
                    }, null));
                });
        }

        /**
         * The name or the colour of one Tag, coalescing to one unsent edit.
         *
         * `observed` is the acknowledged value and its revision, as the
         * catalogue holds them, with the edit it showed in their place
         * (`pendingOp`) and the last one the same pane made (`ownOp`). When one of
         * these two was acknowledged since, its revision counts. An
         * acknowledgement of any other edit does not: the user never saw that
         * edit, so the server must refuse to replace it.
         * @param {unknown} tagId
         * @param {string} field
         * @param {string} value
         * @param {{value: string, revision: number, pendingOp?: string, ownOp?: string}} observed
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setTagField(tagId, field, value, observed) {
            if (!isNonBlankString(tagId) || (field !== 'name' && field !== 'color') ||
                typeof value !== 'string' || !isPlainObject(observed) || typeof observed.value !== 'string' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid tag edit.'));
            }
            const desired = value.trim();
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertTagIsNotBeingDeleted(rows, tagId, 'changed');
                    assertTagIsNotBeingMerged(rows, tagId, 'changed');
                    const createOp = tagCreationDependency(rows, tagId, 'it cannot be changed');
                    const seen = (/** @type {PrksSyncOperation | PrksRetiredFieldAck} */ r) =>
                        r.op_id === observed.pendingOp || r.op_id === observed.ownOp;
                    const fieldRows = rows.filter(r => r && r.operation === 'SET_TAG_FIELD' &&
                        r.entity_id === tagId && r.payload.field === field);
                    const existing = fieldRows.find(r => r.status !== STATUS_ACKNOWLEDGED && !refusedEdit(r));
                    if (existing) {
                        if (existing.payload.value === desired) { setResult(existing); return; }
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy', 'This change is still being saved.');
                        }
                        if (!seen(existing)) {
                            throw localStoreError('pending_elsewhere',
                                'Another tab on this device has an unsent change to this field.');
                        }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    await replaceRefusedEdits(request, rows, fieldRows.filter(refusedEdit));
                    const retired = await retiredFieldAckIn(request, 'SET_TAG_FIELD', tagId, field);
                    const acknowledged = Math.max(-1, ...fieldRows.map(r => r.status === STATUS_ACKNOWLEDGED &&
                        seen(r) && typeof r.server_revision === 'number' ? r.server_revision : -1),
                        retired && seen(retired) ? retired.server_revision : -1);
                    /* A shown edit that is gone without its own answer was sent and replaced: only the server can say by what. */
                    const replaced = !!observed.pendingOp && !existing && acknowledged < 0;
                    if (!replaced && acknowledged <= observed.revision && desired === observed.value) { setResult(null); return; }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_TAG_FIELD', entity_type: 'tag', entity_id: tagId,
                        payload: { field: field, value: desired },
                        base_revision: Math.max(acknowledged, observed.revision),
                        depends_on: createOp ? [createOp.op_id] : [],
                    }, null));
                });
        }

        /**
         * Delete a Tag, cancelling the relationship intents it makes pointless.
         *
         * The same rule every other destruction uses: an unsynchronized
         * operation naming this Tag that was NEVER attempted is cancelled --
         * attaching a Tag immediately before deleting it asks the server to do
         * work the next operation destroys -- and one that may be on the wire
         * is waited for instead of rewritten.
         * @param {unknown} tagId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteTag(tagId, label) {
            if (!isNonBlankString(tagId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid tag.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = rows.filter(r => r && r.status !== STATUS_ACKNOWLEDGED &&
                        ((r.entity_type === 'tag' && r.entity_id === tagId) ||
                            (!!r.payload && r.payload.tag_id === tagId)));
                    const already = mine.find(r => r.operation === 'DELETE_TAG');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_TAG');
                    const pointless = (/** @type {PrksStoredOperation} */ r) => neverSent(r) || refusedEdit(r);
                    if (mine.some(refusedEdit)) request.conflictsChanged();
                    if (creation && neverSent(creation) && mine.every(pointless)) {
                        for (const row of mine) {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        }
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (pointless(row) && row.operation !== 'CREATE_TAG') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_TAG', entity_type: 'tag', entity_id: tagId,
                        payload: {}, base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /**
         * Merge source into target: one identity transform, no base revision.
         *
         * Refuse while any unsynchronized operation still names the source —
         * never rewrite an already-sent envelope, and never retarget a
         * relationship whose base revision belongs to a scope about to change.
         * A second identical merge decision is the same row.
         * @param {unknown} sourceTagId
         * @param {unknown} targetTagId
         * @returns {Promise<PrksStoredOperation>}
         */
        function mergeTag(sourceTagId, targetTagId) {
            if (!isNonBlankString(sourceTagId) || !isNonBlankString(targetTagId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid tag merge.'));
            }
            if (sourceTagId === targetTagId) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Cannot merge a tag into itself.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertTagIsNotBeingDeleted(rows, sourceTagId, 'merged');
                    assertTagIsNotBeingDeleted(rows, targetTagId, 'merged into');
                    assertTagIsNotBeingMerged(rows, targetTagId, 'merged into');
                    const already = rows.find(r => r && r.operation === 'MERGE_TAG' &&
                        r.entity_id === sourceTagId && r.status !== STATUS_ACKNOWLEDGED);
                    if (already) {
                        if (already.payload && already.payload.target_tag_id === targetTagId) {
                            setResult(already);
                            return;
                        }
                        throw localStoreError('entity_merged',
                            'This tag is already being merged into a different tag.');
                    }
                    /* The merge drops the source's colour, so an edit of it
                     * that the server never applied goes with it. A name stays:
                     * the user saw it as the one that becomes an alias. */
                    const ofSource = (/** @type {PrksStoredOperation} */ r) => r.operation === 'SET_TAG_FIELD' &&
                        r.entity_id === sourceTagId;
                    const dropped = (/** @type {PrksStoredOperation} */ r) => ofSource(r) &&
                        (refusedEdit(r) || (r.payload.field === 'color' && r.status === STATUS_PENDING && !r.attempt_count));
                    const naming = operationsNamingTag(rows, sourceTagId);
                    const rename = naming.find(r => ofSource(r) && r.payload.field === 'name' && !dropped(r));
                    if (!naming.every(r => dropped(r) || r === rename)) {
                        throw localStoreError('scope_busy',
                            'Finish syncing changes that still use this tag before merging it.');
                    }
                    for (const row of naming.filter(dropped)) await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                    if (naming.some(refusedEdit)) request.conflictsChanged();
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'MERGE_TAG', entity_type: 'tag', entity_id: sourceTagId,
                        payload: { target_tag_id: targetTagId }, base_revision: null,
                        depends_on: rename ? [rename.op_id] : [],
                    }, null));
                });
        }

        /**
         * The base a relationship edit is measured against.
         *
         * The caller reads its base from the live UI, which learns of an ACK
         * only when the sync runtime emits it -- and the runtime marks the row
         * acknowledged in an earlier transaction than that emit. A base read
         * while that write was in flight is therefore older than the
         * acknowledged row this transaction sees. The row stays until it is
         * retired after the emit, so whenever the caller's base can be stale
         * the newer one is here: take it, or "remove what I just added" would
         * compare against the pre-ACK absence and silently record nothing.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {(row: PrksStoredOperation) => boolean} scope
         * @param {string} addOperation
         * @param {boolean} baseState
         * @param {number} baseRevision
         * @returns {{state: boolean, revision: number}}
         */
        function acknowledgedRelationshipBase(rows, scope, addOperation, baseState, baseRevision) {
            let state = baseState;
            let revision = baseRevision;
            for (const r of rows) {
                if (!r || r.status !== STATUS_ACKNOWLEDGED || !scope(r) ||
                    r.server_revision === null || !Number.isSafeInteger(r.server_revision) ||
                    r.server_revision <= revision) continue;
                state = r.operation === addOperation;
                revision = r.server_revision;
            }
            return { state, revision };
        }

        /**
         * Coalesce "this Tag is now attached / detached" within one entity's
         * scope (a Work or a Folder). A never-sent opposite draft cancels; an
         * attempted or conflicted one is immutable (`scope_busy`); otherwise a
         * change is recorded against the newest base this transaction knows.
         * @param {PrksIntentRequest} request
         * @param {(value: PrksStoredOperation | null) => void} setResult
         * @param {readonly PrksStoredOperation[]} rows
         * @param {PrksTagRelationshipIntent} intent
         * @returns {Promise<void>}
         */
        async function coalesceTagRelationshipIn(request, setResult, rows, intent) {
            const { entityType, entityId, tagId, present, baseState, baseRevision, tag, dependsOn } = intent;
            const addOperation = entityType === 'work' ? 'ADD_WORK_TAG' : 'ADD_FOLDER_TAG';
            const removeOperation = entityType === 'work' ? 'REMOVE_WORK_TAG' : 'REMOVE_FOLDER_TAG';
            const scope = (/** @type {PrksStoredOperation} */ r) => r.entity_type === entityType && r.entity_id === entityId &&
                r.payload.tag_id === tagId;
            const existing = rows.find(r => scope(r) && r.status !== STATUS_ACKNOWLEDGED);
            if (existing) {
                if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                    throw localStoreError('scope_busy', 'This Tag change is syncing or needs resolution.');
                }
                if ((existing.operation === addOperation) === present) { setResult(existing); return; }
                await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                setResult(null);
                return;
            }
            const base = acknowledgedRelationshipBase(rows, scope, addOperation, baseState, baseRevision);
            if (present === base.state) { setResult(null); return; }
            setResult(await insertEnvelopeIn(request, {
                operation: present ? addOperation : removeOperation, entity_type: entityType,
                entity_id: entityId, payload: { tag_id: tagId }, base_revision: base.revision,
                depends_on: dependsOn,
            }, { tag }));
        }

        /**
         * @param {unknown} present
         * @param {unknown} baseState
         * @param {unknown} baseRevision
         * @returns {boolean}
         */
        function invalidRelationshipBase(present, baseState, baseRevision) {
            return typeof present !== 'boolean' || typeof baseState !== 'boolean' ||
                typeof baseRevision !== 'number' || !Number.isSafeInteger(baseRevision) || baseRevision < 0;
        }

        /**
         * @param {string} workId
         * @param {string} tagId
         * @param {boolean} present
         * @param {boolean} baseState
         * @param {number} baseRevision
         * @param {unknown} [tag]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function coalesceWorkTag(workId, tagId, present, baseState, baseRevision, tag) {
            if (invalidRelationshipBase(present, baseState, baseRevision)) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid relationship base.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertWorkIsNotBeingDeleted(rows, workId, 'tagged');
                assertTagIsNotBeingDeleted(rows, tagId, 'attached or removed');
                assertTagIsNotBeingMerged(rows, tagId, 'attached or removed');
                /* A Tag this device created and has not sent yet: the
                 * relationship waits for it, by the generic mechanism. */
                const createOp = tagCreationDependency(rows, tagId,
                    'it cannot be attached to anything');
                await coalesceTagRelationshipIn(request, setResult, rows, {
                    entityType: 'work', entityId: workId, tagId, present, baseState, baseRevision, tag,
                    dependsOn: createOp ? [createOp.op_id] : [],
                });
            });
        }

        /**
         * @param {string} folderId
         * @param {string} tagId
         * @param {boolean} present
         * @param {boolean} baseState
         * @param {number} baseRevision
         * @param {unknown} [tag]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function coalesceFolderTag(folderId, tagId, present, baseState, baseRevision, tag) {
            if (invalidRelationshipBase(present, baseState, baseRevision)) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid relationship base.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertTagIsNotBeingDeleted(rows, tagId, 'attached or removed');
                assertTagIsNotBeingMerged(rows, tagId, 'attached or removed');
                const createOp = tagCreationDependency(rows, tagId,
                    'it cannot be attached to anything');
                // A Folder this device is still creating is tagged after it exists.
                const folderOp = folderCreationDependency(rows, folderId, 'it cannot be tagged');
                await coalesceTagRelationshipIn(request, setResult, rows, {
                    entityType: 'folder', entityId: folderId, tagId, present, baseState, baseRevision, tag,
                    dependsOn: [createOp, folderOp].filter(op => op !== null).map(op => op.op_id),
                });
            });
        }

        /**
         * Save the intent "this Work's link to this Person in this role is
         * now <state>", coalescing within the scope.
         *
         * The element's canonical state is `null` (absent) or a credit-name
         * string (present; `''` means no override). That is not a boolean:
         * `credit_name` is the name printed on THIS work, and it reaches
         * `linked_authors`, the card credit, BibTeX and the Person's aliases.
         *
         * `observed` is the base this edit was measured against -- its `state`
         * in the same spelling, and its `revision`. Editing back to that state
         * leaves NO intent: add-then-remove is not two changes, it is none.
         *
         * Only a NEVER SENT row may be rewritten. A row that has been
         * attempted might already be ledgered, and a conflicted one is the
         * user's to resolve, so either stays immutable and this refuses with
         * `scope_busy`.
         * @param {unknown} workId
         * @param {PrksWorkRoleLink} link
         * @param {{state: string | null, revision: number}} observed
         * @param {Readonly<Record<string, unknown>> | null} [localContext]
         * @param {unknown} [newPerson] the fields of a Person to create with the link, under `id`
         * @param {string | null} [after] the operation that must be accepted first, while it is unsettled
         * @param {boolean} [afterIsUndo] a refused undo leaves the queue like an accepted one: without a waiting
         *     `after`, refuse with `prior_unknown`
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function saveWorkPersonRole(workId, link, observed, localContext, newPerson, after, afterIsUndo) {
            const valid = link && typeof link === 'object' &&
                isNonBlankString(link.person_id) && isNonBlankString(link.role_type) &&
                (link.state === null || typeof link.state === 'string');
            if (!isNonBlankString(workId) || !valid) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid role save.'));
            }
            if (!isPlainObject(observed) ||
                !(observed.state === null || typeof observed.state === 'string') ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid observed role state.'));
            }
            const desired = link.state;
            const roleKey = JSON.stringify([workId, link.person_id, link.role_type]);
            const matches = (/** @type {PrksStoredOperation} */ row) => row.entity_type === 'work' && row.entity_id === workId &&
                WORK_ROLE_OPERATIONS.indexOf(row.operation) !== -1 &&
                row.payload.person_id === link.person_id &&
                row.payload.role_type === link.role_type &&
                row.status !== STATUS_ACKNOWLEDGED;
            return runIntent(async (request, setResult) => {
                const allRows = await request(STORE_OPERATIONS, s => s.getAll());
                if (newPerson && desired !== null) allRows.push(await insertPersonIn(request, newPerson));
                assertWorkIsNotBeingDeleted(allRows, workId, 'credited');
                assertPersonIsNotBeingDeleted(allRows, link.person_id, 'credited on a file');
                const rows = allRows.filter(matches)
                    .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
                /* One active intent per scope is the invariant, but a store
                 * written before coalescing existed can hold several. Order
                 * from `getAll()` is not a decision, so this refuses with the
                 * count rather than resolving that history differently on
                 * different devices. The rows are immutable user intent. */
                if (rows.length > 1) {
                    throw localStoreError('scope_busy',
                        'This link has ' + rows.length + ' unsynchronized changes; ' +
                        'let them finish or resolve them before editing it again.');
                }
                const first = allRows.find(row => row.op_id === after && row.status !== STATUS_ACKNOWLEDGED);
                if (after && afterIsUndo && !first) {
                    throw localStoreError('prior_unknown', 'The change this one waits for has left the queue.');
                }
                const existing = rows[0];
                if (existing) {
                    if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                        throw localStoreError('scope_busy', 'This link is syncing or needs resolution.');
                    }
                    if (workPersonRoleState(existing) === desired) { setResult(existing); return; }
                    await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                }
                /* What waited for the rewritten intent waits for its successor, or for nothing. */
                const follow = async (/** @type {string[]} */ next) => {
                    for (const row of existing ? allRows : []) {
                        if (!existing || (row.depends_on || []).indexOf(existing.op_id) === -1) continue;
                        await request(STORE_OPERATIONS, s => s.put(Object.assign({}, row, {
                            depends_on: row.depends_on.flatMap(id => id === existing.op_id ? next : [id]),
                            // An Undo can bring the cancelled role back.
                            ...(next.length ? {} : { waited_for_role: roleKey }),
                        })));
                    }
                };
                if (desired === observed.state) {
                    await follow(first ? [first.op_id] : []);
                    setResult(null);
                    return;
                }
                /* ADD names a present state from absence; SET_CREDIT names a
                 * present state that was already present. Using ADD for both
                 * would make an operation called ADD silently edit an existing
                 * link, which is harder to reason about on replay. */
                const operation = desired === null ? 'REMOVE_WORK_PERSON_ROLE'
                    : (observed.state === null ? 'ADD_WORK_PERSON_ROLE'
                        : 'SET_WORK_PERSON_ROLE_CREDIT');
                /** @type {{person_id: string, role_type: string, credit_name?: string | null, order_index?: number}} */
                const payload = { person_id: link.person_id, role_type: link.role_type };
                if (operation !== 'REMOVE_WORK_PERSON_ROLE') payload.credit_name = desired;
                // A credit edit of a link that waits to come back names no position.
                const place = link.order_index ?? /** @type {{ order_index?: number } | undefined} */ (existing?.payload)?.order_index;
                if (operation === 'ADD_WORK_PERSON_ROLE' && Number.isSafeInteger(place)) payload.order_index = place;
                /* Searched over EVERY row, not the role-scoped ones.
                 *
                 * `rows` is filtered to this element's own three operation
                 * types, so a CREATE_PERSON could never appear in it and the
                 * dependency was silently always empty -- the role would then
                 * be sent before the Person existed and the server would refuse
                 * it. A link to a Person this device created and has not yet
                 * synchronized MUST wait for that creation. */
                const createOp = personCreationDependency(allRows, link.person_id,
                    'they cannot be linked');
                const inserted = await insertEnvelopeIn(request, {
                    operation, entity_type: 'work', entity_id: workId, payload,
                    base_revision: observed.revision,
                    depends_on: [createOp, first].flatMap(row => row ? [row.op_id] : []),
                }, localContext || null);
                await follow([inserted.op_id]);
                for (const row of operation === 'ADD_WORK_PERSON_ROLE' ? allRows : []) {
                    if (!neverSent(row) || /** @type {{ waited_for_role?: unknown }} */ (row).waited_for_role !== roleKey) continue;
                    await request(STORE_OPERATIONS, s => s.put(Object.assign({}, row, {
                        depends_on: (row.depends_on || []).concat(inserted.op_id), waited_for_role: undefined,
                    })));
                }
                setResult(inserted);
            });
        }

        /**
         * Save the intent for one PDF annotation aggregate under a Work.
         *
         * `desired` is null to delete, else `{annotation_id, annotation}` where
         * `annotation` is the API-shaped object (id/type/contents/geometry…).
         * `observed` is `{present, revision, annotation?}` from the acknowledged
         * snapshot + annotations-state. Never-sent CREATE+SET folds into CREATE;
         * CREATE+DELETE cancels. SENT/attempted envelopes stay immutable; a new
         * desired state after an attempted sync becomes a dependent successor so
         * offline editing can continue (no same-annotation `scope_busy` dead end).
         * A successor's provisional base_revision may predict base+1; before it
         * can be SENT, `rebasePdfAnnotationDependents` re-envelopes it against
         * the predecessor's actual ACK `server_revision` (stale-identical ACKs
         * may land far above base+1). Conflicted rows still require explicit
         * resolution.
         * @param {unknown} workId
         * @param {PrksPdfAnnotationDesired | null} desired
         * @param {PrksPdfAnnotationObserved | (() => PrksPdfAnnotationObserved)} observed
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function savePdfAnnotation(workId, desired, observed) {
            /* `observed` may be a function returning the observed base:
             * it is then read inside the write, after the outbox is read, so
             * an ACK of this annotation that lands meanwhile is in it (the
             * sync runtime reconciles the caller's state before it marks the
             * row acknowledged). A base read before the write could predate
             * that ACK and send a stale revision. */
            const given = observed;
            const readObserved = typeof given === 'function'
                ? given
                : function () { return given; };
            const deleting = desired === null;
            /** @type {PrksPdfAnnotationObserved} */
            let current = readObserved();
            const annotationId = deleting
                ? (current && current.annotation_id)
                : (desired && desired.annotation_id);
            if (!isNonBlankString(workId) || !isNonBlankString(annotationId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid PDF annotation save.'));
            }
            /**
             * @param {unknown} value
             * @returns {value is PrksPdfAnnotationObserved}
             */
            function validObserved(value) {
                return isPlainObject(value) &&
                    typeof value.present === 'boolean' &&
                    typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0;
            }
            /* The PDF the user annotated: another client can make a different file the main one before this is sent. */
            const file = () => (isNonBlankString(current.asset_id) ? { asset_id: current.asset_id } : {});
            if (!validObserved(current)) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid observed annotation state.'));
            }
            if (!deleting) {
                if (!isPlainObject(desired) || !isPlainObject(desired.annotation) ||
                    desired.annotation_id !== annotationId) {
                    return Promise.reject(localStoreError('invalid_envelope', 'Invalid PDF annotation save.'));
                }
            }
            const matches = (/** @type {PrksStoredOperation} */ row) => row.entity_type === 'work' && row.entity_id === workId &&
                PDF_ANNOTATION_OPERATIONS.indexOf(row.operation) !== -1 &&
                row.payload && row.payload.annotation_id === annotationId &&
                sameAnnotationFile(row.payload.asset_id, current.asset_id) &&
                row.status !== STATUS_ACKNOWLEDGED;
            const desiredPresent = !deleting;
            /**
             * @param {unknown} left
             * @param {unknown} right
             */
            function annotationsEqual(left, right) {
                if (!left && !right) return true;
                if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {
                    return false;
                }
                if (typeof root.prksPdfAnnotationsSemanticallyEqual === 'function') {
                    return root.prksPdfAnnotationsSemanticallyEqual(left, right);
                }
                return JSON.stringify(left) === JSON.stringify(right);
            }
            function sameAsObserved() {
                if (desiredPresent !== current.present) return false;
                if (!desiredPresent) return true;
                return annotationsEqual(desired.annotation, current.annotation);
            }
            /** @param {PrksStoredOperation} row */
            function rowPresent(row) {
                return row.operation !== 'DELETE_PDF_ANNOTATION';
            }
            /** @param {PrksStoredOperation} row */
            function rowBody(row) {
                return rowPresent(row) ? (row.payload && row.payload.annotation) || null : null;
            }
            /** @param {PrksStoredOperation} row */
            function sameIntentAsRow(row) {
                return rowPresent(row) === desiredPresent && (
                    !desiredPresent || annotationsEqual(rowBody(row), desired.annotation)
                );
            }
            /** @param {PrksStoredOperation} row */
            function isNeverSent(row) {
                return row.status === STATUS_PENDING && !(row.attempt_count > 0);
            }
            /** @param {PrksStoredOperation} row */
            function isConflicted(row) {
                return row.status === STATUS_CONFLICT;
            }
            /** @param {PrksStoredOperation} row */
            function isAttemptedOpen(row) {
                if (isConflicted(row) || isNeverSent(row)) return false;
                return row.status === STATUS_PENDING ||
                    row.status === STATUS_SYNCING ||
                    row.status === STATUS_FAILED;
            }
            /** Provisional successor base while a SENT predecessor is in flight.
             * Never trust this for the wire: rebase against the ACK revision.
             * @param {PrksStoredOperation} row
             */
            function provisionalRevisionAfterAttempted(row) {
                if (row.operation === 'CREATE_PDF_ANNOTATION') return 0;
                if (row.operation === 'SET_PDF_ANNOTATION' ||
                    row.operation === 'DELETE_PDF_ANNOTATION') {
                    const base = typeof row.base_revision === 'number' && Number.isSafeInteger(row.base_revision)
                        ? row.base_revision : 0;
                    return base + 1;
                }
                return 0;
            }
            return runIntent(async (request, setResult) => {
                const allRows = await request(STORE_OPERATIONS, s => s.getAll());
                assertWorkIsNotBeingDeleted(allRows, workId, 'annotated');
                const fresh = readObserved();
                if (!validObserved(fresh)) {
                    throw localStoreError('invalid_base', 'Invalid observed annotation state.');
                }
                current = fresh;
                const rows = allRows.filter(matches)
                    .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
                let neverSentRows = rows.filter(isNeverSent);
                const attemptedRows = rows.filter(isAttemptedOpen);
                /* The deletion a waiting capture keeps behind an unsent creation. */
                const kept = neverSentRows.length === 2 && !attemptedRows.length && !rows.some(isConflicted) &&
                    neverSentRows[0].operation === 'CREATE_PDF_ANNOTATION' &&
                    neverSentRows[1].operation === 'DELETE_PDF_ANNOTATION' &&
                    (neverSentRows[1].depends_on || []).indexOf(neverSentRows[0].op_id) !== -1
                    ? neverSentRows[1] : null;
                if (kept && !desiredPresent) {
                    setResult(kept);
                    return;
                }
                if (kept) {
                    await request(STORE_OPERATIONS, s => s.delete(kept.op_id));
                    neverSentRows = [neverSentRows[0]];
                }
                const conflictRows = rows.filter(isConflicted);
                if (conflictRows.length) {
                    throw localStoreError('scope_busy',
                        'This annotation needs resolution before it can be edited again.');
                }
                if (neverSentRows.length > 1 || attemptedRows.length > 1) {
                    throw localStoreError('scope_busy',
                        'This annotation has ' + rows.length + ' unsynchronized changes; ' +
                        'let them finish or resolve them before editing it again.');
                }
                const existingNeverSent = neverSentRows[0] || null;
                const existingAttempted = attemptedRows[0] || null;

                if (existingNeverSent) {
                    if (sameIntentAsRow(existingNeverSent)) {
                        setResult(existingNeverSent);
                        return;
                    }
                    /* CREATE then DELETE with never-sent CREATE: cancel both,
                     * unless a waiting capture names the annotation: the server
                     * records a capture only while it holds the annotation.
                     * When a SENT predecessor remains, a DELETE successor is
                     * still required so the in-flight create does not stick. */
                    const unsentCreation = existingNeverSent.operation === 'CREATE_PDF_ANNOTATION' &&
                        !desiredPresent && !existingAttempted;
                    if (unsentCreation && allRows.some(r => r.status !== STATUS_ACKNOWLEDGED &&
                        r.status !== STATUS_CONFLICT && capturesAnnotation(r, workId, annotationId, current.asset_id))) {
                        setResult(await insertEnvelopeIn(request, {
                            operation: 'DELETE_PDF_ANNOTATION', entity_type: 'work', entity_id: workId,
                            payload: { annotation_id: annotationId, ...file() },
                            base_revision: provisionalRevisionAfterAttempted(existingNeverSent),
                            depends_on: [existingNeverSent.op_id],
                        }, null));
                        return;
                    }
                    await request(STORE_OPERATIONS, s => s.delete(existingNeverSent.op_id));
                    if (unsentCreation) {
                        setResult(null);
                        return;
                    }
                }

                if (existingAttempted && sameIntentAsRow(existingAttempted) && !existingNeverSent) {
                    setResult(existingAttempted);
                    return;
                }

                if (sameAsObserved() && !existingAttempted) {
                    setResult(null);
                    return;
                }

                let operation;
                let payload;
                let baseRevision;
                /** @type {string[]} */
                let dependsOn = [];

                if (existingAttempted) {
                    /* SENT envelope stays immutable; enqueue a dependent
                     * successor with a provisional base. Rebase against the
                     * predecessor's actual ACK server_revision before SENT. */
                    dependsOn = [existingAttempted.op_id];
                    /* The runtime can already hold this predecessor's ACK
                     * (sync patches the runtime, then rebases dependents, then
                     * marks the row acknowledged). Its exact revision is the
                     * base then; a rebase that runs after this write leaves
                     * a matching base as it is. */
                    const afterRev = current.acknowledged_op_id === existingAttempted.op_id
                        ? current.revision
                        : provisionalRevisionAfterAttempted(existingAttempted);
                    if (!desiredPresent) {
                        operation = 'DELETE_PDF_ANNOTATION';
                        payload = { annotation_id: annotationId, ...file() };
                        baseRevision = afterRev;
                    } else if (existingAttempted.operation === 'DELETE_PDF_ANNOTATION') {
                        /* Re-create after an in-flight delete. May terminal as
                         * ANNOTATION_ID_REUSED; that is discarded, not conflict. */
                        operation = 'CREATE_PDF_ANNOTATION';
                        payload = { annotation_id: annotationId, annotation: desired.annotation, ...file() };
                        baseRevision = null;
                    } else if (existingAttempted.operation === 'CREATE_PDF_ANNOTATION') {
                        operation = 'SET_PDF_ANNOTATION';
                        payload = { annotation_id: annotationId, annotation: desired.annotation, ...file() };
                        baseRevision = afterRev;
                    } else {
                        operation = 'SET_PDF_ANNOTATION';
                        payload = { annotation_id: annotationId, annotation: desired.annotation, ...file() };
                        baseRevision = afterRev;
                    }
                } else if (!desiredPresent) {
                    operation = 'DELETE_PDF_ANNOTATION';
                    payload = { annotation_id: annotationId, ...file() };
                    baseRevision = current.revision;
                } else if (!current.present) {
                    operation = 'CREATE_PDF_ANNOTATION';
                    payload = { annotation_id: annotationId, annotation: desired.annotation, ...file() };
                    baseRevision = null;
                } else {
                    operation = 'SET_PDF_ANNOTATION';
                    payload = { annotation_id: annotationId, annotation: desired.annotation, ...file() };
                    baseRevision = current.revision;
                }

                /* Fold: never-sent CREATE + SET → recreate CREATE with new body.
                 * Only when there is no SENT predecessor (handled above). */
                if (!existingAttempted && existingNeverSent &&
                    existingNeverSent.operation === 'CREATE_PDF_ANNOTATION' && desiredPresent) {
                    operation = 'CREATE_PDF_ANNOTATION';
                    payload = { annotation_id: annotationId, annotation: desired.annotation, ...file() };
                    baseRevision = null;
                    dependsOn = [];
                }

                setResult(await insertEnvelopeIn(request, {
                    operation, entity_type: 'work', entity_id: workId, payload,
                    base_revision: baseRevision,
                    depends_on: dependsOn,
                }, null));
            });
        }

        /**
         * After a PDF annotation predecessor ACKs, re-envelope every never-sent
         * dependent whose base was only a provisional prediction.
         *
         * Stale-identical SET/DELETE may ACK at a `server_revision` far above
         * `base+1`. The successor intent stays durable (same payload), but its
         * wire base must become the predecessor's actual ACK revision before
         * claim/SENT. Never rewrite a SENT/attempted envelope in place.
         * @param {unknown} predecessorOpId
         * @param {unknown} serverRevision
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function rebasePdfAnnotationDependents(predecessorOpId, serverRevision) {
            if (!isNonBlankString(predecessorOpId) || typeof serverRevision !== 'number' ||
                !Number.isSafeInteger(serverRevision) || serverRevision < 0) {
                return Promise.reject(localStoreError(
                    'invalid_envelope', 'Invalid PDF annotation rebase.'
                ));
            }
            return runTransaction([STORE_OPERATIONS, STORE_METADATA], 'readwrite', async (request, setResult) => {
                const allRows = await request(STORE_OPERATIONS, s => s.getAll());
                const waiting = (Array.isArray(allRows) ? allRows : []).filter(function (r) {
                    return r && Array.isArray(r.depends_on) &&
                        r.depends_on.indexOf(predecessorOpId) !== -1 &&
                        PDF_ANNOTATION_OPERATIONS.indexOf(r.operation) !== -1 &&
                        r.status === STATUS_PENDING &&
                        !(r.attempt_count > 0);
                });
                const replaced = [];
                for (let i = 0; i < waiting.length; i += 1) {
                    const row = waiting[i];
                    /* CREATE after DELETE keeps base_revision null. */
                    if (row.base_revision === null || row.base_revision === undefined) {
                        continue;
                    }
                    if (row.base_revision === serverRevision) {
                        continue;
                    }
                    if (row.status === STATUS_SYNCING ||
                        (Number.isInteger(row.attempt_count) && row.attempt_count > 0)) {
                        throw localStoreError(
                            'invalid_resolution',
                            'A PDF annotation successor has already been sent.'
                        );
                    }
                    const further = (Array.isArray(allRows) ? allRows : []).filter(function (r) {
                        return r && r.op_id !== row.op_id &&
                            Array.isArray(r.depends_on) &&
                            r.depends_on.indexOf(row.op_id) !== -1;
                    });
                    if (further.some(function (r) {
                        return r.status === STATUS_SYNCING ||
                            (Number.isInteger(r.attempt_count) && r.attempt_count > 0);
                    })) {
                        throw localStoreError(
                            'invalid_resolution',
                            'An operation waiting on this successor has already been sent.'
                        );
                    }
                    // The successor keeps the epoch it was made under.
                    const epochRequest = Object.assign(request, { libraryEpoch: row.library_epoch });
                    const replacement = await insertEnvelopeIn(epochRequest, {
                        operation: row.operation,
                        entity_type: row.entity_type,
                        entity_id: row.entity_id,
                        payload: row.payload,
                        base_revision: serverRevision,
                        depends_on: [predecessorOpId],
                    }, row.local_context);
                    for (let j = 0; j < further.length; j += 1) {
                        const dependent = further[j];
                        const next = Object.assign({}, dependent, {
                            depends_on: dependent.depends_on.map(function (dep) {
                                return dep === row.op_id ? replacement.op_id : dep;
                            }),
                        });
                        await request(STORE_OPERATIONS, s => s.put(next));
                    }
                    await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                    replaced.push(replacement);
                }
                setResult(replaced);
            });
        }

        /**
         * Save the intent "this Person's <field> is now <value>", per FIELD.
         *
         * One conflict unit per field, matching the server family: two devices
         * that changed a biography and a birth date have not disagreed, and a
         * profile-wide unit would tell them they had. So a scope that is busy
         * blocks only its own field and the rest of the form stays editable.
         *
         * `base[field]` is `{value, revision}`, both from one Person detail.
         * Editing back to the observed value leaves NO intent at all: A -> B
         * -> A is not two changes, it is none.
         *
         * A Person who exists only because of a pending `CREATE_PERSON` is
         * edited through this same path. The edit is ordered behind that
         * creation by the GENERIC dependency mechanism rather than folded into
         * its payload: the creation may already be in flight, and rewriting an
         * envelope that might have been sent is the one way to apply it twice.
         * Two decisions the user made separately also stay two operations, so
         * a refused creation does not silently take an unrelated edit with it
         * -- it fails it visibly, through the same propagation as everything
         * else.
         */
        /** Absent means "this caller has no edit session" -- the Group page
         * and the legacy profile save. Present and false means the session
         * that started this write is gone, and the transaction must not
         * change a row.
         * @param {PrksStillOwns | undefined} stillOwns
         * @returns {boolean}
         */
        function callerStillOwns(stillOwns) {
            return typeof stillOwns !== 'function' || stillOwns() === true;
        }

        /** A normal return commits. Once a delete or insert has run, losing
         * the session has to reject so the transaction aborts and the row
         * comes back. Before any write, returning is enough.
         * @param {PrksStillOwns | undefined} stillOwns
         * @param {boolean} mutated
         * @returns {boolean}
         */
        function abandonUnownedWrite(stillOwns, mutated) {
            if (callerStillOwns(stillOwns)) return false;
            if (mutated) {
                throw localStoreError('ownership_lost',
                    'This edit session ended before the change was stored.');
            }
            return true;
        }

        /**
         * @param {unknown} personId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {PrksStillOwns} [stillOwns]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function savePersonMetadataFields(personId, changes, base, stillOwns) {
            if (!isNonBlankString(personId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid profile save.'));
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (PERSON_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable profile field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base', 'Invalid observed field state.'));
                }
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                /* The read above is the gap a check before this call cannot
                 * see. Leave every operation row as it was. */
                if (!callerStillOwns(stillOwns)) { setResult([]); return; }
                assertPersonIsNotBeingDeleted(rows, personId, 'edited');
                const createOp = personCreationDependency(rows, personId,
                    'their profile cannot be edited');
                const written = [];
                let mutated = false;
                for (const field of Object.keys(changes)) {
                    const desired = changes[field];
                    const observed = base[field];
                    const isFieldRow = (/** @type {PrksStoredOperation} */ r) => r.operation === 'SET_PERSON_METADATA_FIELD' &&
                        r.entity_type === 'person' && r.entity_id === personId &&
                        r.payload.field === field;
                    const existing = rows.find(r => isFieldRow(r) && r.status !== STATUS_ACKNOWLEDGED);
                    if (existing) {
                        /* Only a NEVER SENT row may be rewritten. A retry after
                         * a lost response might already be ledgered, and a
                         * conflict is the user's to resolve -- but this is one
                         * field, so every other field stays editable. */
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy', 'This field is syncing or needs resolution.');
                        }
                        if (existing.payload.value === desired) { written.push(existing); continue; }
                        assertShownUnsentEdit(existing, observed);
                        if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        mutated = true;
                        /* The delete already changed a row. Returning here
                         * would commit that removal and skip the replacement. */
                        abandonUnownedWrite(stillOwns, true);
                    }
                    const retired = await retiredFieldAckIn(request, 'SET_PERSON_METADATA_FIELD', personId, field);
                    if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                    const baseRevision = fieldWriteRevision(rows, existing, isFieldRow, desired, observed, retired);
                    if (baseRevision === null) continue;
                    written.push(await insertEnvelopeIn(request, {
                        operation: 'SET_PERSON_METADATA_FIELD', entity_type: 'person',
                        entity_id: personId, payload: { field, value: desired },
                        base_revision: baseRevision,
                        depends_on: createOp ? [createOp.op_id] : [],
                    }, null, stillOwns));
                    mutated = true;
                    abandonUnownedWrite(stillOwns, true);
                }
                setResult(written);
            });
        }

        /**
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createPerson(fields) {
            return runIntent(async (request, setResult) => {
                setResult(await insertPersonIn(request, fields));
            });
        }

        /** A form that creates a Person together with what credits them chooses the `id`.
         * @param {PrksIntentRequest} request
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function insertPersonIn(request, fields) {
            const chosen = isPlainObject(fields) ? fields.id : null;
            return insertEnvelopeIn(request, {
                operation: 'CREATE_PERSON',
                entity_type: 'person',
                entity_id: isNonBlankString(chosen) ? chosen : generateEntityId('P', uuid),
                payload: canonicalPersonPayload(fields),
                base_revision: null,
            });
        }

        /** A Person already carrying a pending deletion accepts nothing else:
         * every later operation naming them could only be refused.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} personId
         * @param {string} verb
         * @returns {void}
         */
        function assertPersonIsNotBeingDeleted(rows, personId, verb) {
            const pendingDelete = (rows || []).find(r => r && r.operation === 'DELETE_PERSON' &&
                r.entity_id === personId && r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This person is being deleted, so they cannot be ' + verb + '.');
            }
        }

        /**
         * Delete a Person, cancelling what was never sent.
         *
         * The same rule the Group family uses, over a wider set: an operation
         * naming this Person that has NEVER been attempted is cancelled, since
         * sending "credit them on this file" immediately before "delete them"
         * asks the server to do work the next operation destroys -- and would
         * make the deletion fail, because a credited Person is protected. A row
         * that may already be on the wire stays immutable and the deletion is
         * ordered behind it, so the server sees the decisions in the order they
         * were made and refuses the deletion if the link did land.
         *
         * A Person created on this device and never sent folds away entirely.
         */
        /** What waits on a removed row can never be sent, so it becomes a
         * refusal in the same transaction.
         * @param {PrksIntentRequest} request
         * @param {readonly PrksStoredOperation[]} rows
         * @param {readonly PrksStoredOperation[]} owned
         * @returns {Promise<void>}
         */
        async function foldAway(request, rows, owned) {
            const removed = new Set(owned.map(r => r.op_id));
            const marked = new Set();
            for (const row of owned) {
                for (const doomed of unresolvedDependentClosure(rows, row.op_id)) {
                    if (removed.has(doomed.op_id) || marked.has(doomed.op_id) ||
                        doomed.status === STATUS_CONFLICT) continue;
                    marked.add(doomed.op_id);
                    await request(STORE_OPERATIONS, s => s.put(Object.assign({}, doomed, {
                        status: STATUS_CONFLICT, last_error: null,
                        server_result: { code: DEPENDENCY_FAILED },
                    })));
                }
            }
            for (const row of owned) {
                await request(STORE_OPERATIONS, s => s.delete(row.op_id));
            }
            if (marked.size || owned.some(r => r.status === STATUS_CONFLICT)) request.conflictsChanged();
        }

        /** Folds a Work or Concept the server never heard of. A Project link
         * to it links nothing, so the link goes too.
         * @param {PrksIntentRequest} request
         * @param {readonly PrksStoredOperation[]} rows
         * @param {readonly PrksStoredOperation[]} owned
         * @returns {Promise<void>}
         */
        function foldAwayWithLinks(request, rows, owned) {
            const removed = new Set(owned);
            for (const row of owned) {
                for (const waiting of unresolvedDependentClosure(rows, row.op_id)) {
                    if (waiting.entity_type === 'project-link') removed.add(waiting);
                }
            }
            return foldAway(request, rows, [...removed]);
        }

        /**
         * @param {unknown} personId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deletePerson(personId, label) {
            if (!isNonBlankString(personId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid person.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingPerson(rows, personId);
                    const already = mine.find(r => r.operation === 'DELETE_PERSON');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_PERSON');
                    if (foldable(rows, mine, creation)) {
                        await foldAway(request, rows, mine);
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (neverSent(row) && row.operation !== 'CREATE_PERSON') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_PERSON', entity_type: 'person',
                        entity_id: personId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} workId
         * @param {string} verb
         * @returns {void}
         */
        function assertWorkIsNotBeingDeleted(rows, workId, verb) {
            const pendingDelete = (rows || []).find(r => r && r.operation === 'DELETE_WORK' &&
                r.entity_id === workId && r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This file is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * The payload of a new video Work, or of one without a file (`source: null`).
         *
         * PDF / binary construction is refused here: that path stays on
         * `POST /api/works` until durable Blob storage exists. Source identity
         * uses the same intent form as `SET_WORK_SOURCE` (`{kind, url}`).
         * @param {unknown} input
         */
        function canonicalWorkCreatePayload(input) {
            const src = isPlainObject(input) ? input : {};
            const sourceIn = isPlainObject(src.source) ? src.source : null;
            const withoutFile = src.source === null;
            if (!withoutFile && (!sourceIn || sourceIn.kind !== 'video' || typeof sourceIn.url !== 'string')) {
                throw localStoreError('invalid_envelope', 'A video file needs the address of a video.');
            }
            let canonicalSource = null;
            let keepsDocType = false;
            if (!sourceIn) {
                /* no source to read */
            } else if (typeof root.prksCanonicalWorkSource === 'function') {
                const parsed = root.prksCanonicalWorkSource(sourceIn.url);
                if (parsed && parsed.source_url) {
                    canonicalSource = { kind: 'video', url: parsed.source_url };
                    keepsDocType = !!root.prksVideoSites && root.prksVideoSites.videoKeepsDocType(parsed.provider);
                }
            }
            if (!withoutFile && !canonicalSource) {
                throw localStoreError('invalid_envelope', 'Enter the address of a video.');
            }
            const status = (src.status == null ? 'Not Started' : String(src.status)).trim() ||
                'Not Started';
            const statuses = root.PRKS_WORK_STATUSES ||
                ['Not Started', 'Planned', 'In Progress', 'Completed', 'Paused'];
            if (statuses.indexOf(status) === -1) {
                throw localStoreError('invalid_envelope', 'Invalid status.');
            }
            const rolesIn = Array.isArray(src.roles) ? src.roles : [];
            const roles = [];
            const seen = Object.create(null);
            for (let i = 0; i < rolesIn.length; i += 1) {
                const entry = rolesIn[i];
                if (!isPlainObject(entry) || !isNonBlankString(entry.person_id) ||
                    !isNonBlankString(entry.role_type)) {
                    throw localStoreError('invalid_envelope', 'Invalid role.');
                }
                const credit = entry.credit_name == null ? '' : String(entry.credit_name);
                const key = entry.person_id + '\0' + entry.role_type;
                if (seen[key]) continue;
                seen[key] = true;
                roles.push({
                    person_id: entry.person_id.trim(),
                    role_type: entry.role_type,
                    credit_name: credit,
                });
            }
            const str = (/** @type {string} */ name) => (src[name] == null ? '' : String(src[name]));
            const payload = {
                title: str('title'),
                status: status,
                doc_type: withoutFile ? str('doc_type') || 'article' : keepsDocType && str('doc_type') || 'online',
                abstract: str('abstract'),
                author_text: str('author_text'),
                year: str('year'),
                published_date: str('published_date'),
                urldate: str('urldate'),
                private_notes: str('private_notes'),
                thumb_url: str('thumb_url'),
                source: canonicalSource,
                folder_id: str('folder_id').trim(),
                playlist_id: str('playlist_id').trim(),
                roles: roles,
            };
            const more = withoutFile ? WORK_REFERENCE_FIELDS : keepsDocType ? WORK_PUBLICATION_FIELDS : [];
            return Object.assign(payload, Object.fromEntries(more.map(name => [name, str(name)])));
        }

        /**
         * Create a Work (a video, or one without a file) under a client-minted `W-` id.
         *
         * Optional `options.tags` is an array of `{id, name?}` specs. Selected
         * Tags become ordinary `ADD_WORK_TAG` ops in the SAME transaction as
         * `CREATE_WORK`, each depending on the new create (and on any pending
         * `CREATE_TAG` for that Tag). Sync must not wake until this Promise
         * settles — otherwise create could retire before dependents exist.
         * `options.people` are new People the roles name by `id`: they are
         * created in that transaction too, so none exists without the Work.
         *
         * PDF / binary construction is refused here: that path stays on
         * `POST /api/works` until durable Blob storage exists. Source identity
         * uses the same intent form as `SET_WORK_SOURCE` (`{kind, url}`).
         *
         * Returns `{ create, tags }` after the whole batch commits.
         * @param {unknown} fields
         * @param {{tags?: unknown, people?: unknown}} [options]
         * @returns {Promise<{create: PrksStoredOperation, tags: PrksStoredOperation[]}>}
         */
        function createWork(fields, options) {
            let payload;
            try {
                payload = canonicalWorkCreatePayload(fields);
            } catch (e) {
                return Promise.reject(e);
            }
            const tagSpecs = options && Array.isArray(options.tags) ? options.tags : [];
            const newPeople = options && Array.isArray(options.people) ? options.people : [];
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    for (const person of newPeople) rows.push(await insertPersonIn(request, person));
                    const deps = [];
                    if (payload.folder_id) {
                        assertFolderIsNotBeingDeleted(rows, payload.folder_id, 'filed into');
                        const folderOp = folderCreationDependency(rows, payload.folder_id,
                            'a file cannot be created inside it');
                        if (folderOp) deps.push(folderOp.op_id);
                    }
                    if (payload.playlist_id) {
                        assertPlaylistIsNotBeingDeleted(rows, payload.playlist_id, 'added to');
                        const playlistOp = playlistCreationDependency(rows, payload.playlist_id,
                            'a file cannot be added to it');
                        if (playlistOp) deps.push(playlistOp.op_id);
                    }
                    for (let i = 0; i < payload.roles.length; i += 1) {
                        const personId = payload.roles[i].person_id;
                        assertPersonIsNotBeingDeleted(rows, personId, 'credited on a file');
                        const personOp = personCreationDependency(rows, personId,
                            'they cannot be credited on a new file');
                        // One Person can hold several roles; an envelope names each prerequisite once.
                        if (personOp && !deps.includes(personOp.op_id)) deps.push(personOp.op_id);
                    }
                    /* Validate every selected Tag BEFORE inserting CREATE_WORK
                     * so a doomed Tag cannot leave a half-committed Work. */
                    const normalizedTags = [];
                    const seenTag = Object.create(null);
                    for (let i = 0; i < tagSpecs.length; i += 1) {
                        const spec = tagSpecs[i];
                        const tagId = spec && spec.id;
                        if (!isNonBlankString(tagId)) {
                            throw localStoreError('invalid_envelope', 'Invalid tag.');
                        }
                        if (seenTag[tagId]) continue;
                        seenTag[tagId] = true;
                        assertTagIsNotBeingDeleted(rows, tagId, 'attached');
                        assertTagIsNotBeingMerged(rows, tagId, 'attached');
                        const tagCreateOp = tagCreationDependency(rows, tagId,
                            'it cannot be attached to a new file');
                        normalizedTags.push({
                            id: tagId,
                            name: spec && typeof spec.name === 'string' ? spec.name : '',
                            tagCreateOp: tagCreateOp,
                        });
                    }
                    const createOp = await insertEnvelopeIn(request, {
                        operation: 'CREATE_WORK', entity_type: 'work',
                        entity_id: generateEntityId('W', uuid),
                        payload: payload, base_revision: null,
                        depends_on: deps,
                    }, null);
                    await putWorkLifecycleIn(request, createOp.entity_id, WORK_LIFECYCLE_CREATE,
                        createOp.op_id);
                    rows.push(createOp);
                    const tagOps = [];
                    for (let i = 0; i < normalizedTags.length; i += 1) {
                        const entry = normalizedTags[i];
                        const depends = [createOp.op_id];
                        if (entry.tagCreateOp) depends.push(entry.tagCreateOp.op_id);
                        const tagContext = entry.name
                            ? { tag: { id: entry.id, name: entry.name } }
                            : null;
                        const tagOp = await insertEnvelopeIn(request, {
                            operation: 'ADD_WORK_TAG', entity_type: 'work',
                            entity_id: createOp.entity_id,
                            payload: { tag_id: entry.id },
                            base_revision: 0, depends_on: depends,
                        }, tagContext);
                        tagOps.push(tagOp);
                        rows.push(tagOp);
                    }
                    setResult({ create: createOp, tags: tagOps });
                });
        }

        /**
         * Delete a Work without deleting independent Argument/Stance authorship.
         *
         * An unsent Argument creation or sources replacement that cites this
         * Work is a separate user decision. Only the citation is cancelled;
         * its name, body, targets, other sources and dependent edits survive.
         * An envelope is changed in place ONLY while still pending and never
         * attempted: retaining its id keeps dependent operations valid. A
         * possibly-sent envelope remains immutable and the Work deletion waits
         * for its result so the server can remove the citation afterwards.
         *
         * An acknowledged Argument's source replacement is ordered before
         * deleting the Work: otherwise Work deletion can advance the source
         * revision before the replacement applies, creating a false conflict.
         * All writes and the deletion marker share this IndexedDB transaction.
         * @param {unknown} workId
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteWork(workId) {
            if (!isNonBlankString(workId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid file.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingWork(rows, workId);
                    const already = mine.find(r => r.operation === 'DELETE_WORK');
                    if (already) {
                        /* Only a delete that still awaits the server may own
                         * the tombstone. A conflicted/terminal DELETE must not
                         * recreate a marker that conflict clearing removed. */
                        if (deletionAwaitsServer(already)) {
                            await putWorkLifecycleIn(request, workId, WORK_LIFECYCLE_DELETE,
                                already.op_id);
                        }
                        setResult(already);
                        return;
                    }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_WORK');
                    const foldCreate = !!creation && neverSent(creation) && mine.every(neverSent);
                    const waitFor = [];
                    /** @type {PrksStoredOperation[]} */
                    const folded = [];
                    const namedByWaitingCapture = (/** @type {PrksStoredOperation} */ row) =>
                        PDF_ANNOTATION_OPERATIONS.indexOf(row.operation) !== -1 && neverSent(row) &&
                        rows.some(r => r.status !== STATUS_ACKNOWLEDGED && r.status !== STATUS_CONFLICT &&
                            capturesAnnotation(r, workId, row.payload.annotation_id, row.payload.asset_id));
                    /* The citations go first: without the Work, none of them
                     * waits for a capture that is folded away below. */
                    const captures = new Set(mine.filter(r => r.operation === 'CREATE_PASSAGE').map(r => r.op_id));
                    for (const [index, row] of rows.entries()) {
                        if (mine.indexOf(row) === -1 || !neverSent(row) || !Array.isArray(row.payload.sources) ||
                            (row.operation !== 'CREATE_ARGUMENT' && row.operation !== 'SET_ARGUMENT_SOURCES')) continue;
                        const sources = row.payload.sources.filter((/** @type {unknown} */ s) =>
                            !isPlainObject(s) || s.work_id !== workId);
                        /* Preserve the original op_id and all dependents: the
                         * coordinator cannot claim this row concurrently with
                         * the same IndexedDB readwrite transaction. */
                        /* An existing Argument's source revision must
                         * settle before Work deletion. Once the deleted
                         * Work has been removed from payload.sources,
                         * retain a local-only ordering marker on the
                         * source op, not a hard success prerequisite on
                         * DELETE_WORK. The source can conflict or be
                         * coalesced, and Work deletion remains valid. */
                        /** @type {Record<string, unknown>} */
                        const context = Object.assign({}, row.local_context);
                        if (!foldCreate && row.operation === 'SET_ARGUMENT_SOURCES') {
                            const ids = Array.isArray(context.pending_work_deletions)
                                ? context.pending_work_deletions.slice() : [];
                            if (ids.indexOf(workId) === -1) ids.push(workId);
                            context.pending_work_deletions = ids;
                        }
                        const next = Object.assign({}, row, {
                            payload: Object.assign({}, row.payload, { sources: sources }),
                            depends_on: (row.depends_on || []).filter(id => !captures.has(id)),
                            local_context: Object.keys(context).length ? context : row.local_context,
                        });
                        await request(STORE_OPERATIONS, s => s.put(next));
                        rows[index] = next;
                    }
                    for (const row of mine) {
                        /* Possibly-sent envelopes stay immutable. The Work
                         * delete handler orders itself after those still
                         * referencing this Work in the live queue. */
                        if (row.operation === 'CREATE_ARGUMENT' || row.operation === 'SET_ARGUMENT_SOURCES') continue;
                        if (foldCreate) {
                            folded.push(row);
                            if (row.entity_type === 'passage') {
                                folded.push(...unresolvedDependentClosure(rows, row.op_id));
                            }
                            continue;
                        }
                        /* A refused deletion must leave these writes intact,
                         * so they stay and are sent first. The delete handler
                         * waits for their answers: a refused one must not
                         * hold the deletion, so they are not in depends_on. */
                        if (row.entity_type === 'passage' || namedByWaitingCapture(row)) continue;
                        if (neverSent(row) && row.operation !== 'CREATE_WORK') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    if (foldCreate) {
                        await foldAwayWithLinks(request, rows, folded);
                        await clearWorkLifecycleIn(request, workId);
                        setResult(null);
                        return;
                    }
                    const op = await insertEnvelopeIn(request, {
                        operation: 'DELETE_WORK', entity_type: 'work',
                        entity_id: workId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, null);
                    await putWorkLifecycleIn(request, workId, WORK_LIFECYCLE_DELETE, op.op_id);
                    setResult(op);
                });
        }

        /* ---- Folders: construction, fields, filing, deletion ---- */

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} folderId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function folderCreationDependency(rows, folderId, consequence) {
            return creationDependency(rows, 'CREATE_FOLDER', 'folder', folderId,
                'This folder could not be created on the server, so ' + consequence + '.');
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} folderId
         * @param {string} verb
         * @returns {void}
         */
        function assertFolderIsNotBeingDeleted(rows, folderId, verb) {
            const pendingDelete = (rows || []).find(r => r && r.operation === 'DELETE_FOLDER' &&
                r.entity_id === folderId && r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This folder is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createFolder(fields) {
            const payload = canonicalFolderPayload(fields);
            if (!payload.title) payload.title = 'Untitled Folder'; // i18n-exempt: the stored default title
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    /* A folder created INSIDE one this device also created
                     * waits for it: the server validates the hierarchy, and a
                     * parent it has never heard of is a refusal rather than a
                     * tree. */
                    const parentOp = payload.parent_id
                        ? folderCreationDependency(rows, payload.parent_id,
                            'a folder cannot be created inside it')
                        : null;
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_FOLDER', entity_type: 'folder',
                        entity_id: generateEntityId('F', uuid),
                        payload: payload, base_revision: null,
                        depends_on: parentOp ? [parentOp.op_id] : [],
                    }, null));
                });
        }

        /**
         * One Save, however many of a folder's fields it touched.
         *
         * `expected` (optional) names, per field, the unsettled row the caller
         * owns: its op id, or null for none. A field it names may replace only
         * that row; any other unsettled row of the field is someone else's
         * intent and makes the save `scope_busy` (`prksBusyForeign`), checked
         * in this transaction so no read before it can race. Fields it does
         * not name keep coalescing over a never-sent row as before.
         * @param {unknown} folderId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {Readonly<Record<string, string | null>>} [expected]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function saveFolderFields(folderId, changes, base, expected) {
            if (!isNonBlankString(folderId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid folder save.'));
            }
            if (expected !== undefined && !isPlainObject(expected)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid folder save.'));
            }
            const owns = expected || {};
            for (const field of Object.keys(owns)) {
                if (owns[field] !== null && !isNonBlankString(owns[field])) {
                    return Promise.reject(localStoreError('invalid_envelope', 'Invalid folder save.'));
                }
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (FOLDER_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable folder field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertFolderIsNotBeingDeleted(rows, folderId, 'edited');
                    const createOp = folderCreationDependency(rows, folderId,
                        'it cannot be edited');
                    const written = [];
                    for (const field of Object.keys(changes)) {
                        const desired = changes[field];
                        const observed = base[field];
                        const existing = rows.find(r => r.operation === 'SET_FOLDER_FIELD' &&
                            r.entity_type === 'folder' && r.entity_id === folderId &&
                            r.payload.field === field && r.status !== STATUS_ACKNOWLEDGED);
                        if (existing) {
                            const foreign = Object.prototype.hasOwnProperty.call(owns, field) &&
                                owns[field] !== existing.op_id;
                            if (foreign || existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                                /* Names the row holding the field, so a caller can
                                 * tell one in flight from one that needs resolution,
                                 * and its own row from someone else's. */
                                throw Object.assign(localStoreError('scope_busy',
                                    'This field is syncing or needs resolution.'), {
                                    prksBusyOpId: existing.op_id,
                                    prksBusyStatus: existing.status,
                                    prksBusyForeign: foreign,
                                });
                            }
                            if (existing.payload.value === desired) {
                                written.push(existing);
                                continue;
                            }
                            await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        }
                        if (desired === observed.value) continue;
                        const parentOp = field === 'parent_id' && desired
                            ? folderCreationDependency(rows, desired,
                                'nothing can be moved into it')
                            : null;
                        written.push(await insertEnvelopeIn(request, {
                            operation: 'SET_FOLDER_FIELD', entity_type: 'folder',
                            entity_id: folderId, payload: { field, value: desired },
                            base_revision: observed.revision,
                            depends_on: [createOp, parentOp].filter(op => op !== null)
                                .map(op => op.op_id),
                        }, null));
                    }
                    setResult(written);
                });
        }

        /**
         * "This Work is now filed in that folder", coalescing.
         *
         * A Work is in at most ONE folder, so this is a scalar on the Work and
         * `''` means "in no folder". Filing it back where it already was leaves
         * no intent at all. `observed` is `{folder_id, revision}`.
         * @param {unknown} workId
         * @param {string} folderId
         * @param {{folder_id: string, revision: number}} observed
         * @param {Readonly<Record<string, unknown>> | null} [localContext]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setWorkFolder(workId, folderId, observed, localContext) {
            if (!isNonBlankString(workId) || typeof folderId !== 'string' ||
                !isPlainObject(observed) || typeof observed.folder_id !== 'string' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid filing.'));
            }
            const desired = folderId.trim();
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertWorkIsNotBeingDeleted(rows, workId, 'filed');
                    if (desired) assertFolderIsNotBeingDeleted(rows, desired, 'filed into');
                    const existing = rows.find(r => r.operation === 'SET_WORK_FOLDER' &&
                        r.entity_type === 'work' && r.entity_id === workId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This file\u2019s folder is syncing or needs resolution.');
                        }
                        if (existing.payload.folder_id === desired) { setResult(existing); return; }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    if (desired === observed.folder_id) { setResult(null); return; }
                    const createOp = desired
                        ? folderCreationDependency(rows, desired, 'nothing can be filed in it')
                        : null;
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_WORK_FOLDER', entity_type: 'work', entity_id: workId,
                        payload: { folder_id: desired }, base_revision: observed.revision,
                        depends_on: createOp ? [createOp.op_id] : [],
                    }, localContext || null));
                });
        }

        /**
         * Delete a folder, cancelling what was never sent.
         *
         * The same rule every other destruction uses. A Work this device had
         * filed INTO the folder counts as naming it: sending "file it here"
         * immediately before "delete this" asks the server to do work the next
         * operation destroys -- and would make the deletion fail, because a
         * folder holding files is protected.
         * @param {unknown} folderId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteFolder(folderId, label) {
            if (!isNonBlankString(folderId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid folder.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingFolder(rows, folderId);
                    const already = mine.find(r => r.operation === 'DELETE_FOLDER');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_FOLDER');
                    if (foldable(rows, mine, creation)) {
                        await foldAway(request, rows, mine);
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (neverSent(row) && row.operation !== 'CREATE_FOLDER') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_FOLDER', entity_type: 'folder',
                        entity_id: folderId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /* ---- Positions: construction, fields, deletion ---- */

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} positionId
         * @param {string} verb
         * @returns {void}
         */
        function assertPositionIsNotBeingDeleted(rows, positionId, verb) {
            const pendingDelete = (rows || []).find(r => r &&
                r.operation === 'DELETE_POSITION' && r.entity_id === positionId &&
                r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This position is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * Construct a Position under an id this device mints.
         *
         * Permanent and distributed, so a Position created offline can be the
         * target of an Argument before any server has heard of either.
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createPosition(fields) {
            const src = isPlainObject(fields) ? fields : {};
            const name = src.name == null ? '' : String(src.name).trim();
            const description = src.description == null ? '' : String(src.description);
            if (!name) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'A position needs a name.'));
            }
            return runIntent(
                async (request, setResult) => {
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_POSITION', entity_type: 'position',
                        entity_id: generateEntityId('P', uuid),
                        payload: { name: name, description: description },
                        base_revision: null,
                    }, null));
                });
        }

        /** One Save, however many of a Position's fields it touched.
         * @param {unknown} positionId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {Readonly<Record<string, string | null>>} [expected] the unsent
         *   row a field was measured on, or `null` for none; another row refuses the save
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function savePositionFields(positionId, changes, base, expected) {
            if (!isNonBlankString(positionId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid position save.'));
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (POSITION_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable position field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            if (typeof changes.name === 'string' && !changes.name.trim()) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'A position needs a name.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertPositionIsNotBeingDeleted(rows, positionId, 'edited');
                    const createOp = positionCreationDependency(rows, positionId,
                        'it cannot be edited');
                    const written = [];
                    for (const field of Object.keys(changes)) {
                        const desired = changes[field];
                        const observed = base[field];
                        const existing = rows.find(r => r.operation === 'SET_POSITION_FIELD' &&
                            r.entity_type === 'position' && r.entity_id === positionId &&
                            r.payload.field === field && r.status !== STATUS_ACKNOWLEDGED);
                        if (expected && expected[field] !== undefined &&
                            expected[field] !== (existing ? existing.op_id : null)) {
                            throw Object.assign(localStoreError('scope_busy',
                                'This field changed since the editor read it.'), { prksBusyForeign: true });
                        }
                        if (existing) {
                            if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                                throw localStoreError('scope_busy',
                                    'This field is syncing or needs resolution.');
                            }
                            if (existing.payload.value === desired) {
                                written.push(existing);
                                continue;
                            }
                            await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        }
                        if (desired === observed.value) continue;
                        written.push(await insertEnvelopeIn(request, {
                            operation: 'SET_POSITION_FIELD', entity_type: 'position',
                            entity_id: positionId, payload: { field, value: desired },
                            base_revision: observed.revision,
                            depends_on: createOp ? [createOp.op_id] : [],
                        }, null));
                    }
                    setResult(written);
                });
        }

        /**
         * Delete a Position, cancelling what was never sent.
         *
         * The server protects a Position an Argument still targets, so a
         * deletion here is a tombstone: if it is refused, the Position comes
         * back.
         * @param {unknown} positionId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deletePosition(positionId, label) {
            if (!isNonBlankString(positionId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid position.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingPosition(rows, positionId);
                    const already = mine.find(r => r.operation === 'DELETE_POSITION');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_POSITION');
                    if (foldable(rows, mine, creation)) {
                        await foldAway(request, rows, mine);
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (neverSent(row) && row.operation !== 'CREATE_POSITION') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_POSITION', entity_type: 'position',
                        entity_id: positionId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /* ---- Notes: construction, title, text, deletion ---- */

        /** The server refuses a lone surrogate, so none is queued.
         * @param {string} text */
        const wellFormedText = text => text.replace(/\p{Surrogate}/gu, '\ufffd');

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} noteId
         * @returns {PrksStoredOperation[]}
         */
        const operationsNamingNote = (rows, noteId) => rows.filter(row => row.status !== STATUS_ACKNOWLEDGED &&
            row.entity_type === 'note' && row.entity_id === noteId);

        /**
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createNote(fields) {
            const src = isPlainObject(fields) ? fields : {};
            const title = serverReading(wellFormedText(String(src.title == null ? '' : src.title)), 'words');
            const text = wellFormedText(String(src.text == null ? '' : src.text));
            return runIntent(async (request, setResult) => {
                setResult(await insertEnvelopeIn(request, {
                    operation: 'CREATE_NOTE', entity_type: 'note', entity_id: generateEntityId('N', uuid),
                    payload: { title, text }, base_revision: null,
                }, null));
            });
        }

        /**
         * One Save of the title or the text. It replaces only a change that was
         * never sent; `null` when the note already holds the value.
         * @param {unknown} noteId
         * @param {unknown} field
         * @param {unknown} value
         * @param {PrksObservedField} observed
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function saveNoteField(noteId, field, value, observed) {
            if (!isNonBlankString(noteId) || (field !== 'title' && field !== 'text') || typeof value !== 'string') {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid note save.'));
            }
            /* A null value: the text of that revision is not known any more. */
            if (!isPlainObject(observed) || (observed.value !== null && typeof observed.value !== 'string') ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid observed note state.'));
            }
            const stored = (/** @type {string} */ raw) =>
                field === 'title' ? serverReading(wellFormedText(raw), 'words') : wellFormedText(raw);
            const desired = stored(value);
            if (field === 'text' && utf8ByteLength(desired) > WORK_RESEARCH_NOTE_BYTES) {
                return Promise.reject(localStoreError('payload_too_large', 'Note exceeds byte limit.'));
            }
            return runIntent(async (request, setResult) => {
                const mine = operationsNamingNote(await request(STORE_OPERATIONS, s => s.getAll()), noteId);
                if (mine.some(row => row.operation === 'DELETE_NOTE' && row.status !== STATUS_CONFLICT)) {
                    throw localStoreError('entity_deleted', 'This note is being deleted, so it cannot be edited.');
                }
                const createOp = creationDependency(mine, 'CREATE_NOTE', 'note', noteId,
                    'This note could not be created on the server, so it cannot be edited.');
                const changes = mine.filter(row => row.operation === 'SET_NOTE_FIELD' && row.payload.field === field);
                await replaceRefusedEdits(request, mine, changes.filter(refusedEdit));
                const active = changes.filter(row => !refusedEdit(row));
                const existing = active[0];
                if (active.length > 1 || (existing && (existing.status !== STATUS_PENDING || existing.attempt_count > 0))) {
                    throw localStoreError('scope_busy', 'Note is syncing or needs resolution.');
                }
                if (existing) {
                    if (existing.payload.value === desired) { setResult(existing); return; }
                    await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                }
                if (observed.value !== null && desired === stored(observed.value)) { setResult(null); return; }
                setResult(await insertEnvelopeIn(request, {
                    operation: 'SET_NOTE_FIELD', entity_type: 'note', entity_id: noteId,
                    payload: { field, value: desired }, base_revision: observed.revision,
                    depends_on: createOp ? [createOp.op_id] : [],
                }, null));
            });
        }

        /**
         * Delete a Note; one the server never heard of folds away with its Project links.
         * Only the creation must succeed first. An edit that was sent must only be
         * answered: the family's `readyToSend` waits for it.
         * @param {unknown} noteId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteNote(noteId, label) {
            if (!isNonBlankString(noteId)) return Promise.reject(localStoreError('invalid_envelope', 'Invalid note.'));
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const mine = operationsNamingNote(rows, noteId);
                const already = mine.find(row => row.operation === 'DELETE_NOTE');
                if (already && already.status !== STATUS_CONFLICT) { setResult(already); return; }
                const creation = mine.find(row => row.operation === 'CREATE_NOTE');
                if (creation && mine.every(neverApplied)) {
                    await foldAwayWithLinks(request, rows, mine);
                    setResult(null);
                    return;
                }
                const waitFor = [];
                for (const row of mine) {
                    if (row.operation === 'CREATE_NOTE') {
                        waitFor.push(row.op_id);
                    } else if (row === already || (row.status === STATUS_PENDING && !row.attempt_count)) {
                        await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                    }
                }
                if (already) request.conflictsChanged();
                setResult(await insertEnvelopeIn(request, {
                    operation: 'DELETE_NOTE', entity_type: 'note', entity_id: noteId, payload: {},
                    base_revision: null, depends_on: waitFor,
                }, deleteContext(label)));
            });
        }

        /* ---- Passages: capture, title, deletion ---- */

        /** @param {string} message @returns {Error} */
        const passageRefusal = message => localStoreError('invalid_envelope', message);

        /**
         * @param {unknown} raw
         * @param {number} max
         * @param {string} name
         * @returns {string}
         */
        function passageText(raw, max, name) {
            const text = raw == null ? '' : raw;
            if (typeof text !== 'string' || RESEARCH_CONTROL.test(text) || Array.from(text).length > max) {
                throw passageRefusal('The ' + name + ' cannot be saved as it is.');
            }
            return text;
        }

        /** The title as the server stores it.
         * @param {unknown} raw
         * @returns {string}
         */
        function passageTitle(raw) {
            const text = raw == null ? '' : raw;
            if (typeof text !== 'string' || PASSAGE_LINE_CONTROL.test(text.replace(/[\t\n\r]/g, ' '))) {
                throw passageRefusal('The title cannot be saved as it is.');
            }
            const title = serverReading(text, 'words');
            if (Array.from(title).length > PASSAGE_TITLE_MAX) throw passageRefusal(NAME_TOO_LONG);
            return title;
        }

        /** @param {Record<string, unknown>} detail @returns {boolean} */
        function isPlaceInBook(detail) {
            const start = detail.start;
            const end = detail.end;
            return typeof start === 'number' && typeof end === 'number' && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
                start >= 0 && start < end && end <= PASSAGE_SECTION_CHARS_MAX &&
                Object.keys(detail).every(name => name === 'start' || name === 'end' || PASSAGE_PLACE_TEXTS.indexOf(name) !== -1) &&
                PASSAGE_PLACE_TEXTS.every(name => {
                    const text = detail[name] === undefined ? '' : detail[name];
                    return typeof text === 'string' && !PASSAGE_LINE_CONTROL.test(text) && Array.from(text).length <= PASSAGE_PLACE_TEXT_MAX;
                });
        }

        /**
         * @param {unknown} raw
         * @param {number} first
         * @param {number} last
         * @returns {Array<{page_index: number, rects: number[][]}>}
         */
        function passageGeometry(raw, first, last) {
            const refusal = passageRefusal('The marked area of this Passage is not valid.');
            if (!Array.isArray(raw) || !raw.length) throw refusal;
            let total = 0;
            let previous = -1;
            const out = raw.map(function (entry) {
                if (!isPlainObject(entry) || Object.keys(entry).length !== 2) throw refusal;
                const page = entry.page_index;
                const rects = entry.rects;
                if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < first || page > last ||
                    page <= previous || !Array.isArray(rects) || !rects.length) throw refusal;
                previous = page;
                total += rects.length;
                if (total > PASSAGE_RECTS_MAX) throw refusal;
                return { page_index: page, rects: rects.map(function (rect) {
                    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(value =>
                        typeof value === 'number' && Number.isFinite(value) &&
                        Math.abs(value) <= PASSAGE_COORDINATE_MAX)) throw refusal;
                    // The server compares the corners after it rounds them.
                    const sent = rect.map(roundLikePython3);
                    if (sent[0] >= sent[2] || sent[1] >= sent[3]) throw refusal;
                    return sent;
                }) };
            });
            if (out[0].page_index !== first || out[out.length - 1].page_index !== last) throw refusal;
            return out;
        }

        /**
         * Python's `round(value, 3)`: the exact binary value, halves to even.
         * Only a multiple of 1/16 can lie exactly halfway between thousandths.
         * @param {number} value
         * @returns {number}
         */
        function roundLikePython3(value) {
            const sixteenths = value * 16;
            if (Number.isInteger(sixteenths) && Math.abs(sixteenths) % 2 === 1) {
                const below = Math.floor(value * 1000);
                return (below % 2 === 0 ? below : below + 1) / 1000 + 0;
            }
            return Number(value.toFixed(3)) + 0;
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} passageId
         * @returns {PrksStoredOperation[]}
         */
        function operationsNamingPassage(rows, passageId) {
            return rows.filter(row => !!row && row.status !== STATUS_ACKNOWLEDGED &&
                row.entity_type === 'passage' && row.entity_id === passageId);
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} passageId
         * @param {string} verb
         * @returns {void}
         */
        function assertPassageIsNotBeingDeleted(rows, passageId, verb) {
            if (operationsNamingPassage(rows, passageId).some(row => row.operation === 'DELETE_PASSAGE')) {
                throw localStoreError('entity_deleted',
                    'This Passage is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} passageId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function passageCreationDependency(rows, passageId, consequence) {
            return creationDependency(rows, 'CREATE_PASSAGE', 'passage', passageId,
                'This Passage could not be recorded on the server, so ' + consequence + '.');
        }

        /** Refuses a capture from an annotation that will not exist on the server.
         * The capture names no annotation write: an edit replaces an unsent
         * write, so the family's `readyToSend` orders the capture instead.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} workId
         * @param {string} annotationId
         * @param {unknown} assetId
         * @returns {void}
         */
        function assertAnnotationCanBeQuoted(rows, workId, annotationId, assetId) {
            const mine = rows.filter(row => !!row && row.entity_type === 'work' && row.entity_id === workId &&
                PDF_ANNOTATION_OPERATIONS.indexOf(row.operation) !== -1 &&
                row.payload.annotation_id === annotationId && sameAnnotationFile(row.payload.asset_id, assetId) &&
                !dependencySucceeded(row));
            if (mine.some(row => row.operation === 'DELETE_PDF_ANNOTATION')) {
                throw localStoreError('entity_deleted',
                    'This annotation is being deleted, so no Passage can be made from it.');
            }
            if (mine.some(row => row.status === STATUS_CONFLICT || dependencyTerminallyFailed(row))) {
                throw localStoreError('dependency_failed',
                    'This annotation could not be saved on the server, so no Passage can be made from it.');
            }
        }

        /**
         * Record a capture under an id this device mints.
         *
         * The payload is every key the server takes. The Work and the page
         * labels the device showed stay in the local context: the server
         * derives its own.
         * @param {unknown} capture
         * @returns {Promise<PrksStoredOperation>}
         */
        function createPassage(capture) {
            let envelope;
            try { envelope = passageEnvelope(capture); } catch (error) { return Promise.reject(error); }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                setResult(await queuePassageIn(request, rows, envelope, generateEntityId('PS', uuid)));
            });
        }

        /**
         * The checked payload of a capture and the context the device showed.
         * Throws the refusal of a capture the server would refuse.
         * @param {unknown} capture
         * @returns {{payload: Record<string, unknown>, shown: {work_id: string, page_label_start: string, page_label_end: string}}}
         */
        function passageEnvelope(capture) {
            const src = isPlainObject(capture) ? capture : {};
            const first = src.page_index_start;
            const last = src.page_index_end;
            const detail = src.capture_detail == null ? {} : src.capture_detail;
            const version = src.base_document_version;
            if (!isNonBlankString(src.work_id) || !isNonBlankString(src.asset_id) ||
                typeof version !== 'string' || !version || PASSAGE_LINE_CONTROL.test(version) ||
                typeof first !== 'number' || typeof last !== 'number' ||
                !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
                first < 0 || last < first || last - first >= PASSAGE_PAGES_MAX ||
                typeof src.capture_method !== 'string' ||
                PASSAGE_CAPTURE_METHODS.indexOf(src.capture_method) === -1 ||
                !isPlainObject(detail) || jsonByteLength(detail) > PASSAGE_DETAIL_BYTES_MAX ||
                !(src.capture_method === 'reader_text' ? first === last && isPlaceInBook(detail) : !Object.keys(detail).length) ||
                (src.annotation_id != null && !isNonBlankString(src.annotation_id)) ||
                (src.corrects_passage_id != null && !isNonBlankString(src.corrects_passage_id))) {
                throw passageRefusal('This Passage cannot be saved as it is.');
            }
            const quote = passageText(src.quote, PASSAGE_QUOTE_MAX, 'quote');
            if (!pyStrip(quote)) throw passageRefusal('A Passage needs a quote.');
            /** @type {Record<string, unknown>} */
            const payload = {
                asset_id: src.asset_id, base_document_version: version,
                page_index_start: first, page_index_end: last, quote: quote,
                prefix: passageText(src.prefix, PASSAGE_CONTEXT_MAX, 'text before the quote'),
                suffix: passageText(src.suffix, PASSAGE_CONTEXT_MAX, 'text after the quote'),
                title: passageTitle(src.title),
                geometry: src.capture_method === 'reader_text' ? [] : passageGeometry(src.geometry, first, last),
                capture_method: src.capture_method, capture_detail: Object.assign({}, detail),
                annotation_id: src.annotation_id == null ? null : src.annotation_id,
                corrects_passage_id: src.corrects_passage_id == null ? null : src.corrects_passage_id,
            };
            const labels = {
                page_label_start: src.page_label_start == null ? '' : String(src.page_label_start),
                page_label_end: src.page_label_end == null ? '' : String(src.page_label_end),
            };
            const shown = jsonByteLength(labels) > PASSAGE_LABEL_HINTS_BYTES_MAX
                ? { work_id: src.work_id, page_label_start: '', page_label_end: '' }
                : Object.assign({ work_id: src.work_id }, labels);
            return { payload: payload, shown: shown };
        }

        /**
         * @param {PrksIntentRequest} request
         * @param {readonly PrksStoredOperation[]} rows
         * @param {{payload: Record<string, unknown>, shown: {work_id: string, page_label_start: string, page_label_end: string}}} envelope
         * @param {string} passageId
         * @returns {Promise<PrksStoredOperation>}
         */
        async function queuePassageIn(request, rows, envelope, passageId) {
            const payload = envelope.payload;
            const shown = envelope.shown;
            assertWorkIsNotBeingDeleted(rows, shown.work_id, 'quoted');
            const waitFor = [];
            const corrects = /** @type {string | null} */ (payload.corrects_passage_id);
            if (corrects) {
                assertPassageIsNotBeingDeleted(rows, corrects, 'corrected');
                const made = passageCreationDependency(rows, corrects, 'it cannot be corrected');
                if (made) waitFor.push(made.op_id);
            }
            const annotation = /** @type {string | null} */ (payload.annotation_id);
            if (annotation) assertAnnotationCanBeQuoted(rows, shown.work_id, annotation, payload.asset_id);
            return insertEnvelopeIn(request, {
                operation: 'CREATE_PASSAGE', entity_type: 'passage', entity_id: passageId, payload: payload,
                base_revision: null, depends_on: waitFor,
            }, shown);
        }

        /**
         * One Save of a Passage's title, on the revision the editor read.
         * Resolves null when the title is the stored one and nothing waits.
         * @param {unknown} passageId
         * @param {unknown} title
         * @param {unknown} observed `{value, revision}` as the editor read them
         * @param {unknown} workId
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function savePassageTitle(passageId, title, observed, workId) {
            if (!isNonBlankString(passageId) || !isNonBlankString(workId)) {
                return Promise.reject(passageRefusal('Invalid Passage save.'));
            }
            if (!isPlainObject(observed) || typeof observed.value !== 'string' ||
                typeof observed.revision !== 'number' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid observed Passage state.'));
            }
            const base = { value: observed.value, revision: observed.revision };
            /** @type {string} */
            let desired;
            try {
                desired = passageTitle(title);
            } catch (error) {
                return Promise.reject(error);
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertWorkIsNotBeingDeleted(rows, workId, 'edited');
                    assertPassageIsNotBeingDeleted(rows, passageId, 'edited');
                    const made = passageCreationDependency(rows, passageId, 'it cannot be edited');
                    const existing = operationsNamingPassage(rows, passageId)
                        .find(row => row.operation === 'SET_PASSAGE_FIELDS');
                    let revision = base.revision;
                    /* The editor may show the waiting title, so only the
                     * first Save's read proves the stored one. */
                    /** @type {{value: string, revision: number} | null} */
                    let stored = base;
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This title is syncing or needs resolution.');
                        }
                        const waiting = /** @type {number} */ (existing.base_revision);
                        // The oldest revision any merged Save read: the server
                        // refuses the title when the record moved past it.
                        revision = Math.min(revision, waiting);
                        const fields = /** @type {{title?: unknown}} */ (existing.payload.fields);
                        if (desired === fields.title && revision === waiting) {
                            setResult(existing);
                            return;
                        }
                        const held = existing.local_context && existing.local_context.stored_title;
                        stored = isPlainObject(held) && typeof held.value === 'string' &&
                            held.revision === revision ? { value: held.value, revision: revision } : null;
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        if (stored && desired === stored.value && base.revision === revision) {
                            setResult(null);
                            return;
                        }
                    } else if (desired === base.value) {
                        setResult(null);
                        return;
                    }
                    /** @type {Record<string, unknown>} */
                    const context = { work_id: workId };
                    if (stored) context.stored_title = stored;
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_PASSAGE_FIELDS', entity_type: 'passage',
                        entity_id: passageId, payload: { fields: { title: desired } },
                        base_revision: revision, depends_on: made ? [made.op_id] : [],
                    }, context));
                });
        }

        /**
         * The unsent creation and deletion of an annotation that only this
         * unsent capture kept; none when another capture or a sent write needs them.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {PrksStoredOperation} capture
         * @returns {PrksStoredOperation[]}
         */
        function keptAnnotationWrites(rows, capture) {
            const annotation = capture.payload.annotation_id;
            const workId = capture.local_context && capture.local_context.work_id;
            if (!annotation || !workId) return [];
            const waiting = (/** @type {PrksStoredOperation} */ row) =>
                row.status !== STATUS_ACKNOWLEDGED && row.status !== STATUS_CONFLICT;
            if (rows.some(row => row.op_id !== capture.op_id && waiting(row) &&
                capturesAnnotation(row, workId, annotation, capture.payload.asset_id))) return [];
            const writes = rows.filter(row => row.entity_type === 'work' && row.entity_id === workId &&
                PDF_ANNOTATION_OPERATIONS.indexOf(row.operation) !== -1 && row.status !== STATUS_ACKNOWLEDGED &&
                isPlainObject(row.payload) && row.payload.annotation_id === annotation &&
                sameAnnotationFile(row.payload.asset_id, capture.payload.asset_id))
                .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
            const [made, removed] = writes;
            const unsent = (/** @type {PrksStoredOperation} */ row) => row.status === STATUS_PENDING && !row.attempt_count;
            return writes.length === 2 && unsent(made) && unsent(removed) &&
                made.operation === 'CREATE_PDF_ANNOTATION' && removed.operation === 'DELETE_PDF_ANNOTATION' &&
                (removed.depends_on || []).indexOf(made.op_id) !== -1 ? [made, removed] : [];
        }

        /** The Passages that an unsent citation list took out of the Argument.
         * @param {PrksStoredOperation | undefined} row
         * @returns {string[]}
         */
        function replacedPassages(row) {
            const held = row && row.local_context && row.local_context.replaced_passages;
            return Array.isArray(held) ? held : [];
        }

        /**
         * Delete a Passage, cancelling what was never sent. Resolves null when
         * the capture itself was never sent and no Argument cites it.
         * @param {unknown} passageId
         * @param {unknown} [context] `{work_id, label}`
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deletePassage(passageId, context) {
            const src = isPlainObject(context) ? context : {};
            if (!isNonBlankString(passageId) || !isNonBlankString(src.work_id)) {
                return Promise.reject(passageRefusal('Invalid Passage.'));
            }
            const shown = Object.assign({ work_id: src.work_id }, deleteContext(src.label));
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertWorkIsNotBeingDeleted(rows, shown.work_id, 'changed');
                    const mine = operationsNamingPassage(rows, passageId);
                    const already = mine.find(row => row.operation === 'DELETE_PASSAGE');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ row) =>
                        row.status === STATUS_PENDING && !row.attempt_count;
                    /* A correction names the Passage; the server refuses one that names a Passage it no longer holds. */
                    const corrections = rows.filter(row => !!row && row.operation === 'CREATE_PASSAGE' &&
                        row.status !== STATUS_ACKNOWLEDGED && row.status !== STATUS_CONFLICT &&
                        row.payload.corrects_passage_id === passageId);
                    const creation = mine.find(row => row.operation === 'CREATE_PASSAGE');
                    /* Project links that wait for the capture go with it. */
                    const doomed = creation ? mine.concat(unresolvedDependentClosure(rows, creation.op_id)
                        .filter(row => mine.indexOf(row) === -1)) : mine;
                    /* A citation keeps its pages and their Version, which only the server
                     * can name: the capture is sent, and its deletion follows the list. */
                    const cited = doomed.some(row => row.entity_type === 'argument');
                    if (creation && doomed.every(neverSent) && !corrections.length && !cited) {
                        for (const row of doomed) await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        for (const row of keptAnnotationWrites(rows, creation)) {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        }
                        setResult(null);
                        return;
                    }
                    /* Only the capture must succeed. Titles and corrections that were
                     * sent must settle first: the family's `readyToSend` orders them. */
                    /** @type {string[]} */
                    const waitFor = [];
                    for (const row of mine) {
                        if (row.operation === 'CREATE_PASSAGE') {
                            waitFor.push(row.op_id);
                        } else if (neverSent(row)) {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_PASSAGE', entity_type: 'passage',
                        entity_id: passageId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, shown));
                });
        }

        /* ---- Research Projects: Projects, questions and links ---- */

        /** @typedef {{create: string, set: string, remove: string, type: string, noun: string}} PrksProjectRecordKind */
        /** @type {Readonly<Record<'project' | 'question' | 'link', PrksProjectRecordKind>>} */
        const PROJECT_RECORDS = Object.freeze({
            project: Object.freeze({ create: 'CREATE_PROJECT', set: 'SET_PROJECT_FIELDS', remove: 'DELETE_PROJECT',
                type: 'project', noun: 'Research Project' }),
            question: Object.freeze({ create: 'CREATE_PROJECT_QUESTION', set: 'SET_PROJECT_QUESTION_FIELDS',
                remove: 'DELETE_PROJECT_QUESTION', type: 'project-question', noun: 'question' }),
            link: Object.freeze({ create: 'CREATE_PROJECT_LINK', set: 'SET_PROJECT_LINK_FIELDS',
                remove: 'DELETE_PROJECT_LINK', type: 'project-link', noun: 'link' }),
        });
        const PROJECT_STATES = Object.freeze(['active', 'paused', 'completed', 'archived']);
        const QUESTION_KINDS = Object.freeze(['question', 'open_problem']);
        const QUESTION_STATES = Object.freeze(['open', 'partly_answered', 'resolved', 'deferred']);
        const LINK_ROLES = Object.freeze(['related', 'supports', 'contrary', 'answer']);
        /** The editable fields of each record: `line` is stored as words, `text` as typed. */
        /** @type {Readonly<Record<string, Readonly<Record<string, 'line' | 'text' | readonly string[]>>>>} */
        const PROJECT_RECORD_FIELDS = Object.freeze({
            project: Object.freeze({ title: 'line', purpose: 'text', description: 'text', scope: 'text',
                state: PROJECT_STATES, color: 'line', symbol: 'line' }),
            'project-question': Object.freeze({ statement: 'line', notes: 'text', state: QUESTION_STATES,
                resolution: 'text', kind: QUESTION_KINDS }),
            'project-link': Object.freeze({ role: LINK_ROLES, locator: 'line', note: 'text' }),
        });
        /* The creation each link target type waits for when this device made the record. */
        /** @type {Readonly<Record<string, readonly [string, string]>>} */
        const LINK_TARGET_CREATES = Object.freeze({
            work: ['CREATE_WORK', 'work'], person: ['CREATE_PERSON', 'person'],
            concept: ['CREATE_CONCEPT', 'concept'], position: ['CREATE_POSITION', 'position'],
            argument: ['CREATE_ARGUMENT', 'argument'], question: ['CREATE_PROJECT_QUESTION', 'project-question'],
            passage: ['CREATE_PASSAGE', 'passage'], note: ['CREATE_NOTE', 'note'],
        });

        /** @param {PrksStoredOperation} row */
        const neverSent = row => row.status === STATUS_PENDING && !row.attempt_count;

        /**
         * The canonical value of one field, as the server stores it.
         * @param {string} entityType
         * @param {string} field
         * @param {unknown} value
         * @returns {string}
         */
        function projectFieldValue(entityType, field, value) {
            const rules = PROJECT_RECORD_FIELDS[entityType];
            if (!Object.prototype.hasOwnProperty.call(rules, field)) {
                throw localStoreError('unknown_field', 'Not an editable field: ' + field);
            }
            const rule = rules[field];
            if (typeof value !== 'string') throw localStoreError('invalid_envelope', 'Invalid value for ' + field + '.');
            if (typeof rule !== 'string') {
                if (rule.indexOf(value) === -1) throw localStoreError('invalid_envelope', 'Invalid value for ' + field + '.');
                return value;
            }
            // The server refuses a line break in a locator; it does not read one as a space.
            if (field === 'locator' && /[\t\n\r]/.test(value)) throw localStoreError('invalid_text', TEXT_UNSAVABLE);
            return rule === 'line' ? serverReading(value, 'words') : value;
        }

        /**
         * What a Save would store for one typed field; null when a Save would refuse it.
         * @param {'project' | 'question' | 'link'} kind
         * @param {string} field
         * @param {unknown} value
         * @returns {string | null}
         */
        function projectFieldReading(kind, field, value) {
            const spec = Object.prototype.hasOwnProperty.call(PROJECT_RECORDS, kind) ? PROJECT_RECORDS[kind] : null;
            if (!spec) return null;
            try { return projectFieldValue(spec.type, field, value); } catch (_e) { return null; }
        }

        /**
         * @param {string} entityType
         * @param {unknown} changes
         * @returns {Record<string, string>}
         */
        function projectFieldValues(entityType, changes) {
            if (!isPlainObject(changes) || !Object.keys(changes).length) {
                throw localStoreError('invalid_envelope', 'Nothing to save.');
            }
            /** @type {Record<string, string>} */
            const out = {};
            for (const field of Object.keys(changes)) out[field] = projectFieldValue(entityType, field, changes[field]);
            return out;
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} projectId
         * @param {ReadonlyArray<string | null | undefined>} questionIds
         * @param {string} verb
         * @returns {void}
         */
        function assertProjectRecordsLive(rows, projectId, questionIds, verb) {
            for (const row of rows) {
                if (!row || row.status === STATUS_ACKNOWLEDGED) continue;
                if (row.operation === 'DELETE_PROJECT' && row.entity_id === projectId) {
                    throw localStoreError('entity_deleted',
                        'This Research Project is being deleted, so it cannot be ' + verb + '.');
                }
                if (row.operation === 'DELETE_PROJECT_QUESTION' && questionIds.indexOf(row.entity_id) !== -1) {
                    throw localStoreError('entity_deleted',
                        'This question is being deleted, so it cannot be ' + verb + '.');
                }
            }
        }

        /**
         * The unacknowledged creations a Project record waits for.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} projectId
         * @param {ReadonlyArray<string | null | undefined>} questionIds
         * @returns {string[]}
         */
        function projectDependencies(rows, projectId, questionIds) {
            const waitFor = [];
            const project = creationDependency(rows, 'CREATE_PROJECT', 'project', projectId,
                'This Research Project could not be created on the server, so nothing can change it.');
            if (project) waitFor.push(project.op_id);
            for (const questionId of questionIds) {
                if (!questionId) continue;
                const question = creationDependency(rows, 'CREATE_PROJECT_QUESTION', 'project-question', questionId,
                    'This question could not be created on the server, so nothing can change it.');
                if (question && waitFor.indexOf(question.op_id) === -1) waitFor.push(question.op_id);
            }
            return waitFor;
        }

        /**
         * Construct a Research Project under an id this device mints.
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createProject(fields) {
            const src = isPlainObject(fields) ? fields : {};
            /** @type {Record<string, string>} */
            let payload;
            try {
                payload = projectFieldValues('project', Object.assign(
                    { title: '', purpose: '', description: '', scope: '', state: 'active' }, src));
            } catch (err) { return Promise.reject(err); }
            if (!payload.title) {
                return Promise.reject(localStoreError('invalid_envelope', 'A Research Project needs a title.'));
            }
            return runIntent(async (request, setResult) => {
                setResult(await insertEnvelopeIn(request, {
                    operation: 'CREATE_PROJECT', entity_type: 'project',
                    entity_id: generateEntityId('RP', uuid), payload: payload, base_revision: null,
                }, null));
            });
        }

        /**
         * A question or open problem at the end of the Project's list.
         * @param {unknown} projectId
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createProjectQuestion(projectId, fields) {
            const src = isPlainObject(fields) ? fields : {};
            if (!isNonBlankString(projectId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid Research Project.'));
            }
            const parentId = src.parent_question_id == null ? null : src.parent_question_id;
            if (parentId !== null && !isNonBlankString(parentId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid parent question.'));
            }
            /** @type {Record<string, string>} */
            let values;
            try {
                const given = Object.assign({}, src);
                delete given.parent_question_id;
                values = projectFieldValues('project-question', Object.assign(
                    { statement: '', notes: '', state: 'open', resolution: '', kind: 'question' }, given));
            } catch (err) { return Promise.reject(err); }
            if (!values.statement) {
                return Promise.reject(localStoreError('invalid_envelope', 'A question needs a statement.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertProjectRecordsLive(rows, projectId, [parentId], 'added to');
                setResult(await insertEnvelopeIn(request, {
                    operation: 'CREATE_PROJECT_QUESTION', entity_type: 'project-question',
                    entity_id: generateEntityId('RQ', uuid),
                    payload: Object.assign({ project_id: projectId, parent_question_id: parentId }, values),
                    base_revision: null,
                    depends_on: projectDependencies(rows, projectId, [parentId]),
                }, null));
            });
        }

        /**
         * One Save of a Project, question or link form: the fields it changed, on the revision it read.
         *
         * An earlier Save of the record that was never sent takes the new
         * fields in place, so it keeps its base and its place in the queue.
         * @param {'project' | 'question' | 'link'} kind
         * @param {unknown} projectId
         * @param {unknown} entityId
         * @param {unknown} changes
         * @param {unknown} baseRevision
         * @returns {Promise<PrksStoredOperation>}
         */
        function saveProjectRecord(kind, projectId, entityId, changes, baseRevision) {
            const spec = PROJECT_RECORDS[kind];
            if (!isNonBlankString(projectId) || !isNonBlankString(entityId) ||
                typeof baseRevision !== 'number' || !Number.isSafeInteger(baseRevision) || baseRevision < 0) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid ' + spec.noun + ' save.'));
            }
            /** @type {Record<string, string>} */
            let fields;
            try { fields = projectFieldValues(spec.type, changes); } catch (err) { return Promise.reject(err); }
            if (fields.title === '' || fields.statement === '') {
                return Promise.reject(localStoreError('invalid_envelope', NAME_REQUIRED));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const recordId = kind === 'link' ? keptProjectLink(rows, entityId) : entityId;
                assertProjectRecordsLive(rows, projectId, kind === 'question' ? [recordId] : [], 'edited');
                const moves = kind !== 'link' ? [] : rows.filter(r => r.operation === 'MOVE_PROJECT_LINK' &&
                    r.entity_id === recordId && r.status !== STATUS_ACKNOWLEDGED && r.status !== STATUS_CONFLICT);
                const edits = rows.filter(r => r.operation === spec.set && r.entity_id === recordId &&
                    r.status !== STATUS_ACKNOWLEDGED).sort((a, b) => a.sequence - b.sequence);
                const existing = edits[edits.length - 1];
                // An edit before a waiting move runs on the Passage the link names before it.
                const movedSince = !!existing && moves.some(move => move.sequence > existing.sequence);
                if (movedSince && existing.status === STATUS_CONFLICT) {
                    throw localStoreError('scope_busy', 'This ' + spec.noun + ' is syncing or needs resolution.');
                }
                if (existing && !movedSince) {
                    if (!neverSent(existing)) {
                        throw localStoreError('scope_busy', 'This ' + spec.noun + ' is syncing or needs resolution.');
                    }
                    const earlier = isPlainObject(existing.payload.fields) ? existing.payload.fields : {};
                    const payload = Object.assign({}, existing.payload, { fields: Object.assign({}, earlier, fields) });
                    const refusal = serverRuleRefusal(spec.set, payload);
                    if (refusal) throw localStoreError('invalid_envelope', refusal);
                    if (!payloadWithinLimit(spec.set, payload)) {
                        throw localStoreError('payload_too_large', 'Operation payload exceeds the local limit.');
                    }
                    const merged = Object.assign({}, existing, { payload });
                    await request(STORE_OPERATIONS, s => s.put(merged));
                    setResult(merged);
                    return;
                }
                const waitFor = projectDependencies(rows, projectId, kind === 'question' ? [recordId] : []);
                let base = baseRevision;
                if (kind === 'link') {
                    const created = creationDependency(rows, spec.create, spec.type, recordId,
                        'This link could not be created on the server, so it cannot be edited.');
                    if (created && waitFor.indexOf(created.op_id) === -1) waitFor.push(created.op_id);
                    // Edits before a waiting move: the move ends their merging.
                    const before = moves.concat(edits);
                    if (!before.every(neverSent)) {
                        throw localStoreError('scope_busy', 'This link is syncing or needs resolution.');
                    }
                    // The page shows the revision before them; each raises it once unless its answer says
                    // it changed nothing (`settleLinkEditBase`). Any other rise is another device's edit.
                    base += before.length;
                    for (const row of before) if (waitFor.indexOf(row.op_id) === -1) waitFor.push(row.op_id);
                    setResult(await insertEnvelopeIn(request, {
                        operation: spec.set, entity_type: spec.type, entity_id: recordId,
                        payload: { project_id: projectId, fields }, base_revision: base, depends_on: waitFor,
                    }, null).then(made => withBaseSteps(request, made, before.map(row => row.op_id))));
                    return;
                }
                setResult(await insertEnvelopeIn(request, {
                    operation: spec.set, entity_type: spec.type, entity_id: recordId,
                    payload: kind === 'project' ? { fields } : { project_id: projectId, fields },
                    base_revision: base, depends_on: waitFor,
                }, null));
            });
        }

        /**
         * @param {PrksIntentRequest} request
         * @param {PrksStoredOperation} row
         * @param {string[]} steps the operations whose answers `row.base_revision` counts
         * @returns {Promise<PrksStoredOperation>}
         */
        async function withBaseSteps(request, row, steps) {
            if (!steps.length) return row;
            const kept = Object.assign({}, row, { base_steps: steps });
            await request(STORE_OPERATIONS, s => s.put(kept));
            return kept;
        }

        /**
         * After a link move or link edit is answered: a never-sent link edit that
         * counted it in its base keeps that step only when the answer changed the link.
         * @param {unknown} opId
         * @param {unknown} changed
         * @returns {Promise<void>}
         */
        function settleLinkEditBase(opId, changed) {
            if (!isNonBlankString(opId) || typeof changed !== 'boolean') {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid link answer.'));
            }
            return runTransaction([STORE_OPERATIONS], 'readwrite', async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                for (const row of rows) {
                    const steps = /** @type {{ base_steps?: unknown }} */ (row).base_steps;
                    const base = row.base_revision;
                    if (row.operation !== 'SET_PROJECT_LINK_FIELDS' || !neverSent(row) || !Array.isArray(steps) ||
                        steps.indexOf(opId) === -1 || typeof base !== 'number') continue;
                    await request(STORE_OPERATIONS, s => s.put(Object.assign({}, row, {
                        base_steps: steps.filter(step => step !== opId),
                        base_revision: changed ? base : Math.max(0, base - 1),
                    })));
                }
                setResult(undefined);
            });
        }

        /**
         * Put a question after another of its list, or first.
         * @param {unknown} projectId
         * @param {unknown} questionId
         * @param {unknown} afterQuestionId
         * @param {unknown} kind the kind the list holds, or null for every kind under the parent
         * @returns {Promise<PrksStoredOperation>}
         */
        function moveProjectQuestion(projectId, questionId, afterQuestionId, kind) {
            const after = afterQuestionId == null ? null : afterQuestionId;
            const listKind = kind == null ? null : kind;
            if (!isNonBlankString(projectId) || !isNonBlankString(questionId) ||
                (after !== null && (!isNonBlankString(after) || after === questionId)) ||
                (listKind !== null && (typeof listKind !== 'string' || QUESTION_KINDS.indexOf(listKind) === -1))) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid move.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertProjectRecordsLive(rows, projectId, [questionId, after], 'moved');
                setResult(await insertEnvelopeIn(request, {
                    operation: 'MOVE_PROJECT_QUESTION', entity_type: 'project-question', entity_id: questionId,
                    payload: { project_id: projectId, after_question_id: after, kind: listKind },
                    base_revision: null, depends_on: projectDependencies(rows, projectId, [questionId, after]),
                }, null));
            });
        }

        /**
         * Point a link to a Passage at the Passage that corrects it. The
         * server refuses any other Passage.
         * @param {unknown} projectId
         * @param {unknown} linkId
         * @param {unknown} passageId
         * @param {unknown} [context] what the page showed for the correcting Passage
         * @returns {Promise<PrksStoredOperation>}
         */
        function moveProjectLink(projectId, linkId, passageId, context) {
            return moveProjectLinks([{ project_id: projectId, link_id: linkId, passage_id: passageId, context }])
                .then(made => made[0]);
        }

        /**
         * The moves of one choice, in one transaction: a refusal of any queues none.
         * @param {unknown} moves `{project_id, link_id, passage_id, context}` of each link
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function moveProjectLinks(moves) {
            const asked = Array.isArray(moves) ? moves.map(move => (isPlainObject(move) ? move : {})) : null;
            if (!asked || !asked.length || asked.some(move => !isNonBlankString(move.project_id) ||
                !isNonBlankString(move.link_id) || !isNonBlankString(move.passage_id) ||
                !(isPlainObject(move.context) && isPlainObject(move.context.passage)))) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid move.'));
            }
            return runIntent(async (request, setResult) => {
                let rows = await request(STORE_OPERATIONS, s => s.getAll());
                const made = [];
                for (const move of asked) {
                    const row = await queueMoveIn(request, rows, /** @type {string} */ (move.project_id),
                        /** @type {string} */ (move.link_id), /** @type {string} */ (move.passage_id),
                        /** @type {Record<string, unknown>} */ (move.context));
                    if (rows.indexOf(row) === -1) rows = rows.concat([row]);
                    made.push(row);
                }
                setResult(made);
            });
        }

        /**
         * @param {PrksIntentRequest} request
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} projectId
         * @param {string} linkId
         * @param {string} passageId
         * @param {Record<string, unknown>} context
         * @returns {Promise<PrksStoredOperation>}
         */
        async function queueMoveIn(request, rows, projectId, linkId, passageId, context) {
            const recordId = keptProjectLink(rows, linkId);
            const shown = isPlainObject(context.reference) ? context.reference.question_id : null;
            assertProjectRecordsLive(rows, projectId, isNonBlankString(shown) ? [shown] : [], 'moved');
            if (rows.some(r => r.operation === 'DELETE_PROJECT_LINK' && r.status !== STATUS_ACKNOWLEDGED &&
                r.status !== STATUS_CONFLICT && keptProjectLink(rows, r.entity_id) === recordId)) {
                throw localStoreError('entity_deleted', 'This link is being deleted, so it cannot be moved.');
            }
            const waiting = rows.filter(r => r.operation === 'MOVE_PROJECT_LINK' && r.entity_id === recordId &&
                r.status !== STATUS_ACKNOWLEDGED && r.status !== STATUS_CONFLICT)
                .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
            const last = waiting[waiting.length - 1];
            // The server answers a repeated move without a new revision; a later edit counts one per move.
            if (last && last.payload.passage_id === passageId) return last;
            const waitFor = projectDependencies(rows, projectId, []);
            const made = [
                creationDependency(rows, 'CREATE_PROJECT_LINK', 'project-link', recordId,
                    'This link could not be created on the server, so it cannot be moved.'),
                creationDependency(rows, 'CREATE_PASSAGE', 'passage', passageId,
                    'The Passage could not be created on the server, so nothing can move to it.'),
            ];
            for (const row of made) if (row && waitFor.indexOf(row.op_id) === -1) waitFor.push(row.op_id);
            return insertEnvelopeIn(request, {
                operation: 'MOVE_PROJECT_LINK', entity_type: 'project-link', entity_id: recordId,
                payload: { project_id: projectId, passage_id: passageId }, base_revision: null,
                depends_on: waitFor,
            }, movedLinkHint(context));
        }

        /**
         * A link from a Project or one of its questions to a record.
         * @param {unknown} projectId
         * @param {unknown} link `{question_id, role, target: {type, id}, locator, note}`
         * @param {unknown} [context] what the page showed for the record: its label and kind
         * @returns {Promise<PrksStoredOperation>}
         */
        function createProjectLink(projectId, link, context) {
            let envelope;
            try { envelope = projectLinkEnvelope(projectId, link, context); } catch (err) { return Promise.reject(err); }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                setResult(await queueProjectLinkIn(request, rows, envelope));
            });
        }

        /**
         * The links of one choice, in one transaction: a refusal of any queues none.
         * @param {unknown} projectId
         * @param {unknown} links `{link, context}` of each, as `createProjectLink` takes them
         * @returns {Promise<PrksStoredOperation[]>} the new operations: a link that waits already is not among them
         */
        function createProjectLinks(projectId, links) {
            /** @type {ReturnType<typeof projectLinkEnvelope>[]} */
            let envelopes;
            try {
                if (!Array.isArray(links) || !links.length) throw localStoreError('invalid_envelope', 'Invalid link.');
                envelopes = links.map(row => projectLinkEnvelope(projectId, row.link, row.context));
            } catch (err) { return Promise.reject(err); }
            return runIntent(async (request, setResult) => {
                let rows = await request(STORE_OPERATIONS, s => s.getAll());
                const made = [];
                for (const envelope of envelopes) {
                    const row = await queueProjectLinkIn(request, rows, envelope);
                    if (rows.indexOf(row) !== -1) continue;
                    rows = rows.concat([row]);
                    made.push(row);
                }
                setResult(made);
            });
        }

        /**
         * The checked payload of a link and the context the page showed.
         * Throws `invalid_envelope` for a link the server would refuse.
         * @param {unknown} projectId
         * @param {unknown} link
         * @param {unknown} context
         * @returns {{projectId: string, payload: {project_id: string, question_id: string | null, role: string, target: {type: string, id: string}, locator: string, note: string}, context: Record<string, unknown> | null}}
         */
        function projectLinkEnvelope(projectId, link, context) {
            const src = isPlainObject(link) ? link : {};
            const target = isPlainObject(src.target) ? src.target : {};
            const targetType = target.type;
            const targetId = target.id;
            const questionId = src.question_id == null ? null : src.question_id;
            if (!isNonBlankString(projectId) || !isNonBlankString(targetId) || typeof targetType !== 'string' ||
                !Object.prototype.hasOwnProperty.call(LINK_TARGET_CREATES, targetType) ||
                (questionId !== null && !isNonBlankString(questionId)) || targetId === questionId ||
                (targetType === 'passage' && !(isPlainObject(context) && isPlainObject(context.passage)))) {
                throw localStoreError('invalid_envelope', 'Invalid link.');
            }
            const values = projectFieldValues('project-link', {
                role: src.role == null ? 'related' : src.role,
                locator: src.locator == null ? '' : src.locator, note: src.note == null ? '' : src.note,
            });
            if ((questionId === null && values.role !== 'related') || (values.locator && targetType !== 'work')) {
                throw localStoreError('invalid_envelope', 'Invalid link.');
            }
            return {
                projectId: projectId,
                payload: {
                    project_id: projectId, question_id: questionId, role: values.role,
                    target: { type: targetType, id: targetId.trim() }, locator: values.locator, note: values.note,
                },
                context: !isPlainObject(context) ? null : !isPlainObject(context.passage) ? context
                    : Object.assign({}, context, { passage: passagePlaceHint(context.passage) }),
            };
        }

        /**
         * @param {PrksIntentRequest} request
         * @param {readonly PrksStoredOperation[]} rows
         * @param {ReturnType<typeof projectLinkEnvelope>} envelope
         * @returns {Promise<PrksStoredOperation>}
         */
        async function queueProjectLinkIn(request, rows, envelope) {
            const projectId = envelope.projectId;
            const payload = envelope.payload;
            const questionId = payload.question_id;
            const targetType = payload.target.type;
            assertProjectRecordsLive(rows, projectId,
                [questionId, targetType === 'question' ? payload.target.id : null], 'linked');
            const removed = new Set(rows.filter(r => r.operation === 'DELETE_PROJECT_LINK' &&
                r.status !== STATUS_ACKNOWLEDGED && r.status !== STATUS_CONFLICT).map(r => r.entity_id));
            const same = rows.find(r => {
                if (r.operation !== 'CREATE_PROJECT_LINK' || r.status === STATUS_ACKNOWLEDGED ||
                    r.status === STATUS_CONFLICT || removed.has(keptProjectLink(rows, r.entity_id)) ||
                    r.payload.project_id !== projectId || r.payload.question_id !== questionId ||
                    !isPlainObject(r.payload.target) || r.payload.target.type !== targetType) return false;
                const now = queuedLinkIdentity(rows, r);
                return now.target === payload.target.id && now.role === payload.role &&
                    now.locator === payload.locator;
            });
            if (same) return same;
            const waitFor = projectDependencies(rows, projectId, [questionId]);
            const [operation, entityType] = LINK_TARGET_CREATES[targetType];
            const made = creationDependency(rows, operation, entityType, payload.target.id,
                'The linked record could not be created on the server, so nothing can link to it.');
            if (made && waitFor.indexOf(made.op_id) === -1) waitFor.push(made.op_id);
            return insertEnvelopeIn(request, {
                operation: 'CREATE_PROJECT_LINK', entity_type: 'project-link',
                entity_id: generateEntityId('RL', uuid), payload: payload, base_revision: null,
                depends_on: waitFor,
            }, envelope.context);
        }

        /**
         * "Add to Project": a capture and a Project-level link to it, in one
         * transaction. A refusal of either queues neither.
         * @param {unknown} capture
         * @param {unknown} projectId
         * @param {unknown} link `{role, note}` of the link; its target is the capture
         * @param {unknown} context what the page showed for the Passage
         * @returns {Promise<{passage: PrksStoredOperation, link: PrksStoredOperation}>}
         */
        function createPassageWithProjectLink(capture, projectId, link, context) {
            const passageId = generateEntityId('PS', uuid);
            let passage;
            let linked;
            try {
                passage = passageEnvelope(capture);
                linked = projectLinkEnvelope(projectId,
                    Object.assign({}, isPlainObject(link) ? link : {}, { target: { type: 'passage', id: passageId } }),
                    context);
            } catch (err) { return Promise.reject(err); }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const made = await queuePassageIn(request, rows, passage, passageId);
                setResult({ passage: made, link: await queueProjectLinkIn(request, rows.concat([made]), linked) });
            });
        }

        /**
         * Delete a Project, a question or a link.
         *
         * A record this device created and never sent leaves no operation:
         * its creation and everything that waits for it are cancelled. The
         * delete names no dependency. The queue sends in order, and a delete
         * of a record the server never stored changes nothing.
         * @param {'project' | 'question' | 'link'} kind
         * @param {unknown} projectId
         * @param {unknown} entityId
         * @param {unknown} [label]
         * @param {number | null} [base] a link that has another revision stays
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteProjectRecord(kind, projectId, entityId, label, base = null) {
            const spec = PROJECT_RECORDS[kind];
            if (!isNonBlankString(projectId) || !isNonBlankString(entityId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid ' + spec.noun + '.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const recordId = kind === 'link' ? keptProjectLink(rows, entityId) : entityId;
                const unsettled = rows.filter(r => r && r.status !== STATUS_ACKNOWLEDGED && r.entity_id === recordId);
                const already = unsettled.find(r => r.operation === spec.remove);
                if (already) { setResult(already); return; }
                const creation = unsettled.find(r => r.operation === spec.create);
                if (creation) {
                    const doomed = [creation].concat(unresolvedDependentClosure(rows, creation.op_id));
                    if (doomed.every(neverSent)) {
                        for (const row of doomed) await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        setResult(null);
                        return;
                    }
                }
                setResult(await insertEnvelopeIn(request, {
                    operation: spec.remove, entity_type: spec.type, entity_id: recordId,
                    payload: kind === 'project' ? {} : { project_id: projectId }, base_revision: base,
                }, deleteContext(label)));
            });
        }

        /**
         * The record, role and locator a waiting link creation has once the
         * edits and moves queued after it apply.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {PrksStoredOperation} creation
         * @returns {{ target: unknown, role: unknown, locator: unknown }}
         */
        function queuedLinkIdentity(rows, creation) {
            const ids = [creation.entity_id, keptProjectLink(rows, creation.entity_id)];
            const target = isPlainObject(creation.payload.target) ? creation.payload.target.id : null;
            const now = { target: target, role: creation.payload.role, locator: creation.payload.locator };
            rows.filter(r => r && (r.operation === 'SET_PROJECT_LINK_FIELDS' || r.operation === 'MOVE_PROJECT_LINK') &&
                    r.status !== STATUS_ACKNOWLEDGED && r.status !== STATUS_CONFLICT && ids.indexOf(r.entity_id) !== -1)
                .sort((a, b) => a.sequence - b.sequence)
                .forEach(function (edit) {
                    if (edit.operation === 'MOVE_PROJECT_LINK') {
                        now.target = edit.payload.passage_id;
                        return;
                    }
                    const fields = isPlainObject(edit.payload.fields) ? edit.payload.fields : {};
                    if ('role' in fields) now.role = fields.role;
                    if ('locator' in fields) now.locator = fields.locator;
                });
            return now;
        }

        /**
         * The id a link operation must name: the server's, once the creation
         * of `linkId` was answered with an equal link under another id.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} linkId
         * @returns {string}
         */
        function keptProjectLink(rows, linkId) {
            const creation = rows.find(r => r && r.operation === 'CREATE_PROJECT_LINK' && r.entity_id === linkId);
            const kept = creation ? /** @type {{ stored_link_id?: unknown }} */ (creation).stored_link_id : null;
            return isNonBlankString(kept) ? kept : linkId;
        }

        /**
         * Point the unsent link operations that name `fromId` at `toId`: the
         * server kept an equal link under another id. The creation records
         * `toId`, so an operation queued before it settles names `toId` too.
         * @param {unknown} fromId
         * @param {unknown} toId
         * @returns {Promise<number>} how many operations changed
         */
        function renameProjectLink(fromId, toId) {
            if (!isNonBlankString(fromId) || !isNonBlankString(toId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid link.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const waiting = rows.filter(r => r && r.entity_type === 'project-link' && r.entity_id === fromId &&
                    r.operation !== 'CREATE_PROJECT_LINK' && neverSent(r));
                for (const row of waiting) {
                    await request(STORE_OPERATIONS, s => s.put(Object.assign({}, row, { entity_id: toId })));
                }
                const creation = rows.find(r => r && r.operation === 'CREATE_PROJECT_LINK' && r.entity_id === fromId);
                if (creation) {
                    await request(STORE_OPERATIONS, s => s.put(Object.assign({}, creation, { stored_link_id: toId })));
                }
                setResult(waiting.length);
            });
        }

        /**
         * A server read found no Project `projectId` while its creation waits
         * for an answer. The read cannot tell "not created yet" from "created,
         * then deleted in another place", so the creation records it and its
         * answer puts no copy in the offline cache.
         * @param {unknown} projectId
         * @returns {Promise<boolean>} whether a waiting creation recorded it
         */
        function noteProjectReadAbsent(projectId) {
            if (!isNonBlankString(projectId)) return Promise.resolve(false);
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                const creation = rows.find(r => r && r.operation === 'CREATE_PROJECT' && r.entity_id === projectId);
                if (creation && /** @type {{ read_absent?: unknown }} */ (creation).read_absent !== true) {
                    await request(STORE_OPERATIONS, s => s.put(Object.assign({}, creation, { read_absent: true })));
                }
                setResult(!!creation);
            });
        }

        /* ---- Concepts: construction, definition, identity, hierarchy, deletion ---- */

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} conceptId
         * @param {string} verb
         * @returns {void}
         */
        function assertConceptIsNotBeingDeleted(rows, conceptId, verb) {
            const pendingDelete = (rows || []).find(r => r &&
                r.operation === 'DELETE_CONCEPT' && r.entity_id === conceptId &&
                r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This concept is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * Construct a Concept under an id this device mints.
         *
         * Unlike a Folder or a Playlist there is NO placeholder name: a
         * Concept's name is its identity, and inventing one would invent a key
         * that note resolution then has to honour.
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createConcept(fields) {
            const src = isPlainObject(fields) ? fields : {};
            const name = src.name == null ? '' : String(src.name).trim();
            const description = src.description == null ? '' : String(src.description);
            if (!name) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'A concept needs a name.'));
            }
            return runIntent(
                async (request, setResult) => {
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_CONCEPT', entity_type: 'concept',
                        entity_id: generateEntityId('C', uuid),
                        payload: { name: name, description: description },
                        base_revision: null,
                    }, null));
                });
        }

        /**
         * The definition, and only the definition.
         *
         * `expected`, when given, names per field the unsettled row the caller's
         * text came from (null: none). Any other unsettled row on that field was
         * queued by someone else -- another tab sharing this queue -- and is
         * never coalesced over (#568).
         * @param {unknown} conceptId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {Readonly<Record<string, string | null>>} [expected]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function saveConceptFields(conceptId, changes, base, expected) {
            if (!isNonBlankString(conceptId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid concept save.'));
            }
            if (expected !== undefined && !isPlainObject(expected)) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid concept save.'));
            }
            const owns = expected || {};
            for (const field of Object.keys(owns)) {
                if (owns[field] !== null && !isNonBlankString(owns[field])) {
                    return Promise.reject(localStoreError('invalid_envelope',
                        'Invalid concept save.'));
                }
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (CONCEPT_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable concept field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertConceptIsNotBeingDeleted(rows, conceptId, 'edited');
                    const createOp = conceptCreationDependency(rows, conceptId,
                        'it cannot be edited');
                    const written = [];
                    for (const field of Object.keys(changes)) {
                        const desired = changes[field];
                        const observed = base[field];
                        const existing = rows.find(r => r.operation === 'SET_CONCEPT_FIELD' &&
                            r.entity_type === 'concept' && r.entity_id === conceptId &&
                            r.payload.field === field && r.status !== STATUS_ACKNOWLEDGED);
                        /* The session's own row has left the queue since it was
                         * read: the save was measured on a row that is gone. */
                        if (!existing && typeof owns[field] === 'string') {
                            throw Object.assign(localStoreError('scope_busy',
                                'This field changed since the editor read it.'), { prksBusyForeign: true });
                        }
                        if (existing) {
                            const foreign = Object.prototype.hasOwnProperty.call(owns, field) &&
                                owns[field] !== existing.op_id;
                            if (foreign || existing.status !== STATUS_PENDING ||
                                existing.attempt_count > 0) {
                                throw Object.assign(localStoreError('scope_busy',
                                    'This field is syncing or needs resolution.'), {
                                    prksBusyOpId: existing.op_id,
                                    prksBusyStatus: existing.status,
                                    prksBusyForeign: foreign,
                                });
                            }
                            if (existing.payload.value === desired) {
                                written.push(existing);
                                continue;
                            }
                            await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        }
                        if (desired === observed.value) continue;
                        written.push(await insertEnvelopeIn(request, {
                            operation: 'SET_CONCEPT_FIELD', entity_type: 'concept',
                            entity_id: conceptId, payload: { field, value: desired },
                            base_revision: observed.revision,
                            depends_on: createOp ? [createOp.op_id] : [],
                        }, null));
                    }
                    setResult(written);
                });
        }

        /**
         * The NAME and the ALIAS SET, as one decision.
         *
         * Renaming keeps the old name reachable as an alias, so a rename writes
         * into the set an alias edit changes. They cannot be separate conflict
         * units without each silently overwriting the other's half.
         *
         * `observed` is `{name, aliases, revision}`.
         * @param {unknown} conceptId
         * @param {unknown} name
         * @param {readonly unknown[]} aliases
         * @param {{name: string, aliases: readonly string[], revision: number}} observed
         * @param {string | null} [expectedOpId]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setConceptIdentity(conceptId, name, aliases, observed, expectedOpId) {
            if (expectedOpId !== undefined && expectedOpId !== null &&
                !isNonBlankString(expectedOpId)) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid identity editor session.'));
            }
            if (!isNonBlankString(conceptId) || !Array.isArray(aliases) ||
                !isPlainObject(observed) || typeof observed.name !== 'string' ||
                !Array.isArray(observed.aliases) ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid concept identity.'));
            }
            if (aliases.some(alias => typeof alias !== 'string')) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Each alias must be a string.'));
            }
            const desired = conceptIdentityRow(name, aliases);
            if (!desired) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'A concept needs a name.'));
            }
            /* The envelope limit applies to what is queued: an alias the
             * name's key or an earlier alias already holds is not sent. */
            if (desired.aliases.length > CONCEPT_MAX_ALIASES) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'That is too many aliases.'));
            }
            const desiredName = desired.name;
            const desiredAliases = desired.aliases;
            const sameAs = (/** @type {unknown} */ otherName, /** @type {unknown} */ otherAliases) =>
                otherName === desiredName && Array.isArray(otherAliases) &&
                otherAliases.length === desiredAliases.length &&
                otherAliases.every((a, i) => a === desiredAliases[i]);
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertConceptIsNotBeingDeleted(rows, conceptId, 'renamed');
                    const createOp = conceptCreationDependency(rows, conceptId,
                        'it cannot be renamed');
                    const identityRows = rows.filter(r => r.operation === 'SET_CONCEPT_IDENTITY' &&
                        r.entity_type === 'concept' && r.entity_id === conceptId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    const refused = identityRows.filter(refusedEdit);
                    const existing = identityRows.find(r => !refusedEdit(r));
                    if (!existing && typeof expectedOpId === 'string') {
                        throw Object.assign(localStoreError('scope_busy',
                            'This concept’s identity changed since the editor read it.'),
                        { prksBusyForeign: true });
                    }
                    if (existing) {
                        const foreign = expectedOpId !== undefined &&
                            expectedOpId !== existing.op_id;
                        if (foreign || existing.status !== STATUS_PENDING ||
                            existing.attempt_count > 0) {
                            throw Object.assign(localStoreError('scope_busy',
                                'This concept’s identity is syncing or needs resolution.'), {
                                prksBusyForeign: foreign,
                            });
                        }
                        if (sameAs(existing.payload.name, existing.payload.aliases || [])) {
                            setResult(existing);
                            return;
                        }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    await replaceRefusedEdits(request, rows, refused);
                    if (sameAs(observed.name, observed.aliases)) { setResult(null); return; }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_CONCEPT_IDENTITY', entity_type: 'concept',
                        entity_id: conceptId,
                        payload: { name: desiredName, aliases: desiredAliases },
                        base_revision: observed.revision,
                        depends_on: createOp ? [createOp.op_id] : [],
                    }, null));
                });
        }

        /**
         * The whole parent set, as ONE structural judgement.
         *
         * A Concept created on this device may be chosen as a parent before the
         * server has heard of it, so this waits for every such creation -- the
         * server cannot put a Concept under a parent it does not have.
         *
         * `parents` is the set, or a function from the set the Concept has now
         * (the unsent one before the acknowledged one). It runs in the
         * transaction, so a change another tab queued meanwhile stays. The
         * result keeps the base that unsent set was chosen on: the server then
         * refuses it, rather than drop a parent added there since.
         * `observed` is `{parent_ids, revision}`.
         * @param {unknown} conceptId
         * @param {readonly unknown[] | ((now: readonly string[]) => readonly unknown[])} parents
         * @param {{parent_ids: readonly string[], revision: number}} observed
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setConceptParents(conceptId, parents, observed) {
            if (!isNonBlankString(conceptId) || !(Array.isArray(parents) || typeof parents === 'function') ||
                !isPlainObject(observed) || !Array.isArray(observed.parent_ids) ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid concept parents.'));
            }
            /**
             * @param {readonly unknown[]} parentIds
             * @returns {string[]}
             */
            const checked = parentIds => {
                if (parentIds.length > CONCEPT_MAX_PARENTS) {
                    throw localStoreError('invalid_envelope', 'That is too many parents.');
                }
                /** @type {string[]} */
                const ids = [];
                for (const raw of parentIds) {
                    if (!isNonBlankString(raw)) {
                        throw localStoreError('invalid_envelope', 'Each parent id must be a string.');
                    }
                    const pid = raw.trim();
                    if (pid === conceptId) {
                        throw localStoreError('invalid_envelope', 'A concept cannot be its own parent.');
                    }
                    if (ids.indexOf(pid) === -1) ids.push(pid);
                }
                return ids;
            };
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertConceptIsNotBeingDeleted(rows, conceptId, 'reparented');
                    const parentRows = rows.filter(r => r.operation === 'SET_CONCEPT_PARENTS' &&
                        r.entity_type === 'concept' && r.entity_id === conceptId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    const existing = parentRows.find(r => !refusedEdit(r));
                    const now = existing ? /** @type {string[]} */ (existing.payload.parent_ids || []) : observed.parent_ids;
                    const desired = checked(typeof parents === 'function' ? parents(now) : parents);
                    /* A SET, so order is not part of the decision -- two devices that
                     * chose the same parents made the same choice. */
                    /** @param {unknown} list */
                    const sameSet = list => Array.isArray(list) && list.length === desired.length &&
                        desired.every(id => list.indexOf(id) !== -1);
                    const waitFor = [];
                    const createOp = conceptCreationDependency(rows, conceptId,
                        'it cannot be reparented');
                    if (createOp) waitFor.push(createOp.op_id);
                    for (const pid of desired) {
                        assertConceptIsNotBeingDeleted(rows, pid, 'used as a parent');
                        const parentOp = conceptCreationDependency(rows, pid,
                            'nothing can be put under it');
                        if (parentOp && waitFor.indexOf(parentOp.op_id) === -1) {
                            waitFor.push(parentOp.op_id);
                        }
                    }
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This concept’s hierarchy is syncing or needs resolution.');
                        }
                        if (sameSet(existing.payload.parent_ids || [])) {
                            setResult(existing);
                            return;
                        }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    await replaceRefusedEdits(request, rows, parentRows.filter(refusedEdit));
                    const unsentBase = typeof parents === 'function' && existing && existing.local_context
                        ? existing.local_context.observed_parent_ids : null;
                    const base = existing && Array.isArray(unsentBase)
                        ? { parent_ids: unsentBase, revision: existing.base_revision } : observed;
                    if (sameSet(base.parent_ids)) { setResult(null); return; }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_CONCEPT_PARENTS', entity_type: 'concept',
                        entity_id: conceptId, payload: { parent_ids: desired },
                        base_revision: base.revision,
                        depends_on: waitFor,
                    }, { observed_parent_ids: base.parent_ids.map(id => String(id).trim()) }));
                });
        }

        /**
         * Delete a Concept, cancelling what was never sent.
         *
         * Another Concept's parent set that names it is kept and sent first
         * (the delete handler's readiness barrier), so a refused deletion keeps
         * every edge. A Concept never sent only leaves that set.
         * @param {unknown} conceptId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteConcept(conceptId, label) {
            if (!isNonBlankString(conceptId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid concept.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingConcept(rows, conceptId);
                    const already = mine.find(r => r.operation === 'DELETE_CONCEPT');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const own = mine.filter(r => r.entity_id === conceptId);
                    const others = mine.filter(r => r.entity_id !== conceptId);
                    const ownIds = own.map(r => r.op_id);
                    const creation = own.find(r => r.operation === 'CREATE_CONCEPT');
                    if (creation && neverSent(creation) && mine.every(neverSent)) {
                        /* The server never hears of this Concept, so another
                         * Concept's parent set only drops it. */
                        const rewritten = new Set();
                        for (const row of others) {
                            const listed = row.payload.parent_ids;
                            if (!Array.isArray(listed)) continue;
                            const parentIds = listed.filter(id => id !== conceptId);
                            const base = row.local_context && row.local_context.observed_parent_ids;
                            if (Array.isArray(base) && base.length === parentIds.length &&
                                parentIds.every(id => base.indexOf(id) !== -1)) {
                                own.push(row);
                                continue;
                            }
                            rewritten.add(row);
                            await request(STORE_OPERATIONS, s => s.put(Object.assign({}, row, {
                                payload: Object.assign({}, row.payload, { parent_ids: parentIds }),
                                depends_on: (row.depends_on || []).filter(id => ownIds.indexOf(id) === -1),
                            })));
                        }
                        await foldAwayWithLinks(request, rows.filter(r => !rewritten.has(r)), own);
                        setResult(null);
                        return;
                    }
                    /* Another Concept's parent set that names this one stays as
                     * it is; the delete handler sends it first. */
                    const waitFor = [];
                    for (const row of own) {
                        if (neverSent(row) && row.operation !== 'CREATE_CONCEPT') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_CONCEPT', entity_type: 'concept',
                        entity_id: conceptId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /* ---- Arguments and Stances: construction, fields, two aggregates, deletion ---- */

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} argumentId
         * @param {string} verb
         * @returns {void}
         */
        function assertArgumentIsNotBeingDeleted(rows, argumentId, verb) {
            const pendingDelete = (rows || []).find(r => r &&
                r.operation === 'DELETE_ARGUMENT' && r.entity_id === argumentId &&
                r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This argument is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * The shape check both aggregate writers and construction share.
         *
         * Returns the canonical list, or throws. What it does NOT check is
         * existence, the verdict vocabulary or acyclicity: those live in the
         * database, an offline device cannot see them, and pretending to know
         * them here would refuse edits the server would have accepted.
         * @param {unknown} targets
         * @returns {PrksArgumentTargetRow[]}
         */
        function canonicalArgumentTargets(targets) {
            if (!Array.isArray(targets) || targets.length > ARGUMENT_MAX_TARGETS) {
                throw localStoreError('invalid_envelope', 'Invalid argument targets.');
            }
            const out = [];
            const seen = [];
            for (const raw of targets) {
                if (!isPlainObject(raw) || !isNonBlankString(raw.id) ||
                    !isNonBlankString(raw.verdict_id) ||
                    (raw.type !== 'position' && raw.type !== 'argument')) {
                    throw localStoreError('invalid_envelope', 'Invalid argument target.');
                }
                const row = argumentTargetRow(raw);
                const key = row.type + ':' + row.id;
                if (seen.indexOf(key) !== -1) {
                    throw localStoreError('invalid_envelope', 'Duplicate argument target.');
                }
                seen.push(key);
                out.push(row);
            }
            return out;
        }

        /** The same, for the ordered citation list.
         * @param {unknown} sources
         * @returns {PrksArgumentSourceRow[]}
         */
        function canonicalArgumentSources(sources) {
            if (!Array.isArray(sources) || sources.length > ARGUMENT_MAX_SOURCES) {
                throw localStoreError('invalid_envelope', 'Invalid argument sources.');
            }
            const out = [];
            const seen = [];
            for (const raw of sources) {
                if (!isPlainObject(raw) || !isNonBlankString(raw.work_id)) {
                    throw localStoreError('invalid_envelope', 'Invalid argument source.');
                }
                const row = argumentSourceRow(raw);
                const key = argumentSourceKey(row);
                if (seen.indexOf(key) !== -1) {
                    throw localStoreError('duplicate_source', 'Duplicate argument source.');
                }
                seen.push(key);
                out.push(row);
            }
            return out;
        }

        /**
         * The captures a citation list waits for; refuses a source that is being deleted.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {readonly PrksArgumentSourceRow[]} sources
         * @param {string[]} waitFor
         * @returns {string[]}
         */
        function argumentSourceDependencies(rows, sources, waitFor) {
            for (const source of sources) {
                assertWorkIsNotBeingDeleted(rows, source.work_id, 'cited');
                if (!source.passage_id) continue;
                if (operationsNamingPassage(rows, source.passage_id).some(row => row.operation === 'DELETE_PASSAGE')) {
                    throw localStoreError('source_deleted', 'That Passage is being deleted, so nothing can cite it.');
                }
                const op = passageCreationDependency(rows, source.passage_id, 'nothing can cite it');
                if (op && waitFor.indexOf(op.op_id) === -1) waitFor.push(op.op_id);
            }
            return waitFor;
        }

        /**
         * Every still-unacknowledged creation a target list depends on.
         *
         * A Position or an Argument this device minted offline can be targeted
         * before any server has heard of it, and the dependency is what keeps
         * the two in order. Works are NOT in this list because PRKS has no
         * durable Work creation: a source can only name a Work the server
         * already has.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {readonly PrksArgumentTargetRow[]} targets
         * @param {string[]} waitFor
         * @returns {string[]}
         */
        function argumentTargetDependencies(rows, targets, waitFor) {
            for (const target of targets) {
                if (target.type === 'position') {
                    assertPositionIsNotBeingDeleted(rows, target.id, 'targeted');
                    const op = positionCreationDependency(rows, target.id,
                        'nothing can target it');
                    if (op && waitFor.indexOf(op.op_id) === -1) waitFor.push(op.op_id);
                } else {
                    assertArgumentIsNotBeingDeleted(rows, target.id, 'targeted');
                    const op = argumentCreationDependency(rows, target.id,
                        'nothing can respond to it');
                    if (op && waitFor.indexOf(op.op_id) === -1) waitFor.push(op.op_id);
                }
            }
            return waitFor;
        }

        /**
         * Construct an Argument under an id this device mints, CARRYING its
         * initial sources and targets.
         *
         * They are part of the construction rather than two follow-up
         * operations because the server applies them in one transaction: the
         * Response and Create-from-Work flows both produce an already-connected
         * record. Splitting them here would make the halves separately
         * refusable, and a user who asked to answer something would be left
         * with a standalone Argument instead.
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createArgument(fields) {
            const src = isPlainObject(fields) ? fields : {};
            const name = src.name == null ? '' : String(src.name).trim();
            const kind = src.kind == null ? 'argument' : String(src.kind).trim();
            const mainText = src.main_text == null ? '' : String(src.main_text);
            if (!name) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'An argument needs a name.'));
            }
            if (ARGUMENT_KINDS.indexOf(kind) === -1) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Kind must be argument or stance.'));
            }
            let sources;
            let targets;
            try {
                sources = canonicalArgumentSources(src.sources == null ? [] : src.sources);
                targets = canonicalArgumentTargets(src.targets == null ? [] : src.targets);
            } catch (error) {
                return Promise.reject(error);
            }
            const argumentId = generateEntityId('A', uuid);
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const waitFor = argumentTargetDependencies(rows, targets,
                        argumentSourceDependencies(rows, sources, []));
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_ARGUMENT', entity_type: 'argument',
                        entity_id: argumentId,
                        payload: { name: name, kind: kind, main_text: mainText,
                                   sources: sources, targets: targets },
                        base_revision: null, depends_on: waitFor,
                    }, null));
                });
        }

        /** One Save, however many of an Argument's fields it touched. */
        /** An editor session names the unsent row it measured from, as the
         * row's stamp (`argumentRowStamp`), or null for none. Checked here,
         * in the transaction that replaces it: a row another tab queued,
         * one that settled, or one another tab coalesced in place since the
         * session read the queue is not the editor's to replace. A source
         * row a pending Work deletion waits on keeps its op_id when it is
         * coalesced, so the stamp holds its base revision and payload too.
         * @param {PrksStoredOperation | undefined} existing
         * @param {PrksExpectedRow | null | undefined} expected
         * @param {string} what
         * @returns {void}
         */
        function assertExpectedArgumentRow(existing, expected, what) {
            if (expected === undefined) return;
            if (existing ? (expected !== null && expected.op_id === existing.op_id &&
                    expected.base_revision === existing.base_revision &&
                    expected.payload === JSON.stringify(existing.payload)) : expected === null) return;
            throw Object.assign(localStoreError('scope_busy',
                'Another edit of this argument\u2019s ' + what + ' was queued since the editor read it.'),
            { prksBusyForeign: true });
        }

        /**
         * @param {unknown} expected
         * @returns {expected is PrksExpectedRow | null | undefined}
         */
        function validExpected(expected) {
            return expected === undefined || expected === null || (isPlainObject(expected) &&
                isNonBlankString(expected.op_id) && typeof expected.payload === 'string' &&
                (expected.base_revision === null || Number.isSafeInteger(expected.base_revision)));
        }

        /**
         * @param {unknown} argumentId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {Readonly<Record<string, PrksExpectedRow | null>>} [expected]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function saveArgumentFields(argumentId, changes, base, expected) {
            if (!isNonBlankString(argumentId) || !isPlainObject(changes) || !isPlainObject(base) ||
                (expected !== undefined && (!isPlainObject(expected) ||
                    !Object.keys(expected).every(field => validExpected(expected[field]))))) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid argument save.'));
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (ARGUMENT_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable argument field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            if (typeof changes.name === 'string' && !changes.name.trim()) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'An argument needs a name.'));
            }
            if (typeof changes.kind === 'string' &&
                ARGUMENT_KINDS.indexOf(changes.kind.trim()) === -1) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Kind must be argument or stance.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertArgumentIsNotBeingDeleted(rows, argumentId, 'edited');
                    const createOp = argumentCreationDependency(rows, argumentId,
                        'it cannot be edited');
                    const written = [];
                    for (const field of Object.keys(changes)) {
                        const desired = changes[field];
                        const observed = base[field];
                        const existing = rows.find(r => r.operation === 'SET_ARGUMENT_FIELD' &&
                            r.entity_type === 'argument' && r.entity_id === argumentId &&
                            r.payload.field === field && r.status !== STATUS_ACKNOWLEDGED);
                        assertExpectedArgumentRow(existing, expected && Object.prototype.hasOwnProperty
                            .call(expected, field) ? expected[field] : undefined, 'field');
                        if (existing) {
                            if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                                throw localStoreError('scope_busy',
                                    'This field is syncing or needs resolution.');
                            }
                            if (existing.payload.value === desired) {
                                written.push(existing);
                                continue;
                            }
                            await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        }
                        if (desired === observed.value) continue;
                        written.push(await insertEnvelopeIn(request, {
                            operation: 'SET_ARGUMENT_FIELD', entity_type: 'argument',
                            entity_id: argumentId, payload: { field, value: desired },
                            base_revision: observed.revision,
                            depends_on: createOp ? [createOp.op_id] : [],
                        }, null));
                    }
                    setResult(written);
                });
        }

        /**
         * A page shows a citation without its Passage as soon as the deletion waits. The queued
         * list names that Passage until then: only the server can give the pages their Version.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {readonly PrksArgumentSourceRow[]} desired
         * @param {unknown} before the list that `desired` replaces
         * @returns {PrksArgumentSourceRow[]}
         */
        function withQuotesBeingDeleted(rows, desired, before) {
            const old = (Array.isArray(before) ? before : []).map(argumentSourceRow);
            const place = (/** @type {PrksArgumentSourceRow} */ row) => row.work_id + '\n' + row.pages;
            const plain = new Set(old.filter(row => !row.passage_id).map(place));
            const going = old.filter(row => row.passage_id &&
                operationsNamingPassage(rows, row.passage_id).some(op => op.operation === 'DELETE_PASSAGE'));
            /* One shown row can stand for quotes of several Versions. */
            return desired.flatMap(row => {
                const quotes = row.passage_id ? [] : going.filter(quote => place(quote) === place(row));
                return quotes.length && !plain.has(place(row)) ? quotes : [row].concat(quotes);
            });
        }

        /**
         * Replace the whole citation list.
         *
         * ORDERED, unlike a Concept's parents: the same Works in a different
         * order is a different list, so equality here compares positions too.
         * @param {unknown} argumentId
         * @param {unknown} sources
         * @param {{sources: readonly unknown[], revision: number}} observed
         * @param {PrksExpectedRow | null} [expected]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setArgumentSources(argumentId, sources, observed, expected) {
            if (!isNonBlankString(argumentId) || !isPlainObject(observed) || !validExpected(expected) ||
                !Array.isArray(observed.sources) ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid argument sources.'));
            }
            /** @type {PrksArgumentSourceRow[]} */
            let desired;
            try {
                desired = canonicalArgumentSources(sources);
            } catch (error) {
                return Promise.reject(error);
            }
            const same = (/** @type {unknown} */ list) => Array.isArray(list) && list.length === desired.length &&
                desired.every((row, i) => list[i] && list[i].work_id === row.work_id &&
                    (list[i].pages == null ? '' : String(list[i].pages)) === row.pages &&
                    argumentSourceRow(list[i]).passage_id === row.passage_id);
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertArgumentIsNotBeingDeleted(rows, argumentId, 'cited');
                    const waitFor = argumentSourceDependencies(rows, desired, []);
                    const createOp = argumentCreationDependency(rows, argumentId,
                        'its sources cannot be changed');
                    if (createOp) waitFor.push(createOp.op_id);
                    const existing = rows.find(r => r.operation === 'SET_ARGUMENT_SOURCES' &&
                        r.entity_type === 'argument' && r.entity_id === argumentId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    assertExpectedArgumentRow(existing, expected, 'sources');
                    desired = withQuotesBeingDeleted(rows, desired,
                        existing ? existing.payload.sources : createOp ? createOp.payload.sources : observed.sources);
                    for (const row of desired) {
                        const capture = row.passage_id && rows.find(op => op.operation === 'CREATE_PASSAGE' &&
                            op.entity_id === row.passage_id && op.status !== STATUS_ACKNOWLEDGED);
                        if (capture && waitFor.indexOf(capture.op_id) === -1) waitFor.push(capture.op_id);
                    }
                    /* A Passage that leaves the list can be deleted next, or is
                     * already: its deletion changes the list on the server too,
                     * so it waits for this row (`deleteReadyToSend`). */
                    /** @type {Set<string>} */
                    const replaced = new Set(replacedPassages(existing));
                    for (const row of observed.sources) {
                        const quoted = argumentSourceRow(row).passage_id;
                        if (quoted) replaced.add(quoted);
                    }
                    for (const row of desired) if (row.passage_id) replaced.delete(row.passage_id);
                    const context = replaced.size ? { replaced_passages: Array.from(replaced) } : null;
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This argument’s sources are syncing or need resolution.');
                        }
                        if (same(existing.payload.sources || [])) { setResult(existing); return; }
                        /* A pending Work deletion may be waiting on this
                         * source replacement. Reuse its id and local-only
                         * ordering marker when coalescing, or the deletion
                         * could race its source revision and conflict. */
                        const held = existing.local_context && existing.local_context.pending_work_deletions;
                        const pendingWorkDeletions = Array.isArray(held) ? held : [];
                        const required = rows.some(r => r.status !== STATUS_ACKNOWLEDGED && (
                            (Array.isArray(r.depends_on) &&
                                r.depends_on.indexOf(existing.op_id) !== -1) ||
                            (r.operation === 'DELETE_WORK' &&
                                pendingWorkDeletions.indexOf(r.entity_id) !== -1)));
                        if (required) {
                            const updated = Object.assign({}, existing, {
                                payload: Object.assign({}, existing.payload, { sources: desired }),
                                depends_on: waitFor,
                                local_context: Object.assign({}, existing.local_context,
                                    { replaced_passages: Array.from(replaced) }),
                            });
                            await request(STORE_OPERATIONS, s => s.put(updated));
                            setResult(updated);
                            return;
                        }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    if (same(observed.sources)) { setResult(null); return; }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_ARGUMENT_SOURCES', entity_type: 'argument',
                        entity_id: argumentId, payload: { sources: desired },
                        base_revision: observed.revision, depends_on: waitFor,
                    }, context));
                });
        }

        /**
         * Replace the whole target list, Positions and Arguments together.
         *
         * ONE operation across both, because the user chose one list: sending
         * two would let each overwrite the other's half, and the server's
         * acyclicity rule spans both anyway.
         * @param {unknown} argumentId
         * @param {unknown} targets
         * @param {{targets: readonly unknown[], revision: number}} observed
         * @param {PrksExpectedRow | null} [expected]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setArgumentTargets(argumentId, targets, observed, expected) {
            if (!isNonBlankString(argumentId) || !isPlainObject(observed) || !validExpected(expected) ||
                !Array.isArray(observed.targets) ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid argument targets.'));
            }
            let desired;
            try {
                desired = canonicalArgumentTargets(targets);
            } catch (error) {
                return Promise.reject(error);
            }
            if (desired.some(t => t.type === 'argument' && t.id === argumentId)) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'An argument cannot respond to itself.'));
            }
            const same = (/** @type {unknown} */ list) => Array.isArray(list) && list.length === desired.length &&
                desired.every((row, i) => list[i] && list[i].type === row.type &&
                    list[i].id === row.id && list[i].verdict_id === row.verdict_id);
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertArgumentIsNotBeingDeleted(rows, argumentId, 'retargeted');
                    const waitFor = [];
                    const createOp = argumentCreationDependency(rows, argumentId,
                        'its targets cannot be changed');
                    if (createOp) waitFor.push(createOp.op_id);
                    argumentTargetDependencies(rows, desired, waitFor);
                    const existing = rows.find(r => r.operation === 'SET_ARGUMENT_TARGETS' &&
                        r.entity_type === 'argument' && r.entity_id === argumentId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    assertExpectedArgumentRow(existing, expected, 'targets');
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This argument’s targets are syncing or need resolution.');
                        }
                        if (same(existing.payload.targets || [])) { setResult(existing); return; }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    if (same(observed.targets)) { setResult(null); return; }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_ARGUMENT_TARGETS', entity_type: 'argument',
                        entity_id: argumentId, payload: { targets: desired },
                        base_revision: observed.revision, depends_on: waitFor,
                    }, null));
                });
        }

        /**
         * Delete an Argument, cancelling what was never sent.
         *
         * An Argument this device had given to another as a TARGET counts as
         * naming it: sending "respond to that" immediately before "delete that"
         * asks the server to do work the next operation destroys, and the
         * server would then refuse the deletion for being targeted.
         * @param {unknown} argumentId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deleteArgument(argumentId, label) {
            if (!isNonBlankString(argumentId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid argument.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingArgument(rows, argumentId);
                    const already = mine.find(r => r.operation === 'DELETE_ARGUMENT');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    /* Only actual hard dependencies prevent cancelling an
                     * unsent source edit. Work deletion waits on that edit via
                     * a live ordering barrier, not depends_on: deleting the
                     * Argument supersedes its unsent source selection, so the
                     * source can be cancelled and the Work delete released. */
                    const hasExternalDependent = (/** @type {PrksStoredOperation} */ row) => awaitedOutside(rows, mine, row);
                    const creation = mine.find(r => r.operation === 'CREATE_ARGUMENT' &&
                        r.entity_id === argumentId);
                    if (foldable(rows, mine, creation)) {
                        /* Another Argument's target list names this one, but
                         * it is that Argument's whole change: it stays. */
                        await foldAway(request, rows, mine.filter(r =>
                            r.entity_type === 'argument' && r.entity_id === argumentId));
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (neverSent(row) && !hasExternalDependent(row) &&
                            !(row.operation === 'CREATE_ARGUMENT' &&
                                row.entity_id === argumentId)) {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else if (!(row.entity_type === 'argument' &&
                                row.entity_id === argumentId &&
                                (row.operation === 'SET_ARGUMENT_SOURCES' ||
                                 row.operation === 'SET_ARGUMENT_FIELD' ||
                                 row.operation === 'SET_ARGUMENT_TARGETS'))) {
                            /* A possibly-sent edit to this Argument may
                             * conflict. The family delete handler orders
                             * around all three edit families without
                             * requiring their successful acknowledgements. */
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_ARGUMENT', entity_type: 'argument',
                        entity_id: argumentId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /* ---- Playlists: construction, fields, membership, order, deletion ---- */

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} playlistId
         * @param {string} verb
         * @returns {void}
         */
        function assertPlaylistIsNotBeingDeleted(rows, playlistId, verb) {
            const pendingDelete = (rows || []).find(r => r &&
                r.operation === 'DELETE_PLAYLIST' && r.entity_id === playlistId &&
                r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This playlist is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * @param {unknown} fields
         * @returns {Promise<PrksStoredOperation>}
         */
        function createPlaylist(fields) {
            const payload = canonicalPlaylistPayload(fields);
            if (!payload.title) payload.title = 'Untitled playlist'; // i18n-exempt: the stored default title
            return runIntent(
                async (request, setResult) => {
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_PLAYLIST', entity_type: 'playlist',
                        entity_id: generateEntityId('PL', uuid),
                        payload: payload, base_revision: null,
                    }, null));
                });
        }

        /** One Save, however many of a playlist's fields it touched. */
        /**
         * The revision a field write is recorded against, or null when there
         * is nothing to record. Returning to the pinned value is normally no
         * change; but when Edit opened on this device's own unsent edit
         * (`observed.pending`) and that edit has left the queue since, the
         * server holds it and returning is a real change. It is measured
         * against that edit's ACK, from its row or from the record its
         * retirement left. Without either it is measured against the pinned
         * revision, where a server that moved on refuses it as a conflict
         * instead of this device dropping it silently.
         * @param {string} operation
         * @param {string} entityId
         * @param {string} field
         * @returns {string}
         */
        function retiredFieldAckKey(operation, entityId, field) {
            return META_RETIRED_FIELD_ACK_PREFIX + operation + '\u0000' + entityId + '\u0000' + field;
        }

        /**
         * @param {PrksStoreRequest} request
         * @param {string} operation
         * @param {string} entityId
         * @param {string} field
         * @returns {Promise<PrksRetiredFieldAck | null>}
         */
        async function retiredFieldAckIn(request, operation, entityId, field) {
            const row = await request(STORE_METADATA, s => s.get(retiredFieldAckKey(operation, entityId, field)));
            return row && typeof row.op_id === 'string' && typeof row.server_revision === 'number' &&
                Number.isSafeInteger(row.server_revision)
                ? { op_id: row.op_id, server_revision: row.server_revision } : null;
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {PrksStoredOperation | undefined} existing
         * @param {(row: PrksStoredOperation) => boolean} isFieldRow
         * @param {string} desired
         * @param {PrksObservedField} observed
         * @param {PrksRetiredFieldAck | null} retired
         * @returns {number | null}
         */
        function fieldWriteRevision(rows, existing, isFieldRow, desired, observed, retired) {
            /* The ACK of the unsent edit the form was opened on, while its row
             * is still here: that edit is now the server's value, so any
             * further write is measured from it, not from the revision it
             * replaced (which would come back as a conflict with itself). */
            const shownPending = typeof observed.pending === 'string' && observed.pending !== observed.value;
            /* By operation id: a replacement queued with the same base and value is not that edit. */
            const isShownEdit = (/** @type {PrksSyncOperation | PrksRetiredFieldAck} */ r) => typeof observed.pendingOp === 'string' && r.op_id === observed.pendingOp;
            const acknowledged = shownPending ? (rows.find(r => isFieldRow(r) &&
                r.status === STATUS_ACKNOWLEDGED && isShownEdit(r) &&
                Number.isSafeInteger(r.server_revision)) || (retired && isShownEdit(retired) ? retired : null)) : null;
            if (desired !== observed.value) {
                return acknowledged ? acknowledged.server_revision : observed.revision;
            }
            /* Only the edit the form was opened on is cancelled by returning
             * to the pinned value. Once it has retired, a replacement is not
             * ours: the revert is queued and a server that moved on refuses it. */
            const original = existing && (typeof observed.pending !== 'string'
                ? existing.base_revision === observed.revision : isShownEdit(existing));
            if (!acknowledged && (original || typeof observed.pending !== 'string' || observed.pending === observed.value)) {
                return null;
            }
            return acknowledged ? acknowledged.server_revision : observed.revision;
        }

        /** An unsent edit the form never showed belongs to another edit
         * session on this device; replacing it would drop that edit unseen.
         * Equal text alone is no proof: the same text at another base is a
         * different edit.
         * @param {PrksStoredOperation} existing
         * @param {PrksObservedField} observed
         * @returns {void}
         */
        function assertShownUnsentEdit(existing, observed) {
            const shownValue = typeof observed.pending === 'string' ? observed.pending : observed.value;
            const sameEdit = existing.payload.value === shownValue &&
                existing.base_revision === observed.revision;
            if (existing.op_id !== observed.pendingOp && !sameEdit) {
                throw localStoreError('pending_elsewhere',
                    'Another tab on this device has an unsent change to this field.');
            }
        }

        /**
         * @param {unknown} playlistId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {PrksStillOwns} [stillOwns]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function savePlaylistFields(playlistId, changes, base, stillOwns) {
            if (!isNonBlankString(playlistId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid playlist save.'));
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (PLAYLIST_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable playlist field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    if (!callerStillOwns(stillOwns)) { setResult([]); return; }
                    assertPlaylistIsNotBeingDeleted(rows, playlistId, 'edited');
                    const createOp = playlistCreationDependency(rows, playlistId,
                        'it cannot be edited');
                    const written = [];
                    let mutated = false;
                    for (const field of Object.keys(changes)) {
                        const desired = changes[field];
                        const observed = base[field];
                        const isFieldRow = (/** @type {PrksStoredOperation} */ r) => r.operation === 'SET_PLAYLIST_FIELD' &&
                            r.entity_type === 'playlist' && r.entity_id === playlistId &&
                            r.payload.field === field;
                        const existing = rows.find(r => isFieldRow(r) && r.status !== STATUS_ACKNOWLEDGED);
                        if (existing) {
                            if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                                throw localStoreError('scope_busy',
                                    'This field is syncing or needs resolution.');
                            }
                            if (existing.payload.value === desired) {
                                written.push(existing);
                                continue;
                            }
                            assertShownUnsentEdit(existing, observed);
                            if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                            await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                            mutated = true;
                            abandonUnownedWrite(stillOwns, true);
                        }
                        const retired = await retiredFieldAckIn(request, 'SET_PLAYLIST_FIELD', playlistId, field);
                        if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                        const baseRevision = fieldWriteRevision(rows, existing, isFieldRow, desired, observed, retired);
                        if (baseRevision === null) continue;
                        written.push(await insertEnvelopeIn(request, {
                            operation: 'SET_PLAYLIST_FIELD', entity_type: 'playlist',
                            entity_id: playlistId, payload: { field, value: desired },
                            base_revision: baseRevision,
                            depends_on: createOp ? [createOp.op_id] : [],
                        }, null, stillOwns));
                        mutated = true;
                        abandonUnownedWrite(stillOwns, true);
                    }
                    setResult(written);
                });
        }

        /**
         * "This video is now in that playlist", coalescing.
         *
         * A video is in at most ONE playlist, so this is a scalar on the WORK
         * and `''` means "in no playlist". Putting it back where it already was
         * leaves no intent at all. `observed` is `{playlist_id, revision}`.
         * @param {unknown} workId
         * @param {string} playlistId
         * @param {{playlist_id: string, revision: number}} observed
         * @param {Readonly<Record<string, unknown>> | null} [localContext]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setWorkPlaylist(workId, playlistId, observed, localContext) {
            if (!isNonBlankString(workId) || typeof playlistId !== 'string' ||
                !isPlainObject(observed) || typeof observed.playlist_id !== 'string' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid filing.'));
            }
            const desired = playlistId.trim();
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertWorkIsNotBeingDeleted(rows, workId, 'added to a playlist');
                    if (desired) assertPlaylistIsNotBeingDeleted(rows, desired, 'added to');
                    const existing = rows.find(r => r.operation === 'SET_WORK_PLAYLIST' &&
                        r.entity_type === 'work' && r.entity_id === workId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This file’s playlist is syncing or needs resolution.');
                        }
                        if (existing.payload.playlist_id === desired) {
                            setResult(existing);
                            return;
                        }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    if (desired === observed.playlist_id) { setResult(null); return; }
                    const createOp = desired
                        ? playlistCreationDependency(rows, desired,
                            'nothing can be added to it')
                        : null;
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'SET_WORK_PLAYLIST', entity_type: 'work',
                        entity_id: workId, payload: { playlist_id: desired },
                        base_revision: observed.revision,
                        depends_on: createOp ? [createOp.op_id] : [],
                    }, localContext || null));
                });
        }

        /**
         * The whole order, as ONE aggregate.
         *
         * A drag replaces the previous unsent drag rather than queueing beside
         * it: both describe the same decision -- "this is the order" -- and the
         * later one is what the user is looking at. That is coalescing, not
         * merging: two DIFFERENT devices' orders still conflict on the server.
         *
         * `observed` is `{work_ids, revision}`. An order equal to the
         * acknowledged one leaves no intent.
         * @param {unknown} playlistId
         * @param {readonly unknown[]} workIds
         * @param {{work_ids: readonly unknown[], revision: number}} observed
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function reorderPlaylistItems(playlistId, workIds, observed) {
            if (!isNonBlankString(playlistId) || !Array.isArray(workIds) ||
                !isPlainObject(observed) || !Array.isArray(observed.work_ids) ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid order.'));
            }
            if (workIds.length > PLAYLIST_MAX_ITEMS) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'This playlist is too long to reorder.'));
            }
            /** @type {string[]} */
            const desired = [];
            for (const workId of workIds) {
                if (!isNonBlankString(workId)) {
                    return Promise.reject(localStoreError('invalid_envelope',
                        'Invalid order.'));
                }
                if (desired.indexOf(workId) === -1) desired.push(workId);
            }
            const same = (/** @type {unknown} */ list) => Array.isArray(list) && list.length === desired.length &&
                list.every((id, index) => id === desired[index]);
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    assertPlaylistIsNotBeingDeleted(rows, playlistId, 'reordered');
                    const createOp = playlistCreationDependency(rows, playlistId,
                        'it cannot be reordered');
                    const existing = rows.find(r => r.operation === 'REORDER_PLAYLIST_ITEMS' &&
                        r.entity_type === 'playlist' && r.entity_id === playlistId &&
                        r.status !== STATUS_ACKNOWLEDGED);
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This playlist’s order is syncing or needs resolution.');
                        }
                        if (same(existing.payload.work_ids || [])) {
                            setResult(existing);
                            return;
                        }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    if (same(observed.work_ids)) { setResult(null); return; }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'REORDER_PLAYLIST_ITEMS', entity_type: 'playlist',
                        entity_id: playlistId, payload: { work_ids: desired },
                        base_revision: observed.revision,
                        depends_on: createOp ? [createOp.op_id] : [],
                    }, null));
                });
        }

        /**
         * Delete a playlist, cancelling what was never sent.
         *
         * The same rule every other destruction uses. A video this device had
         * put INTO the playlist counts as naming it -- and unlike a folder,
         * whose deletion a file would refuse, here the membership simply
         * becomes work the deletion undoes.
         * @param {unknown} playlistId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deletePlaylist(playlistId, label) {
            if (!isNonBlankString(playlistId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid playlist.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = operationsNamingPlaylist(rows, playlistId);
                    const already = mine.find(r => r.operation === 'DELETE_PLAYLIST');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_PLAYLIST');
                    if (foldable(rows, mine, creation)) {
                        await foldAway(request, rows, mine);
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (neverSent(row) && row.operation !== 'CREATE_PLAYLIST') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_PLAYLIST', entity_type: 'playlist',
                        entity_id: playlistId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /* ---- Person Groups: construction, fields, membership, deletion ---- */

        /**
         * @param {unknown} fields
         * @param {PrksStillOwns} [stillOwns]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function createPersonGroup(fields, stillOwns) {
            const payload = canonicalPersonGroupPayload(fields);
            if (!payload.name) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'A group needs a name.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    /* The catalogue await and this read can both outlive the
                     * editor that typed the parent. Leave every operation row
                     * as it was. */
                    if (!callerStillOwns(stillOwns)) { setResult(null); return; }
                    if (payload.parent_id) {
                        assertGroupIsNotBeingDeleted(rows, payload.parent_id, 'made a parent');
                    }
                    /* A group created under a parent this device also created
                     * offline waits for that parent: the server validates the
                     * hierarchy, and a parent it has never heard of is a
                     * refusal rather than a tree. */
                    const parentOp = payload.parent_id
                        ? personGroupCreationDependency(rows, payload.parent_id,
                            'a group cannot be created inside it')
                        : null;
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'CREATE_PERSON_GROUP',
                        entity_type: 'person-group',
                        entity_id: generateEntityId('PG', uuid),
                        payload: payload,
                        base_revision: null,
                        depends_on: parentOp ? [parentOp.op_id] : [],
                    }, null, stillOwns));
                });
        }

        /**
         * One Save, however many of a group's fields it touched.
         *
         * `changes` is field -> desired value; `base` is the ACKNOWLEDGED state
         * (field -> {value, revision}). A field whose desired value already
         * matches its base produces nothing, and an existing never-sent intent
         * for it is CANCELLED -- editing back to what the server holds is not a
         * change, and leaving the row would send a write the server does not
         * need and a revision it would advance.
         * @param {unknown} groupId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @param {PrksStillOwns} [stillOwns]
         * @param {unknown} [newParent]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function savePersonGroupFields(groupId, changes, base, stillOwns, newParent) {
            if (!isNonBlankString(groupId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid group save.'));
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (PERSON_GROUP_FIELDS.indexOf(field) === -1) {
                    return Promise.reject(localStoreError('unknown_field',
                        'Not an editable group field: ' + field));
                }
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            if (typeof changes.name === 'string' && !changes.name.trim()) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'A group needs a name.'));
            }
            /* A typed parent and the move into it are one decision. The parent
             * row is inserted in this transaction, so a later refusal rolls
             * it back with the field write. */
            let parentPayload = null;
            if (newParent != null) {
                if (!isPlainObject(newParent)) {
                    return Promise.reject(localStoreError('invalid_envelope', 'Invalid group save.'));
                }
                parentPayload = canonicalPersonGroupPayload(newParent);
                if (!parentPayload.name) {
                    return Promise.reject(localStoreError('invalid_envelope',
                        'A group needs a name.'));
                }
                const observedParent = base.parent_id;
                if (!isPlainObject(observedParent) || typeof observedParent.value !== 'string' ||
                    !Number.isSafeInteger(observedParent.revision) || observedParent.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base',
                        'Invalid observed field state.'));
                }
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    /* The read above is the gap a check before this call cannot
                     * see. Leave every operation row as it was. */
                    if (!callerStillOwns(stillOwns)) { setResult([]); return; }
                    assertGroupIsNotBeingDeleted(rows, groupId, 'edited');
                    const createOp = personGroupCreationDependency(rows, groupId,
                        'it cannot be edited');
                    /** @type {PrksStoredOperation[]} */
                    const written = [];
                    let mutated = false;
                    let createdParent = null;
                    /** @type {Record<string, string>} */
                    const desiredChanges = Object.assign({}, changes);
                    if (parentPayload) {
                        if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                        createdParent = await insertEnvelopeIn(request, {
                            operation: 'CREATE_PERSON_GROUP',
                            entity_type: 'person-group',
                            entity_id: generateEntityId('PG', uuid),
                            payload: parentPayload,
                            base_revision: null,
                            depends_on: [],
                        }, null, stillOwns);
                        mutated = true;
                        abandonUnownedWrite(stillOwns, true);
                        desiredChanges.parent_id = createdParent.entity_id;
                    }
                    for (const field of Object.keys(desiredChanges)) {
                        const desired = desiredChanges[field];
                        const observed = base[field];
                        const isFieldRow = (/** @type {PrksStoredOperation} */ r) => r.operation === 'SET_PERSON_GROUP_FIELD' &&
                            r.entity_type === 'person-group' && r.entity_id === groupId &&
                            r.payload.field === field;
                        const refused = rows.filter(r => isFieldRow(r) && refusedEdit(r));
                        const existing = rows.find(r => isFieldRow(r) && r.status !== STATUS_ACKNOWLEDGED &&
                            !refusedEdit(r));
                        if (existing) {
                            if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                                throw localStoreError('scope_busy',
                                    'This field is syncing or needs resolution.');
                            }
                            if (existing.payload.value === desired) {
                                written.push(existing);
                                continue;
                            }
                            assertShownUnsentEdit(existing, observed);
                            if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                            await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                            mutated = true;
                            abandonUnownedWrite(stillOwns, true);
                        }
                        if (refused.length) {
                            if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                            await replaceRefusedEdits(request, rows, refused);
                            mutated = true;
                            abandonUnownedWrite(stillOwns, true);
                        }
                        const retired = await retiredFieldAckIn(request, 'SET_PERSON_GROUP_FIELD', groupId, field);
                        if (abandonUnownedWrite(stillOwns, mutated)) { setResult(written); return; }
                        const baseRevision = fieldWriteRevision(rows, existing, isFieldRow, desired, observed, retired);
                        if (baseRevision === null) continue;
                        /* Moving a group INTO one this device also created
                         * offline waits for that group too: the server
                         * validates the hierarchy, and a parent it has never
                         * heard of is a refusal rather than a tree. */
                        if (field === 'parent_id' && desired &&
                            !(createdParent && createdParent.entity_id === desired)) {
                            assertGroupIsNotBeingDeleted(rows, desired, 'made a parent');
                        }
                        const parentOp = field === 'parent_id' && desired
                            ? (createdParent && createdParent.entity_id === desired
                                ? createdParent
                                : personGroupCreationDependency(rows, desired,
                                    'nothing can be moved into it'))
                            : null;
                        written.push(await insertEnvelopeIn(request, {
                            operation: 'SET_PERSON_GROUP_FIELD', entity_type: 'person-group',
                            entity_id: groupId, payload: { field, value: desired },
                            base_revision: baseRevision,
                            depends_on: [createOp, parentOp].filter(op => op !== null)
                                .map(op => op.op_id),
                        }, null, stillOwns));
                        mutated = true;
                        abandonUnownedWrite(stillOwns, true);
                    }
                    setResult(written);
                });
        }

        /**
         * "This person is / is not in this group", coalescing to one intent.
         *
         * The pair is the conflict unit, so adding someone and then removing
         * them again before either was sent leaves NOTHING -- it is not two
         * changes, it is none. `observed` is the acknowledged state of the
         * pair: `{present, revision}`.
         * @param {unknown} groupId
         * @param {unknown} personId
         * @param {boolean} present
         * @param {{present: boolean, revision: number}} observed
         * @param {PrksStillOwns} [stillOwns]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function setPersonGroupMember(groupId, personId, present, observed, stillOwns) {
            if (!isNonBlankString(groupId) || !isNonBlankString(personId) ||
                !isPlainObject(observed) || typeof observed.present !== 'boolean' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_envelope',
                    'Invalid membership change.'));
            }
            const desired = !!present;
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    /* Same gap as a profile field: the read yields, and the
                     * session that asked for this membership may be gone
                     * before the delete or the insert. */
                    if (!callerStillOwns(stillOwns)) { setResult(null); return; }
                    assertGroupIsNotBeingDeleted(rows, groupId, 'changed');
                    const existing = rows.find(r =>
                        PERSON_GROUP_MEMBER_OPERATIONS.indexOf(r.operation) !== -1 &&
                        r.entity_type === 'person-group' && r.entity_id === groupId &&
                        r.payload.person_id === personId && r.status !== STATUS_ACKNOWLEDGED);
                    let mutated = false;
                    if (existing) {
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy',
                                'This membership is syncing or needs resolution.');
                        }
                        const already = existing.operation === 'ADD_PERSON_GROUP_MEMBER';
                        if (already === desired) { setResult(existing); return; }
                        if (abandonUnownedWrite(stillOwns, mutated)) { setResult(null); return; }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                        mutated = true;
                        /* Same as a field replacement: the delete must not
                         * commit without the membership that replaces it. */
                        abandonUnownedWrite(stillOwns, true);
                    }
                    if (desired === observed.present) { setResult(null); return; }
                    if (abandonUnownedWrite(stillOwns, mutated)) { setResult(null); return; }
                    assertPersonIsNotBeingDeleted(rows, personId, 'put in a group');
                    const createOp = personGroupCreationDependency(rows, groupId,
                        'nobody can be added to it');
                    const personOp = personCreationDependency(rows, personId,
                        'they cannot be added to a group');
                    const inserted = await insertEnvelopeIn(request, {
                        operation: desired ? 'ADD_PERSON_GROUP_MEMBER'
                            : 'REMOVE_PERSON_GROUP_MEMBER',
                        entity_type: 'person-group', entity_id: groupId,
                        payload: { person_id: personId },
                        base_revision: observed.revision,
                        depends_on: [createOp, personOp].filter(op => op !== null).map(op => op.op_id),
                    }, null, stillOwns);
                    abandonUnownedWrite(stillOwns, true);
                    setResult(inserted);
                });
        }

        /* A group already carrying a pending deletion accepts nothing else.
         *
         * The alternative is an edit whose only possible outcome is
         * ENTITY_NOT_FOUND -- born unsendable, and refused here in the terms
         * the user was working in rather than by the server later. */
        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} groupId
         * @param {string} verb
         * @returns {void}
         */
        function assertGroupIsNotBeingDeleted(rows, groupId, verb) {
            const pendingDelete = rows.find(r => r && r.operation === 'DELETE_PERSON_GROUP' &&
                r.entity_id === groupId && r.status !== STATUS_ACKNOWLEDGED);
            if (pendingDelete) {
                throw localStoreError('entity_deleted',
                    'This group is being deleted, so it cannot be ' + verb + '.');
            }
        }

        /**
         * Delete a group, cancelling what was never sent.
         *
         * Every unsynchronized operation naming this group is about to become
         * meaningless. A row that has NEVER been attempted is cancelled: it
         * exists only on this device, and sending "rename it" immediately
         * before "delete it" asks the server to do work whose result the next
         * operation destroys. A row that may already be on the wire is left
         * alone -- rewriting a sent envelope is the one way to apply it twice
         * -- and the deletion is ordered behind it instead, so the server sees
         * the user's decisions in the order they made them.
         *
         * A group created on this device and never sent is the whole case
         * folding away: the creation is cancelled too, and nothing about the
         * group ever reaches the server.
         * @param {unknown} groupId
         * @param {unknown} [label]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function deletePersonGroup(groupId, label) {
            if (!isNonBlankString(groupId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid group.'));
            }
            return runIntent(
                async (request, setResult) => {
                    const rows = await request(STORE_OPERATIONS, s => s.getAll());
                    const mine = rows.filter(r => r &&
                        PERSON_GROUP_OPERATIONS.indexOf(r.operation) !== -1 &&
                        r.entity_id === groupId && r.status !== STATUS_ACKNOWLEDGED);
                    const already = mine.find(r => r.operation === 'DELETE_PERSON_GROUP');
                    if (already) { setResult(already); return; }
                    const neverSent = (/** @type {PrksStoredOperation} */ r) => r.status === STATUS_PENDING && !r.attempt_count;
                    const creation = mine.find(r => r.operation === 'CREATE_PERSON_GROUP');
                    /* Independent children and moves can reference this parent.
                     * Cancelling its create without repairing their prerequisites
                     * would strand them forever. PostgreSQL keeps/reparents children. */
                    const referencesParent = (/** @type {PrksStoredOperation} */ r) => r.operation === 'CREATE_PERSON_GROUP'
                        ? r.payload && r.payload.parent_id === groupId
                        : r.operation === 'SET_PERSON_GROUP_FIELD' &&
                            r.payload && r.payload.field === 'parent_id' &&
                            r.payload.value === groupId;
                    const external = rows.filter(r => r &&
                        r.status !== STATUS_ACKNOWLEDGED &&
                        !mine.some(m => m.op_id === r.op_id) &&
                        (referencesParent(r) || (creation &&
                            Array.isArray(r.depends_on) &&
                            r.depends_on.indexOf(creation.op_id) !== -1)));
                    if (creation && neverSent(creation) && mine.every(neverSent)) {
                        /* An edited parent or an already-attempted child cannot
                         * be safely rewritten. Abort this entire transaction,
                         * preserving every authored operation for explicit
                         * resolution rather than cancelling a prerequisite. */
                        const changedParent = mine.some(r =>
                            r.operation === 'SET_PERSON_GROUP_FIELD' &&
                            r.payload && r.payload.field === 'parent_id');
                        const safeChildren = !changedParent && external.every(r =>
                            r.operation === 'CREATE_PERSON_GROUP' &&
                            r.payload && r.payload.parent_id === groupId &&
                            neverSent(r) &&
                            Array.isArray(r.depends_on) &&
                            r.depends_on.indexOf(creation.op_id) !== -1);
                        if (!safeChildren) {
                            throw localStoreError('scope_busy',
                                'Move or finish syncing child groups and pending group moves ' +
                                'before deleting this unsent parent group.');
                        }
                        const ancestor = creation.payload.parent_id || '';
                        for (const child of external) {
                            const deps = child.depends_on.filter(id => id !== creation.op_id);
                            for (const dep of creation.depends_on || []) {
                                if (deps.indexOf(dep) === -1) deps.push(dep);
                            }
                            /* Same IndexedDB transaction as the cancelled create,
                             * and only a never-attempted child may be rebased.
                             * Its id remains stable for independently authored
                             * later edits and nested child dependencies. */
                            await request(STORE_OPERATIONS, s => s.put(Object.assign({}, child, {
                                payload: Object.assign({}, child.payload, { parent_id: ancestor }),
                                depends_on: deps,
                            })));
                        }
                        for (const row of mine) {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        }
                        setResult(null);
                        return;
                    }
                    const waitFor = [];
                    for (const row of mine) {
                        if (neverSent(row) && row.operation !== 'CREATE_PERSON_GROUP') {
                            await request(STORE_OPERATIONS, s => s.delete(row.op_id));
                        } else {
                            waitFor.push(row.op_id);
                        }
                    }
                    /* A server-existing or possibly-sent parent's children/moves
                     * must settle before its deletion. Those are ORDERING
                     * barriers, not successful-create prerequisites: child rows
                     * can be coalesced away or rejected by the server. The
                     * coordinator checks the live durable queue when scheduling
                     * DELETE_PERSON_GROUP instead of recording volatile op IDs
                     * in depends_on (which would strand this delete forever). */
                    setResult(await insertEnvelopeIn(request, {
                        operation: 'DELETE_PERSON_GROUP', entity_type: 'person-group',
                        entity_id: groupId, payload: {},
                        base_revision: null, depends_on: waitFor,
                    }, deleteContext(label)));
                });
        }

        /** One effective never-sent open event per Work.
         *
         * Opening the same Work three times offline is one fact -- "last opened
         * at the latest of those" -- so keeping three envelopes stores nothing
         * the newest does not already say. A row that has been SENT is left
         * alone: it may already be ledgered, and it does not need cancelling
         * anyway, because the server takes the maximum event time and applying
         * two open events in either order gives the same canonical result.
         *
         * Envelopes stay immutable: coalescing deletes the superseded row and
         * inserts a new one under a new id, never rewrites history in place.
         * @param {unknown} workId
         * @param {unknown} occurredAt
         * @param {Readonly<Record<string, unknown>> | null} [localContext]
         * @returns {Promise<PrksStoredOperation>}
         */
        function recordWorkOpened(workId, occurredAt, localContext) {
            if (!isNonBlankString(workId)) {
                return Promise.reject(localStoreError('invalid_envelope', 'work id is required.'));
            }
            if (!isParsableTimestamp(occurredAt)) {
                return Promise.reject(localStoreError('invalid_envelope', 'occurred_at must be an ISO timestamp.'));
            }
            const at = Date.parse(occurredAt);
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertWorkIsNotBeingDeleted(rows, workId, 'opened');
                const existing = rows.find(r => r.operation === 'MARK_WORK_OPENED' &&
                    r.entity_type === 'work' && r.entity_id === workId &&
                    r.status === STATUS_PENDING && r.attempt_count === 0);
                if (existing) {
                    // A clock that went backwards must not lose the later event.
                    if (Date.parse(existing.occurred_at) >= at) { setResult(existing); return; }
                    await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                }
                setResult(await insertEnvelopeIn(request, {
                    operation: 'MARK_WORK_OPENED', entity_type: 'work', entity_id: workId,
                    payload: {}, base_revision: null, occurred_at: occurredAt,
                }, localContext));
            });
        }

        /** One Save, one transaction, however many fields it touched.
         *
         * The user pressed a single button. Durably storing three of their
         * four edits and then reporting "Saved locally" would be a lie that
         * only shows up later, so every field in one save commits together or
         * none of them does -- IndexedDB gives us that for free, as long as
         * the whole batch is one transaction.
         *
         * `changes` is field -> desired value; `base` is the observed server
         * state (field -> {value, revision}). Fields whose canonical value
         * already matches the base produce nothing. Returns the list of
         * operations that exist for these fields afterwards.
         * @param {unknown} workId
         * @param {Readonly<Record<string, string>>} changes
         * @param {Readonly<Record<string, PrksObservedField>>} base
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function saveWorkMetadataFields(workId, changes, base) {
            if (!isNonBlankString(workId) || !isPlainObject(changes) || !isPlainObject(base)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid metadata save.'));
            }
            for (const field of Object.keys(changes)) {
                const observed = base[field];
                if (typeof changes[field] !== 'string' || !isPlainObject(observed) ||
                    typeof observed.value !== 'string' ||
                    !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                    return Promise.reject(localStoreError('invalid_base', 'Invalid observed field state.'));
                }
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertWorkIsNotBeingDeleted(rows, workId, 'edited');
                const written = [];
                for (const field of Object.keys(changes)) {
                    const desired = changes[field];
                    const observed = base[field];
                    const existing = rows.find(r => r.operation === 'SET_WORK_METADATA_FIELD' &&
                        r.entity_type === 'work' && r.entity_id === workId &&
                        r.payload.field === field && r.status !== STATUS_ACKNOWLEDGED);
                    if (existing) {
                        /* Only a NEVER SENT row may be rewritten. A retry after
                         * a lost response might already be ledgered, and a
                         * conflict is the user's to resolve -- but this is one
                         * field, so every other field stays editable. */
                        if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                            throw localStoreError('scope_busy', 'This field is syncing or needs resolution.');
                        }
                        if (existing.payload.value === desired) { written.push(existing); continue; }
                        await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                    }
                    // Editing back to the observed value leaves no intent at all.
                    if (desired === observed.value) continue;
                    written.push(await insertEnvelopeIn(request, {
                        operation: 'SET_WORK_METADATA_FIELD', entity_type: 'work', entity_id: workId,
                        payload: { field, value: desired }, base_revision: observed.revision,
                    }, null));
                }
                setResult(written);
            });
        }

        /**
         * Save the intent "this Work's video is now <source>", coalescing.
         *
         * A source is an AGGREGATE, so there is at most one unsynchronized
         * intent per Work -- and a generic `enqueueOperation` per save is not
         * that. Choosing B and then C left TWO immutable operations sharing
         * one base revision: the coordinator sends B, the revision advances,
         * and the user's own C then arrives stale and conflicts with an edit
         * they had already replaced. The visible state was C the whole time.
         *
         * `observed` is the base this edit was measured against: its
         * `identity` (provider + provider_id, never the URL spelling) and its
         * `revision`. Editing back to that identity leaves NO intent at all --
         * A -> B -> A is not two changes, it is none.
         *
         * Both identities arrive from the caller and are compared as opaque
         * strings. This module does not parse video URLs and must not start:
         * the canonical parser lives in one place per side, and the SERVER
         * derives identity itself and never trusts a client's. So a caller
         * that computed the identity wrongly can only coalesce redundantly or
         * fail to coalesce -- it cannot cause a wrong canonical write. The
         * identity is a coalescing hint and never reaches the envelope, whose
         * payload stays exactly `{source: {kind, url}}`.
         *
         * Only a NEVER SENT row may be rewritten. A row that has been
         * attempted might already be ledgered on the server, and a conflicted
         * one is the user's to resolve; either way it stays immutable and this
         * refuses with `scope_busy` rather than guessing.
         * @param {unknown} workId
         * @param {string} operation
         * @param {unknown} text
         * @param {{value: string, revision: number}} observed
         * @param {{cancelPendingText?: unknown}} [options]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function saveWorkNote(workId, operation, text, observed, options) {
            if (!isNonBlankString(workId) || (operation !== 'SET_WORK_RESEARCH_NOTE' && operation !== 'SET_WORK_PRIVATE_NOTE')) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid note save.'));
            }
            if (typeof text !== 'string') return Promise.reject(localStoreError('invalid_envelope', 'Note text must be a string.'));
            if (!isPlainObject(observed) || typeof observed.value !== 'string' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid observed note state.'));
            }
            // The server refuses a lone surrogate, so none is queued.
            const wellFormed = (/** @type {string} */ value) => value.replace(/\p{Surrogate}/gu, '\ufffd');
            text = wellFormed(text);
            observed = { value: wellFormed(observed.value), revision: observed.revision };
            const limit = operation === 'SET_WORK_RESEARCH_NOTE' ? WORK_RESEARCH_NOTE_BYTES : WORK_PRIVATE_NOTE_BYTES;
            if (utf8ByteLength(text) > limit) return Promise.reject(localStoreError('payload_too_large', 'Note exceeds byte limit.'));
            /* Reverting a carried Work reminder to its pre-save value may be
             * an actual change after acknowledgement. Only treat it as a
             * cancellation if the original unsent row is still present.
             * This check and deletion must happen in the same transaction. */
            const cancelOnly = options && Object.prototype.hasOwnProperty.call(options, 'cancelPendingText');
            if (cancelOnly && (operation !== 'SET_WORK_PRIVATE_NOTE' ||
                typeof options.cancelPendingText !== 'string' || text !== observed.value)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid carried reminder cancellation.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertWorkIsNotBeingDeleted(rows, workId, 'edited');
                const own = rows.filter(r => r.operation === operation &&
                    r.entity_type === 'work' && r.entity_id === workId);
                /* The page hears an acknowledgement a moment after its row is written, and the row goes
                 * then. In between, `observed` is the note before that save: the server would refuse it. */
                if (!cancelOnly && own.some(r => r.status === STATUS_ACKNOWLEDGED &&
                    Number(r.server_revision) > observed.revision)) {
                    throw localStoreError('scope_busy', 'The last save of this note is not settled yet.');
                }
                const active = own.filter(r => r.status !== STATUS_ACKNOWLEDGED)
                    .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
                if (active.length > 1) {
                    throw localStoreError('scope_busy', 'Note has ' + active.length + ' unsynchronized changes; let them finish.');
                }
                const existing = active[0];
                if (cancelOnly && (!existing || !existing.payload ||
                    existing.payload.text !== wellFormed(String(options.cancelPendingText)))) {
                    throw localStoreError('stale_handoff', 'The original reminder save is no longer cancelable.');
                }
                if (existing) {
                    if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                        throw localStoreError('scope_busy', 'Note is syncing or needs resolution.');
                    }
                    if (existing.payload.text === text) { setResult(existing); return; }
                    await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                }
                /* Compare with the ACKNOWLEDGED value after dropping the
                 * never-sent row. Deleting B and then enqueueing A is how
                 * A -> B -> A became two operations instead of none. */
                if (text === observed.value) { setResult(null); return; }
                setResult(await insertEnvelopeIn(request, {
                    operation, entity_type: 'work', entity_id: workId,
                    payload: { text }, base_revision: observed.revision,
                }, null));
            });
        }

        /**
         * @param {unknown} workId
         * @param {PrksWorkSourceInput} source
         * @param {PrksWorkSourceObserved} observed
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function saveWorkSource(workId, source, observed) {
            if (!isNonBlankString(workId) || !isPlainObject(source) ||
                !isNonBlankString(source.url) || source.kind !== 'video' ||
                !isNonBlankString(source.identity)) {
                return Promise.reject(localStoreError('invalid_envelope', 'Invalid source save.'));
            }
            if (!isPlainObject(observed) || typeof observed.identity !== 'string' ||
                !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
                return Promise.reject(localStoreError('invalid_base', 'Invalid observed source state.'));
            }
            return runIntent(async (request, setResult) => {
                const rows = await request(STORE_OPERATIONS, s => s.getAll());
                assertWorkIsNotBeingDeleted(rows, workId, 'edited');
                const active = rows.filter(r => r.operation === 'SET_WORK_SOURCE' &&
                    r.entity_type === 'work' && r.entity_id === workId &&
                    r.status !== STATUS_ACKNOWLEDGED)
                    .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
                /* One active intent per Work is the invariant, but a store
                 * written before coalescing existed can already hold several.
                 * `getAll()` order is not a decision, so acting on whichever
                 * row came back first would resolve that history differently
                 * on different devices. Refuse instead, deterministically and
                 * with the count, rather than silently picking one: the rows
                 * are immutable user intent and repairing them by guesswork
                 * here would destroy a choice nobody reviewed.
                 *
                 * The last never-sent row is the only one that could be
                 * rewritten anyway, so refusing costs nothing a user can do
                 * from the editor -- the conflicts and sends ahead of it have
                 * to settle first, and each of them reduces this to one. */
                if (active.length > 1) {
                    throw localStoreError('scope_busy',
                        'This source has ' + active.length + ' unsynchronized changes; ' +
                        'let them finish or resolve them before editing it again.');
                }
                const existing = active[0];
                if (existing) {
                    if (existing.status !== STATUS_PENDING || existing.attempt_count > 0) {
                        throw localStoreError('scope_busy', 'This source is syncing or needs resolution.');
                    }
                    /* The same video in the same spelling is the same intent:
                     * keep the row rather than minting a new op_id, so a
                     * retry cannot become a second ledger entry. */
                    const held = existing.payload.source;
                    if (isPlainObject(held) && held.url === source.url) { setResult(existing); return; }
                    await request(STORE_OPERATIONS, s => s.delete(existing.op_id));
                }
                if (source.identity === observed.identity) { setResult(null); return; }
                setResult(await insertEnvelopeIn(request, {
                    operation: 'SET_WORK_SOURCE', entity_type: 'work', entity_id: workId,
                    payload: { source: { kind: 'video', url: source.url } },
                    base_revision: observed.revision,
                }, null));
            });
        }

        /** A prerequisite that actually SUCCEEDED on the server.
         *
         * `acknowledged` alone does not mean that: a terminally refused
         * operation is also marked acknowledged, because nothing further is
         * owed on it. Treating the two alike here would drop the dependency
         * from a link whose Person the server refused to create -- and the
         * link would then be sent on its own and refused in turn. The
         * coordinator judges readiness by the same rule.
         * @param {PrksSyncOperation | null | undefined} row
         * @returns {boolean}
         */
        function dependencySucceeded(row) {
            return !!row && row.status === STATUS_ACKNOWLEDGED && !row.server_result;
        }

        /**
         * A prerequisite has failed: every unresolved descendant is doomed.
         *
         * The store owns this because the store owns the dependency graph --
         * and because it has to happen atomically. A partial walk is the same
         * defect as no walk: whatever it missed is left waiting on a chain that
         * can never complete.
         *
         * Marked as a conflict rather than deleted. The user's intent was real,
         * and the only honest thing to do with an intent that can no longer be
         * carried out is show it to them; Diagnostics is where they discard it.
         *
         * Returns the op ids actually marked -- each at most once.
         * @param {string} opId
         * @returns {Promise<string[]>}
         */
        function markDependentsFailed(opId) {
            let held = false;
            return runTransaction([STORE_OPERATIONS, STORE_RESTORED], 'readwrite', async (request, setResult) => {
                const marked = await failDependentsIn(request, opId);
                held = marked.some(row => row.held_for === HELD_FOR_ROLE);
                setResult(marked.map(row => row.op_id));
            }).then(marked => { if (held) heldChanged(); return marked; });
        }

        /** The queue and the changes held for the role: a prerequisite and its
         * dependent can be on either side.
         * @param {PrksStoreRequest} request
         * @returns {Promise<any[]>}
         */
        async function queuedAndHeldIn(request) {
            const queued = await request(STORE_OPERATIONS, s => s.getAll());
            const kept = await request(STORE_RESTORED, s => s.getAll());
            return (Array.isArray(queued) ? queued : [])
                .concat((Array.isArray(kept) ? kept : []).filter(row => row && row.held_for === HELD_FOR_ROLE));
        }

        /** Writes a row back to the side it was read from.
         * @param {PrksStoreRequest} request
         * @param {any} row
         * @returns {Promise<unknown>}
         */
        function putQueuedOrHeldIn(request, row) {
            return request(row.held_for === HELD_FOR_ROLE ? STORE_RESTORED : STORE_OPERATIONS, s => s.put(row));
        }

        /**
         * @param {PrksStoreRequest} request
         * @param {string} opId
         * @returns {Promise<any[]>} The rows it marked.
         */
        async function failDependentsIn(request, opId) {
            /** @type {any[]} */
            const marked = [];
            for (const row of unresolvedDependentClosure(await queuedAndHeldIn(request), String(opId))) {
                // Its own conflict already says something more specific than
                // "something upstream failed".
                if (row.status === STATUS_CONFLICT) continue;
                await putQueuedOrHeldIn(request, Object.assign({}, row, {
                    status: STATUS_CONFLICT, last_error: null, server_result: { code: DEPENDENCY_FAILED },
                }));
                marked.push(row);
            }
            return marked;
        }

        /** The opposite terminal outcome, and the ONE definition of it.
         *
         * Expressed as the negation of `dependencySucceeded` rather than as a
         * second rule about `server_result`, so the two can never drift: every
         * `acknowledged` row is exactly one of "applied" or "refused", and a
         * row that is neither is still in flight. Callers that pick a
         * prerequisite and the boundary that validates one both ask this,
         * rather than each deciding for itself what a healthy dependency is.
         * @param {PrksSyncOperation | null | undefined} row
         * @returns {boolean}
         */
        function dependencyTerminallyFailed(row) {
            if (!row) return false;
            if (row.status === STATUS_CONFLICT) return TERMINAL_CONFLICTS.indexOf(row.operation) !== -1;
            return row.status === STATUS_ACKNOWLEDGED && !dependencySucceeded(row);
        }

        /**
         * The `CREATE_PERSON` a Person-scoped operation must wait for, if any.
         *
         * Three states, three different answers -- decided with the store's own
         * definitions of them, so no family invents its own idea of a healthy
         * dependency:
         *
         *   SUCCEEDED  the Person is canonical. Nothing to wait for, and naming
         *              it would only keep a retirable row alive.
         *   IN FLIGHT  this device created them and the server has not heard;
         *              the dependent must be ordered behind it.
         *   REFUSED    the Person will never exist there. Selecting that row
         *              merely because it is still stored -- and it IS still
         *              stored, retained for whatever already depends on it --
         *              would hand the enqueue boundary a dependency it has to
         *              reject anyway, with a message about an op_id. Omitting
         *              it instead would send the operation alone, for the
         *              server to refuse in turn. Refuse here, in the terms the
         *              user was working in.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} operation
         * @param {string} entityType
         * @param {string} entityId
         * @param {string} refusal
         * @returns {PrksStoredOperation | null}
         */
        function creationDependency(rows, operation, entityType, entityId, refusal) {
            const creates = (Array.isArray(rows) ? rows : []).filter(
                r => r && r.operation === operation &&
                    r.entity_type === entityType && r.entity_id === entityId);
            if (creates.some(dependencySucceeded)) return null;
            const live = creates.find(r => !dependencyTerminallyFailed(r));
            if (live) return live;
            if (creates.length) throw localStoreError('dependency_failed', refusal);
            return null;
        }

        /**
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} personId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function personCreationDependency(rows, personId, consequence) {
            return creationDependency(rows, 'CREATE_PERSON', 'person', personId,
                'This person could not be created on the server, so ' + consequence + '.');
        }

        /** The same three states, for a Group this device created.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} groupId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function personGroupCreationDependency(rows, groupId, consequence) {
            return creationDependency(rows, 'CREATE_PERSON_GROUP', 'person-group', groupId,
                'This group could not be created on the server, so ' + consequence + '.');
        }

        /** The same three states, for a Playlist this device created.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} playlistId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function playlistCreationDependency(rows, playlistId, consequence) {
            return creationDependency(rows, 'CREATE_PLAYLIST', 'playlist', playlistId,
                'This playlist could not be created on the server, so ' + consequence + '.');
        }

        /** The same three states, for a Position this device created.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} positionId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function positionCreationDependency(rows, positionId, consequence) {
            return creationDependency(rows, 'CREATE_POSITION', 'position', positionId,
                'This position could not be created on the server, so ' + consequence + '.');
        }

        /** The same three states, for an Argument this device created.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} argumentId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function argumentCreationDependency(rows, argumentId, consequence) {
            return creationDependency(rows, 'CREATE_ARGUMENT', 'argument', argumentId,
                'This argument could not be created on the server, so ' + consequence + '.');
        }

        /** The same three states, for a Concept this device created.
         * @param {readonly PrksStoredOperation[]} rows
         * @param {string} conceptId
         * @param {string} consequence
         * @returns {PrksStoredOperation | null}
         */
        function conceptCreationDependency(rows, conceptId, consequence) {
            return creationDependency(rows, 'CREATE_CONCEPT', 'concept', conceptId,
                'This concept could not be created on the server, so ' + consequence + '.');
        }

        /**
         * @param {PrksSyncOperation} row
         * @returns {row is PrksSyncOperation & {readonly server_result: {readonly current_revision: number}}}
         */
        function reappliable(row) {
            const codes = REAPPLIABLE_RESULTS[row.operation];
            const result = row.server_result;
            return !!codes && !!result && typeof result.code === 'string' &&
                codes.indexOf(result.code) !== -1 &&
                typeof result.current_revision === 'number' && Number.isSafeInteger(result.current_revision);
        }

        /** Explicit user resolution, atomically retires the conflict and, when
         * requested, creates a NEW envelope against the observed server base.
         *
         * Resolving is the one place an operation LEAVES the graph while other
         * operations may still be waiting behind it, so both answers have to
         * account for them or the resolution strands somebody:
         *
         *   discard  -- the intent is gone for good, so everything downstream
         *               of it is unreachable and becomes a decision of its own.
         *   reapply  -- the intent survives under a NEW op_id, so the waiters
         *               are repointed at that envelope. Dropping the old id
         *               would leave them naming an operation the store no
         *               longer has: never eligible, never surfaced, never
         *               retired.
         * `beforeDiscard` runs on the stored conflict inside the removing
         * transaction; when it throws, the row stays.
         * @param {string} opId
         * @param {unknown} apply
         * @param {(row: PrksStoredOperation) => void} [beforeDiscard]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function resolveConflict(opId, apply, beforeDiscard) {
            return runIntent(async (request, setResult) => {
                const row = await request(STORE_OPERATIONS, s => s.get(opId));
                if (!row || row.status !== STATUS_CONFLICT) throw localStoreError('not_conflict', 'Conflict no longer available.');
                const waiting = (await queuedAndHeldIn(request)).filter(
                    r => r && Array.isArray(r.depends_on) && r.depends_on.indexOf(opId) !== -1);
                /** @type {PrksStoredOperation | null} */
                let reapplied = null;
                if (apply) {
                    if (!reappliable(row)) {
                        throw localStoreError('invalid_resolution', 'This conflict cannot be reapplied.');
                    }
                    /* Rewriting a dependent's envelope is only sound because it
                     * cannot have been sent: an operation is eligible only once
                     * every prerequisite has SUCCEEDED, and this one is sitting
                     * in conflict. Asserted rather than assumed -- if it were
                     * ever false, silently repointing an envelope the server
                     * has already seen is the worse of the two failures. */
                    if (waiting.some(r => r.status === STATUS_SYNCING ||
                            (Number.isInteger(r.attempt_count) && r.attempt_count > 0))) {
                        throw localStoreError('invalid_resolution',
                            'An operation waiting on this one has already been sent.');
                    }
                    /* The replacement carries no `depends_on` of its own, and
                     * does not need to: this row reached a conflict by being
                     * SENT, which means every prerequisite it had already
                     * succeeded. Copying them forward would instead keep
                     * retired-eligible rows alive for a condition that is
                     * already met. */
                    const replacement = await insertEnvelopeIn(request, {
                        operation: row.operation, entity_type: row.entity_type, entity_id: row.entity_id,
                        payload: row.payload, base_revision: row.server_result.current_revision,
                    }, row.local_context);
                    reapplied = replacement;
                    for (const dependent of waiting) {
                        const next = Object.assign({}, dependent, {
                            depends_on: dependent.depends_on.map(
                                /** @param {string} dep */ dep => (dep === opId ? replacement.op_id : dep)),
                        });
                        await putQueuedOrHeldIn(request, next);
                    }
                } else {
                    if (beforeDiscard) beforeDiscard(row);
                    /* Read AFTER the delete would be too late and before it is
                     * too early: the walk must not stop at this row merely
                     * because it is itself a conflict. */
                    await failDependentsIn(request, opId);
                }
                await request(STORE_OPERATIONS, s => s.delete(opId));
                request.conflictsChanged();
                setResult(reapplied);
            });
        }

        /** `lease` ({owner, until}) marks the claim as one sender's: without
         * Web Locks, another tab may only recover the claim once `until` has
         * passed.
         * @param {string} opId
         * @param {{readonly owner: string, readonly until: number}} [lease]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function claimOperation(opId, lease) {
            return runTransaction([STORE_OPERATIONS, STORE_METADATA], 'readwrite', async (request, setResult) => {
                const row = await request(STORE_OPERATIONS, s => s.get(opId));
                if (!row || row.status !== STATUS_PENDING) { setResult(null); return; }
                row.status = STATUS_SYNCING;
                row.attempt_count += 1;
                row.last_attempt_at = nowIso();
                if (lease) {
                    row.claim_owner = lease.owner;
                    row.claim_until = lease.until;
                } else {
                    delete row.claim_owner;
                    delete row.claim_until;
                }
                await request(STORE_OPERATIONS, s => s.put(row));
                const dispatched = await dispatchedIn(request);
                if (Number.isSafeInteger(row.sequence) && row.sequence > dispatched) {
                    await request(STORE_METADATA, s => s.put({ key: META_DISPATCHED, value: row.sequence }));
                }
                setResult(row);
            });
        }

        /**
         * @param {PrksSyncOperation | null | undefined} row
         * @param {PrksSyncOperation} claim
         * @returns {boolean}
         */
        function claimHeld(row, claim) {
            return !!row && row.status === STATUS_SYNCING && row.claim_owner === claim.claim_owner &&
                row.attempt_count === claim.attempt_count;
        }

        /**
         * @param {PrksSyncOperation} claim
         * @returns {Promise<boolean>}
         */
        function holdsClaim(claim) {
            return getOperation(claim.op_id).then(row => claimHeld(row, claim));
        }

        /** A syncing row whose lease has lapsed, or that never had one, has no
         * live sender. Resolves to the live lease deadline when the row was
         * claimed again in the meantime, else to null.
         * @param {string} opId
         * @param {number} at
         * @returns {Promise<number | null>}
         */
        function recoverLapsedClaim(opId, at) {
            return runTransaction(STORE_OPERATIONS, 'readwrite', async (request, setResult) => {
                const row = await request(STORE_OPERATIONS, s => s.get(opId));
                if (!row || row.status !== STATUS_SYNCING) { setResult(null); return; }
                if (typeof row.claim_until === 'number' && row.claim_until > at) { setResult(row.claim_until); return; }
                const next = Object.assign({}, row, { status: STATUS_PENDING });
                delete next.claim_owner;
                delete next.claim_until;
                await request(STORE_OPERATIONS, s => s.put(next));
                setResult(null);
            });
        }

        /** Connectivity can disappear while claimOperation commits its IDB
         * transaction. Before any HTTP dispatch, and only while this caller
         * still owns the exact claimed revision, restore the operation's
         * original attempt count and timestamp. Never release a sent claim.
         * @param {PrksSyncOperation} claimed
         * @param {PrksSyncClaimSnapshot} before
         * @returns {Promise<boolean>}
         */
        function releaseClaimBeforeDispatch(claimed, before) {
            if (!claimed || !before || typeof claimed.op_id !== 'string' ||
                claimed.op_id !== before.op_id || claimed.status !== STATUS_SYNCING ||
                before.status !== STATUS_PENDING ||
                !Number.isInteger(before.attempt_count) || before.attempt_count < 0 ||
                claimed.attempt_count !== before.attempt_count + 1 ||
                typeof claimed.last_attempt_at !== 'string' ||
                claimed.sequence !== before.sequence ||
                claimed.created_at !== before.created_at) {
                return Promise.resolve(false);
            }
            return runTransaction(STORE_OPERATIONS, 'readwrite', async (request, setResult) => {
                const row = await request(STORE_OPERATIONS, s => s.get(claimed.op_id));
                if (!row || row.status !== STATUS_SYNCING ||
                    row.attempt_count !== claimed.attempt_count ||
                    row.last_attempt_at !== claimed.last_attempt_at ||
                    row.sequence !== before.sequence ||
                    row.created_at !== before.created_at) {
                    setResult(false);
                    return;
                }
                const next = Object.assign({}, row, {
                    status: STATUS_PENDING,
                    attempt_count: before.attempt_count,
                    last_attempt_at: before.last_attempt_at,
                });
                delete next.claim_owner;
                delete next.claim_until;
                await request(STORE_OPERATIONS, s => s.put(next));
                setResult(true);
            });
        }

        /**
         * @param {unknown} opId
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function getOperation(opId) {
            return runTransaction(STORE_OPERATIONS, 'readonly', function (request, setResult) {
                return request(STORE_OPERATIONS, function (store) {
                    return store.get(String(opId));
                }).then(function (row) {
                    setResult(row || null);
                });
            });
        }

        /**
         * All operations in durable `sequence` order -- the order the user
         * performed them, which dependency resolution and coalescing both
         * need. Optionally filtered by status.
         * @param {PrksOperationFilter} [filter]
         * @returns {Promise<PrksStoredOperation[]>}
         */
        function listOperations(filter) {
            const opts = isPlainObject(filter) ? filter : {};
            return runTransaction(STORE_OPERATIONS, 'readonly', function (request, setResult) {
                return request(STORE_OPERATIONS, function (store) {
                    return store.getAll();
                }).then(function (rows) {
                    let list = Array.isArray(rows) ? rows.slice() : [];
                    if (isNonBlankString(opts.status)) {
                        list = list.filter(function (r) {
                            return r && r.status === opts.status;
                        });
                    }
                    list.sort(function (a, b) {
                        const sa = Number.isInteger(a && a.sequence) ? a.sequence : 0;
                        const sb = Number.isInteger(b && b.sequence) ? b.sequence : 0;
                        if (sa !== sb) return sa - sb;
                        return String(a && a.op_id).localeCompare(String(b && b.op_id));
                    });
                    setResult(list);
                });
            });
        }

        /**
         * Updates ONLY the mutable synchronization fields. The semantic
         * envelope (operation, entity, payload, created_at, base_revision,
         * dependencies) is immutable once persisted: rewriting history in place
         * would make a partially-synced queue unreconstructable. Coalescing, if
         * introduced, must be an explicit transaction that writes new rows.
         */
        /** With a leased `claim`, writes only while that claim is still held,
         * and resolves null otherwise.
         * @param {string} opId
         * @param {PrksSyncStatePatch} patch
         * @param {PrksSyncOperation} [claim]
         * @returns {Promise<PrksStoredOperation | null>}
         */
        function updateOperationSyncState(opId, patch, claim) {
            /** @type {PrksSyncStatePatch} */
            const changes = isPlainObject(patch) ? patch : {};
            if (Object.prototype.hasOwnProperty.call(changes, 'status') &&
                (changes.status === undefined || STATUSES.indexOf(changes.status) === -1)) {
                return Promise.reject(localStoreError('invalid_status', 'Unknown operation status.'));
            }
            return runTransaction([STORE_OPERATIONS, STORE_METADATA], 'readwrite', function (request, setResult) {
                return request(STORE_OPERATIONS, function (store) {
                    return store.get(String(opId));
                }).then(function (row) {
                    if (claim && claim.claim_owner && !claimHeld(row, claim)) {
                        setResult(null);
                        return null;
                    }
                    if (!row) {
                        throw localStoreError('not_found', 'No such operation.');
                    }
                    const next = Object.assign({}, row);
                    if (changes.status !== undefined) {
                        next.status = changes.status;
                    }
                    if (Object.prototype.hasOwnProperty.call(changes, 'attempt_count')) {
                        next.attempt_count = typeof changes.attempt_count === 'number' && Number.isInteger(changes.attempt_count)
                            ? changes.attempt_count
                            : row.attempt_count;
                    }
                    if (changes.bump_attempt === true) {
                        next.attempt_count = (Number.isInteger(row.attempt_count) ? row.attempt_count : 0) + 1;
                        next.last_attempt_at = nowIso();
                    }
                    if (Object.prototype.hasOwnProperty.call(changes, 'last_error')) {
                        // Diagnostics only: truncated, and never a place to put
                        // credentials or raw response bodies.
                        next.last_error =
                            changes.last_error == null
                                ? null
                                : String(changes.last_error).slice(0, MAX_ERROR_CHARS);
                    }
                    if (Object.prototype.hasOwnProperty.call(changes, 'server_revision')) {
                        next.server_revision = typeof changes.server_revision === 'number' &&
                            Number.isInteger(changes.server_revision)
                            ? changes.server_revision
                            : null;
                    }
                    if (Object.prototype.hasOwnProperty.call(changes, 'server_result')) {
                        const value = changes.server_result;
                        if (value !== null && !isValidStructuredResult(value)) {
                            throw localStoreError('invalid_result', 'Invalid structured server result.');
                        }
                        next.server_result = value == null ? null : JSON.parse(JSON.stringify(value));
                    }
                    if (changes.status === STATUS_ACKNOWLEDGED) {
                        next.acknowledged_at = nowIso();
                    }
                    if (next.status !== STATUS_SYNCING) {
                        delete next.claim_owner;
                        delete next.claim_until;
                    }
                    return request(STORE_OPERATIONS, function (store) {
                        return store.put(next);
                    }).then(function () {
                        /* A conflict means THIS op's tombstone no longer awaits
                         * the server, and so does an acknowledged CREATE: the
                         * queue counts neither. A deletion keeps its mark until
                         * its retirement, while the cached Work is still there.
                         * Clear only when this op owns the marker so a sibling
                         * CREATE/DELETE is left intact. */
                        if ((next.status === STATUS_CONFLICT || next.status === STATUS_ACKNOWLEDGED) &&
                            next.operation === 'CREATE_WORK') {
                            return clearWorkLifecycleIfOwnedIn(
                                request, next.entity_id, WORK_LIFECYCLE_CREATE, next.op_id
                            ).then(function () {
                                setResult(next);
                            });
                        }
                        if (next.status === STATUS_CONFLICT &&
                            next.operation === 'DELETE_WORK') {
                            return clearWorkLifecycleIfOwnedIn(
                                request, next.entity_id, WORK_LIFECYCLE_DELETE, next.op_id
                            ).then(function () {
                                setResult(next);
                            });
                        }
                        setResult(next);
                    });
                });
            });
        }

        /**
         * Removes an operation the server has acknowledged. Refuses anything
         * else: dropping a pending or conflicted operation would silently
         * discard the user's change. Resolves false while a held change
         * depends on it: that change must find it when it returns.
         * @param {string} opId
         * @returns {Promise<boolean>}
         */
        function deleteAcknowledgedOperation(opId) {
            return runTransaction([STORE_OPERATIONS, STORE_METADATA, STORE_RESTORED], 'readwrite', async function (request, setResult) {
                const waiting = await request(STORE_RESTORED, s => s.getAll());
                if ((Array.isArray(waiting) ? waiting : []).some(row => row && row.held_for === HELD_FOR_ROLE &&
                    Array.isArray(row.depends_on) && row.depends_on.indexOf(String(opId)) !== -1)) {
                    setResult(false);
                    return undefined;
                }
                return request(STORE_OPERATIONS, function (store) {
                    return store.get(String(opId));
                }).then(function (row) {
                    if (!row) {
                        throw localStoreError('not_found', 'No such operation.');
                    }
                    if (row.status !== STATUS_ACKNOWLEDGED) {
                        throw localStoreError(
                            'not_acknowledged',
                            'Only an acknowledged operation may be removed.'
                        );
                    }
                    return request(STORE_OPERATIONS, function (store) {
                        return store.delete(String(opId));
                    }).then(function () {
                        const field = row.payload && row.payload.field;
                        if (typeof field !== 'string' || !Number.isSafeInteger(row.server_revision)) return null;
                        const key = retiredFieldAckKey(row.operation, row.entity_id, field);
                        return request(STORE_METADATA, function (store) {
                            return store.put({ key: key, op_id: row.op_id, server_revision: row.server_revision });
                        });
                    }).then(function () {
                        /* Ownership: CREATE retirement must not clear a DELETE
                         * marker that a later DELETE_WORK still owns. */
                        if (row.operation === 'CREATE_WORK') {
                            return clearWorkLifecycleIfOwnedIn(
                                request, row.entity_id, WORK_LIFECYCLE_CREATE, row.op_id
                            ).then(function () {
                                setResult(true);
                            });
                        }
                        if (row.operation === 'DELETE_WORK') {
                            return clearWorkLifecycleIfOwnedIn(
                                request, row.entity_id, WORK_LIFECYCLE_DELETE, row.op_id
                            ).then(function () {
                                setResult(true);
                            });
                        }
                        setResult(true);
                    });
                });
            });
        }

        /** Counts by status, for the Settings "unsynchronized changes" surface.
         * @returns {Promise<PrksLocalStoreStats>}
         */
        function stats() {
            return listOperations().then(function (list) {
                /** @type {Record<string, number>} */
                const byStatus = {};
                STATUSES.forEach(function (s) {
                    byStatus[s] = 0;
                });
                let bytes = 0;
                list.forEach(function (row) {
                    if (Object.prototype.hasOwnProperty.call(byStatus, row.status)) {
                        byStatus[row.status] += 1;
                    }
                    try {
                        bytes += jsonByteLength(row);
                    } catch (_e) {
                        /* a single unmeasurable row must not break the report */
                    }
                });
                return {
                    total: list.length,
                    pendingTotal: list.filter(function (r) {
                        return r.status !== STATUS_ACKNOWLEDGED;
                    }).length,
                    byStatus: byStatus,
                    approxBytes: bytes,
                };
            });
        }

        /** True when durable local storage is usable at all.
         * @returns {Promise<boolean>}
         */
        function isAvailable() {
            return openDb().then(
                function () {
                    return true;
                },
                function () {
                    return false;
                }
            );
        }

        return /** @satisfies {PrksPageLocalStore & Record<string, unknown>} */ ({
            getOrCreateDeviceId: getOrCreateDeviceId,
            readWatermark: readWatermark,
            operationOrder: operationOrder,
            enqueueOperation: enqueueOperation,
            createTag: createTag,
            setTagField: setTagField,
            deleteTag: deleteTag,
            mergeTag: mergeTag,
            deleteWork: deleteWork,
            createWork: createWork,
            getWorkLifecycle: getWorkLifecycle,
            recordMergeRepair, listMergeRepairs, clearMergeRepair,
            asUndo, coalesceWorkTag, coalesceFolderTag, recordWorkOpened, saveWorkMetadataFields, saveWorkNote,
            saveWorkSource,
            saveWorkPersonRole,
            savePdfAnnotation,
            rebasePdfAnnotationDependents,
            createPerson,
            savePersonMetadataFields: savePersonMetadataFields,
            deletePerson: deletePerson,
            createPosition: createPosition,
            savePositionFields: savePositionFields,
            deletePosition: deletePosition,
            createNote, saveNoteField, deleteNote,
            createPassage, createPassageWithProjectLink, savePassageTitle, deletePassage,
            createProject, createProjectQuestion, saveProjectRecord, moveProjectQuestion, createProjectLink, createProjectLinks, moveProjectLink,
            moveProjectLinks, settleLinkEditBase,
            deleteProjectRecord, renameProjectLink, noteProjectReadAbsent, projectFieldReading,
            createArgument: createArgument,
            saveArgumentFields: saveArgumentFields,
            setArgumentSources: setArgumentSources,
            setArgumentTargets: setArgumentTargets,
            deleteArgument: deleteArgument,
            createConcept: createConcept,
            saveConceptFields: saveConceptFields,
            setConceptIdentity: setConceptIdentity,
            setConceptParents: setConceptParents,
            deleteConcept: deleteConcept,
            createPlaylist: createPlaylist,
            savePlaylistFields: savePlaylistFields,
            setWorkPlaylist: setWorkPlaylist,
            reorderPlaylistItems: reorderPlaylistItems,
            deletePlaylist: deletePlaylist,
            createFolder: createFolder,
            saveFolderFields: saveFolderFields,
            setWorkFolder: setWorkFolder,
            deleteFolder: deleteFolder,
            createPersonGroup: createPersonGroup,
            savePersonGroupFields: savePersonGroupFields,
            setPersonGroupMember: setPersonGroupMember,
            deletePersonGroup: deletePersonGroup,
            resolveConflict, onConflictsChanged, onHeldChanged, claimOperation, releaseClaimBeforeDispatch, holdsClaim, recoverLapsedClaim,
            markDependentsFailed: markDependentsFailed,
            getOperation: getOperation,
            listOperations: listOperations,
            updateOperationSyncState: updateOperationSyncState,
            deleteAcknowledgedOperation: deleteAcknowledgedOperation,
            stats: stats,
            advanceEpoch: advanceEpoch,
            holdForRole: holdForRole,
            resumeHeld: resumeHeld,
            keepOpenedHere: keepOpenedHere,
            listOpenedHere: listOpenedHere,
            refreshOpenedHere: refreshOpenedHere,
            forgetOpenedHere: forgetOpenedHere,
            libraryEpoch: libraryEpoch,
            listRestored: listRestored,
            discardRestored: discardRestored,
            isAvailable: isAvailable,
        });
    }

    const api = {
        createPrksLocalStore: createPrksLocalStore,
        prksNormalizeOperationEnvelope: normalizeOperationEnvelope,
        prksUnresolvedDependentClosure: unresolvedDependentClosure,
        prksCompareLibraryEpochs: compareEpochs,
        PRKS_LOCAL_DB_VERSION: DB_VERSION,
        PRKS_LOCAL_OPERATION_TYPES: OPERATION_TYPES,
        PRKS_LOCAL_OPERATION_STATUSES: STATUSES,
        PRKS_LOCAL_REAPPLIABLE_RESULTS: REAPPLIABLE_RESULTS,
        PRKS_LOCAL_WORK_SOURCE_URL_BYTES: WORK_SOURCE_URL_BYTES,
        PRKS_LOCAL_WORK_RESEARCH_NOTE_BYTES: WORK_RESEARCH_NOTE_BYTES,
        PRKS_LOCAL_WORK_PRIVATE_NOTE_BYTES: WORK_PRIVATE_NOTE_BYTES,
        PRKS_LOCAL_WORK_ROLE_OPERATIONS: WORK_ROLE_OPERATIONS,
        PRKS_LOCAL_PDF_ANNOTATION_OPERATIONS: PDF_ANNOTATION_OPERATIONS,
        PRKS_LOCAL_PERSON_FIELDS: PERSON_FIELDS,
        PRKS_LOCAL_FOLDER_FIELDS: FOLDER_FIELDS,
        prksDurableDeletionAwaitsServer: deletionAwaitsServer,
        /* A refused creation is no entity: lists and pickers leave it out,
         * so nothing is filed into it. Diagnostics and the page notice keep it. */
        prksDurableCreationAwaitsServer: deletionAwaitsServer,
        prksRefusedEdit: refusedEdit,
        PRKS_LOCAL_POSITION_FIELDS: POSITION_FIELDS,
        PRKS_LOCAL_ARGUMENT_FIELDS: ARGUMENT_FIELDS,
        PRKS_LOCAL_ARGUMENT_KINDS: ARGUMENT_KINDS,
        prksArgumentSourceRow: argumentSourceRow,
        prksArgumentSourcesWithoutPassages: argumentSourcesWithoutPassages,
        prksArgumentTargetRow: argumentTargetRow,
        PRKS_LOCAL_ARGUMENT_MAX_SOURCES: ARGUMENT_MAX_SOURCES,
        PRKS_LOCAL_ARGUMENT_MAX_TARGETS: ARGUMENT_MAX_TARGETS,
        PRKS_LOCAL_CONCEPT_FIELDS: CONCEPT_FIELDS,
        PRKS_LOCAL_CONCEPT_MAX_ALIASES: CONCEPT_MAX_ALIASES,
        prksConceptIdentityRow: conceptIdentityRow,
        prksConceptNameKey: (/** @type {unknown} */ text) => conceptNameRules().key(conceptNameRules().name(String(text == null ? '' : text))),
        PRKS_LOCAL_CONCEPT_MAX_PARENTS: CONCEPT_MAX_PARENTS,
        PRKS_LOCAL_PLAYLIST_FIELDS: PLAYLIST_FIELDS,
        PRKS_LOCAL_PLAYLIST_MAX_ITEMS: PLAYLIST_MAX_ITEMS,
        PRKS_LOCAL_PERSON_GROUP_FIELDS: PERSON_GROUP_FIELDS,
        PRKS_LOCAL_PERSON_GROUP_OPERATIONS: PERSON_GROUP_OPERATIONS,
        prksGenerateEntityId: generateEntityId,
        prksWorkPersonRoleState: workPersonRoleState,
        prksOperationsNamingPerson: operationsNamingPerson,
        PRKS_LOCAL_MAX_PAYLOAD_BYTES: MAX_PAYLOAD_BYTES,
        PRKS_LOCAL_MAX_ABSTRACT_VALUE_BYTES: MAX_ABSTRACT_VALUE_BYTES,
        PRKS_LOCAL_WORK_FIELD_VALUE_BYTES: WORK_FIELD_VALUE_BYTES,
        PRKS_LOCAL_FIELD_LIMITS: FIELD_LIMITS,
        prksServerRuleRefusal: serverRuleRefusal,
        prksIndexedDBUsable: indexedDBUsable,
        PRKS_LOCAL_PORTRAIT_NETWORKS: Object.freeze({ ipv4: PORTRAIT_IPV4, ipv6: PORTRAIT_IPV6 }),
    };

    Object.assign(root, api);

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : globalThis);
