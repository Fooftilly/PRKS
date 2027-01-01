/**
 * Core work detail UI: research notes, wiki links, BibTeX, metadata.
 * PDF / EmbedPDF integration is in works-pdf.js (loaded via dynamic import when work.file_path is set).
 */

function prksEscapeHtmlLite(s) {
    if (typeof window.prksEscapeHtml === 'function') return window.prksEscapeHtml(s);
    if (s == null || s === '') return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Files for `[[…]]` links: every file that has a title, and the title of each file. */
function prksBuildWikiWorkMap(works) {
    const map = { titles: new Map(), names: new Map() };
    for (const w of works || []) {
        const title = String(w.title || '').trim();
        if (!title) continue;
        const key = title.toLowerCase();
        map.names.set(w.id, title);
        map.titles.set(key, (map.titles.get(key) || []).concat(w.id));
    }
    return map;
}

/** Files for [[…]] autocomplete, by title, with what tells two files of one title apart. */
function prksBuildWikiAutocompleteWorkList(works) {
    const rows = (works || [])
        .map((w) => ({
            id: w.id,
            title: String(w.title || '').trim(),
            author: String(window.prksWholeAuthors(w) || w.linked_authors || w.author_text || w.primary_editor || '').trim(),
            year: String(w.year || w.published_date || '').trim().slice(0, 4),
            folderId: w.folder_id || '',
            opened: String(w.last_opened_at || ''),
        }))
        .filter((w) => w.title);
    rows.sort((a, b) => window.prksCompareNames(a.title, b.title));
    return rows;
}

/** People by display name, by last name and by id, for `[[…]]` links; each name lists every Person that has it. */
function prksBuildWikiPersonMap(persons) {
    const map = { full: new Map(), last: new Map(), names: new Map() };
    const add = function (names, name, id) {
        const key = String(name || '').trim().toLowerCase();
        if (key) names.set(key, (names.get(key) || []).concat(id));
    };
    for (const p of persons || []) {
        map.names.set(p.id, personDisplayName(p));
        add(map.full, personDisplayName(p), p.id);
        add(map.last, p.last_name, p.id);
    }
    return map;
}

/** Sorted list of { id, title, person } rows for [[…]] autocomplete. */
function prksBuildWikiAutocompletePersonList(persons) {
    return prksBuildWikiAutocompleteWorkList((persons || []).map((p) => ({ id: p.id, title: personDisplayName(p) })))
        .map((row) => Object.assign(row, { person: true }));
}

/** Sorted list of { id, title, note } rows for [[…]] autocomplete. */
function prksBuildWikiAutocompleteNoteList(notes) {
    return prksBuildWikiAutocompleteWorkList(notes).map((row) => Object.assign(row, { note: true }));
}

const PRKS_WIKI_HINT_MAX = 50;
const PRKS_RESEARCH_DRAFT_MAX_COMMITTED = 64;
const prksWorkResearchDrafts = new Map();
/* Rows each tab's sessions queued, by draft key: another tab may send them. */
const prksResearchNotesOwnOps = new Map();

function prksResearchDraftKey(ctx, workId) {
    const tab = ctx && ctx.tabId != null ? String(ctx.tabId) : '';
    return tab + '\0' + String(workId || '');
}

function prksResearchDraftEntry(ctx, workId, text) {
    const id = String(workId || '');
    if (!id) return null;
    const key = prksResearchDraftKey(ctx, id);
    let entry = prksWorkResearchDrafts.get(key);
    if (!entry) {
        /* The save fields belong to prksNoteSave; nothing else writes them. */
        entry = Object.assign(window.prksNoteSave.createNoteSave(String(text == null ? '' : text)), {
            key: key,
            workId: id,
            ownerTabId: ctx && ctx.tabId != null ? String(ctx.tabId) : '',
            promise: null,
            updatedAt: Date.now(),
        });
        prksWorkResearchDrafts.set(key, entry);
    }
    if (ctx && ctx.ui && String(entry.ownerTabId) === String(ctx.tabId == null ? '' : ctx.tabId)) {
        ctx.ui.workResearchNoteSession = entry;
    }
    return entry;
}

function prksPruneResearchDrafts() {
    const committed = Array.from(prksWorkResearchDrafts.values())
        .filter((entry) => entry.state === 'committed' && !entry.promise)
        .sort((a, b) => a.updatedAt - b.updatedAt);
    while (committed.length > PRKS_RESEARCH_DRAFT_MAX_COMMITTED) {
        const old = committed.shift();
        if (old) {
            prksWorkResearchDrafts.delete(old.key);
            prksResearchRecoveryRelease(old);
        }
    }
}

/**
 * The text a pane shows for its note. A committed session keeps its text
 * over a read that may predate its save, not over a note the server gave a
 * later revision than that save.
 */
function prksResearchNotesTextForWork(workId, serverText, ctx, serverRevision) {
    const id = String(workId || '');
    const server = String(serverText == null ? '' : serverText);
    const acknowledged = (typeof prksPendingWorkNoteText === 'function')
        ? prksPendingWorkNoteText(id, 'work-research-note', server)
        : server;
    const entry = ctx && id ? prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, id)) : null;
    if (!entry || String(entry.ownerTabId) !== String(ctx && ctx.tabId != null ? ctx.tabId : '')) {
        return acknowledged;
    }
    const saved = entry.acknowledged;
    const replaced = !!saved && saved.text === entry.text &&
        window.prksSyncReconcile.decideAck({ ackRevision: saved.revision, heldRevision: serverRevision }) === 'superseded';
    if (entry.state === 'committed' && !entry.promise && (replaced || entry.text === acknowledged) &&
        !prksResearchNotesOwnRowPending(entry)) {
        prksWorkResearchDrafts.delete(entry.key);
        prksResearchRecoveryRelease(entry);
        if (ctx.ui && ctx.ui.workResearchNoteSession === entry) ctx.ui.workResearchNoteSession = null;
        return acknowledged;
    }
    return entry.text;
}

/** The server holds the body of `op` at `revision`; the sessions with that text keep the latest proof. Answers can arrive out of order. */
function prksResearchNotesAcknowledged(op, revision) {
    const text = prksNoteBodyOf(op);
    if (!prksIsNoteBodyOperation(op) || text === null) return;
    prksWorkResearchDrafts.forEach(function (entry) {
        if (entry.workId !== String(op.entity_id) || entry.text !== text) return;
        const held = entry.acknowledged ? entry.acknowledged.revision : null;
        if (window.prksSyncReconcile.decideAck({ ackRevision: revision, heldRevision: held }) === 'superseded') return;
        entry.acknowledged = { text: text, revision: revision };
    });
}

/**
 * This session's own queued row is the newest unsettled one for its Work. The
 * session then keeps its recovery lineage across a remount: the next edit is
 * typed on that row, and only this lineage records the base it was queued
 * from (#1535).
 */
function prksResearchNotesOwnRowPending(entry) {
    const queued = entry.recoveryQueued;
    if (!queued || typeof prksPendingWorkNoteRows !== 'function') return false;
    const rows = prksPendingWorkNoteRows(entry.workId, 'work-research-note');
    const last = rows[rows.length - 1];
    return !!last && last.op_id === queued.opId;
}

/**
 * A corrective body is about to replace the text this tab shows. A clean
 * committed session for that text gives way, so a remount reads the new
 * body instead of the retained old one. A session with typing, a save in
 * flight, or other text keeps the editor's base: returns false.
 */
function prksResearchNotesAdoptBody(ctx, workId, shown) {
    const id = String(workId || '');
    const entry = ctx && id ? prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, id)) : null;
    if (!entry || String(entry.ownerTabId) !== String(ctx.tabId != null ? ctx.tabId : '')) return true;
    if (entry.state !== 'committed' || entry.promise || entry.text !== String(shown == null ? '' : shown)) {
        return false;
    }
    prksWorkResearchDrafts.delete(entry.key);
    prksResearchRecoveryRelease(entry);
    if (ctx.ui && ctx.ui.workResearchNoteSession === entry) ctx.ui.workResearchNoteSession = null;
    return true;
}

/**
 * Diagnostics discarded a refused Research Notes save. A clean session that
 * keeps its text would show it again on remount over a base read from the
 * newer note, and the next edit would overwrite that note unseen. An editor
 * with newer typing keeps its old base, so its next save conflicts.
 */
function prksResearchNotesConflictDiscarded(op) {
    const text = prksNoteBodyOf(op);
    if (!prksIsNoteBodyOperation(op) || text === null) return;
    const id = String(op.entity_id || '');
    prksWorkResearchDrafts.forEach(function (entry) {
        if (entry.workId !== id || entry.state !== 'committed' || entry.promise || entry.text !== text) return;
        prksWorkResearchDrafts.delete(entry.key);
        prksResearchRecoveryRelease(entry);
    });
    if (typeof prksForEachLiveTabContext !== 'function' || typeof prksAdoptServerWorkNote !== 'function') return;
    prksForEachLiveTabContext(function (ctx) {
        const work = prksNoteOwner(ctx);
        if (!work || String(work.id) !== id) return;
        if (ctx.ui && ctx.ui.workResearchNoteSession && !prksWorkResearchDrafts.has(ctx.ui.workResearchNoteSession.key)) {
            ctx.ui.workResearchNoteSession = null;
        }
        prksAdoptServerWorkNote(ctx, id, 'work-research-note', text);
    });
}

function prksResearchNotesMayPaint(owner, workId, generation) {
    if (!owner || owner.destroyed) return false;
    if (typeof owner.isCurrent === 'function' && !owner.isCurrent(generation)) return false;
    const live = prksNoteOwner(owner);
    return !!(live && String(live.id) === String(workId || ''));
}

function prksLiveResearchDraftStatus(entry, result) {
    if (entry && entry.state === 'drafting') return prksI18n.t('work.notes.drafting');
    if (entry && entry.state === 'saving') return prksI18n.t('work.notes.saving');
    if (entry && entry.state === 'blocked') return prksResearchNotesStatusForResult('scope_busy', false);
    if (result && result.code) {
        return prksResearchNotesStatusForResult(result.code, !!result.pending);
    }
    return prksI18n.t('work.notes.saveError');
}

/**
 * Status for one sync event on this owner's Research Notes (#465). An
 * acknowledgement says the server holds THAT operation's body. It reads as
 * "All changes saved" only when that body is what the editor shows and no
 * newer session revision (drafting, saving, or blocked behind it) remains.
 * Otherwise the save path owns the status, so this returns null.
 */
function prksResearchNotesSyncEventStatus(ctx, notes, event) {
    if (!event || !notes || !event.acknowledged) return null;
    return prksResearchNotesAckIsCurrent(ctx, notes, event.op) ? prksI18n.t('work.notes.saved') : null;
}

const PRKS_RESEARCH_NOTES_CONFLICT = 'work.notes.conflict';
const PRKS_RESEARCH_NOTES_REFUSED = 'work.notes.refused';

/* Status text the save path owns. It drops any status key, so a language change cannot repaint over it. */
function prksSetResearchNotesStatus(statusEl, text) {
    delete statusEl.dataset.i18n;
    statusEl.innerText = text;
}

/* A refusal status is a message key: its check holds across a language change and `data-i18n` repaints it. */
function prksSetResearchNotesStatusKey(statusEl, key) {
    statusEl.dataset.i18n = key;
    statusEl.innerText = prksI18n.t(key);
}

/**
 * Status key for a body the server refused (#609): the editor shows the body of
 * a Research Notes row the sync runtime parked as `conflict`, and nothing
 * newer is drafting or saving. Reads the RAM copy of the queue; returns null
 * when no refused row holds the shown body.
 */
function prksResearchNotesRefusedStatus(notes, rows) {
    if (!notes || notes.drafting || notes.pendingSave) return null;
    if (!rows) {
        if (typeof prksPendingWorkNoteRows !== 'function') return null;
        rows = prksPendingWorkNoteRows(notes.workId, 'work-research-note');
    }
    const editor = notes.editor;
    if (!editor || typeof editor.value !== 'function') return null;
    /* A queued row holds the repaired text; the editor can still hold the typed one. */
    const shown = window.prksNoteSave.noteText(editor.value());
    const refused = rows.find(function (row) {
        return row && row.status === 'conflict' && row.payload &&
            window.prksNoteSave.noteText(prksNoteBodyOf(row)) === shown;
    });
    if (!refused) return null;
    const code = refused.server_result && refused.server_result.code;
    return !code || code === 'REVISION_CONFLICT' || code === 'FUTURE_REVISION'
        ? PRKS_RESEARCH_NOTES_CONFLICT
        : PRKS_RESEARCH_NOTES_REFUSED;
}

/* `rows`: this Work's Research Notes rows; the RAM copy of the queue when omitted. */
function prksPaintResearchNotesRefused(ctx, notes, rows) {
    const key = prksResearchNotesRefusedStatus(notes, rows);
    if (!key) return false;
    const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
    if (!statusEl) return false;
    prksSetResearchNotesStatusKey(statusEl, key);
    if (ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
        window.prksWorkspaceRefreshTabStatus(ctx.tabId);
    }
    return true;
}

/**
 * The sync runtime parks a refused row and emits a bare change event, with
 * no operation. Only a Work that had a Research Notes row at the last queue
 * read can have one refused, so other events cost no queue read.
 */
async function prksCheckResearchNotesRefused(ctx, notes, generation) {
    if (typeof prksPendingWorkNoteRows !== 'function' || typeof prksReadPendingWorkNotesSnapshot !== 'function' ||
        typeof prksWorkNoteOperations !== 'function') return;
    if (!prksPendingWorkNoteRows(notes.workId, 'work-research-note').length && !prksResearchNotesShowsRefusal(ctx)) return;
    /* Fail-closed: an unreadable queue proves nothing, so the status stays as it is. */
    const all = await prksReadPendingWorkNotesSnapshot();
    if (!all || !prksWorkNotesSessionLive(ctx, notes, generation)) return;
    if (prksPaintResearchNotesRefused(ctx, notes, prksWorkNoteOperations(all, notes.workId, 'work-research-note'))) return;
    /* The refused row is gone (Diagnostics discarded it): its warning goes too. */
    if (!prksResearchNotesShowsRefusal(ctx)) return;
    prksSetResearchNotesStatus(ctx.query('[data-prks-role="editor-status"]'), '');
    if (ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
        window.prksWorkspaceRefreshTabStatus(ctx.tabId);
    }
}

/**
 * A new editor starts with an empty status line. It says that the shown body
 * waits in the queue, or that the server holds the body this tab last queued
 * (#1388): the page is drawn again on a reconnect, just after the
 * acknowledgement. An empty queue proves nothing: a change can be taken back.
 */
async function prksPaintResearchNotesQueue(ctx, notes, generation) {
    if (typeof prksReadPendingWorkNotesSnapshot !== 'function' || typeof prksWorkNoteOperations !== 'function') return;
    const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
    if (!statusEl || statusEl.textContent) return;
    const all = await prksReadPendingWorkNotesSnapshot();
    if (!all || statusEl.textContent || !prksWorkNotesSessionLive(ctx, notes, generation)) return;
    if (notes.drafting || notes.pendingSave) return;
    const rows = prksWorkNoteOperations(all, notes.workId, 'work-research-note');
    if (rows.some(row => row.status === 'conflict')) return;
    if (notes.saveError) {
        prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.saveError'));
        return;
    }
    const noteText = window.prksNoteSave.noteText;
    const shown = noteText(notes.editor.value());
    if (rows.length) {
        const waiting = prksNoteBodyOf(rows[rows.length - 1]);
        if (noteText(waiting) !== shown) return;
        prksRememberQueuedResearchNote(ctx, notes.workId, waiting);
        prksSetResearchNotesStatus(statusEl, prksUnsentStatus(rows));
        return;
    }
    const canonical = ctx.getResource('workNotesCanonical');
    const held = canonical && canonical.id === notes.workId ? canonical.text_content : null;
    const queued = ctx.ui && ctx.ui.researchNoteQueued;
    if (queued && queued.workId === notes.workId && queued.text === shown &&
        held !== null && noteText(held) === shown) {
        prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.saved'));
    }
}

function prksRememberQueuedResearchNote(ctx, workId, text) {
    if (ctx && ctx.ui) ctx.ui.researchNoteQueued = { workId: String(workId), text: window.prksNoteSave.noteText(text) };
}

function prksResearchNotesShowsRefusal(ctx) {
    const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
    const key = statusEl && statusEl.dataset ? statusEl.dataset.i18n : '';
    return key === PRKS_RESEARCH_NOTES_CONFLICT || key === PRKS_RESEARCH_NOTES_REFUSED;
}

/** The acknowledged body is the editor body and the session holds nothing newer. */
function prksResearchNotesAckIsCurrent(ctx, notes, op) {
    const text = prksNoteBodyOf(op);
    if (text === null) return false;
    const editor = notes.editor;
    if (!editor || typeof editor.value !== 'function' || window.prksNoteSave.noteText(editor.value()) !== text) return false;
    const entry = prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, notes.workId));
    return !entry || (entry.state === 'committed' && entry.text === text);
}

function prksSyncLiveResearchDraft(workId, entry, generation, result) {
    if (!entry || typeof prksForEachLiveTabContext !== 'function') return;
    prksForEachLiveTabContext(function (ctx) {
        if (entry.ownerTabId && String(ctx.tabId) !== String(entry.ownerTabId)) return;
        const work = prksNoteOwner(ctx);
        if (!work || String(work.id) !== String(workId)) return;
        const notes = ctx.getResource ? ctx.getResource('workNotes') : null;
        /* Latest-token settlement still reaches a same-Work refresh. Direct
         * status paint from the old editor stays generation-fenced. */
        const generationMoved = typeof generation === 'number' && ctx.generation !== generation;
        if (generationMoved && !notes) return;
        const status = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
        if (status) prksSetResearchNotesStatus(status, prksLiveResearchDraftStatus(entry, result));
        /* A refusal that arrived while this save settled wins over its result,
         * also in an editor a same-Work refresh mounted meanwhile. */
        if (notes && notes.workId === String(workId)) {
            prksPaintResearchNotesRefused(ctx, notes);
            /* One that came after the save read the queue is in the queue only. */
            void prksCheckResearchNotesRefused(ctx, notes, ctx.generation).catch(function () {});
        }
        if (ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
            window.prksWorkspaceRefreshTabStatus(ctx.tabId);
        }
    });
}

/*
 * Browser-local recovery of Research Notes text (#466). The shared adapter
 * (`work-note-recovery.js`) owns the recovery writer of each session entry,
 * the restore plan, acknowledgements, the notice view and Review; this file
 * supplies the Research Notes sessions (`prksWorkResearchDrafts`) and how
 * recovered text gets into the editor.
 */
const PRKS_RESEARCH_RECOVERY_KIND = 'work-research-note';
let prksResearchNotesRecoveryAdapter = null;

/* The Research Notes adapter, or null where the shared recovery module is not loaded. */
function prksResearchNotesRecovery() {
    if (prksResearchNotesRecoveryAdapter) return prksResearchNotesRecoveryAdapter;
    if (typeof window.prksCreateWorkNoteRecovery !== 'function') return null;
    prksResearchNotesRecoveryAdapter = window.prksCreateWorkNoteRecovery({
        kind: PRKS_RESEARCH_RECOVERY_KIND,
        operation: 'SET_WORK_RESEARCH_NOTE',
        isOperation: prksIsNoteBodyOperation,
        liveEntity: prksNoteOwner,
        bodyField: 'text_content',
        revisionField: 'research_note_revision',
        reportSlot: 'researchNotesRecovery',
        entries: function () { return prksWorkResearchDrafts.values(); },
        key: prksResearchDraftKey,
        entry: function (ctx, id) { return prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, id)) || null; },
        text: function (entry) { return entry.text; },
        hasSession: function (ctx, id) { return prksWorkResearchDrafts.has(prksResearchDraftKey(ctx, id)); },
        paintable: prksResearchNotesMayPaint,
        target: prksResearchNotesBusyRetryTarget,
        shown: function (notes) { return notes.editor.value(); },
        install: prksResearchRecoveryInstall,
        /* The session continues a lineage whose row is still queued: that row is its own predecessor. */
        adoptQueued: function (entry, text, base) {
            entry.ownQueuedToken = 0;
            entry.ownQueuedText = text;
            entry.ownQueuedBase = base;
        },
        takeOver: prksResearchNotesRecoveryTakeOver,
        replace: prksResearchNotesRecoveryReplaceText,
        publish: prksResearchNotesRecoveryPublish,
        forget: function (entry) {
            if (prksWorkResearchDrafts.get(entry.key) === entry) prksWorkResearchDrafts.delete(entry.key);
            prksResearchRecoveryRelease(entry);
        },
        owners: function (fn) {
            if (typeof prksForEachLiveTabContext !== 'function') return;
            prksForEachLiveTabContext(function (ctx) {
                const live = ctx && ctx.getResource && ctx.getResource('workNotes') ? prksNoteOwner(ctx) : null;
                if (live && live.id != null) fn(ctx, live.id);
            });
        },
    });
    return prksResearchNotesRecoveryAdapter;
}

function prksResearchRecoveryEdit(owner, entry) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.edit(owner, entry);
}

function prksResearchRecoveryRelease(entry) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.release(entry);
}

function prksResearchRecoveryFlush(entry) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.flush(entry);
}

function prksResearchRecoveryPipeline(entry, patch) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.pipeline(entry, patch);
}

function prksResearchRecoverySaving(entry, text) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.saving(entry, text);
}

function prksResearchRecoveryQueued(entry, opId, generation, text, base) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.queued(entry, opId, generation, text, base);
}

function prksResearchRecoverySettled(owner, id, entry, result, saved) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.settled(owner, id, entry, result, saved);
}

/** A restore on mount: the session the editor opens with. */
function prksResearchRecoveryInstall(api, ctx, id, writer, restore, base) {
    const adapter = prksResearchNotesRecovery();
    const entry = prksResearchDraftEntry(ctx, id, restore.body);
    window.prksNoteSave.restoreNote(entry, restore.body, restore.record.generation, restore.state);
    entry.updatedAt = Date.now();
    entry.recovery = writer;
    entry.recoveryBase = base;
    entry.recoveryRestored = true;
    entry.recoverySaveDue = restore.state === 'drafting';
    entry.recoveryPipeline = restore.record.pipeline;
    entry.recoveryPipelineStored = true;
    entry.recoveryQueued = null;
    const acknowledged = { value: base.value, revision: base.revision };
    if (restore.predecessor) {
        /* #475 provenance after reload: the queued predecessor's exact text,
         * queued from the base the server still holds. */
        entry.ownQueuedToken = 0;
        entry.ownQueuedText = restore.predecessor.text;
        entry.ownQueuedBase = acknowledged;
        entry.recoveryQueued = { opId: restore.predecessor.opId, generation: 0, text: restore.predecessor.text };
    }
    if (restore.state === 'blocked') entry.blockedBase = acknowledged;
    writer.setBase(adapter.draftBase(api, base));
    adapter.pipeline(entry, { state: restore.state });
    return entry;
}

/** Review restored a draft into this open editor: its clean session gives way to the restored lineage. */
function prksResearchNotesRecoveryTakeOver(api, ctx, id, notes, writer, restore, base) {
    const key = prksResearchDraftKey(ctx, id);
    const existing = prksWorkResearchDrafts.get(key);
    if (existing) {
        prksWorkResearchDrafts.delete(key);
        prksResearchRecoveryRelease(existing);
        if (ctx.ui && ctx.ui.workResearchNoteSession === existing) ctx.ui.workResearchNoteSession = null;
    }
    const entry = prksResearchRecoveryInstall(api, ctx, id, writer, restore, base);
    prksResearchNotesApplyText(notes, entry.text);
    if (entry.state === 'blocked') {
        const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
        if (statusEl) prksSetResearchNotesStatus(statusEl, prksLiveResearchDraftStatus(entry, null));
        prksScheduleResearchNotesBusyRetry(ctx, id, entry);
    }
    prksResearchNotesAnnounceRestored(ctx, id, entry);
}

/** Review chose `text` for this editor: it saves through the ordinary path as this pane's edit. */
function prksResearchNotesRecoveryReplaceText(ctx, id, notes, text) {
    prksResearchNotesApplyText(notes, text);
    prksWorkNotesMarkEdit(notes, id, text, ctx);
    const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
    if (statusEl) prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.drafting'));
    if (ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
        window.prksWorkspaceRefreshTabStatus(ctx.tabId);
    }
    prksScheduleWorkResearchNotesSave(ctx, id);
    const owner = prksResearchNotesEditOwner(notes, ctx);
    return owner ? prksWorkResearchDrafts.get(prksResearchDraftKey(owner, id)) || null : null;
}

function prksResearchNotesRecoveryView(ctx) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.view(ctx) : null;
}

function prksResearchNotesRecoveryPublish(ctx) {
    if (typeof window.prksVueUpdateResearchNotesRecovery === 'function') window.prksVueUpdateResearchNotesRecovery(ctx);
}

/* Repaints the pane that owns this session entry. */
function prksResearchNotesRecoveryPublishFor(entry) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.publishFor(entry);
}

/* Puts text in the editor without it reading as a keystroke; callers decide what follows. */
function prksResearchNotesApplyText(notes, text) {
    /* A new value moves the caret to the start: text that is there already only needs its links painted. */
    if (window.prksNoteSave.noteText(notes.editor.value()) === window.prksNoteSave.noteText(text)) {
        const cm = notes.editor.codemirror;
        if (cm && cm.getWrapperElement) prksRefreshResearchNotesPreview(cm.getWrapperElement(), notes);
        return;
    }
    notes.applyingRecovery = true;
    try {
        notes.editor.value(text);
    } finally {
        notes.applyingRecovery = false;
    }
}

/**
 * Changes only the parts of the open note that differ from `text`. The caret, the
 * line at the top and the undo steps of this window stay.
 */
function prksResearchNotesApplyInPlace(notes, text) {
    const editor = notes.editor;
    const cm = editor.codemirror;
    const next = cm.getDoc().splitLines(text).join('\n');
    const top = cm.getScrollInfo().top;
    const line = cm.lineAtHeight(top, 'local');
    const handle = cm.getLineHandle(line);
    const below = top - cm.heightAtLine(line, 'local');
    /* Undo in this window must not take back another window's text. A change that
     * comes from a linked document without shared history moves the undo steps and adds none. */
    const from = cm.getDoc().linkedDoc({ sharedHist: false });
    notes.applyingRecovery = true;
    try {
        cm.operation(function () {
            for (const change of window.prksNoteSave.textChanges(cm.getValue(), next)) {
                from.replaceRange(change.text, from.posFromIndex(change.from), from.posFromIndex(change.to));
            }
        });
    } finally {
        notes.applyingRecovery = false;
        cm.getDoc().unlinkDoc(from);
    }
    const now = handle ? cm.getLineNumber(handle) : null;
    cm.scrollTo(null, now === null ? top : cm.heightAtLine(now, 'local') + below);
    prksNotesFollowDirection(cm, next);
    prksRefreshResearchNotesPreview(cm.getWrapperElement(), notes);
}

/** The HTML that each open preview shows. */
const prksNotesPreviewHtml = new WeakMap();

/**
 * Paints the open preview again. A preview that shows the same HTML keeps its elements, and with them the focus,
 * the selection and the card of a link, unless `always`.
 */
function prksRefreshResearchNotesPreview(wrap, notes, always = false) {
    const preview = wrap && wrap.querySelector('.editor-preview-active, .editor-preview-active-side');
    if (!preview) return;
    const html = notes.editor.options.previewRender(notes.editor.value());
    if (!always && prksNotesPreviewHtml.get(preview) === html) return;
    const place = preview.scrollTop ? prksPreviewPlace(preview) : null;
    preview.innerHTML = html;
    prksNotesPreviewHtml.set(preview, html);
    if (place) place.restore();
}

/** Keeps the block at the top of a preview there after its HTML was replaced. */
function prksPreviewPlace(preview) {
    const top = preview.scrollTop;
    const edge = preview.getBoundingClientRect().top;
    const read = function () {
        const blocks = Array.from(preview.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, pre, tr, hr, img'));
        const lines = blocks.map(block => block.tagName + ' ' + block.textContent.replace(/\s+/g, ' ') + '\n');
        return { blocks, lines, text: lines.join('') };
    };
    const before = read();
    let index = before.blocks.findLastIndex(block => block.getBoundingClientRect().top <= edge);
    if (index < 0) index = 0;
    const offset = before.blocks.length ? before.blocks[index].getBoundingClientRect().top - edge : 0;
    return {
        restore: function () {
            preview.scrollTop = top;
            const now = read();
            if (!before.blocks.length || !now.blocks.length) return;
            const start = before.lines.slice(0, index).join('').length;
            let rest = window.prksNoteSave.placeAfter(window.prksNoteSave.textChanges(before.text, now.text), start);
            let at = 0;
            while (at < now.blocks.length - 1 && rest >= now.lines[at].length) {
                rest -= now.lines[at].length;
                at += 1;
            }
            preview.scrollTop += now.blocks[at].getBoundingClientRect().top - edge - offset;
        },
    };
}

const PRKS_NOTES_UPDATED_MS = 4000;

/** Another window or device saved this note: an editor without own changes takes that text. */
function prksTakeNewerResearchNote(ctx, workId, base) {
    const notes = ctx.getResource('workNotes');
    if (!notes || !notes.editor || String(notes.workId) !== String(workId) || notes.drafting || notes.pendingSave) return;
    const shown = notes.editor.value();
    if (window.prksNoteSave.noteText(shown) !== window.prksNoteSave.noteText(base.value)) return;
    prksAdoptServerWorkNote(ctx, workId, 'work-research-note', shown, {
        keepPlace: true,
        accept: function () { return prksPendingWorkNoteRows(workId, 'work-research-note').length === 0; },
        applied: function () {
            if (notes.editor.value() === shown) return;
            const statusEl = ctx.query('[data-prks-role="editor-status"]');
            if (!statusEl) return;
            prksSetResearchNotesStatusKey(statusEl, 'work.notes.updated');
            const timer = setTimeout(function () {
                if (statusEl.dataset.i18n === 'work.notes.updated') {
                    prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.saved'));
                }
            }, PRKS_NOTES_UPDATED_MS);
            ctx.setTimer('notesUpdatedStatus', timer);
        },
    });
}

/** Status and save for a session that was just restored from recovery storage. */
function prksResearchNotesAnnounceRestored(ctx, workId, entry) {
    const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
    if (statusEl && entry.state === 'drafting') prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.restored'));
    if (entry.recoverySaveDue && entry.state === 'drafting') {
        entry.recoverySaveDue = false;
        prksScheduleWorkResearchNotesSave(ctx, workId);
    }
    if (ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
        window.prksWorkspaceRefreshTabStatus(ctx.tabId);
    }
}

/* With no shared recovery module loaded, Review and restore offer nothing. */
const PRKS_RESEARCH_RECOVERY_UNAVAILABLE = { ok: false, code: 'unavailable' };

function prksRestoreResearchNotesRecovery(ctx, work, options) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.restore(ctx, work, options) : Promise.resolve(null);
}

window.prksResearchNotesRecoveryView = prksResearchNotesRecoveryView;
/** Research Notes bodies that no queued change carries yet, of every tab. */
window.prksUnsavedResearchNotes = () => Array.from(prksWorkResearchDrafts.values())
    .filter((entry) => entry.state !== 'committed').map((entry) => entry.text);
window.prksResearchNotesRecoveryDetails = function (ctx, workId) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.details(ctx, workId) : Promise.resolve(null);
};
window.prksResearchNotesRecoveryRestore = function (ctx, workId, token, expect) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.restoreReviewed(ctx, workId, token, expect) : Promise.resolve(PRKS_RESEARCH_RECOVERY_UNAVAILABLE);
};
window.prksResearchNotesRecoveryReplace = function (ctx, workId, token, expect, text, shown) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.replace(ctx, workId, token, expect, text, shown) : Promise.resolve(PRKS_RESEARCH_RECOVERY_UNAVAILABLE);
};
window.prksResearchNotesRecoveryDiscard = function (ctx, workId, token, expect) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.discard(ctx, workId, token, expect) : Promise.resolve(PRKS_RESEARCH_RECOVERY_UNAVAILABLE);
};
window.prksRefreshResearchNotesRecovery = function (ctx, workId) {
    const adapter = prksResearchNotesRecovery();
    return adapter ? adapter.refresh(ctx, workId) : Promise.resolve(null);
};
window.prksRestoreResearchNotesRecovery = prksRestoreResearchNotesRecovery;
window.prksResearchNotesTextForWork = prksResearchNotesTextForWork;
window.prksResearchNotesAcknowledged = prksResearchNotesAcknowledged;
window.prksResearchNotesAdoptBody = prksResearchNotesAdoptBody;
window.prksResearchNotesConflictDiscarded = prksResearchNotesConflictDiscarded;
/* work-notes-state.js writes a corrective body through it; named here, not
 * left to classic-script globals. */
window.prksResearchNotesApplyText = prksResearchNotesApplyText;
window.prksResearchNotesApplyInPlace = prksResearchNotesApplyInPlace;
window.prksTakeNewerResearchNote = prksTakeNewerResearchNote;
window.prksResearchNotesMayPaint = prksResearchNotesMayPaint;
window.prksResearchNotesSyncEventStatus = prksResearchNotesSyncEventStatus;
window.prksPaintResearchNotesRefused = prksPaintResearchNotesRefused;
window.prksCheckResearchNotesRefused = prksCheckResearchNotesRefused;
window.prksPaintResearchNotesQueueForTest = prksPaintResearchNotesQueue;
window.prksScheduleResearchNotesBusyRetryForTest = prksScheduleResearchNotesBusyRetry;
window.prksSetResearchRecoveryRestoreMsForTest = function (ms) {
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.setRestoreMsForTest(ms);
};
function prksResearchNotesRememberOwnOp(ctx, workId, opId) {
    const key = prksResearchDraftKey(ctx, workId);
    const ids = prksResearchNotesOwnOps.get(key) || [];
    prksResearchNotesOwnOps.delete(key);
    if (ids.indexOf(opId) === -1) ids.push(opId);
    prksResearchNotesOwnOps.set(key, ids.slice(-8));
    if (prksResearchNotesOwnOps.size > 64) prksResearchNotesOwnOps.delete(prksResearchNotesOwnOps.keys().next().value);
}

/** This tab's session for `workId` queued row `opId`. */
function prksResearchNotesOwnsOperation(ctx, workId, opId) {
    const ids = prksResearchNotesOwnOps.get(prksResearchDraftKey(ctx, workId));
    return !!(ids && opId && ids.indexOf(opId) !== -1);
}

/* A save's queue reads can miss an ACK that lands during them, so the save
 * hears ACKs until it settles: a row it heard acknowledged is not pending. */
function prksHearResearchNoteAcks() {
    const heard = new Set();
    const sync = window.prksSync;
    const stop = sync && typeof sync.subscribe === 'function'
        ? sync.subscribe(function (event) {
            const ack = event && (event.acknowledged ? event : event.relayed);
            if (ack && prksIsNoteBodyOperation(ack.op)) heard.add(ack.op.op_id);
        })
        : null;
    return {
        has: function (opId) { return heard.has(opId); },
        stop: function () { if (typeof stop === 'function') stop(); },
    };
}

window.prksResearchNotesOwnsOperation = prksResearchNotesOwnsOperation;
window.prksResetResearchDraftsForTest = function () {
    prksWorkResearchDrafts.forEach(prksResearchRecoveryRelease);
    prksWorkResearchDrafts.clear();
    prksResearchNotesOwnOps.clear();
    const adapter = prksResearchNotesRecovery();
    if (adapter) adapter.resetForTest();
    if (typeof prksForEachLiveTabContext === 'function') {
        prksForEachLiveTabContext(function (ctx) {
            if (ctx && ctx.ui) ctx.ui.workResearchNoteSession = null;
        });
    }
};

/** EasyMDE does not set window.CodeMirror; show-hint registers on the CDN global. Copy hint APIs onto the editor's bundled CodeMirror constructor. */
function prksEnsureEasyMDECodeMirrorHints(cm) {
    const internal = cm && cm.constructor;
    const globalCM = typeof window !== 'undefined' ? window.CodeMirror : undefined;
    if (!internal) return false;
    if (typeof internal.showHint === 'function' && typeof internal.prototype.showHint === 'function') {
        return true;
    }
    if (!globalCM || typeof globalCM.showHint !== 'function') return false;
    if (globalCM.prototype.showHint && !internal.prototype.showHint) {
        internal.prototype.showHint = globalCM.prototype.showHint;
    }
    if (globalCM.prototype.closeHint && !internal.prototype.closeHint) {
        internal.prototype.closeHint = globalCM.prototype.closeHint;
    }
    if (globalCM.showHint && !internal.showHint) {
        internal.showHint = globalCM.showHint;
    }
    return typeof internal.showHint === 'function' && typeof internal.prototype.showHint === 'function';
}

function prksGetWikiLinkAutocompleteContext(cm) {
    const cur = cm.getCursor();
    const lineText = cm.getLine(cur.line);
    const before = lineText.slice(0, cur.ch);
    // Anchor on the last '[[' and reject a query holding ']' or '|'. Same
    // acceptance as the old /\[\[([^\]|]*)$/ scan (an earlier opener can only
    // be clean when the last one is) but linear instead of super-linear, and
    // read off the very opener `from` points at -- the regex reported the
    // leftmost opener while `from` has always used the last one, so a nested
    // '[[a[[b' queried 'a[[b' while offering to replace only 'b'.
    const openAt = before.lastIndexOf('[[');
    if (openAt < 0) return null;
    const startCh = openAt + 2;
    const query = before.slice(startCh);
    if (/[\]|]/.test(query)) return null;
    if (/^(pdf:|passage:|concept:|concept-encoded:|argument:|work:W-|person:P-|note:N-)/i.test(query)) return null;
    const CM = cm.constructor;
    const from = CM.Pos(cur.line, startCh);
    const to = cur;
    return { from, to, query };
}

/** The files opened last, before the others. */
function prksWikiRowsByLastOpened(rows) {
    const opened = (row) => row.opened || '';
    return rows.slice().sort((a, b) => (opened(a) < opened(b) ? 1 : opened(a) > opened(b) ? -1 : 0));
}

function prksFilterWorksForWikiHint(rows, query) {
    return prksRankNameMatches(rows, query, PRKS_WIKI_HINT_MAX, (work) => work.title);
}

/**
 * `work:W-…|Title`, `person:P-…|Name` or `note:N-…|Title`: the id is the target, so a new title
 * does not break the link. The name keeps the note readable as plain Markdown.
 */
function prksWikiRecordMarkup(row) {
    const name = row.title.replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' ');
    return (row.person ? 'person:' : row.note ? 'note:' : 'work:') + row.id + '|' + name;
}

/** CodeMirror hint pick: replace the query with the record and close the link. */
function prksWikiLinkCompletionPick(cm, data, completion) {
    if (!prksWorkNotesMutationAllowed(prksHintOwnerCtx(cm), cm)) return;
    const from = completion.from != null ? completion.from : data.from;
    const to = completion.to != null ? completion.to : data.to;
    cm.replaceRange(completion.text + ']]', from, to, 'complete');
}

/** Draws one row of a suggestion list: its icon, its name, and what tells it from a row with the same name. */
function prksRenderNoteHint(li, _data, completion) {
    const icon = document.createElement('i');
    icon.className = 'prks-icon prks-icon--sm';
    icon.setAttribute('data-lucide', completion.icon);
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'prks-note-hint__name';
    name.textContent = completion.name;
    li.replaceChildren(icon, name);
    const text = completion.detail();
    li.setAttribute('aria-label', text ? completion.name + ', ' + text : completion.name);
    if (!text) return;
    const detail = document.createElement('span');
    detail.className = 'prks-note-hint__detail';
    detail.textContent = text;
    li.append(detail);
}

function prksNoteHints(cm, ctx, rows) {
    if (!rows.length) return null;
    const hints = {
        from: ctx.from,
        to: ctx.to,
        list: rows.map((row) => Object.assign({ className: 'prks-note-hint', render: prksRenderNoteHint }, row)),
    };
    cm.constructor.on(hints, 'shown', prksRefreshIcons);
    return hints;
}

/** Folder names for the suggestions, read once for this editor. An open list gets them when they arrive. */
function prksWikiFolderNames(cm) {
    const owner = prksHintOwnerCtx(cm);
    if (!owner || typeof owner.getResource !== 'function') return new Map();
    const held = owner.getResource('wikiFolderNames');
    if (held) return held;
    const names = new Map();
    owner.setResource('wikiFolderNames', names);
    void fetchFolders().then((folders) => {
        for (const folder of folders || []) names.set(folder.id, String(folder.title || '').trim());
        const open = cm.state && cm.state.completionActive;
        if (!names.size || !open || !open.widget) return;
        open.data.list.forEach((completion, index) => {
            if (completion.render) completion.render(open.widget.hints.children[index], open.data, completion);
        });
        prksRefreshIcons();
    });
    return names;
}

function prksHintOwnerCtx(cm) {
    if (cm && cm.__prksOwnerCtx) return cm.__prksOwnerCtx;
    return typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
}

function prksHintResource(cm, name) {
    const owner = prksHintOwnerCtx(cm);
    return owner && typeof owner.getResource === 'function' ? owner.getResource(name) : undefined;
}

function prksWikiLinkHint(cm) {
    const ctx = prksGetWikiLinkAutocompleteContext(cm);
    if (!ctx) return null;
    const notes = prksHintResource(cm, 'workNotes');
    const own = notes && notes.workId;
    const rows = (prksHintResource(cm, 'wikiWorkList') || []).filter((row) => row.id !== own)
        .concat(prksHintResource(cm, 'wikiPersonList') || [],
            (prksHintResource(cm, 'wikiNoteList') || []).filter((row) => row.id !== own));
    const matches = prksFilterWorksForWikiHint(ctx.query.trim() ? rows : prksWikiRowsByLastOpened(rows), ctx.query);
    if (!matches.length) return null;
    const folders = prksWikiFolderNames(cm);
    return prksNoteHints(cm, ctx, matches.map((row) => ({
        text: prksWikiRecordMarkup(row),
        name: row.title,
        icon: row.person ? 'user' : row.note ? 'notebook-pen' : 'file-text',
        detail: () => row.person
            ? prksI18n.t('work.notes.hintPerson')
            : row.note ? prksI18n.t('work.notes.hintNote')
            : prksI18n.joinFacts([row.author, row.year, folders.get(row.folderId)]),
        hint: prksWikiLinkCompletionPick,
    })));
}

function prksAttachWikiLinkAutocomplete(cm, ownerCtx) {
    if (cm && ownerCtx) cm.__prksOwnerCtx = ownerCtx;
    const hintPatched = cm ? prksEnsureEasyMDECodeMirrorHints(cm) : false;
    const CM = cm && cm.constructor;
    if (!cm || !hintPatched || typeof CM.showHint !== 'function') {
        return;
    }

    cm.on('inputRead', function (editor, change) {
        if (!change) return;
        if (change.origin === 'setValue' || change.origin === 'complete') return;
        requestAnimationFrame(function () {
            if (prksGetPdfAnnLinkAutocompleteContext(editor)) {
                CM.showHint(editor, prksPdfAnnLinkHint, { completeSingle: false });
                return;
            }
            if (prksGetConceptLinkAutocompleteContext(editor)) {
                CM.showHint(editor, prksConceptLinkHint, { completeSingle: false });
                return;
            }
            if (!prksGetWikiLinkAutocompleteContext(editor)) return;
            CM.showHint(editor, prksWikiLinkHint, { completeSingle: false });
        });
    });

    const keys = cm.getOption('extraKeys') || {};
    const openWikiHint = function (editor) {
        if (prksGetPdfAnnLinkAutocompleteContext(editor)) {
            CM.showHint(editor, prksPdfAnnLinkHint, { completeSingle: false });
            return;
        }
        if (prksGetConceptLinkAutocompleteContext(editor)) {
            CM.showHint(editor, prksConceptLinkHint, { completeSingle: false });
            return;
        }
        if (prksGetWikiLinkAutocompleteContext(editor)) {
            CM.showHint(editor, prksWikiLinkHint, { completeSingle: false });
        }
    };
    cm.setOption(
        'extraKeys',
        Object.assign({}, keys, {
            // Manual trigger removed (Ctrl-Space conflicts in many browsers / IME).
            // Keep autocomplete via typing `[[` and `[[pdf:` only.
        })
    );
}

/**
 * What `[[target]]` names. `work:W-…`, `person:P-…` and `note:N-…` name one record, and
 * `name` is what it is called now. The link stays for an id that no list
 * holds: the page of a merged file opens the one it became, and the page of a
 * deleted one says so. After a `#` stands a place in the file, such as
 * `work:W-…#t=754`; one that PRKS cannot read leads to the file. Any other target is compared without case: the
 * Work with that title, or else the one Person with that display name or, when
 * no display name fits, that last name. For a title of several Works the link
 * searches for it. `hint` without `href` says why the target names nothing.
 */
function prksWikiLinkTarget(target, works, persons, notes) {
    const record = /^(work|person|note):([WPN]-[0-9A-Za-z-]{1,64})(?:#(.*))?$/.exec(target);
    if (record) {
        const names = record[1] === 'note' ? notes : record[1] === 'person' ? persons && persons.names : works && works.names;
        return {
            href: ({ work: '#/works/', person: '#/people/', note: '#/notes/' })[record[1]] + encodeURIComponent(record[2]),
            name: (names && names.get(record[2])) || '',
            place: (record[1] === 'work' && record[3] && window.prksPlaceInLink?.(record[3].trim())) || null,
        };
    }
    const key = target.toLowerCase();
    const files = (works && works.titles.get(key)) || [];
    if (files.length === 1) return { href: '#/works/' + encodeURIComponent(files[0]) };
    if (files.length) {
        return {
            href: '#/search?q=' + encodeURIComponent(target),
            hint: prksI18n.t('work.notes.sameTitleLink', { count: files.length }),
            choice: true,
        };
    }
    const people = (persons && (persons.full.get(key) || persons.last.get(key))) || [];
    if (people.length === 1) return { href: '#/people/' + encodeURIComponent(people[0]) };
    return { hint: people.length
        ? prksI18n.t('work.notes.ambiguousLink', { count: people.length })
        : prksI18n.t('work.notes.unresolvedLink') };
}

function prksPlaceHint(kind, title) {
    if (kind === 'time') return prksI18n.t('places.titleTime', { title });
    if (kind === 'file') return prksI18n.t('places.titleFile', { title });
    if (kind === 'text') return prksI18n.t('places.titleText', { title });
    if (kind === 'tour') return prksI18n.t('places.titleTour', { title });
    return kind === 'region' ? prksI18n.t('places.titleRegion', { title }) : prksI18n.t('places.titlePage', { title });
}

/** [[target|label]] / [[target]] → internal links. */
function prksReplaceWikiMarkersWithLinks(plainText, works, persons, notes) {
    return plainText.replace(/\[\[([^\]]+)\]\]/g, (full, inner) => {
        const trimmed = String(inner).trim();
        if (/^(concept:|concept-encoded:|argument:|pdf:)/i.test(trimmed)) return full;
        let target;
        let label;
        const pipe = trimmed.indexOf('|');
        if (pipe >= 0) {
            target = trimmed.slice(0, pipe).trim();
            label = trimmed.slice(pipe + 1).trim() || target;
        } else {
            target = label = trimmed;
        }
        const named = prksWikiLinkTarget(target, works, persons, notes);
        if (!named.href) {
            return (
                '<span class="wiki-link-unresolved" title="' + prksEscapeAttr(named.hint) + '">' +
                prksEscapeHtmlLite('[[' + inner + ']]') +
                '</span>'
            );
        }
        if (named.place) {
            const hint = named.name && prksPlaceHint(named.place.kind, named.name);
            return '<a href="' + prksEscapeAttr(named.href) + '" class="wiki-link-internal prks-place prks-place--' + named.place.kind +
                '" data-prks-place="' + prksEscapeAttr(named.place.fragment) + '"' + (hint ? ' title="' + prksEscapeAttr(hint) + '"' : '') + '>' +
                prksEscapeHtmlLite(pipe >= 0 ? label : named.place.label) + '</a>';
        }
        return (
            '<a href="' + prksEscapeAttr(named.href) + '" class="wiki-link-internal"' +
            (named.hint ? ' title="' + prksEscapeAttr(named.hint) + '"' : '') + '>' +
            prksEscapeHtmlLite(named.name || label) + (named.choice ? ' (?)' : '') +
            '</a>'
        );
    });
}

/** The records that the text of the pane's note links to, each one once, in the order of the text. */
function prksLinksOfNoteText(ctx, text) {
    const held = (name) => (ctx && ctx.getResource && ctx.getResource(name)) || [];
    const links = new Map();
    const add = (type, href, name) => { if (!links.has(href)) links.set(href, { type, href, name }); };
    for (const [, inner] of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
        const pipe = inner.indexOf('|');
        const target = (pipe < 0 ? inner : inner.slice(0, pipe)).trim();
        if (/^(concept:|concept-encoded:|argument:|pdf:)/i.test(target)) continue;
        const named = prksWikiLinkTarget(target, ctx.getResource('wikiWorkMap'), ctx.getResource('wikiPersonMap'), ctx.getResource('wikiNoteNames'));
        if (!named.href || named.choice) continue;
        add(named.href.split('/')[1], named.href, named.name || (pipe < 0 ? '' : inner.slice(pipe + 1).trim()) || target);
    }
    const refs = prksParseResearchMarkup(text);
    for (const ref of refs.conceptRefs) {
        const key = prksNormalizeConceptKey(ref.name);
        const concept = held('conceptHintList').find((row) =>
            [row.name].concat(row.aliases || []).some((name) => prksNormalizeConceptKey(name || '') === key));
        if (concept) add('concepts', '#/concepts/' + encodeURIComponent(concept.id), concept.name);
    }
    for (const ref of refs.argumentRefs) {
        const argument = held('argumentHintList').find((row) => row.id === ref.argumentId);
        if (argument) add('arguments', '#/arguments/' + encodeURIComponent(argument.id), argument.name);
    }
    return Array.from(links.values());
}
window.prksLinksOfNoteText = prksLinksOfNoteText;

function prksEscapeAttr(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Default preview label when [[pdf:id]] has no |label — uses annotation cache if available. */
function prksDefaultLabelForPdfAnnId(annId) {
    const rows = typeof window.prksGetPdfAnnotationHintList === 'function' ? window.prksGetPdfAnnotationHintList() : [];
    const sid = String(annId).replace(/@W-[\w-]+$/, '');
    for (const r of rows) {
        if (r.id === sid) return r.displayText;
    }
    return sid.length > 14 ? sid.slice(0, 10) + '…' : sid;
}

/** `[[passage:PS-…|label]]` → a link that opens the PDF at that Passage. */
function prksReplacePassageWikiMarkers(plainText) {
    return plainText.replace(/\[\[passage:(PS-[0-9A-F]{32})(?:\|([^\]]*))?\]\]/g, (_full, id, label) =>
        '<a href="#" class="wiki-link-pdf-ann" data-passage-id="' + id + '">' +
        prksEscapeHtmlLite((label || '').trim() || prksI18n.t('passages.link.name')) + '</a>');
}

/**
 * [[pdf:annotationId]] / [[pdf:annotationId|label]] → link that jumps to that PDF annotation in the viewer (preview click).
 * Process before [[…]] work links so "pdf:…" is not treated as a work title.
 */
function prksReplacePdfAnnotationWikiMarkers(plainText) {
    if (plainText == null || plainText === '') return plainText;
    return plainText.replace(/\[\[pdf:([^\]|]+)(?:\|([^\]]*))?\]\]/g, (full, annIdRaw, labelRaw) => {
        const id = String(annIdRaw || '').trim();
        if (!id) return prksEscapeHtmlLite(full);
        let label = labelRaw != null ? String(labelRaw) : '';
        label = label.trim();
        if (!label) label = prksDefaultLabelForPdfAnnId(id);
        return (
            '<a href="#" class="wiki-link-pdf-ann" data-pdf-ann-id="' +
            prksEscapeAttr(id) +
            '">' +
            prksEscapeHtmlLite(label) +
            '</a>'
        );
    });
}

window.prksDefaultLabelForPdfAnnId = prksDefaultLabelForPdfAnnId;
/** Both kinds of links to a place in a PDF, for texts outside the notes. */
window.prksLinkPdfPlaces = plainText => prksReplacePassageWikiMarkers(prksReplacePdfAnnotationWikiMarkers(plainText));

function prksGetPdfAnnLinkAutocompleteContext(cm) {
    const cur = cm.getCursor();
    const lineText = cm.getLine(cur.line);
    const before = lineText.slice(0, cur.ch);
    const m = before.match(/\[\[pdf:([^\]|]*)$/);
    if (!m) return null;
    const startCh = before.lastIndexOf('[[pdf:') + '[[pdf:'.length;
    const CM = cm.constructor;
    const from = CM.Pos(cur.line, startCh);
    const to = cur;
    return { from, to, query: m[1] || '' };
}

function prksFilterPdfAnnForHint(rows, query) {
    const ql = prksNameFilterKey(query);
    if (!ql) return rows.slice(0, PRKS_WIKI_HINT_MAX);
    const pref = [];
    const sub = [];
    for (const w of rows) {
        const idl = prksNameFilterKey(w.id || '');
        const dl = prksNameFilterKey(w.displayText || '');
        if (prksKeyStarts(idl, ql) || prksKeyStarts(dl, ql)) pref.push(w);
        else if (prksKeyHas(idl, ql) || prksKeyHas(dl, ql)) sub.push(w);
        if (pref.length >= PRKS_WIKI_HINT_MAX) break;
    }
    if (pref.length >= PRKS_WIKI_HINT_MAX) return pref.slice(0, PRKS_WIKI_HINT_MAX);
    const need = PRKS_WIKI_HINT_MAX - pref.length;
    return pref.concat(sub.slice(0, need));
}

function prksPdfAnnLinkCompletionPick(cm, data, completion) {
    if (!prksWorkNotesMutationAllowed(prksHintOwnerCtx(cm), cm)) return;
    const from = completion.from != null ? completion.from : data.from;
    const to = completion.to != null ? completion.to : data.to;
    const id = typeof completion.text === 'string' ? completion.text : '';
    const lab = (completion.displayLabel || '').trim();
    const suffix = lab ? id + '|' + lab + ']]' : id + ']]';
    cm.replaceRange(suffix, from, to, 'complete');
}

function prksPdfAnnLinkHint(cm) {
    const ctx = prksGetPdfAnnLinkAutocompleteContext(cm);
    if (!ctx) return null;
    const rows = typeof window.prksGetPdfAnnotationHintList === 'function' ? window.prksGetPdfAnnotationHintList(prksHintOwnerCtx(cm)) : [];
    return prksNoteHints(cm, ctx, prksFilterPdfAnnForHint(rows, ctx.query).map((w) => ({
        text: w.id,
        name: w.displayText,
        icon: 'message-square',
        detail: () => '',
        displayLabel: w.displayText,
        hint: prksPdfAnnLinkCompletionPick,
    })));
}

function prksGetConceptLinkAutocompleteContext(cm) {
    const cur = cm.getCursor();
    const lineText = cm.getLine(cur.line);
    const before = lineText.slice(0, cur.ch);
    const m = before.match(/\[\[concept:([^\]|]*)$/);
    if (!m) return null;
    const startCh = before.lastIndexOf('[[concept:') + '[[concept:'.length;
    const CM = cm.constructor;
    return { from: CM.Pos(cur.line, startCh), to: cur, query: m[1] || '' };
}

function prksConceptHintRows(cm) {
    const rows = prksHintResource(cm, 'conceptHintList') || [];
    const out = [];
    for (let i = 0; i < rows.length; i++) {
        const c = rows[i];
        if (!c || !c.name) continue;
        out.push({ name: String(c.name), haystack: String(c.name) });
        const aliases = c.aliases || [];
        for (let j = 0; j < aliases.length; j++) {
            const a = String(aliases[j] || '').trim();
            if (a) out.push({ name: String(c.name), haystack: a });
        }
    }
    return out;
}

function prksFilterConceptsForHint(query, cm) {
    const rows = prksConceptHintRows(cm);
    const seen = new Set();
    return prksRankNameMatches(rows, query, rows.length, (row) => row.haystack)
        .filter((row) => !seen.has(row.name) && seen.add(row.name))
        .slice(0, PRKS_WIKI_HINT_MAX);
}

/**
 * Preview passes must run only on literal note segments, never on a generated
 * Concept/Argument label. An encoded Concept name may itself contain [[Work]]
 * or [[pdf:id]], which otherwise becomes a nested, incorrect link.
 */
function prksRenderResearchNotesLinks(plainText, refs, works, persons, notes) {
    const replacePlain = (raw) => prksReplaceWikiMarkersWithLinks(
        prksReplacePassageWikiMarkers(prksReplacePdfAnnotationWikiMarkers(raw)), works, persons, notes
    );
    return typeof window.prksReplaceResearchRefs === 'function'
        ? window.prksReplaceResearchRefs(plainText, refs, replacePlain)
        : replacePlain(plainText);
}

/**
 * The records the preview can link: the references the server resolved for a
 * saved note, and the Concepts and Arguments this editor holds. The server
 * indexes a note after it saves it, so its references can be an older note's.
 * They come last, and win: what the editor holds can name a deleted Concept.
 */
function prksPreviewResearchRefs(ctx, work) {
    const live = prksNoteOwner(ctx);
    const refs = (live && live.id === work.id && live.research_refs) || work.research_refs || {};
    const held = (name) => (ctx && ctx.getResource && ctx.getResource(name)) || [];
    return {
        concepts: held('conceptHintList').concat(refs.concepts || []),
        arguments: held('argumentHintList').concat(refs.arguments || []),
    };
}

/**
 * Saving a note creates the Concepts it names first: an open preview is painted
 * again with them. A name the server has not resolved for this note is read
 * once, also when the editor holds a Concept of that name: that one can be gone.
 */
async function prksLoadConceptsNamedByNote(ctx, notes, work, generation) {
    const keysOf = concepts => new Set((concepts || []).flatMap(concept =>
        [concept.name].concat(concept.aliases || []).map(name => prksNormalizeConceptKey(name || ''))));
    const named = prksParseResearchMarkup(notes.editor.value()).conceptRefs.map(ref => prksNormalizeConceptKey(ref.name));
    if (!named.length) return;
    const live = prksNoteOwner(ctx);
    const resolved = keysOf(((live && live.id === work.id && live.research_refs) || work.research_refs || {}).concepts);
    const read = notes.conceptsRead || (notes.conceptsRead = new Set());
    if (!named.every(key => resolved.has(key) || read.has(key))) {
        const concepts = await fetchConceptsAfterNoteSave();
        if (!concepts.length || !prksWorkNotesSessionLive(ctx, notes, generation)) return;
        ctx.setResource('conceptHintList', concepts);
        const listed = keysOf(concepts);
        named.filter(key => listed.has(key)).forEach(key => read.add(key));
    }
    prksRepaintNoteNames(ctx, notes);
}

/** The records that the pane's note names have other names now, or new ones. */
function prksRepaintNoteNames(ctx, notes = ctx.getResource('workNotes')) {
    const wrap = ctx.query('.work-notes-editor-wrap');
    if (!notes || !notes.editor || !wrap) return;
    prksRefreshResearchNotesPreview(wrap, notes);
    wrap.dispatchEvent(new CustomEvent('prks-note-names', { bubbles: true }));
}

function prksRenderResearchNotes(ctx, work, markdown) {
    const linked = prksRenderResearchNotesLinks(markdown, prksPreviewResearchRefs(ctx, work),
        ctx.getResource('wikiWorkMap'), ctx.getResource('wikiPersonMap'), ctx.getResource('wikiNoteNames'));
    const { editor } = ctx.getResource('workNotes') || {};
    const locked = !!(editor && editor.codemirror && editor.codemirror.getOption('readOnly'));
    return window.prksRenderNoteMarkdown(linked, {
        source: markdown,
        editable: !locked && !(typeof window.prksLibraryReadOnly === 'function' && window.prksLibraryReadOnly()),
    });
}

/** What follows from the text of a note: the direction of the editor, and the formula program. */
function prksNotesFollowDirection(cm, text) {
    const direction = prksI18n.mainDirection(text);
    if (cm.getOption('direction') !== direction) cm.setOption('direction', direction);
}

function prksNotesFollowText(ctx, work, editor) {
    const text = editor.value();
    prksNotesFollowDirection(editor.codemirror, text);
    /* Paper cannot wait for the formula program, so a note with a formula asks for it before. */
    if (!window.katex && text.includes('$')) prksRenderResearchNotes(ctx, work, text);
}

/** The whole note of the pane's Work, for paper. The editor starts after several reads; until then the note is the Work's own. */
function prksResearchNotesHtml(ctx, work) {
    const notes = ctx.getResource('workNotes');
    const text = notes && notes.editor ? notes.editor.value()
        : prksResearchNotesTextForWork(work.id, work.text_content, ctx, work.research_note_revision);
    return text.trim() ? prksRenderResearchNotes(ctx, work, text) : '';
}
window.prksResearchNotesHtml = prksResearchNotesHtml;

/** The note of the pane's Work, or its free Note, and what its links name, for a file that other programs open. */
window.prksNoteForDocument = function (ctx) {
    const work = prksNoteOwner(ctx);
    const notes = ctx.getResource('workNotes');
    if (!work || !notes || !notes.editor) return null;
    const free = prksIsNoteId(work.id);
    const known = prksPreviewResearchRefs(ctx, work).arguments;
    const highlights = window.prksGetPdfAnnotationHintList ? window.prksGetPdfAnnotationHintList(ctx) : [];
    return {
        // A Note without a title is called by its first line, as its page shows it.
        title: (free && ctx.root.querySelector('[data-prks-note-page] h1')?.textContent) || work.title || '',
        style: work.citation_style || '',
        text: notes.editor.value(),
        link: (inner) => prksLinkInDocument(inner, free ? '' : work.id, known, highlights,
            ctx.getResource('wikiWorkMap'), ctx.getResource('wikiPersonMap'), ctx.getResource('wikiNoteNames')),
    };
};

/** What the links in the text of a free Note name, for a page without a notes editor. */
window.prksNoteLinkReader = function (works, persons, notes, knownArguments) {
    const workMap = prksBuildWikiWorkMap(works);
    const personMap = prksBuildWikiPersonMap(persons);
    const noteNames = new Map(notes.map((note) => [note.id, note.title]));
    return (inner) => prksLinkInDocument(inner, '', knownArguments, [], workMap, personMap, noteNames);
};

function prksLinkInDocument(inner, workId, knownArguments, highlights, works, persons, notes) {
    const encoded = /^concept-encoded:(.+)$/.exec(inner);
    if (encoded) {
        try {
            return { text: decodeURIComponent(encoded[1]) };
        } catch (_e) {
            return { text: encoded[1] };
        }
    }
    const concept = /^concept:(.+)$/.exec(inner);
    if (concept) return { text: concept[1].trim() };
    const [, target, label] = /^([^|]*)\|?([^]*)$/.exec(inner).map((part) => part.trim());
    if (target.startsWith('argument:')) {
        const id = target.slice('argument:'.length);
        const argument = knownArguments.find((row) => row && row.id === id);
        return { text: label || (argument && argument.name) || id };
    }
    if (target.startsWith('pdf:')) {
        const [, id, file] = /^(.*?)(?:@(W-[\w-]+))?$/.exec(target.slice('pdf:'.length).trim());
        const own = (!file || file === workId) && highlights.find((row) => row.id === id);
        // The citation names the page, so the page that the picker wrote into the label goes.
        const text = label.replace(/\s-\s*p\.\s*\S+$/, '');
        if (!own) return Object.assign({ text, annotation: id }, file && { file });
        return Object.assign({ text, annotation: id, work: workId },
            Number.isInteger(own.pageIndex) ? { pageIndex: own.pageIndex } : {});
    }
    const named = prksWikiLinkTarget(target, works, persons, notes);
    const work = /^#\/works\/(.+)$/.exec(named.href || '');
    const byId = /^(?:work|person):/.test(target);
    if (work && named.place) {
        const { page, time } = named.place;
        return Object.assign({ text: '', oldTitle: label || named.place.label, work: decodeURIComponent(work[1]) },
            page ? { pageIndex: page - 1 } : { time });
    }
    if (work) return Object.assign({ text: byId ? '' : label, work: decodeURIComponent(work[1]) }, byId && { oldTitle: label });
    return { text: named.name || label || target };
}

/** Use a distinct marker for names containing syntax delimiters. A legacy
 * [[concept:Name]] keeps its exact backslash/bracket meaning. URL encoding
 * only appears in the new marker, never in an existing Concept key. */
function prksFormatConceptMarkup(name) {
    const value = String(name == null ? '' : name);
    return /(?:\[\[|\]\]|\\|`|\]$)/.test(value)
        ? '[[concept-encoded:' + encodeURIComponent(value) + ']]'
        : '[[concept:' + value + ']]';
}

function prksConceptLinkCompletionPick(cm, data, completion) {
    if (!prksWorkNotesMutationAllowed(prksHintOwnerCtx(cm), cm)) return;
    const from = completion.from != null ? completion.from : data.from;
    const to = completion.to != null ? completion.to : data.to;
    const name = typeof completion.text === 'string' ? completion.text : '';
    /* Replace the opening marker too: a delimiter-heavy Concept is encoded
     * with a different prefix, not as raw text after [[concept:. */
    const prefixLength = '[[concept:'.length;
    const fromMarker = cm.constructor.Pos(from.line, from.ch - prefixLength);
    cm.replaceRange(prksFormatConceptMarkup(name), fromMarker, to, 'complete');
}

function prksConceptLinkHint(cm) {
    const ctx = prksGetConceptLinkAutocompleteContext(cm);
    if (!ctx) return null;
    return prksNoteHints(cm, ctx, prksFilterConceptsForHint(ctx.query, cm).map((w) => ({
        text: w.name,
        name: w.name,
        icon: 'lightbulb',
        detail: () => w.haystack === w.name ? '' : prksI18n.t('work.notes.hintAlias', { name: w.haystack }),
        hint: prksConceptLinkCompletionPick,
    })));
}

/**
 * CodeMirror's own `readOnly` option is not enough: PRKS's toolbar-driven
 * insert paths (Concept picker, Argument picker, wiki-link/PDF-annotation/
 * Concept autocomplete picks) call this directly and none of them consult
 * CodeMirror state first. This is the one predicate every PRKS-owned
 * programmatic Research Notes edit boundary must check before mutating
 * anything. It requires:
 *   - `ctx` (the resolved owner TabContext) is still live/current
 *   - a live `workNotes` resource on that ctx
 *   - when a CodeMirror instance `cm` is supplied (every real caller has
 *     one), it is the *exact* live instance still installed at
 *     notes.editor.codemirror -- never a detached CodeMirror from a picker/
 *     autocomplete callback that outlived a navigation to a different Work
 * Connectivity is not part of this predicate: Research Notes are durable.
 */
function prksWorkNotesMutationAllowed(ctx, cm) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!owner) return false;
    if (
        typeof owner.isCurrent === 'function' &&
        typeof owner.generation === 'number' &&
        !owner.isCurrent(owner.generation)
    ) {
        return false;
    }
    const notes = typeof owner.getResource === 'function' ? owner.getResource('workNotes') : null;
    if (!notes || !notes.editor) return false;
    if (cm && notes.editor.codemirror !== cm) return false;
    return true;
}

window.prksWorkNotesMutationAllowed = prksWorkNotesMutationAllowed;

function prksInsertNotesMarkup(cm, markup) {
    if (!cm || !markup) return;
    if (!prksWorkNotesMutationAllowed(prksHintOwnerCtx(cm), cm)) return;
    const cur = cm.getCursor();
    cm.replaceRange(markup, cur, cur, 'complete');
    cm.focus();
}

window.prksInsertNotesMarkup = prksInsertNotesMarkup;
/**
 * Puts paragraphs at the caret of the pane's Research Notes, or at the end
 * while nobody has put a caret there, and never into a code sample. One Undo takes them out. Answers
 * 'caret' or 'end', or '' when the pane has no note that can change.
 */
window.prksInsertNoteParagraphs = function (ctx, text) {
    const notes = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('workNotes') : null;
    const cm = notes && notes.editor && notes.editor.codemirror;
    if (!cm || cm.isReadOnly() || !prksWorkNotesMutationAllowed(ctx, cm)) return '';
    const last = cm.lastLine();
    const placed = !!notes.caretPlaced;
    const end = { line: last, ch: cm.getLine(last).length };
    const caret = placed ? cm.getCursor('to') : end;
    const at = window.prksPlaceOutsideCode(line => cm.getLine(line), last, caret) || caret;
    const before = cm.getRange({ line: 0, ch: 0 }, at);
    const after = cm.getRange(at, end);
    const lead = before.trim() ? '\n'.repeat(Math.max(0, 2 - /\n*$/.exec(before)[0].length)) : '';
    const tail = '\n'.repeat(Math.max(0, 2 - /^\n*/.exec(after)[0].length));
    cm.operation(function () {
        cm.replaceRange(lead + text + tail, at, at, '+insert');
        cm.setCursor(cm.posFromIndex(before.length + lead.length + text.length + 2));
        cm.scrollIntoView(null, 40);
    });
    const workspace = ctx.query('.work-workspace');
    if (workspace) workspace.dispatchEvent(new CustomEvent('prks:work-notes-reveal'));
    prksRefreshResearchNotesPreview(ctx.query('.work-notes-editor-wrap'), notes);
    // A finger that marks text reads on: focus would bring up the keyboard.
    if (!window.matchMedia('(pointer: coarse)').matches) requestAnimationFrame(() => cm.focus());
    return placed ? 'caret' : 'end';
};

function prksCurrentPdfPagesForWork(workId, ctx) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const pdf = owner && owner.getResource ? owner.getResource('pdf') : null;
    const sess = pdf && pdf.pageSession;
    if (!sess || (workId && sess.workId !== workId)) return '';
    const n = sess.pageNumber;
    if (!Number.isFinite(n) || n < 1) return '';
    return String(Math.floor(n));
}

function prksCloseResearchPicker() {
    const el = document.getElementById('prks-research-picker');
    if (!el) return;
    if (el.__prksDisposeChoices) el.__prksDisposeChoices();
    if (el.parentNode) el.parentNode.removeChild(el);
    const onClose = el.__prksOnClose;
    el.__prksOnClose = null;
    if (typeof onClose === 'function') onClose();
}

// Enter picks the first row, so the spelling typed comes before the same name
// with other accents. Check the full source for exact names before applying the
// display cap. Keep the caller's order within each group.
function prksRankNameMatches(rows, query, limit, nameOf, haystackOf) {
    const key = prksNameFilterKey(query);
    if (!key) return rows.slice(0, limit);
    const tiers = [[], [], [], []];
    for (const row of rows) {
        const name = prksNameFilterKey(nameOf(row));
        let tier = 3;
        if (prksKeyIs(name, key)) tier = prksSameSpelling(nameOf(row), query) ? 0 : 1;
        else if (prksKeyStarts(name, key)) tier = 2;
        else if (!prksNameMatches(name, key) && !(haystackOf && haystackOf(row).some((text) => prksNameMatches(text, key)))) continue;
        if (tiers[tier].length < limit) tiers[tier].push(row);
        if (tiers[0].length === limit) break;
    }
    return tiers.flat().slice(0, limit);
}

function prksResearchPickerMatches(rows, query) {
    return prksRankNameMatches(rows, query, 40, (row) => row.label || '', (row) => [row.haystack || '']);
}

function prksOpenResearchPicker(opts) {
    prksCloseResearchPicker();
    const d = document;
    const overlay = d.createElement('div');
    overlay.id = 'prks-research-picker';
    overlay.className = 'prks-research-picker';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'prks-research-picker-title');
    overlay.tabIndex = -1;
    // Called once when the picker closes without a pick.
    overlay.__prksOnClose = typeof opts.onClose === 'function' ? opts.onClose : null;
    const extra = opts.extraHtml
        ? '<div class="prks-research-picker__actions-start">' + opts.extraHtml + '</div>'
        : '';
    overlay.innerHTML =
        '<div class="prks-dialog prks-research-picker__dialog">' +
        '<div class="prks-dialog__header">' +
        '<h2 class="prks-dialog__title" id="prks-research-picker-title">' +
        prksEscapeHtmlLite(opts.title || '') +
        '</h2>' +
        '<button type="button" class="prks-icon-btn prks-research-picker__close" aria-label="' + prksEscapeAttr(prksI18n.t('common.action.close')) + '">&times;</button>' +
        '</div>' +
        '<div class="prks-dialog__body">' +
        '<div class="prks-name-filter">' +
        '<span>' + prksIcon('search', { size: 'sm' }) + '</span>' +
        '<input type="search" class="prks-input prks-research-picker__q" placeholder="' + prksEscapeAttr(prksI18n.t('work.notes.pickerSearch')) + '" autocomplete="off">' +
        '<button type="button" hidden class="prks-icon-btn prks-research-picker__clear" aria-label="' +
        prksEscapeAttr(prksI18n.t('common.clearSearch')) + '">' + prksIcon('x', { size: 'sm' }) + '</button></div>' +
        '<div class="prks-research-picker__list" role="group" aria-labelledby="prks-research-picker-title"></div>' +
        '<p class="prks-sr-only prks-research-picker__status" role="status"></p>' +
        '</div>' +
        (extra ? '<div class="prks-dialog__actions prks-research-picker__actions">' + extra + '</div>' : '') +
        '</div>';
    d.body.appendChild(overlay);
    const q = overlay.querySelector('.prks-research-picker__q');
    prksRefreshIcons(overlay);
    const clear = overlay.querySelector('.prks-research-picker__clear');
    q.setAttribute('aria-label', prksI18n.t('work.notes.pickerSearch'));
    const list = overlay.querySelector('.prks-research-picker__list');
    const status = overlay.querySelector('.prks-research-picker__status');
    if (opts.context) {
        const context = d.createElement('p');
        context.className = 'prks-picker-context';
        context.textContent = opts.context;
        overlay.querySelector('.prks-name-filter').before(context);
    }
    const disposers = [];
    overlay.__prksDisposeChoices = function () {
        disposers.splice(0).forEach(function (dispose) { dispose(); });
    };
    function render() {
        overlay.__prksDisposeChoices();
        clear.hidden = !q.value;
        const typed = (q.value || '').trim();
        const items = opts.items() || [];
        const matches = prksResearchPickerMatches(items, q.value);
        const similar = typed && !matches.length && (opts.createItems || opts.createLabel)
            ? prksSimilarNames(items, typed, function (r) { return [r.label || '']; }).slice(0, 5)
                .map(function (r) { return Object.assign({}, r, {
                    kind: [r.kind, prksI18n.t('components.similarName')].filter(Boolean).join(' · '),
                }); })
            : [];
        const filtered = matches.concat(similar);
        let html = filtered
            .map(function (r) {
                const kind = r.kind
                    ? '<span class="prks-research-row__kicker">' +
                      prksEscapeHtmlLite(r.kind) +
                      '</span>'
                    : '';
                return (
                    '<button type="button" class="prks-list-row prks-research-row prks-research-picker__item" data-id="' +
                    prksEscapeAttr(r.id) +
                    '"' +
                    (r.pickType
                        ? ' data-pick-type="' + prksEscapeAttr(r.pickType) + '"'
                        : '') +
                    '>' + (r.look ? prksRecordIcon(r.look, 'telescope', { size: 'nav' }) : '') +
                    '<span class="prks-research-row__body">' +
                    kind +
                    '<span class="prks-research-row__title">' +
                    prksEscapeHtmlLite(r.label) +
                    '</span></span></button>'
                );
            })
            .join('');
        if (typed && typeof opts.createItems === 'function') {
            html += (opts.createItems(typed) || [])
                .map(function (row) {
                    return (
                        '<button type="button" class="prks-list-row prks-research-row prks-research-picker__item prks-research-picker__create" data-create="' +
                        prksEscapeAttr(row.kind || '1') +
                        '">' +
                        prksEscapeHtmlLite(row.label || '') +
                        '</button>'
                    );
                })
                .join('');
        } else if (opts.createLabel && typed) {
            html +=
                '<button type="button" class="prks-list-row prks-research-row prks-research-picker__item prks-research-picker__create" data-create="1">' +
                prksEscapeHtmlLite(opts.createLabel(typed)) +
                '</button>';
        }
        const empty = !html;
        if (empty) html = '<p class="meta-row">' + prksEscapeHtmlLite(prksI18n.t('common.noResults')) + '</p>';
        list.innerHTML = html;
        if (matches.some(function (row) { return row.look; })) prksRefreshIcons(list);
        status.textContent = empty ? prksI18n.t('common.noResults') : '';
        list.scrollTop = 0;
        const first = typed && list.querySelector('button[data-id]');
        if (first) {
            first.classList.add('prks-research-picker__default');
            first.insertAdjacentHTML('beforeend', prksIcon('corner-down-left', { size: 'sm' }));
            prksRefreshIcons(first);
        }
        if (opts.mountChoices) {
            list.querySelectorAll('button[data-id]').forEach(function (button) {
                const host = d.createElement('div');
                const dispose = opts.mountChoices(host, button.dataset.id, button.dataset.pickType, closeOwn);
                if (!dispose) return;
                disposers.push(dispose);
                const row = d.createElement('div');
                row.className = 'prks-picker-choice';
                button.replaceWith(row);
                row.append(button, host);
            });
        }
    }
    function pick(id, createName, createKind, pickType) {
        overlay.__prksOnClose = null;
        prksCloseResearchPicker();
        if (createName && typeof opts.onCreate === 'function') opts.onCreate(createName, createKind);
        else if (id && typeof opts.onPick === 'function') opts.onPick(id, pickType);
    }
    list.addEventListener('click', function (e) {
        const btn = e.target.closest && e.target.closest('button[data-id], button[data-create]');
        if (!btn) return;
        const createKind = btn.getAttribute('data-create');
        if (createKind) pick('', (q.value || '').trim(), createKind);
        else pick(btn.getAttribute('data-id'), '', '', btn.getAttribute('data-pick-type'));
    });
    // onClose may open a replacement picker; an event of this one never closes it.
    const closeOwn = function () {
        if (d.getElementById('prks-research-picker') === overlay) prksCloseResearchPicker();
    };
    overlay.querySelectorAll('.prks-research-picker__close').forEach(function (btn) {
        btn.addEventListener('click', closeOwn);
    });
    overlay.addEventListener('click', function (e) {
        if (e.target === overlay) closeOwn();
    });
    clear.addEventListener('click', function () {
        q.value = '';
        render();
        q.focus();
    });
    overlay.addEventListener('keydown', function (e) {
        if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
            const targets = [q, ...list.querySelectorAll('.prks-research-picker__item')];
            const index = targets.indexOf(e.target);
            if (index < 0 || targets.length < 2) return;
            e.preventDefault();
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            targets[(index + delta + targets.length) % targets.length].focus();
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeOwn();
        }
    });
    q.addEventListener('input', render);
    q.addEventListener('focus', function () { list.scrollTop = 0; });
    q.addEventListener('keydown', function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            const first = list.querySelector('button[data-id], button[data-create]');
            if (first) first.click();
        }
    });
    render();
    q.focus();
}

function prksConceptPickerOptions(cm, insertMarkup) {
    const insert = insertMarkup || prksInsertNotesMarkup;
    const items = function () {
        return (prksHintResource(cm, 'conceptHintList') || []).map(function (c) {
            const aliases = (c.aliases || []).join(' ');
            return {
                id: c.id,
                label: c.name,
                haystack: (c.name || '') + ' ' + aliases,
            };
        });
    };
    return {
        title: prksI18n.t('work.notes.insertConcept'),
        items: items,
        createLabel: function (name) {
            return prksI18n.t('work.notes.createNamed', { name: name });
        },
        onPick: function (id) {
            const rows = prksHintResource(cm, 'conceptHintList') || [];
            let name = '';
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].id === id) {
                    name = rows[i].name;
                    break;
                }
            }
            if (name) insert(cm, prksFormatConceptMarkup(name));
        },
        onCreate: function (name) {
            insert(cm, prksFormatConceptMarkup(name));
        },
    };
}

function prksOpenConceptPicker(cm) {
    prksOpenResearchPicker(prksConceptPickerOptions(cm));
}

function prksOpenArgumentPicker(cm, work) {
    const items = function () {
        return (prksHintResource(cm, 'argumentHintList') || []).map(function (a) {
            return {
                id: a.id,
                label: a.name || a.id,
                kind: prksI18n.t(a.kind === 'stance' ? 'work.notes.stance' : 'work.notes.argument'),
                haystack: (a.name || '') + ' ' + (a.id || '') + ' ' + (a.kind || ''),
            };
        });
    };
    function insertCreatedArgument(kind, name) {
        if (!prksWorkNotesMutationAllowed(prksHintOwnerCtx(cm), cm)) return;
        void (async function () {
            if (typeof window.prksCreateArgumentFromWork !== 'function') return;
            const created = await window.prksCreateArgumentFromWork({
                kind: kind,
                name: name || '',
                workId: work && !prksIsNoteId(work.id) ? work.id : '',
                pages: prksCurrentPdfPagesForWork(work && work.id, prksHintOwnerCtx(cm)),
            });
            if (created && created.id) {
                prksInsertNotesMarkup(
                    cm,
                    '[[argument:' + created.id + '|' + (created.name || created.id) + ']]'
                );
                if (typeof fetchArguments === 'function') {
                    const list = await fetchArguments();
                    const owner = prksHintOwnerCtx(cm);
                    if (owner && typeof owner.setResource === 'function') owner.setResource('argumentHintList', list);
                }
            }
        })();
    }
    prksOpenResearchPicker({
        title: prksI18n.t('work.notes.insertArgument'),
        items: items,
        createItems: function (name) {
            return [
                { kind: 'argument', label: prksI18n.t('work.notes.createArgument', { name: name }) },
                { kind: 'stance', label: prksI18n.t('work.notes.createStance', { name: name }) },
            ];
        },
        onPick: function (id) {
            const rows = prksHintResource(cm, 'argumentHintList') || [];
            let name = id;
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].id === id) {
                    name = rows[i].name || id;
                    break;
                }
            }
            prksInsertNotesMarkup(cm, '[[argument:' + id + '|' + name + ']]');
        },
        onCreate: function (name, kind) {
            insertCreatedArgument(kind === 'stance' ? 'stance' : 'argument', name);
        },
    });
}

/** The further files of a file, by name where the page knows them. */
function prksMoreFilesDeleted(work) {
    const files = work?.more_files?.files;
    const count = files ? files.length : Number(work?.more_file_count) || 0;
    if (!count) return '';
    if (!files) return prksI18n.t('work.delete.moreFiles', { count });
    const names = files.slice(0, 5).map(file => '“' + file.name + '”');
    if (count > 5) names.push(prksI18n.t('work.delete.otherFiles', { count: count - 5 }));
    return prksI18n.t('work.delete.moreFilesNamed', { names: prksI18n.format.list(names) });
}

function prksWorkDeleteMessage(work, passages, noteDrafts, mentions) {
    const t = prksI18n.t;
    let what = t('work.delete.other');
    const kind = prksInferWorkSourceKind(work);
    if (kind === 'ebook') {
        what = passages ? t('work.delete.bookPassages', { count: passages }) : t(passages == null ? 'work.delete.bookPassagesUnknown' : 'work.delete.book');
    } else if (kind === 'text') {
        what = passages ? t('work.delete.textPassages', { count: passages }) : t(passages == null ? 'work.delete.textPassagesUnknown' : 'work.delete.text');
    } else if (passages > 0) what = t('work.delete.pdfPassages', { count: passages });
    else if (kind === 'pdf') what = t(passages == null ? 'work.delete.pdfPassagesUnknown' : 'work.delete.pdf');
    return [what, prksMoreFilesDeleted(work), mentions === null ? t('work.delete.mentionsUnknown') : mentions ? t('work.delete.mentions', { count: mentions }) : '', t('work.delete.final'), noteDrafts ? t('work.delete.drafts') : ''].filter(Boolean).join(' ');
}

/** Asks before a file is deleted, with what goes with it. `still`: the page that asks still shows the file. */
async function prksConfirmWorkDelete(w_id, readWork, still) {
    const [passages, noteDrafts, mentions] = await Promise.all([
        typeof prksCountWorkPassages === 'function' ? prksCountWorkPassages(w_id) : null,
        typeof prksWorkHasNoteDrafts === 'function' ? prksWorkHasNoteDrafts(w_id) : false,
        typeof window.prksCountNoteMentions === 'function' ? window.prksCountNoteMentions('work', w_id) : null,
    ]);
    if (!still()) return false;
    const confirmed = await prksConfirmDestructive({
        title: prksI18n.t('work.delete.title'),
        message: prksWorkDeleteMessage(readWork(), passages, noteDrafts, mentions),
        confirmLabel: prksI18n.t('work.delete.confirm'),
    });
    return confirmed && still();
}

/** Deletes a file from the list that holds `card`, after a question. False: the file stays. */
window.prksDeleteListedWork = async function (work, card) {
    // The question waits for the server. It must not open over another page, which it could seem to mean.
    const list = prksOwnerTabContext(card);
    const address = list?.route?.canonicalHash;
    const shown = () => !!list?.root?.isConnected && list.route?.canonicalHash === address;
    if (!await prksConfirmWorkDelete(work.id, () => work, shown)) return false;
    try {
        await prksDeleteWorkDurably(work.id);
        return true;
    } catch (_e) {
        await prksAlertMessage((_e && _e.message) || prksI18n.t('work.delete.failed'), prksI18n.t('common.dialogTitle.error'));
        return false;
    }
};

async function deleteWork(w_id, ownerCtx) {
    const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const generation = ctx && ctx.generation;
    const still = () => typeof prksTabContextOwnsEntityRoute !== 'function' ||
        prksTabContextOwnsEntityRoute(ctx, generation, 'work', w_id, 'work');
    const readWork = () => ctx && typeof ctx.getEntity === 'function' ? ctx.getEntity('work') : null;
    if (!await prksConfirmWorkDelete(w_id, readWork, still)) return;
    try {
        if (typeof prksDeleteWorkDurably !== 'function') {
            throw new Error('File deletion is not available.');
        }
        await prksDeleteWorkDurably(w_id);
        if (
            typeof prksTabContextOwnsEntityRoute === 'function' &&
            prksTabContextOwnsEntityRoute(ctx, generation, 'work', w_id, 'work') &&
            typeof prksNavigate === 'function'
        ) {
            prksNavigate('#/folders', { replace: true, tabId: ctx.tabId });
        }
    } catch (_e) {
        if (ctx && ctx.isCurrent && ctx.isCurrent(generation)) {
            await prksAlertMessage(
                (_e && _e.message) || prksI18n.t('work.delete.failed'),
                prksI18n.t('common.dialogTitle.error'));
        }
    }
}

/** EasyMDE toolbar uses Font Awesome class names; PRKS does not load that webfont. Map buttons to Lucide. */
const PRKS_EASYMDE_TOOLBAR_ICONS = {
    bold: 'bold',
    italic: 'italic',
    heading: 'heading',
    quote: 'quote',
    'unordered-list': 'list',
    'ordered-list': 'list-ordered',
    'prks-task-list': 'list-checks',
    'prks-indent': 'list-indent-increase',
    'prks-outdent': 'list-indent-decrease',
    link: 'link',
    image: 'image',
    'prks-insert-concept': 'lightbulb',
    'prks-insert-argument': 'message-square',
    'prks-insert-highlight': 'highlighter',
    'prks-notes-place': 'map-pin',
    preview: 'eye',
    'side-by-side': 'columns-2',
    fullscreen: 'maximize-2',
    'prks-notes-look': 'a-large-small',
    'prks-notes-template': 'layout-template',
    'prks-notes-export': 'file-down',
    'prks-notes-outline': 'list-tree',
    'prks-notes-help': 'circle-help',
    'prks-notes-more': 'ellipsis',
};

/** The tools that leave a narrow toolbar for its More tools menu, the first one first. */
const PRKS_NOTES_TOOLS_OVERFLOW = [
    'prks-notes-template', 'side-by-side', 'prks-notes-help', 'image', 'prks-notes-export', 'prks-notes-look', 'prks-notes-outline', 'prks-outdent', 'prks-indent', 'prks-task-list', 'ordered-list', 'quote', 'unordered-list',
    'heading', 'fullscreen', 'link', 'italic', 'bold', 'prks-insert-argument', 'prks-insert-concept', 'prks-notes-place',
    'prks-insert-highlight',
];

// EasyMDE gives every tool tabindex=-1. Keep one entry point per pane and
// delegate activation to the original buttons, including their mutation locks.
function prksNotesToolbarTabStop(toolbar, preferred) {
    const buttons = Array.from(toolbar.querySelectorAll('button'));
    // EasyMDE blocks pointer events in Preview. Mirror that state for keyboard
    // users without overwriting the editor's independent write restrictions.
    const preview = toolbar.classList.contains('disabled-for-preview');
    for (const button of buttons) button.inert = preview && !button.classList.contains('no-disable');
    const available = buttons.filter((button) => !button.disabled && !button.inert && !button.hidden &&
        !button.closest('.work-notes-more-tools[data-closed]'));
    const focused = buttons.find((button) => button === document.activeElement);
    const current = available.includes(preferred) ? preferred : available.find((button) => button.tabIndex === 0) || available[0];
    for (const button of buttons) button.tabIndex = button === current ? 0 : -1;
    // A tool that locks under focus would drop focus to the page.
    if (focused && current && !available.includes(focused)) current.focus();
}

/** What assistive technology calls the editor of a file's notes, or of a free Note. */
function prksNotesLabelKey(id) {
    return prksIsNoteId(id) ? 'notes.detail.text' : 'work.surface.researchNotes';
}

function prksBindNotesToolbar(toolbar, labelKey) {
    if (!toolbar) return;
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', prksI18n.t(labelKey));
    toolbar.setAttribute('data-i18n-attr', 'aria-label:' + labelKey);
    for (const [tool, menu] of [['.prks-notes-look', '[data-notes-look]'], ['.prks-notes-export', '[data-notes-export]'],
        ['.prks-notes-template', '[data-notes-templates]']]) {
        const button = toolbar.querySelector(tool);
        if (button) button.popoverTargetElement = toolbar.closest('.work-notes-pane')?.querySelector(menu) || null;
    }
    prksNotesToolbarTabStop(toolbar);
    toolbar.addEventListener('focusin', (event) => prksNotesToolbarTabStop(toolbar, event.target));
    toolbar.addEventListener('keydown', (event) => {
        if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented) return;
        const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
        if (!keys.includes(event.key)) return;
        const buttons = Array.from(toolbar.querySelectorAll('button')).filter((button) => !button.disabled && !button.inert && button.getClientRects().length);
        const index = buttons.indexOf(event.target);
        if (index < 0) return;
        event.preventDefault();
        event.stopPropagation();
        let next = event.key === 'Home' ? 0 : buttons.length - 1;
        if (event.key.startsWith('Arrow')) {
            const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
            next = (index + direction + buttons.length) % buttons.length;
        }
        prksNotesToolbarTabStop(toolbar, buttons[next]);
        buttons[next].focus();
    });
    const fit = prksNotesMoreTools(toolbar);
    const observer = new MutationObserver(() => {
        fit();
        prksNotesToolbarTabStop(toolbar);
    });
    observer.observe(toolbar, { attributes: true, attributeFilter: ['class'] });
    const pane = toolbar.closest('.work-notes-pane');
    if (pane) observer.observe(pane, { attributes: true, attributeFilter: ['data-notes-keyboard'] });
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    resize?.observe(toolbar);
    return {
        disconnect: () => {
            observer.disconnect();
            resize?.disconnect();
        },
    };
}

/**
 * Keeps the toolbar on one row: the tools that do not fit move into a menu at its end.
 * Returns the function that fits the tools to the present width.
 */
function prksNotesMoreTools(toolbar) {
    const tools = Array.from(toolbar.querySelectorAll('button'));
    const label = prksI18n.t('work.notes.moreTools');
    const more = document.createElement('button');
    more.type = 'button';
    // `no-disable`: Preview locks the writing tools only.
    more.className = 'prks-notes-more no-disable';
    more.title = label;
    more.setAttribute('aria-label', label);
    more.setAttribute('aria-expanded', 'false');
    more.setAttribute('data-i18n-attr', 'aria-label:work.notes.moreTools;title:work.notes.moreTools');
    more.append(document.createElement('i'));
    const menu = document.createElement('div');
    menu.className = 'work-notes-more-tools';
    menu.setAttribute('popover', 'auto');
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', label);
    menu.setAttribute('data-i18n-attr', 'aria-label:work.notes.moreTools');
    menu.setAttribute('data-closed', '');
    more.popoverTargetElement = menu;
    const close = () => {
        if (!menu.hasAttribute('data-closed')) menu.hidePopover();
    };
    menu.addEventListener('beforetoggle', (event) => {
        const open = event.newState === 'open';
        more.setAttribute('aria-expanded', String(open));
        menu.toggleAttribute('data-closed', !open);
        if (!open) return;
        const at = more.getBoundingClientRect();
        const below = window.innerHeight - at.bottom >= Math.min(at.top, 320);
        menu.style.right = Math.max(0, document.documentElement.clientWidth - at.right) + 'px';
        menu.style.top = below ? at.bottom + 'px' : 'auto';
        menu.style.bottom = below ? 'auto' : window.innerHeight - at.top + 'px';
        menu.style.maxHeight = (below ? window.innerHeight - at.bottom : at.top) - 8 + 'px';
    });
    menu.addEventListener('toggle', (event) => {
        if (event.newState !== 'open') {
            // The tab stop can be on a tool that the closed menu hides.
            prksNotesToolbarTabStop(toolbar);
            return;
        }
        if (document.activeElement !== more) return;
        const first = tools.find((tool) => tool.parentNode === menu && !tool.disabled && !tool.inert);
        if (first) first.focus();
    });
    // Before the tool acts: it can move focus to the editor or open a dialog that returns focus.
    menu.addEventListener('click', close, true);
    toolbar.append(more, menu);

    let shown = tools.length;
    const fit = () => {
        // Above the on-screen keyboard the tools stay in one row that scrolls.
        const keyboard = !!toolbar.closest('.work-notes-pane[data-notes-keyboard]');
        const size = Number.parseFloat(getComputedStyle(toolbar).getPropertyValue('--notes-tool-size'));
        const slots = keyboard ? tools.length : Math.floor(toolbar.clientWidth / size);
        // A hidden pane has no width; its tools stay as they are.
        if (!slots) return;
        const count = slots >= tools.length ? tools.length : slots - 1;
        if (count === shown) return;
        shown = count;
        close();
        const overflow = PRKS_NOTES_TOOLS_OVERFLOW.slice(0, tools.length - count);
        const held = document.activeElement === more || tools.includes(document.activeElement);
        for (const tool of tools) {
            if (overflow.some((name) => tool.classList.contains(name))) menu.append(tool);
            else toolbar.insertBefore(tool, more);
        }
        more.hidden = !overflow.length;
        prksNotesToolbarTabStop(toolbar);
        if (held) (more.hidden ? toolbar.querySelector('button[tabindex="0"]') : more)?.focus();
    };
    more.hidden = true;
    return fit;
}

function prksPaintEasyMDEToolbarIcons(toolbar) {
    if (!toolbar) return;
    toolbar.querySelectorAll('button').forEach((btn) => {
        const el = btn.querySelector('i:not(.separator)');
        if (!el || el.getAttribute('data-lucide') || el.querySelector('svg, [data-lucide]')) return;
        let lucideName = '';
        btn.classList.forEach((cls) => {
            if (!lucideName && PRKS_EASYMDE_TOOLBAR_ICONS[cls]) {
                lucideName = PRKS_EASYMDE_TOOLBAR_ICONS[cls];
            }
        });
        if (!lucideName) return;
        el.setAttribute('data-lucide', lucideName);
        el.classList.add('prks-icon', 'prks-icon--sm');
    });
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(toolbar);
}

/**
 * Research Notes liveness: the owner generation and Work still match, and
 * this exact session is the installed `workNotes` slot. A same-generation
 * replacement fails the identity check.
 */
function prksWorkNotesSessionLive(ctx, notes, generation) {
    if (!prksResearchNotesMayPaint(ctx, notes && notes.workId, generation)) return false;
    return typeof ctx.getResource === 'function' && ctx.getResource('workNotes') === notes;
}

// On a Mac, Option+Shift+arrow selects words and Ctrl+Shift+arrow changes the desktop. The arrows are on every keyboard, brackets are not.
const prksNotesOnMac = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform);

function prksNoteLevelKey(arrow) {
    // i18n-exempt: names of keys
    return (prksNotesOnMac() ? '⌃⌘' : 'Alt+Shift+') + arrow;
}

function prksMoveNotesLevel(ctx, cm, step) {
    if (!cm.getOption('readOnly') && prksWorkNotesMutationAllowed(ctx, cm)) window.prksMoveNoteLevel(cm, step);
    cm.focus();
}

function prksInsertPlace(ctx, cm) {
    if (cm.getOption('readOnly') || !prksWorkNotesMutationAllowed(ctx, cm)) return;
    cm.getWrapperElement().dispatchEvent(new CustomEvent('prks-insert-place', { bubbles: true }));
}

function prksTellNotesBeside(el, type, detail) {
    const ctx = window.prksContextFromElement(el);
    prksShowWorkNotes(el.closest('.work-workspace'), true);
    const cm = prksWorkNotesEditor(ctx)?.codemirror;
    if (!cm || cm.getOption('readOnly') || !prksWorkNotesMutationAllowed(ctx, cm)) return;
    cm.getWrapperElement().dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
    cm.focus();
}

/** The player `el` puts the time of the file `workId` into the notes beside it. */
window.prksInsertPlaceInNotes = function (el, workId) {
    prksTellNotesBeside(el, 'prks-insert-place', workId);
};

/** The same with a picture of the video, which shows the second `at`. */
window.prksInsertPictureInNotes = function (el, workId, picture, at) {
    prksTellNotesBeside(el, 'prks-insert-picture', { workId, picture, at });
};

/** The level tools are for list items and quotes only. */
function prksBindNotesLevelTools(cm, toolbar) {
    const tools = [['.prks-indent', 1], ['.prks-outdent', -1]].map(([name, step]) => [toolbar?.querySelector(name), step]);
    if (!toolbar || tools.some(([button]) => !button)) return;
    const paint = () => {
        let changed = false;
        for (const [button, step] of tools) {
            const off = !window.prksCanMoveNoteLevel(cm, step);
            if (button.disabled === off) continue;
            button.disabled = off;
            changed = true;
        }
        if (changed) prksNotesToolbarTabStop(toolbar);
    };
    cm.on('cursorActivity', paint);
    paint();
}

/** The syntax samples are part of the note format and are not translated. */
function prksNotesHelpHtml() {
    const sample = markup => ({ markup: '<code>' + prksEscapeHtmlLite(markup) + '</code>' });
    const keys = arrow => ({ keys: '<kbd>' + prksNoteLevelKey(arrow) + '</kbd>' });
    return [
        [prksTHtml('work.notes.help.keyboard'), [
            prksTHtml('work.notes.help.leave', { keys: '<kbd>Tab</kbd>' }),
            prksTHtml('work.notes.help.indent', keys('→')),
            prksTHtml('work.notes.help.outdent', keys('←')),
            prksTHtml('work.notes.help.headingLevel', { keys: '<kbd>' + prksNoteLevelKey('↓') + '</kbd> / <kbd>↑</kbd>' }),
            prksTHtml('work.notes.help.replace', { keys: '<kbd>' + (prksNotesOnMac() ? '⌘⌥F' : 'Ctrl+H') + '</kbd>' }),
        ]],
        [prksTHtml('work.notes.help.workLinks'), [
            prksTHtml('work.notes.help.openWork', sample('[[Work Title]]')),
            prksTHtml('work.notes.help.openWorkLabel', sample('[[Work Title|Label]]')),
            prksTHtml('work.notes.help.recordLink', sample('[[work:W-123|Work Title]]')),
            prksTHtml('work.notes.help.noteLink', sample('[[note:N-123|Note Title]]')),
            prksTHtml('work.notes.help.placeLink', { page: sample('[[work:W-123#page=12|page 12]]').markup, time: sample('[[work:W-123#t=12:34|12:34]]').markup }),
        ]],
        [prksTHtml('work.notes.help.peopleLinks'), [
            prksTHtml('work.notes.help.openPerson', sample('[[First Last]]')),
            prksTHtml('work.notes.help.openLastName', sample('[[Last]]')),
        ]],
        [prksTHtml('work.notes.help.concepts'), [
            prksTHtml('work.notes.help.concept', sample('[[concept:Culture Industry]]')),
            prksTHtml('work.notes.help.conceptType', sample('[[concept:')),
        ]],
        [prksTHtml('work.notes.help.arguments'), [
            prksTHtml('work.notes.help.argument', sample('[[argument:A-123|Label]]')),
            prksTHtml('work.notes.help.argumentUnknown'),
        ]],
        [prksTHtml('work.notes.help.pdf'), [
            prksTHtml('work.notes.help.annotation', sample('[[pdf:<annotationId>]]')),
            prksTHtml('work.notes.help.annotationLabel', sample('[[pdf:<annotationId>|Label]]')),
            prksTHtml('work.notes.help.passage', sample('[[passage:<passageId>|Label]]')),
        ]],
        [prksTHtml('work.notes.help.formatting'), [
            prksTHtml('work.notes.help.tasks', sample('- [ ] Task')),
            prksTHtml('work.notes.help.footnotes', { markup: sample('[^1]').markup, note: sample('[^1]: Note').markup }),
            prksTHtml('work.notes.help.marked', sample('==word==')),
            prksTHtml('work.notes.help.formula', { markup: sample('$x^2$').markup, block: sample('$$x^2$$').markup }),
        ]],
        [prksTHtml('work.notes.help.autocomplete'), [
            prksTHtml('work.notes.help.typeName', sample('[[')),
            prksTHtml('work.notes.help.typeConcept', sample('[[concept:')),
            prksTHtml('work.notes.help.typeAnnotation', sample('[[pdf:')),
        ]],
        [prksTHtml('work.notes.help.preview'), [
            prksTHtml('work.notes.help.clickRecord'),
            prksTHtml('work.notes.help.clickAnnotation'),
        ]],
    ].map(([title, lines]) =>
        '<div class="prks-help-section"><div class="prks-help-title">' + title + '</div><ul>' +
        lines.map(line => '<li>' + line + '</li>').join('') + '</ul></div>').join('');
}

/**
 * Builds the pane-local EasyMDE session and registers it as the `workNotes`
 * owner resource with `ticket`, captured when the Work paint began. The
 * session is warm-suspendable: it lives in the parked pane DOM beside the
 * PDF, keeps its buffer and undo history, and its `saveNotesTimeout`
 * debounce stays a TabContext timer. Cold release destroys it. A stale or
 * rejected ticket builds nothing.
 */
function initEasyMDE(ctx, work, ticket) {
    if (!ctx || !work || !ctx.resourceRegistry || !ctx.resourceRegistry.accepts(ticket)) return;
    try {
        localStorage.removeItem('smde_work-notes-' + work.id);
    } catch (_e) {
        /* ignore */
    }
    const notesEl = ctx.query ? ctx.query('[data-prks-role="research-notes-editor"]') : null;
    if (!notesEl) return;
    const easyMDE = new EasyMDE({
        element: notesEl,
        spellChecker: false,
        autoDownloadFontAwesome: false,
        /* Durable store is the source of truth; EasyMDE localStorage autosave would restore stale drafts after reload. */
        autosave: { enabled: false },
        /* Ctrl/Cmd+K opens the command palette, and Ctrl+H replaces. */
        shortcuts: { drawLink: null, toggleHeadingSmaller: null, toggleHeadingBigger: null },
        toolbar: [
            "bold",
            "italic",
            "heading",
            "|",
            "quote",
            "unordered-list",
            "ordered-list",
            {
                name: "prks-task-list",
                className: "fa fa-tasks prks-task-list",
                title: prksI18n.t('work.notes.taskList'),
                action: (editor) => {
                    if (!prksWorkNotesMutationAllowed(ctx, editor.codemirror)) return;
                    window.prksToggleTaskList(editor.codemirror);
                    editor.codemirror.focus();
                },
            },
            {
                name: "prks-outdent",
                className: "fa fa-outdent prks-outdent",
                title: prksI18n.t('work.notes.outdent', { keys: prksNoteLevelKey('←') }),
                action: (editor) => prksMoveNotesLevel(ctx, editor.codemirror, -1),
            },
            {
                name: "prks-indent",
                className: "fa fa-indent prks-indent",
                title: prksI18n.t('work.notes.indent', { keys: prksNoteLevelKey('→') }),
                action: (editor) => prksMoveNotesLevel(ctx, editor.codemirror, 1),
            },
            "|",
            "link",
            "image",
            "|",
            {
                name: "prks-insert-concept",
                className: "fa fa-lightbulb-o prks-notes-concept",
                title: prksI18n.t('common.kind.concept'),
                action: () => {
                    const _mde = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
                    const editor = _mde && _mde.editor ? _mde.editor : _mde;
                    const cm = editor && editor.codemirror;
                    if (cm) prksOpenConceptPicker(cm);
                },
            },
            {
                name: "prks-insert-argument",
                className: "fa fa-comment prks-notes-argument",
                title: prksI18n.t('work.notes.argument'),
                action: () => {
                    const _mde = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
                    const editor = _mde && _mde.editor ? _mde.editor : _mde;
                    const cm = editor && editor.codemirror;
                    if (cm) prksOpenArgumentPicker(cm, work);
                },
            },
            {
                // The menu is `NoteTemplateMenu.vue`.
                name: "prks-notes-template",
                className: "fa fa-file-text-o prks-notes-template",
                title: prksI18n.t('work.notes.templates.tool'),
            },
            // A Note has no Highlights tab.
            ...(prksIsNoteId(work.id) ? [] : [{
                name: "prks-insert-highlight",
                className: "fa fa-paint-brush prks-notes-highlight",
                title: prksI18n.t('highlights.panel.insertTool'),
                action: (mde) => {
                    if (mde.isFullscreenActive()) mde.toggleFullScreen();
                    window.prksShowHighlightsTab(ctx);
                },
            }]),
            {
                // The menu is `NotesPlaceMenu.vue`.
                name: "prks-notes-place",
                className: "fa fa-map-marker prks-notes-place",
                title: prksI18n.t('places.insert', { keys: prksNoteLevelKey(prksI18n.t('shortcuts.key.enter')) }),
                action: (editor) => prksInsertPlace(ctx, editor.codemirror),
            },
            "|",
            "preview",
            "side-by-side",
            "fullscreen",
            "|",
            {
                // The list is `WorkNotesFind.vue`.
                name: "prks-notes-outline",
                className: "fa fa-list prks-notes-outline no-disable",
                title: prksI18n.t('work.notes.outline'),
                action: () => {},
            },
            {
                // The menu is `NotesLookMenu.vue`. Preview locks the writing tools only.
                name: "prks-notes-look",
                className: "fa fa-font prks-notes-look no-disable",
                title: prksI18n.t('work.notes.look.title'),
            },
            {
                // The panel is `NoteExport.vue`.
                name: "prks-notes-export",
                className: "fa fa-download prks-notes-export no-disable",
                title: prksI18n.t('work.notes.export.title'),
            },
            {
                name: "prks-notes-help",
                className: "fa fa-question-circle prks-notes-help",
                title: prksI18n.t('work.notes.helpTooltip'),
                action: () => {
                    if (typeof prksAlertDialog === 'function') {
                        void prksAlertDialog({
                            title: prksI18n.t('work.notes.helpTitle'),
                            messageHtml: prksNotesHelpHtml(),
                            okLabel: prksI18n.t('common.action.close'),
                        });
                        return;
                    }
                    window.alert(prksI18n.t('work.notes.helpFallback'));
                },
            },
        ],
        status: ["lines", "words", "cursor"],
        minHeight: "120px",
        // The editor names the element that it is about to fill; other callers only read the HTML.
        previewRender: (plainText, preview) => {
            const html = prksRenderResearchNotes(ctx, work, plainText);
            if (preview) prksNotesPreviewHtml.set(preview, html);
            return html;
        },
    });

    // Tab belongs to the page: it leaves the editor.
    const levelKey = prksNotesOnMac() ? 'Cmd-Ctrl-' : 'Shift-Alt-';
    easyMDE.codemirror.setOption('extraKeys', {
        ...easyMDE.codemirror.getOption('extraKeys'), Tab: false, 'Shift-Tab': false,
        [levelKey + 'Right']: (cm) => prksMoveNotesLevel(ctx, cm, 1),
        [levelKey + 'Left']: (cm) => prksMoveNotesLevel(ctx, cm, -1),
        [levelKey + 'Enter']: (cm) => prksInsertPlace(ctx, cm),
        [levelKey + 'Down']: () => EasyMDE.toggleHeadingSmaller(easyMDE),
        [levelKey + 'Up']: () => EasyMDE.toggleHeadingBigger(easyMDE),
    });

    const cmInput = easyMDE.codemirror && typeof easyMDE.codemirror.getInputField === 'function'
        ? easyMDE.codemirror.getInputField()
        : null;
    if (cmInput && typeof cmInput.setAttribute === 'function') {
        cmInput.setAttribute('aria-label', prksI18n.t(prksNotesLabelKey(work.id)));
    }

    const transient = prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, work.id));
    const workNotes = {
        workId: String(work.id),
        editor: easyMDE,
        /* What this editor's session may claim; derived, never stored here. */
        saveView: function () {
            return window.prksNoteSave.noteSaveView(prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, work.id)));
        },
        get pendingSave() { return this.saveView().saving; },
        get drafting() { return this.saveView().drafting; },
        get saveError() { return this.saveView().error; },
        destroy: function () {
            workNotes.toolbarObserver?.disconnect();
            try {
                const cm = easyMDE.codemirror;
                const handler = easyMDE.__notesChangeHandler;
                if (cm && handler) cm.off('change', handler);
            } catch (_e) {}
            try {
                if (typeof easyMDE.toTextArea === 'function') easyMDE.toTextArea();
            } catch (_e) {}
            try {
                /* toTextArea() keeps EasyMDE's document keydown; cleanup() is its pair (#459). */
                if (typeof easyMDE.cleanup === 'function') easyMDE.cleanup();
            } catch (_e) {}
        },
    };
    const attached = ctx.registerResource(ticket, {
        kind: 'workNotes',
        value: workNotes,
        suspendable: true,
        dispose: function () {
            if (typeof workNotes.stopSync === 'function') workNotes.stopSync();
            workNotes.destroy();
            if (typeof window.prksVueDismissWorkResearchNotes === 'function') {
                window.prksVueDismissWorkResearchNotes(ctx);
            }
        },
    });
    if (attached === 'rejected') {
        workNotes.destroy();
        return;
    }
    const notesGeneration = ticket.generation;
    if (window.prksSync && typeof window.prksSync.subscribe === 'function') {
        workNotes.stopSync = window.prksSync.subscribe(function (event) {
            if (!event) return;
            /* Another tab may have sent this tab's note. */
            const ack = event.acknowledged ? event : event.relayed;
            if (!ack) {
                void prksCheckResearchNotesRefused(ctx, workNotes, notesGeneration).catch(function () {});
                return;
            }
            if (!prksIsNoteBodyOperation(ack.op) || ack.op.entity_id !== workNotes.workId) return;
            if (!prksWorkNotesSessionLive(ctx, workNotes, notesGeneration)) return;
            void prksLoadConceptsNamedByNote(ctx, workNotes, work, notesGeneration).catch(function () {});
            if (workNotes.drafting) return;
            const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
            if (!statusEl) return;
            const text = prksResearchNotesSyncEventStatus(ctx, workNotes, ack);
            if (text) prksSetResearchNotesStatus(statusEl, text);
        });
    }
    /* A reload or remount shows a refused body from the queue: say it is not saved (#609). */
    prksPaintResearchNotesRefused(ctx, workNotes);
    /* A refresh of the same Work may remount while a newer body is still
     * waiting behind an earlier save (#465); its retry died with the old
     * editor, so arm one for this session. */
    if (transient && transient.state === 'blocked') {
        prksScheduleResearchNotesBusyRetry(ctx, work.id, transient);
    }
    /* Restored from recovery storage (#466): say so, and send it through the
     * ordinary save path as if it had just been typed. */
    if (transient && transient.recoveryRestored) prksResearchNotesAnnounceRestored(ctx, work.id, transient);
    /* The old route's debounce went with its timers; an edit no save holds yet gets a new one (#1552). */
    if (transient && transient.state === 'drafting' && !transient.promise && !(ctx.timers && ctx.timers.has('saveNotesTimeout'))) {
        const draftingStatus = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
        if (draftingStatus) prksSetResearchNotesStatus(draftingStatus, prksI18n.t('work.notes.drafting'));
        prksScheduleWorkResearchNotesSave(ctx, work.id);
    }
    void prksPaintResearchNotesQueue(ctx, workNotes, notesGeneration).catch(function () {});
    prksAttachWikiLinkAutocomplete(easyMDE.codemirror, ctx);
    prksNotesFollowText(ctx, work, easyMDE);
    const toolbarHost = ctx && ctx.query ? ctx.query('.work-notes-editor-wrap .editor-toolbar') : null;
    workNotes.toolbarObserver = prksBindNotesToolbar(toolbarHost, prksNotesLabelKey(work.id));
    prksPaintEasyMDEToolbarIcons(toolbarHost);
    prksBindNotesLevelTools(easyMDE.codemirror, toolbarHost);

    const wrap = ctx && ctx.query ? ctx.query('.work-notes-editor-wrap') : null;
    if (wrap) {
        /* Internal wiki links use the workspace navigation contract. */
        const openAnnotationLink = (e) => {
            const link = e.target.closest && e.target.closest('a.wiki-link-pdf-ann');
            if (!link) return;
            e.preventDefault();
            const annId = link.getAttribute('data-pdf-ann-id');
            const passageId = link.getAttribute('data-passage-id');
            const intent = prksWorkspaceNavigationIntent(e);
            if (passageId && intent !== 'ignore') void window.prksOpenPassageFromNotes(passageId, ctx, intent);
            else if (annId && intent !== 'ignore' && typeof window.prksJumpToPdfAnnotationFromNotes === 'function') {
                void window.prksJumpToPdfAnnotationFromNotes(annId, ctx, intent);
            }
        };
        wrap.addEventListener('click', openAnnotationLink, true);
        wrap.addEventListener('auxclick', openAnnotationLink, true);
        wrap.addEventListener('change', (e) => {
            const box = e.target;
            if (!box.matches('[data-prks-task]')) return;
            const cm = easyMDE.codemirror;
            const line = prksWorkNotesMutationAllowed(ctx, cm) && !cm.isReadOnly()
                ? window.prksToggleNoteTask(cm, Number(box.dataset.prksTask), box.dataset.prksTaskText) : -1;
            // The box already shows the new state, also when the text did not take it.
            prksRefreshResearchNotesPreview(wrap, workNotes, true);
            const again = wrap.querySelector(':is(.editor-preview-active, .editor-preview-active-side) [data-prks-task="' + line + '"]');
            if (again) again.focus({ preventScroll: true });
        });
    }

    const tellNoteText = () => document.dispatchEvent(new CustomEvent('prks:work-notes-text', {
        detail: { tabId: String((ctx && ctx.tabId) || '') },
    }));
    easyMDE.codemirror.on('change', tellNoteText);
    tellNoteText();

    const notesChangeHandler = () => {
        /* Review put recovered text in; it decides what that means. */
        if (workNotes.applyingRecovery) return;
        if (!prksWorkNotesSessionLive(ctx, workNotes, notesGeneration)) return;
        const statusEl = ctx && ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
        if (statusEl) prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.drafting'));
        prksWorkNotesMarkEdit(workNotes, work.id, easyMDE.value(), ctx);
        if (ctx && ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
            window.prksWorkspaceRefreshTabStatus(ctx.tabId);
        }
        prksScheduleWorkResearchNotesSave(ctx, work.id);
    };
    easyMDE.codemirror.on("change", notesChangeHandler);
    easyMDE.codemirror.on('focus', () => { workNotes.caretPlaced = true; });
    easyMDE.__notesChangeHandler = notesChangeHandler;
    if (typeof window.prksApplyNotesRole === 'function') window.prksApplyNotesRole(ctx);
    const workspace = wrap && wrap.closest('.work-workspace');
    if (workspace && window.prksShowExpectedNotePlace) window.prksShowExpectedNotePlace(String(work.id), ctx ? ctx.tabId : '', easyMDE, workspace);
}

window.initEasyMDE = initEasyMDE;

function prksResearchNotesEditOwner(notes, ctx) {
    if (ctx) return ctx;
    let found = null;
    if (typeof prksForEachLiveTabContext === 'function') {
        prksForEachLiveTabContext(function (live) {
            if (found || !live || typeof live.getResource !== 'function') return;
            if (live.getResource('workNotes') === notes) found = live;
        });
    }
    return found;
}

function prksWorkNotesMarkEdit(notes, workId, text, ctx) {
    if (!notes) return 0;
    const id = String(workId || notes.workId || '');
    const owner = prksResearchNotesEditOwner(notes, ctx);
    if (!id || !owner) return 0;
    const entry = prksResearchDraftEntry(owner, id, text);
    const generation = window.prksNoteSave.editNote(entry, String(text == null ? '' : text));
    entry.updatedAt = Date.now();
    entry.recoveryRestored = false;
    prksResearchRecoveryEdit(owner, entry);
    prksStopResearchNotesBusyRetry(owner);
    return generation;
}

function prksScheduleWorkResearchNotesSave(ctx, workId) {
    if (ctx && typeof ctx.clearTimer === 'function') ctx.clearTimer('saveNotesTimeout');
    const tid = setTimeout(function () {
        if (ctx && ctx.timers && ctx.timers.get('saveNotesTimeout') === tid) {
            ctx.clearTimer('saveNotesTimeout');
        }
        prksEnqueueWorkResearchNotesSave(ctx, workId);
        const notes = ctx && ctx.getResource ? ctx.getResource('workNotes') : null;
        if (notes && notes.workId === String(workId) && notes.editor) prksNotesFollowText(ctx, { id: workId }, notes.editor);
    }, 2000);
    if (ctx && typeof ctx.setTimer === 'function') ctx.setTimer('saveNotesTimeout', tid);
}

const PRKS_RESEARCH_NOTES_BUSY_RETRY_TIMER = 'researchNotesBusyRetry';
const PRKS_RESEARCH_NOTES_BUSY_RETRY_MAX_MS = 30000;
// ctx -> stop for that owner's one Research Notes busy retry.
const prksResearchNotesBusyRetryStops = new WeakMap();

function prksStopResearchNotesBusyRetry(ctx) {
    const stop = ctx ? prksResearchNotesBusyRetryStops.get(ctx) : null;
    if (stop) stop();
}

/** The owner's live Research Notes editor for this Work, or null. */
function prksResearchNotesBusyRetryTarget(ctx, workId) {
    if (!ctx || ctx.destroyed) return null;
    if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent()) return null;
    const live = prksNoteOwner(ctx);
    if (!live || String(live.id) !== String(workId)) return null;
    const notes = ctx.getResource ? ctx.getResource('workNotes') : null;
    if (!notes || String(notes.workId) !== String(workId) || !notes.editor) return null;
    return notes;
}

/**
 * The base a blocked body is re-sent against. A blocked body was refused
 * against `entry.blockedBase`. The owner's current observed base replaces it
 * only when it is unchanged, or when it advanced to the body this session
 * itself last queued from that same blocked base: that save is B's immediate
 * predecessor, B was typed on top of it, and replacing it overwrites nothing
 * this session has not seen. An older own save with the same text, queued
 * from a different base, does not count. The blocking row comes from
 * the shared queue, its acknowledgement advances every same-Work owner, and
 * a same-Work refresh rebuilds the base from the server, so an advanced base
 * holding any other body keeps the blocked base, and the server reports the
 * conflict instead of the retry silently overwriting it.
 */
function prksResearchNotesBlockedSendBase(ctx, entry) {
    const blockedBase = entry && entry.blockedBase;
    const slot = typeof prksWorkNoteObserved === 'function' ? prksWorkNoteObserved(ctx, 'work-research-note') : null;
    if (!blockedBase) return prksResearchNotesBaseCopy(slot);
    if (!slot) return blockedBase;
    if (slot.value === blockedBase.value && prksWorkNoteEditRevision(slot) === blockedBase.revision) return prksResearchNotesBaseCopy(slot);
    const ownBase = entry.ownQueuedBase;
    const advancedByOwn = typeof entry.ownQueuedText === 'string' && slot.value === entry.ownQueuedText &&
        !!ownBase && ownBase.value === blockedBase.value && ownBase.revision === blockedBase.revision &&
        slot.revision >= blockedBase.revision;
    return advancedByOwn ? prksResearchNotesBaseCopy(slot) : blockedBase;
}

/**
 * Re-send a blocked body against `prksResearchNotesBlockedSendBase`. When
 * that base still predates the blocking save's outcome (its revision is not
 * newer than the refused base) and the body equals it, the store would treat
 * the save as a no-op and nothing would reach the server, although the
 * blocking save may have changed the note there. That cannot be confirmed
 * locally, so the body is left explicitly unsaved instead of reading as
 * saved; the next edit saves it again.
 */
function prksSendBlockedResearchNote(ctx, id, entry) {
    const base = prksResearchNotesBlockedSendBase(ctx, entry);
    const notes = prksResearchNotesBusyRetryTarget(ctx, id);
    const editor = notes && notes.editor;
    const body = editor && typeof editor.value === 'function' ? window.prksNoteSave.noteText(editor.value()) : null;
    const refused = entry.blockedBase;
    if (base && refused && body === base.value && base.revision <= refused.revision) {
        window.prksNoteSave.abandonBlocked(entry);
        entry.updatedAt = Date.now();
        prksResearchRecoveryPipeline(entry, { state: 'error' });
        const statusEl = ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
        if (statusEl) prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.unconfirmed'));
        if (ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
            window.prksWorkspaceRefreshTabStatus(ctx.tabId);
        }
        return;
    }
    void prksEnqueueWorkResearchNotesSave(ctx, id, base ? { base: base } : undefined);
}

/**
 * A save refused with `scope_busy` (#465): an earlier, attempted operation
 * still holds this note's aggregate, and the store keeps it immutable. The
 * newer body was never written. It stays `blocked` on the session, and this
 * re-enqueues the live editor body once no unsettled Research Notes row is
 * left for the Work, on a sync event or a backed-off fallback timer. The
 * re-send uses this owner's observed base, which only an acknowledgement in
 * this runtime advances: when another browser tab sent the blocking row, that
 * base is stale and the server may park B as REVISION_CONFLICT instead of
 * saving it (#476). It retries only while this owner
 * generation, Work, live editor, and blocked session still hold, so a newer
 * edit, a route change, cold release, or destroy stops it. The timer is a
 * TabContext timer and the subscription a `registerCleanup`, so teardown
 * stops both. Only one retry runs per owner.
 */
function prksScheduleResearchNotesBusyRetry(ctx, workId, entry) {
    /* A stale settlement (another Work, a released editor, or a replaced
     * session) must not replace this owner's live retry. */
    if (!entry || !prksResearchNotesBusyRetryTarget(ctx, workId)) return;
    if (prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, workId)) !== entry) return;
    prksStopResearchNotesBusyRetry(ctx);
    /* A same-Work remount starts with a blank status; keep disclosing that
     * the body is unsaved while the retry waits. */
    const blockedStatus = entry.state === 'blocked' && ctx.query ? ctx.query('[data-prks-role="editor-status"]') : null;
    if (blockedStatus) prksSetResearchNotesStatus(blockedStatus, prksLiveResearchDraftStatus(entry, null));
    const id = String(workId);
    const generation = ctx.generation;
    const token = entry.latestSaveToken;
    let delay = 1000;
    let stopped = false;
    let checking = false;
    let recheck = false;
    let stopSync = null;
    let unregisterCleanup = null;
    const stop = function () {
        if (stopped) return;
        stopped = true;
        if (prksResearchNotesBusyRetryStops.get(ctx) === stop) prksResearchNotesBusyRetryStops.delete(ctx);
        if (typeof ctx.clearTimer === 'function') ctx.clearTimer(PRKS_RESEARCH_NOTES_BUSY_RETRY_TIMER);
        const unsubscribe = stopSync;
        const unregister = unregisterCleanup;
        stopSync = null;
        unregisterCleanup = null;
        if (unregister) unregister();
        if (unsubscribe) {
            try { unsubscribe(); } catch (_e) { /* ignore */ }
        }
    };
    const due = function () {
        if (stopped) return false;
        if (typeof generation === 'number' && ctx.generation !== generation) return false;
        if (!prksResearchNotesBusyRetryTarget(ctx, id)) return false;
        if (prksWorkResearchDrafts.get(prksResearchDraftKey(ctx, id)) !== entry) return false;
        return entry.state === 'blocked' && !entry.promise && entry.latestSaveToken === token;
    };
    const arm = function () {
        if (stopped || typeof ctx.setTimer !== 'function') return;
        const tid = setTimeout(function () {
            if (ctx.timers && ctx.timers.get(PRKS_RESEARCH_NOTES_BUSY_RETRY_TIMER) === tid) {
                ctx.clearTimer(PRKS_RESEARCH_NOTES_BUSY_RETRY_TIMER);
            }
            void check();
        }, delay);
        delay = Math.min(delay * 2, PRKS_RESEARCH_NOTES_BUSY_RETRY_MAX_MS);
        ctx.setTimer(PRKS_RESEARCH_NOTES_BUSY_RETRY_TIMER, tid);
    };
    const check = async function () {
        if (checking) {
            recheck = true;
            return;
        }
        if (!due()) {
            stop();
            return;
        }
        checking = true;
        let busy = false;
        try {
            if (typeof prksRefreshPendingWorkNotes === 'function' && typeof prksWorkNoteOperations === 'function') {
                const rows = await prksRefreshPendingWorkNotes();
                busy = prksWorkNoteOperations(rows, id, 'work-research-note').length > 0;
            }
        } catch (_e) {
            busy = true;
        } finally {
            checking = false;
        }
        if (!due()) {
            stop();
            return;
        }
        if (busy) {
            if (recheck) {
                recheck = false;
                void check();
                return;
            }
            const armed = ctx.timers && ctx.timers.has(PRKS_RESEARCH_NOTES_BUSY_RETRY_TIMER);
            if (!armed) arm();
            return;
        }
        stop();
        prksSendBlockedResearchNote(ctx, id, entry);
    };
    if (window.prksSync && typeof window.prksSync.subscribe === 'function') {
        stopSync = window.prksSync.subscribe(function () { void check(); });
    }
    if (typeof ctx.registerCleanup === 'function') unregisterCleanup = ctx.registerCleanup(stop);
    prksResearchNotesBusyRetryStops.set(ctx, stop);
    arm();
}

window.prksWorkNotesMarkEdit = prksWorkNotesMarkEdit;
window.prksScheduleWorkResearchNotesSave = prksScheduleWorkResearchNotesSave;

function prksResearchNotesStatusForResult(code, pending) {
    if (code === 'saved') {
        if (!pending) return prksI18n.t('work.notes.saved');
        return prksUnsentStatus([]);
    }
    if (code === 'scope_busy') return prksI18n.t('work.notes.scopeBusy');
    if (code === 'unknown_base') return prksI18n.t('work.notes.unknownBase');
    if (code === 'too-long') return prksI18n.t('work.notes.tooLong');
    if (code === 'unavailable') return prksI18n.t('work.notes.unavailable');
    if (code === 'read_only') return prksI18n.t('libraryRole.notes.notSaved');
    return prksI18n.t('work.notes.saveError');
}

/** Whether a Research Notes row is still queued for the Work after a save. */
async function prksResearchNotesPendingAfterSave(workId, acks) {
    if (typeof prksRefreshPendingWorkNotes !== 'function') return false;
    await prksRefreshPendingWorkNotes();
    if (typeof prksWorkNoteOperations !== 'function') return false;
    const rows = await prksRefreshPendingWorkNotes();
    return prksWorkNoteOperations(rows, workId, 'work-research-note')
        .some(function (row) { return !(acks && acks.has(row.op_id)); });
}

function prksResearchNotesBaseCopy(base) {
    return base ? { value: base.value, revision: prksWorkNoteEditRevision(base) } : null;
}

function prksResearchNotesSaveOutcome(code) {
    if (code === 'saved' || code === 'scope_busy') return code;
    return 'refused';
}

function prksEnqueueWorkResearchNotesSave(ctx, workId, options) {
    const sendBase = options && options.base ? options.base : null;
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const saveGeneration = owner && typeof owner.generation === 'number' ? owner.generation : undefined;
    const _cwSave = prksNoteOwner(owner);
    const id = workId || (_cwSave && _cwSave.id);
    if (!id) return;
    const notes = owner && owner.getResource ? owner.getResource('workNotes') : null;
    const editor = notes && notes.editor ? notes.editor : notes;
    let content = '';
    if (editor && typeof editor.value === 'function') {
        content = editor.value();
    }
    const existing = prksWorkResearchDrafts.get(prksResearchDraftKey(owner, id));
    if (existing && existing.promise && existing.text === content &&
        existing.latestSaveEditGeneration === existing.editGeneration) {
        return existing.promise;
    }
    const statusEl = owner && owner.query ? owner.query('[data-prks-role="editor-status"]') : null;
    const transient = prksResearchDraftEntry(owner, id, content);
    const token = window.prksNoteSave.beginSave(transient, content);
    transient.updatedAt = Date.now();
    /* The queue never holds a body newer than recovery storage, nor one
     * whose save the lineage did not record. */
    prksResearchRecoverySaving(transient, content);
    prksResearchRecoveryFlush(transient);
    const savedGeneration = transient.latestSaveEditGeneration;
    if (statusEl) prksSetResearchNotesStatus(statusEl, prksI18n.t('work.notes.saving'));
    if (owner && owner.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
        window.prksWorkspaceRefreshTabStatus(owner.tabId);
    }

    let usedBase = null;
    const acks = prksHearResearchNoteAcks();
    const savePromise = (async function () {
        let observed = sendBase || (typeof prksWorkNoteObserved === 'function'
            ? prksWorkNoteObserved(owner, 'work-research-note')
            : null);
        if (!observed && typeof prksEnsureWorkNotesBase === 'function') {
            const capturedWork = (owner.getResource && owner.getResource('workNotesCanonical')) || _cwSave;
            const base = await prksEnsureWorkNotesBase(owner, capturedWork, { publish: false });
            if (base && prksResearchNotesMayPaint(owner, id, saveGeneration)) {
                if (typeof prksRememberWorkNotesCanonical === 'function') {
                    prksRememberWorkNotesCanonical(owner, capturedWork);
                }
                if (owner && typeof owner.setResource === 'function') {
                    owner.setResource('workNotesObserved', base);
                }
            }
            observed = base && base.research ? base.research : null;
        }
        if (typeof prksSaveWorkNoteDurably !== 'function') {
            return { code: 'unavailable' };
        }
        usedBase = prksResearchNotesBaseCopy(observed);
        const saved = await prksSaveWorkNoteDurably(id, 'work-research-note', content, observed);
        if (saved && saved.code === 'saved' && saved.opId) prksResearchNotesRememberOwnOp(owner, id, saved.opId);
        if (saved && saved.code === 'saved') prksRememberQueuedResearchNote(owner, id, content);
        /* Provenance for a later blocked body: every save this session queued,
         * newest token wins, recorded before the pending scan and whether or
         * not a newer save has since taken over the session's status. */
        if (saved && saved.code === 'saved' && token > (transient.ownQueuedToken || 0)) {
            transient.ownQueuedToken = token;
            transient.ownQueuedText = window.prksNoteSave.noteText(content);
            transient.ownQueuedBase = usedBase;
            prksResearchRecoveryQueued(transient, saved.opId, savedGeneration, content, usedBase);
        }
        return saved;
    })();
    transient.promise = savePromise;
    /* Only the session's newest save settles it and paints its status. */
    const settle = function (code, pending, result, saved) {
        if (!window.prksNoteSave.settleSave(transient, token, prksResearchNotesSaveOutcome(code))) return false;
        transient.promise = null;
        const blocked = transient.state === 'blocked';
        /* Refused against this base; a retry keeps it (#465). */
        if (blocked) transient.blockedBase = usedBase;
        transient.updatedAt = Date.now();
        prksResearchRecoverySettled(owner, id, transient, result, saved);
        prksSyncLiveResearchDraft(id, transient, saveGeneration, { code: code, pending: pending });
        prksPruneResearchDrafts();
        if (blocked) prksScheduleResearchNotesBusyRetry(owner, id, transient);
        return true;
    };
    void savePromise
        .then(async function (result) {
            const code = result && result.code;
            const pending = code === 'saved' ? await prksResearchNotesPendingAfterSave(id, acks) : false;
            acks.stop();
            if (!settle(code, pending, result, { generation: savedGeneration, text: content })) return undefined;
            if (prksResearchNotesMayPaint(owner, id, saveGeneration)) {
                const liveStatus = owner.query ? owner.query('[data-prks-role="editor-status"]') : null;
                if (liveStatus) prksSetResearchNotesStatus(liveStatus, prksLiveResearchDraftStatus(transient, { code: code, pending: pending }));
                /* A refusal that arrived while this save was settling wins over its result. */
                prksPaintResearchNotesRefused(owner, notes);
            }
            return result;
        })
        .catch(function () {
            acks.stop();
            if (!settle('failed', false, { code: 'failed' }, null)) return;
            if (prksResearchNotesMayPaint(owner, id, saveGeneration)) {
                const liveStatus = owner.query ? owner.query('[data-prks-role="editor-status"]') : null;
                if (liveStatus) {
                    prksSetResearchNotesStatus(liveStatus, transient.state === 'drafting'
                        ? prksI18n.t('work.notes.drafting')
                        : prksI18n.t('work.notes.saveError'));
                }
            }
        });
    return savePromise;
}

function prksFlushPendingWorkResearchNotes(ctx) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!owner) return;
    const _hasSaveTimer = owner.timers && owner.timers.has('saveNotesTimeout');
    if (_hasSaveTimer && typeof owner.clearTimer === 'function') owner.clearTimer('saveNotesTimeout');
    const _cw = prksNoteOwner(owner);
    const id = _cw && _cw.id;
    if (!id) return;
    if (_hasSaveTimer) {
        prksEnqueueWorkResearchNotesSave(owner, id);
        return;
    }
    prksFlushTimerlessResearchNote(owner, id);
}

/**
 * A scope_busy settlement leaves the newest body unsaved with no debounce
 * timer (#465). Leaving still sends it, through the live editor only, and a
 * blocked body against the base it was refused on.
 */
function prksFlushTimerlessResearchNote(owner, id) {
    const entry = prksWorkResearchDrafts.get(prksResearchDraftKey(owner, id));
    if (!entry || entry.promise || (entry.state !== 'blocked' && entry.state !== 'drafting')) return;
    if (!prksResearchNotesBusyRetryTarget(owner, id)) return;
    prksStopResearchNotesBusyRetry(owner);
    if (entry.state === 'blocked') {
        prksSendBlockedResearchNote(owner, id, entry);
        return;
    }
    prksEnqueueWorkResearchNotesSave(owner, id);
}

window.prksEnqueueWorkResearchNotesSave = prksEnqueueWorkResearchNotesSave;
window.prksFlushPendingWorkResearchNotes = prksFlushPendingWorkResearchNotes;

function prksDestroyWorkNotesEditor(ctx) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!owner || typeof owner.clearResource !== 'function') return;
    owner.clearResource('workNotes');
    owner.clearResource('wikiWorkMap');
    owner.clearResource('wikiFolderNames');
    owner.clearResource('wikiWorkList');
    owner.clearResource('wikiPersonMap');
    owner.clearResource('wikiPersonList');
    owner.clearResource('wikiNoteNames');
    owner.clearResource('wikiNoteList');
    owner.clearResource('conceptHintList');
    owner.clearResource('argumentHintList');
    if (owner.ui) owner.ui.researchNotesHints = null;
    if (typeof window.prksVueDismissWorkResearchNotes === 'function') {
        window.prksVueDismissWorkResearchNotes(owner);
    }
}

window.prksDestroyWorkNotesEditor = prksDestroyWorkNotesEditor;

function prksWorkNotesMobileSideActive(ctx) {
    const ws =
        ctx && typeof ctx.query === 'function'
            ? ctx.query('.work-workspace[data-work-id]')
            : document.querySelector('.prks-tab-root .work-workspace[data-work-id], .work-workspace[data-work-id]');
    return !!(ws && ws.classList.contains('work-workspace--side'));
}

function prksWorkNotesEditor(ctx) {
    const notes = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('workNotes') : null;
    return notes ? notes.editor : null;
}

function prksSyncWorkNotesSplitAria(ws, handle, side) {
    if (!ws || !handle) return;
    const vertical = side != null ? side : ws.classList.contains('work-workspace--side');
    const min = vertical ? prksClampWorkNotesSideWidth(ws, handle, 0) : 160;
    const max = vertical
        ? prksClampWorkNotesSideWidth(ws, handle, Number.MAX_SAFE_INTEGER)
        : prksClampWorkNotesHeight(ws, handle, Number.MAX_SAFE_INTEGER);
    const raw = ws.style.getPropertyValue(vertical ? '--work-notes-width' : '--work-notes-height').trim();
    const now = parseInt(raw, 10) || min;
    handle.setAttribute('aria-valuemin', String(min));
    handle.setAttribute('aria-valuemax', String(max));
    handle.setAttribute('aria-valuenow', String(Math.max(min, Math.min(max, now))));
}

function prksReapplyWorkNotesSplitLayout(ctx) {
    if (!ctx || typeof ctx.query !== 'function') return;
    const ws = ctx.query('.work-workspace[data-work-id]');
    if (!ws) return;
    const workId = ws.getAttribute('data-work-id');
    if (!workId) return;
    const handle = ws.querySelector('.work-split-handle');
    if (!handle) return;
    // The panel first: it decides how wide this workspace is.
    if (typeof prksSyncDockedDetails === 'function') prksSyncDockedDetails();
    const width = ws.clientWidth || 0;
    const mobileForceSide = prksWorkNotesForcedBeside();
    const inTiled = !!(ws.closest && ws.closest('.prks-workspace-canvas--tiled'));
    const isNarrowWidth = prksWorkWorkspaceIsNarrow(width);
    /* Stacked wide → sidecar. Tiled expanded → always drawer (never a side strip against
     * the Main/Secondary separator — Settings cannot override that). Narrow stacked →
     * drawer unless Settings forces a sidecar and both parts keep their minimum. Narrow
     * matches CSS max-width:NARROW_PX (inclusive at the threshold). */
    const roomForSide = width >= PRKS_NOTES_SIDE_ROOM;
    const wantSide =
        !inTiled && width > 0 && (!isNarrowWidth || (mobileForceSide && roomForSide));
    const collapsed = ws.classList.contains('work-workspace--notes-collapsed');
    const wantDrawer = !wantSide && !collapsed && width > 0;
    ws.classList.toggle('work-workspace--side', wantSide);
    ws.classList.toggle('work-workspace--notes-drawer', wantDrawer);

    if (prksWorkNotesMobileSideActive(ctx)) {
        const storageKeyW = 'prks.workNotesSideWidth.' + workId;
        const initialW = prksWorkNotesPreferredWidth(ws, prksReadWorkLayoutPref(storageKeyW));
        const clampW = prksClampWorkNotesSideWidth(ws, handle, initialW);
        ws.style.setProperty('--work-notes-width', clampW + 'px');
    } else {
        const storageKeyH = 'prks.workNotesHeight.' + workId;
        const savedH = prksReadWorkLayoutPref(storageKeyH);
        let initialH = 320;
        if (savedH) {
            const n = parseInt(savedH, 10);
            if (!Number.isNaN(n) && n >= 160 && n <= 900) initialH = n;
        }
        const clampH = prksClampWorkNotesHeight(ws, handle, initialH);
        ws.style.setProperty('--work-notes-height', clampH + 'px');
    }

    handle.setAttribute('aria-orientation', prksWorkNotesMobileSideActive(ctx) ? 'vertical' : 'horizontal');
    handle.setAttribute(
        'aria-label',
        prksWorkNotesMobileSideActive(ctx)
            ? prksI18n.t('work.notes.resizeWidth')
            : prksI18n.t('work.notes.resizeHeight')
    );
    prksSyncWorkNotesSplitAria(ws, handle, prksWorkNotesMobileSideActive(ctx));

    requestAnimationFrame(() => {
        const _mde = prksWorkNotesEditor(ctx);
        if (_mde && _mde.codemirror) {
            _mde.codemirror.refresh();
        }
    });
}

function prksWorkNotesForcedBeside() {
    return typeof prksGetMobileWorkNotesRightEnabled === 'function' && prksGetMobileWorkNotesRightEnabled();
}

function prksWorkWorkspaceIsNarrow(width) {
    if (typeof window.prksWorkspaceWidthIsNarrow === 'function') return !!window.prksWorkspaceWidthIsNarrow(width);
    return width > 0 && width <= 720;
}

const PRKS_FILE_NOTES_PREF_KEY = 'prks.ui.fileNotes';
const PRKS_WORK_NOTES_COLLAPSED_PREFIX = 'prks.workNotesCollapsed.';

/** The choice for this file, else the layout of this device. In a small window open notes cover a PDF, but they stand under a video. */
function prksWorkNotesStartCollapsed(workId, kind) {
    const own = prksReadWorkLayoutPref(PRKS_WORK_NOTES_COLLAPSED_PREFIX + workId);
    if (own != null) return own === '1';
    return (prksIsSmallScreen() && kind !== 'video') || prksReadWorkLayoutPref(PRKS_FILE_NOTES_PREF_KEY) === 'closed';
}
window.prksWorkNotesStartCollapsed = prksWorkNotesStartCollapsed;

/** The file turned out to be a video after its page was built. */
window.prksWorkNotesStartAsVideo = function (el, workId) {
    const ctx = window.prksContextFromElement(el);
    const ws = el.querySelector('.work-workspace');
    if (!ctx || !ws) return;
    ws.classList.toggle('work-workspace--notes-collapsed', prksWorkNotesStartCollapsed(workId, 'video'));
    prksReapplyWorkNotesSplitLayout(ctx);
    ctx.getResource('workNotesCollapseSync')?.();
    prksSyncMobileToggleButtons();
};

function prksFocusedWorkWorkspace() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    return ctx && typeof ctx.query === 'function' ? ctx.query('.work-workspace[data-work-id]') : null;
}

/** Whether open Notes fit beside the file only without the docked Details panel. */
function prksWorkNotesNeedDetailsWidth() {
    const panel = document.getElementById('right-panel');
    if (!panel || !prksFileHasFocus()) return false;
    // The form for the bibliographic details takes this width itself, and it MUST stay open.
    if (panel.querySelector('.work-details-panel--metadata')) return false;
    const ws = prksFocusedWorkWorkspace();
    const route = prksGetFocusedTabContext().route;
    const collapsed = ws
        ? ws.classList.contains('work-workspace--notes-collapsed')
        : prksWorkNotesStartCollapsed(route.params && route.params.workId);
    // Before the file is there, the page gives its width.
    const width = (ws || prksTabContextHost())?.clientWidth || 0;
    if (collapsed || !width) return false;
    const full = width + panel.offsetWidth;
    const beside = full - (Number.parseFloat(getComputedStyle(panel).width) || 0);
    if (prksWorkNotesForcedBeside() && beside >= PRKS_NOTES_SIDE_ROOM) return false;
    return prksWorkWorkspaceIsNarrow(beside) && !prksWorkWorkspaceIsNarrow(full);
}

const PRKS_WORK_LAYOUTS = ['read', 'notes', 'all'];

/** The layout of the focused file: `read`, `notes` or `all`, `mixed` for Details without Notes, null on other pages. */
function prksWorkLayout() {
    const ws = prksFocusedWorkWorkspace();
    if (!ws) return null;
    const notes = !ws.classList.contains('work-workspace--notes-collapsed');
    if (prksDetailsPanelOpen()) return notes ? 'all' : 'mixed';
    return notes ? 'notes' : 'read';
}

/** Beside the page, the layout is for every file on this device. In split view and in a small window it is for the focused file. */
function prksSetWorkLayout(layout) {
    const ws = prksFocusedWorkWorkspace();
    if (!ws || PRKS_WORK_LAYOUTS.indexOf(layout) < 0) return;
    const notes = layout !== 'read';
    const details = layout === 'all';
    const pane = ws.querySelector('.work-notes-pane');
    const toggle = ws.querySelector('[data-prks-role="work-notes-collapse-btn"]');
    const hadFocus = !!(pane && pane.contains(document.activeElement));
    const everyFile = prksDetailsPanelDocked();
    if (everyFile) {
        prksWriteWorkLayoutPref(PRKS_FILE_DETAILS_PREF_KEY, details ? 'open' : 'closed');
        prksSyncDockedDetails();
    } else {
        prksToggleRightPanelOverlay(details);
    }
    prksShowWorkNotes(ws, notes);
    if (everyFile) {
        // A file in another tab keeps its page, so it does not read the choice again.
        window.prksForEachLiveTabContext?.((ctx) => prksShowWorkNotes(ctx.query('.work-workspace[data-work-id]'), notes));
        prksForgetWorkNotesChoices();
        prksWriteWorkLayoutPref(PRKS_FILE_NOTES_PREF_KEY, notes ? null : 'closed');
    }
    if (!notes && hadFocus) {
        ws.dataset.prksNotesHadFocus = '1';
        (ws.querySelector('.prks-pdf-viewport') || toggle)?.focus({ preventScroll: true });
    } else if (notes && ws.dataset.prksNotesHadFocus) {
        delete ws.dataset.prksNotesHadFocus;
        prksWorkNotesEditor(prksGetFocusedTabContext())?.codemirror?.focus();
    }
}
window.prksWorkLayout = prksWorkLayout;
window.prksSetWorkLayout = prksSetWorkLayout;

function prksShowWorkNotes(ws, notes) {
    if (ws && ws.classList.contains('work-workspace--notes-collapsed') === notes) {
        ws.querySelector('[data-prks-role="work-notes-collapse-btn"]')?.click();
    }
}

function prksForgetWorkNotesChoices() {
    for (const key of prksUnsavedLayoutPrefs.keys()) {
        if (key.startsWith(PRKS_WORK_NOTES_COLLAPSED_PREFIX)) prksUnsavedLayoutPrefs.delete(key);
    }
    try {
        Object.keys(localStorage)
            .filter((key) => key.startsWith(PRKS_WORK_NOTES_COLLAPSED_PREFIX))
            .forEach((key) => localStorage.removeItem(key));
    } catch (_e) {}
}

/** The next layout of the focused file, or the one before with `step` -1. */
function prksStepWorkLayout(step) {
    const layout = prksWorkLayout();
    if (!layout) return null;
    const count = PRKS_WORK_LAYOUTS.length;
    const at = layout === 'mixed' ? count - 1 : PRKS_WORK_LAYOUTS.indexOf(layout);
    const next = PRKS_WORK_LAYOUTS[(at + step + count) % count];
    prksSetWorkLayout(next);
    return next;
}
window.prksStepWorkLayout = prksStepWorkLayout;

window.prksReapplyWorkNotesSplitLayout = prksReapplyWorkNotesSplitLayout;

function prksClampWorkNotesHeight(ws, handle, px) {
    const rect = ws.getBoundingClientRect();
    const handleH = handle.offsetHeight || 11;
    const minPdf = 120;
    const minNotes = 160;
    const maxH = Math.max(minNotes, rect.height - minPdf - handleH);
    return Math.max(minNotes, Math.min(maxH, px));
}

/** The narrowest Notes pane beside a PDF whose header and tools fit one line each. */
const PRKS_NOTES_SIDE_MIN = 280;
const PRKS_NOTES_SIDE_MIN_PDF = 120;
/** Both parts and the handle between them. */
const PRKS_NOTES_SIDE_ROOM = PRKS_NOTES_SIDE_MIN + PRKS_NOTES_SIDE_MIN_PDF + 16;

// Use the workspace, not the browser width.
function prksWorkNotesPreferredWidth(ws, saved) {
    const width = Number.parseInt(saved, 10);
    if (Number.isFinite(width) && width >= PRKS_NOTES_SIDE_MIN && width <= 600) return width;
    if (Number.isFinite(width) && width > 0 && width < PRKS_NOTES_SIDE_MIN) return PRKS_NOTES_SIDE_MIN;
    // The size of a video follows the width of its column.
    const share = ws.querySelector('.work-video-pane') ? 0.3 : 0.38;
    return Math.max(PRKS_NOTES_SIDE_MIN, Math.min(420, Math.round(ws.clientWidth * share)));
}

function prksClampWorkNotesSideWidth(ws, handle, px) {
    const rect = ws.getBoundingClientRect();
    const handleW = handle.offsetWidth || 16;
    const maxW = Math.min(600, rect.width - PRKS_NOTES_SIDE_MIN_PDF - handleW);
    return Math.max(PRKS_NOTES_SIDE_MIN, Math.min(maxW, px));
}

function setupWorkNotesSplitResize(ctx, workId) {
    const ws = ctx && ctx.query ? ctx.query('.work-workspace[data-work-id="' + workId + '"]') : null;
    const handle = ws && ws.querySelector('.work-split-handle');
    if (!ws || !handle) return;

    const storageKeyH = 'prks.workNotesHeight.' + workId;
    const storageKeyW = 'prks.workNotesSideWidth.' + workId;

    const savedH = prksReadWorkLayoutPref(storageKeyH);
    let initialH = 320;
    if (savedH) {
        const n = parseInt(savedH, 10);
        if (!Number.isNaN(n) && n >= 160 && n <= 900) initialH = n;
    }
    const initialW = prksWorkNotesPreferredWidth(ws, prksReadWorkLayoutPref(storageKeyW));

    if (prksWorkNotesMobileSideActive(ctx)) {
        ws.style.setProperty('--work-notes-width', prksClampWorkNotesSideWidth(ws, handle, initialW) + 'px');
    } else {
        ws.style.setProperty('--work-notes-height', prksClampWorkNotesHeight(ws, handle, initialH) + 'px');
    }
    handle.setAttribute('aria-orientation', prksWorkNotesMobileSideActive(ctx) ? 'vertical' : 'horizontal');
    handle.setAttribute(
        'aria-label',
        prksWorkNotesMobileSideActive(ctx)
            ? prksI18n.t('work.notes.resizeWidth')
            : prksI18n.t('work.notes.resizeHeight')
    );
    prksSyncWorkNotesSplitAria(ws, handle, prksWorkNotesMobileSideActive(ctx));

    function refreshNotesEditor() {
        const _mde = prksWorkNotesEditor(ctx);
        if (_mde && _mde.codemirror) {
            _mde.codemirror.refresh();
        }
    }

    const collapsed = () => ws.classList.contains('work-workspace--notes-collapsed');
    handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || collapsed()) return;
        e.preventDefault();
        e.stopPropagation();
        const side = ws.classList.contains('work-workspace--side');
        let dragging = true;
        const pointerId = e.pointerId;
        const startX = e.clientX;
        const startY = e.clientY;
        // A failed editor start replaces the pane.
        const notesPane = ws.querySelector('.work-notes-pane');
        if (!notesPane) return;
        const startNw = notesPane.getBoundingClientRect().width;
        const startNh = notesPane.getBoundingClientRect().height;
        let unregisterCleanup = function () {};
        handle.classList.add('dragging');
        try {
            handle.setPointerCapture(pointerId);
        } catch (_err) {}

        function onMove(ev) {
            if (!dragging || collapsed()) return;
            ev.preventDefault();
            if (side) {
                const delta = ev.clientX - startX;
                const next = prksClampWorkNotesSideWidth(ws, handle, startNw - delta);
                ws.style.setProperty('--work-notes-width', next + 'px');
            } else {
                const delta = ev.clientY - startY;
                const next = prksClampWorkNotesHeight(ws, handle, startNh - delta);
                ws.style.setProperty('--work-notes-height', next + 'px');
            }
            prksSyncWorkNotesSplitAria(ws, handle, side);
            refreshNotesEditor();
        }

        function endDrag() {
            if (!dragging) return;
            dragging = false;
            unregisterCleanup();
            handle.classList.remove('dragging');
            document.removeEventListener('pointermove', onMove, true);
            document.removeEventListener('pointerup', endDrag, true);
            document.removeEventListener('pointercancel', endDrag, true);
            handle.removeEventListener('lostpointercapture', endDrag);
            try {
                if (handle.hasPointerCapture && handle.hasPointerCapture(pointerId)) {
                    handle.releasePointerCapture(pointerId);
                }
            } catch (_err2) {}
            if (collapsed()) return;
            if (side) {
                const raw = ws.style.getPropertyValue('--work-notes-width').trim();
                const w = parseInt(raw, 10);
                if (!Number.isNaN(w)) prksWriteWorkLayoutPref(storageKeyW, String(w));
            } else {
                const raw = ws.style.getPropertyValue('--work-notes-height').trim();
                const h = parseInt(raw, 10);
                if (!Number.isNaN(h)) prksWriteWorkLayoutPref(storageKeyH, String(h));
            }
            refreshNotesEditor();
        }

        if (ctx && typeof ctx.registerCleanup === 'function') unregisterCleanup = ctx.registerCleanup(endDrag);
        handle.addEventListener('lostpointercapture', endDrag);
        document.addEventListener('pointermove', onMove, true);
        document.addEventListener('pointerup', endDrag, true);
        document.addEventListener('pointercancel', endDrag, true);
    });

    handle.addEventListener('keydown', (e) => {
        if (collapsed()) return;
        const step = e.shiftKey ? 24 : 10;
        const side = ws.classList.contains('work-workspace--side');
        if (side) {
            const raw = ws.style.getPropertyValue('--work-notes-width').trim();
            const cur = parseInt(raw, 10) || initialW;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                const delta = e.key === 'ArrowLeft' ? step : -step;
                const next = prksClampWorkNotesSideWidth(ws, handle, cur + delta);
                ws.style.setProperty('--work-notes-width', next + 'px');
                prksWriteWorkLayoutPref(storageKeyW, String(next));
                prksSyncWorkNotesSplitAria(ws, handle, side);
                refreshNotesEditor();
            }
        } else {
            const raw = ws.style.getPropertyValue('--work-notes-height').trim();
            const cur = parseInt(raw, 10) || initialH;
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const delta = e.key === 'ArrowUp' ? step : -step;
                const next = prksClampWorkNotesHeight(ws, handle, cur + delta);
                ws.style.setProperty('--work-notes-height', next + 'px');
                prksWriteWorkLayoutPref(storageKeyH, String(next));
                prksSyncWorkNotesSplitAria(ws, handle, side);
                refreshNotesEditor();
            }
        }
    });

    /* The one split-view observer for this route. registerCleanup ties it to
     * the route: warm park keeps it on the parked pane; beginRoute, cold park,
     * and destroy disconnect it. */
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(function () {
            prksReapplyWorkNotesSplitLayout(ctx);
        });
        try {
            ro.observe(ws);
        } catch (_e) {}
        if (ctx && typeof ctx.registerCleanup === 'function') {
            ctx.registerCleanup(function () {
                try {
                    ro.disconnect();
                } catch (_e2) {}
            });
        }
    }

    if (!window.__prksWorkNotesViewportBound) {
        window.__prksWorkNotesViewportBound = true;
        window.addEventListener('resize', function () {
            if (typeof prksForEachMountedTabContext !== 'function') return;
            prksForEachMountedTabContext(function (c) {
                if (typeof prksReapplyWorkNotesSplitLayout === 'function') prksReapplyWorkNotesSplitLayout(c);
            });
        });
    }

    requestAnimationFrame(() => {
        refreshNotesEditor();
        const activeNotesPane = ws.querySelector('.work-notes-pane');
        if (!activeNotesPane) return;
        const nRect = activeNotesPane.getBoundingClientRect();
        const host = ws.closest('.prks-tile__body') || ws;
        const hostRect = host.getBoundingClientRect();
        const isOutOfViewport = nRect.bottom > hostRect.bottom + 1 || nRect.top < hostRect.top - 1;
        const collapsed = ws.classList.contains('work-workspace--notes-collapsed');
        const narrowPx =
            typeof window.PRKS_WORKSPACE_NARROW_PX === 'number' && window.PRKS_WORKSPACE_NARROW_PX > 0
                ? window.PRKS_WORKSPACE_NARROW_PX
                : 720;
        const isSmall =
            typeof window.prksWorkspaceWidthIsNarrow === 'function'
                ? !!window.prksWorkspaceWidthIsNarrow(ws.clientWidth)
                : ws.clientWidth > 0 && ws.clientWidth <= narrowPx;
        if (collapsed && isOutOfViewport && isSmall) {
            ws.classList.remove('work-workspace--notes-collapsed');
            try {
                localStorage.setItem(PRKS_WORK_NOTES_COLLAPSED_PREFIX + workId, '0');
            } catch (_e) {}
            requestAnimationFrame(() => refreshNotesEditor());
        }
    });
}

function setupWorkNotesCollapseToggle(ctx, workId) {
    const ws = ctx && ctx.query ? ctx.query('.work-workspace[data-work-id="' + workId + '"]') : null;
    const btn = ctx && ctx.query ? ctx.query('[data-prks-role="work-notes-collapse-btn"]') : null;
    if (!ws || !btn) return;

    const storageKey = PRKS_WORK_NOTES_COLLAPSED_PREFIX + workId;

    function syncToggleUi() {
        const collapsed = ws.classList.contains('work-workspace--notes-collapsed');
        btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        const side = typeof prksWorkNotesMobileSideActive === 'function' && prksWorkNotesMobileSideActive(ctx);
        if (side) {
            btn.setAttribute(
                'aria-label',
                prksI18n.t(collapsed ? 'work.notes.expandPanel' : 'work.notes.collapsePanel')
            );
            btn.title = prksI18n.t(collapsed ? 'work.notes.expand' : 'work.notes.collapse');
        } else {
            btn.setAttribute(
                'aria-label',
                prksI18n.t(collapsed ? 'work.notes.expandEditor' : 'work.notes.collapseEditor')
            );
            btn.title = prksI18n.t(collapsed ? 'work.notes.expand' : 'work.notes.collapse');
        }
    }

    function setCollapsed(collapsed) {
        ws.classList.toggle('work-workspace--notes-collapsed', collapsed);
        prksWriteWorkLayoutPref(storageKey, collapsed ? '1' : '0');
        if (typeof prksReapplyWorkNotesSplitLayout === 'function') {
            prksReapplyWorkNotesSplitLayout(ctx);
        }
        syncToggleUi();
        prksSyncMobileToggleButtons();
        requestAnimationFrame(() => {
            const _mdeC = prksWorkNotesEditor(ctx);
            if (_mdeC && _mdeC.codemirror) {
                _mdeC.codemirror.refresh();
            }
        });
    }

    syncToggleUi();
    if (ctx && typeof ctx.setResource === 'function') ctx.setResource('workNotesCollapseSync', syncToggleUi);
    ws.addEventListener('prks:work-notes-reveal', () => {
        if (ws.classList.contains('work-workspace--notes-collapsed')) setCollapsed(false);
    });
    btn.addEventListener('click', () => setCollapsed(!ws.classList.contains('work-workspace--notes-collapsed')));
}

/** Wire Merge into / Delete File in #panel-content (right column Details tab). */
function initWorkDetailRightPanelActions(work, ownerCtx) {
    const panel = document.getElementById('panel-content');
    if (ownerCtx && typeof prksRightPanelOwnedBy === 'function' && !prksRightPanelOwnedBy(ownerCtx, panel)) return;
    if (!panel || !work || !work.id) return;
    const downloadBtn = panel.querySelector('.download-pdf-btn');
    if (downloadBtn) {
        downloadBtn.addEventListener('click', () => window.prksOpenPdfDownload?.(String(work.id), { returnFocus: downloadBtn }));
    }
    const mergeBtn = panel.querySelector('.merge-work-btn');
    if (mergeBtn) {
        mergeBtn.addEventListener('click', () => {
            if (typeof window.prksOpenWorkMerge !== 'function') return;
            const ctx = ownerCtx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
            const generation = ctx && ctx.generation;
            window.prksOpenWorkMerge({ id: String(work.id), title: work.title || '' }, {
                returnFocus: mergeBtn,
                opener: {
                    tabId: ctx ? ctx.tabId : undefined,
                    /* As deleteWork: the merge acts for this tab while it still shows this Work. */
                    owns: () => typeof prksTabContextOwnsEntityRoute !== 'function' ||
                        prksTabContextOwnsEntityRoute(ctx, generation, 'work', work.id, 'work'),
                },
            });
        });
    }
    const delBtn = panel.querySelector('.delete-work-btn');
    if (delBtn) {
        delBtn.addEventListener('click', () => void deleteWork(work.id, ownerCtx));
    }
}

/* Node selftests import the pure note-editor helpers directly (see
 * tests/browser/run_wiki_link_autocomplete_selftest.js). Inert in the browser,
 * where `module` is undefined and these stay ordinary file-scope functions. */
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        prksGetWikiLinkAutocompleteContext,
        prksFilterWorksForWikiHint,
        prksFormatConceptMarkup,
        prksRenderResearchNotesLinks,
        prksResearchNotesHtml,
        prksGetConceptLinkAutocompleteContext,
        prksConceptLinkCompletionPick,
        prksConceptPickerOptions,
        deleteWork,
    };
}
