/**
 * Notes: pending overlays and the three operation shapes.
 *
 * A Note's read carries its title and its text, each with the revision it has,
 * so one read is the base of an edit. The text is saved by the notes editor
 * (work-notes-state.js); this file owns what the pages of Notes show.
 */
(function (root) {
    'use strict';
    const words = root.prksPythonWords ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./python-text.js').pythonWords : null);

    const NOTE_ID = /^N-[0-9A-F]{32}$/;
    /* What `GET /api/notes` sends of a text (EXCERPT_CHARS in notes.py). */
    const EXCERPT_CHARS = 300;

    function isNoteId(id) {
        return typeof id === 'string' && NOTE_ID.test(id);
    }

    function wellFormed(value) {
        return String(value == null ? '' : value).replace(/\p{Surrogate}/gu, '\ufffd');
    }

    function noteTitle(value) {
        return words(wellFormed(value));
    }

    function excerpt(text) {
        return Array.from(text.slice(0, EXCERPT_CHARS * 2)).slice(0, EXCERPT_CHARS).join('');
    }

    /* The server's date form, for the time at which this device made a change. */
    function madeAt(op) {
        return String(op.occurred_at || op.created_at || '').slice(0, 19).replace('T', ' ');
    }

    function unsettled(operations, operation, noteId) {
        return (operations || []).filter(op => op && op.entity_type === 'note' && op.operation === operation &&
            (noteId == null || op.entity_id === noteId) && op.status !== 'acknowledged');
    }

    /** The Note that a creation states, as its own read would show it. */
    function noteFromOperation(op) {
        if (!op || op.operation !== 'CREATE_NOTE' || !isNoteId(op.entity_id)) return null;
        const payload = op.payload || {};
        const at = madeAt(op);
        return {
            id: op.entity_id, title: noteTitle(payload.title), text: wellFormed(payload.text),
            created_at: at, updated_at: at, title_revision: 0, text_revision: 0,
        };
    }

    /** The Note as the notes editor keeps it: its text is the pane's note body. */
    function noteAsWork(note) {
        return Object.assign({}, note, { text_content: note.text, research_note_revision: note.text_revision,
            private_notes: null, private_note_revision: 0 });
    }

    function noteSummary(note) {
        return { id: note.id, title: note.title, excerpt: excerpt(note.text),
            created_at: note.created_at, updated_at: note.updated_at };
    }

    /** One title or text change: the new value, and what it changes in a list row. */
    function noteChange(op) {
        const payload = op && op.operation === 'SET_NOTE_FIELD' ? op.payload : null;
        if (!payload || typeof payload.value !== 'string') return null;
        const updated_at = madeAt(op);
        if (payload.field === 'title') {
            const value = noteTitle(payload.value);
            return { field: 'title', value, row: { title: value, updated_at } };
        }
        if (payload.field !== 'text') return null;
        const value = wellFormed(payload.value);
        return { field: 'text', value, row: { excerpt: excerpt(value), updated_at } };
    }

    /** Last change first, as the server lists them. */
    function sortNotes(rows) {
        return rows.slice().sort((a, b) => {
            if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
    }

    /* A refused change stops standing for the Note: see
     * `prksDurableDeletionAwaitsServer` in local-store.js. */
    const awaitsServer = op => op.status !== 'acknowledged' && op.status !== 'conflict';
    const deletionAwaits = op => (root.prksDurableDeletionAwaitsServer || awaitsServer)(op);
    const creationAwaits = op => (root.prksDurableCreationAwaitsServer || awaitsServer)(op);

    function pendingChanges(operations, noteId) {
        return unsettled(operations, 'SET_NOTE_FIELD', noteId).filter(awaitsServer)
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0)).map(noteChange).filter(Boolean);
    }

    function noteIsGone(operations, noteId) {
        return unsettled(operations, 'DELETE_NOTE', noteId).some(deletionAwaits);
    }

    /** The Notes to list: the server's rows with the changes this device has not sent yet. */
    function effectiveNotes(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const byId = new Map(rows.map(row => [row.id, row]));
        unsettled(operations, 'CREATE_NOTE', null).filter(creationAwaits).forEach(op => {
            const note = noteFromOperation(op);
            if (note && !byId.has(note.id)) byId.set(note.id, noteSummary(note));
        });
        const out = [];
        byId.forEach(row => {
            if (!noteIsGone(operations, row.id)) {
                out.push(Object.assign({}, row, ...pendingChanges(operations, row.id).map(change => change.row)));
            }
        });
        return sortNotes(out);
    }

    /** One Note as the server holds it, or as its unsent creation states it; null when there is none. */
    function acknowledgedNote(note, operations, noteId) {
        if (note) return note;
        const creation = unsettled(operations, 'CREATE_NOTE', noteId).find(creationAwaits);
        return creation ? noteFromOperation(creation) : null;
    }

    /** The text of a Note without its markup, on one line, to show a part of it. */
    function plainText(text) {
        return String(text || '')
            .replace(/!?\[\[([^\]]*)\]\]/g, (_all, link) => link.includes('|')
                ? link.slice(link.lastIndexOf('|') + 1) : link.replace(/^\s*\w+:/, ''))
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s)\s*/gm, '')
            .replace(/[*_`~]+/g, '').replace(/\s+/g, ' ').trim();
    }

    /** What PRKS calls a Note: its title, else the start of its text (`text`, or `excerpt` in a list row). */
    function noteName(note) {
        const title = note && typeof note.title === 'string' ? note.title.trim() : '';
        if (title) return title;
        const body = note ? (typeof note.text === 'string' ? note.text : note.excerpt) || '' : '';
        const line = String(body).slice(0, EXCERPT_CHARS * 2).split('\n').map(plainText).find(Boolean) || '';
        const start = Array.from(line);
        if (start.length) return start.length > 60 ? start.slice(0, 60).join('').trimEnd() + '…' : line;
        return root.prksI18n.t('notes.untitled');
    }

    /** The title and the text to show for a Note, with the unsent ones. */
    function effectiveNoteFields(note, operations) {
        const shown = { title: note.title, text: note.text };
        pendingChanges(operations, note.id).forEach(change => { shown[change.field] = change.value; });
        return shown;
    }

    function isNoteShape(value, noteId) {
        return !!value && value.id === noteId && typeof value.title === 'string' && typeof value.text === 'string' &&
            Number.isSafeInteger(value.title_revision) && Number.isSafeInteger(value.text_revision);
    }

    function isNoteList(value) {
        return Array.isArray(value) && value.every(row => row && typeof row.id === 'string' &&
            typeof row.title === 'string' && typeof row.excerpt === 'string' && typeof row.updated_at === 'string');
    }

    /** The Note changes that this device has not settled; null when the queue cannot be read. */
    async function noteOperations() {
        try {
            const rows = await root.prksSync.store.listOperations();
            return Array.isArray(rows) ? rows.filter(op => op && op.entity_type === 'note') : null;
        } catch (_error) {
            return null;
        }
    }

    /* ---- durable writers ---- */

    async function write(name, args) {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Note editing is not available.');
        const op = await runtime.store[name](...args);
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    /* ---- sync handlers ---- */

    const named = (data, op) => !!data && data.note_id === op.entity_id;
    const accepted = data => data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean';
    const code = data => ({ conflict: { code: data.code } });

    const createHandler = {
        isResult: (data, op) => named(data, op) && accepted(data),
        terminal: code,
        reconcile: (data, op) => root.prksOfflineReconcileCreatedNote(data, op),
    };

    const fieldHandler = {
        isResult(data, op) {
            if (!named(data, op) || data.field !== (op.payload && op.payload.field)) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return accepted(data) && Number.isSafeInteger(data.server_revision) && data.server_revision >= 0;
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision);
                case 'ENTITY_NOT_FOUND':
                    return true;
                default: return false;
            }
        },
        terminal(data) {
            const out = { code: data.code };
            ['current_revision', 'current_value', 'current_preview', 'current_bytes', 'requested_bytes'].forEach(key => {
                if (data[key] !== undefined) out[key] = data[key];
            });
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileNoteField(data, op),
    };

    /* An edit that was sent settles before the deletion. Its success is not needed: a refused one must not hold it. */
    function deleteReadyToSend(deletion, byId) {
        for (const other of byId.values()) {
            if (other.operation === 'SET_NOTE_FIELD' && other.entity_id === deletion.entity_id &&
                other.status !== 'acknowledged' && other.status !== 'conflict') return false;
        }
        return true;
    }

    const deleteHandler = {
        readyToSend: deleteReadyToSend,
        isResult: (data, op) => named(data, op) && accepted(data),
        terminal: code,
        reconcile: (data, op) => root.prksOfflineReconcileDeletedNote(data, op),
    };

    Object.assign(root, {
        prksIsNoteId: isNoteId,
        prksNoteFromOperation: noteFromOperation,
        prksNoteSummary: noteSummary,
        prksNoteAsWork: noteAsWork,
        prksNoteOperations: noteOperations,
        prksNoteChange: noteChange,
        prksNoteName: noteName,
        prksPlainNoteText: plainText,
        prksSortNotes: sortNotes,
        prksEffectiveNotes: effectiveNotes,
        prksEffectiveNoteFields: effectiveNoteFields,
        prksAcknowledgedNote: acknowledgedNote,
        prksNoteIsGone: noteIsGone,
        prksIsNoteShape: isNoteShape,
        prksIsNoteList: isNoteList,
        prksCanonicalNoteTitle: noteTitle,
        prksCreateNoteDurably: fields => write('createNote', [fields]),
        prksSaveNoteTitleDurably: (noteId, title, observed) => write('saveNoteField', [noteId, 'title', title, observed]),
        async prksDeleteNoteDurably(noteId, label) {
            const op = await write('deleteNote', [noteId, label]);
            if (!op && typeof root.prksForgetFoldedAwayNotes === 'function') root.prksForgetFoldedAwayNotes(noteId);
            return op;
        },
        prksNoteCreateSyncHandler: createHandler,
        prksNoteFieldSyncHandler: fieldHandler,
        prksNoteDeleteSyncHandler: deleteHandler,
    });
})(typeof window === 'undefined' ? globalThis : window);
