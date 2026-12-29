/**
 * The Tag VOCABULARY: pending creations, field edits, deletions, merges, and
 * what they mean.
 *
 * The Work-Tag *relationship* lives in `work-tag-state.js`. This is the other
 * half -- the Tags themselves: create one, change its name or its colour,
 * delete one, and merge one into another.
 *
 * Everything here is a projection over the durable operation list. Nothing
 * writes a pending Tag into the disposable cache.
 */
(function (root) {
    'use strict';
    const compareNames = root.prksCompareNames ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./name-order.js').compareNames : null);

    function unsettled(operations, operation) {
        return (operations || []).filter(op => op && op.entity_type === 'tag' &&
            op.operation === operation && op.status !== 'acknowledged');
    }

    function pendingCreates(operations) {
        return unsettled(operations, 'CREATE_TAG');
    }

    /** Every Tag id this device is waiting to have deleted. */
    /* A refused deletion stops hiding its entity: see
     * `prksDurableDeletionAwaitsServer` in local-store.js for why. */
    const deletionAwaitsServer = root.prksDurableDeletionAwaitsServer ||
        function (op) {
            return !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
        };
    const creationAwaitsServer = root.prksDurableCreationAwaitsServer || deletionAwaitsServer;

    function pendingDeletions(operations) {
        return new Set(unsettled(operations, 'DELETE_TAG')
            .filter(deletionAwaitsServer).map(op => op.entity_id));
    }

    /** Source Tag ids this device is waiting to merge away. */
    function pendingMerges(operations) {
        return unsettled(operations, 'MERGE_TAG').filter(deletionAwaitsServer);
    }

    function pendingMergedSources(operations) {
        return new Set(pendingMerges(operations).map(op => op.entity_id));
    }

    const refusedEdit = root.prksRefusedEdit ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./local-store.js').prksRefusedEdit : null) || (() => false);

    /** The names and colours this device still has to send, by Tag id. */
    function pendingFields(operations) {
        const fields = new Map();
        unsettled(operations, 'SET_TAG_FIELD').filter(op => !refusedEdit(op)).forEach(function (op) {
            const { field, value } = op.payload || {};
            if (field === 'name' || field === 'color') {
                fields.set(op.entity_id, { ...fields.get(op.entity_id), [field]: value });
            }
        });
        return fields;
    }

    /** `tag` as the user last left it; the same object when nothing is pending. */
    function withPendingFields(tag, fields) {
        const pending = tag && fields.get(tag.id);
        if (!pending) return tag;
        const next = { ...tag, ...pending };
        if (pending.name && Array.isArray(tag.aliases)) {
            const lower = pending.name.toLowerCase();
            next.aliases = tag.aliases.filter(alias => String(alias).toLowerCase() !== lower);
        }
        return next;
    }

    function catalogRowFromOp(op) {
        if (!op || op.entity_type !== 'tag' || typeof op.entity_id !== 'string') return null;
        const payload = op.payload && typeof op.payload === 'object' ? op.payload : {};
        return {
            id: op.entity_id,
            name: String(payload.name == null ? '' : payload.name),
            color: String(payload.color || '#6d6cf7'),
            aliases: [],
        };
    }

    /**
     * The Tag catalogue a user should see.
     *
     * A deletion is a TOMBSTONE: the Tag is hidden, and nothing acknowledged is
     * destroyed, so a server that refuses the deletion restores it by doing
     * nothing at all. A pending merge hides the SOURCE the same way -- it is a
     * doomed identity. A creation is a real Tag straight away -- its id was
     * minted here, so the picker can attach it before the server has heard.
     */
    function effectiveTagCatalogue(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const byId = new Map(rows.map(row => [row && row.id, row]));
        pendingCreates(operations).filter(creationAwaitsServer).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (row) byId.set(row.id, row);
        });
        pendingDeletions(operations).forEach(function (tagId) { byId.delete(tagId); });
        pendingMergedSources(operations).forEach(function (tagId) { byId.delete(tagId); });
        const fields = pendingFields(operations);
        return Array.from(byId.values()).filter(Boolean).map(row => withPendingFields(row, fields)).sort(function (a, b) {
            const name = compareNames(a.name, b.name);
            return name || String(a.id).localeCompare(String(b.id));
        });
    }

    /**
     * The chips on one entity, with this device's vocabulary intent applied.
     *
     * A Tag deleted or merged away here is gone from everything that displayed
     * it -- the relationship rows still exist in the cache, and leaving the
     * chip would show the user a Tag they have already removed from the
     * vocabulary.
     */
    function effectiveTagChips(tags, operations) {
        const gone = new Set([
            ...pendingDeletions(operations),
            ...pendingMergedSources(operations),
        ]);
        const fields = pendingFields(operations);
        if (!Array.isArray(tags) || !(gone.size || fields.size)) return tags;
        return tags.filter(tag => !tag || !gone.has(tag.id)).map(tag => withPendingFields(tag, fields));
    }

    /**
     * The acknowledged name or colour in `event`, also when another tab sent
     * it, as a change of the chips of one Work or Folder. Null for any other
     * event.
     */
    function fieldAcknowledgement(event) {
        const heard = event && (event.relayed || event);
        const data = heard && heard.operation === 'SET_TAG_FIELD' ? heard.acknowledged : null;
        if (!data) return null;
        const value = data.tag[data.field];
        return {
            op: heard.op,
            revision: data.server_revision,
            agrees: entity => !entity.tags.some(tag => tag && tag.id === data.tag_id && tag[data.field] !== value),
            patch: entity => ({ ...entity, tags: entity.tags.map(tag => tag && tag.id === data.tag_id
                ? { ...tag, [data.field]: value } : tag) }),
        };
    }

    /**
     * The Tags page's rows, which count files and Folders, with this device's
     * vocabulary intent. Nothing counts a Tag that is still to be created, so
     * its row counts the files and Folders that are to get it. `name_taken`
     * is a rename the server refused, with the Tag that has the name. `base`
     * is each field as the server last gave it, which an edit is measured
     * against, with the edit of this device that the row shows in its place.
     */
    function effectiveTagUsage(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const waiting = (operation, tagId) => (operations || []).filter(op => op && op.operation === operation &&
            op.status !== 'acknowledged' && op.payload && op.payload.tag_id === tagId).length;
        const known = new Map(rows.map(row => [row && row.id, row]));
        const refused = new Map(unsettled(operations, 'SET_TAG_FIELD').filter(op => refusedEdit(op) &&
            op.server_result && op.server_result.code === 'NAME_TAKEN')
            .map(op => [op.entity_id, { name: op.payload.value, tag_id: op.server_result.target_tag_id }]));
        const created = new Map(unsettled(operations, 'CREATE_TAG').map(op => [op.entity_id, catalogRowFromOp(op)]));
        const shown = new Map(unsettled(operations, 'SET_TAG_FIELD').filter(op => !refusedEdit(op))
            .map(op => [op.entity_id + '\u0000' + op.payload.field, op.op_id]));
        const base = (id, field) => {
            const tag = known.get(id) || created.get(id);
            const pendingOp = shown.get(id + '\u0000' + field);
            return { value: String((tag && tag[field]) || ''),
                revision: (tag && tag.field_revisions && tag.field_revisions[field]) || 0,
                ...(pendingOp ? { pendingOp } : {}) };
        };
        return effectiveTagCatalogue(rows, operations).map(row => ({
            ...row,
            base: { name: base(row.id, 'name'), color: base(row.id, 'color') },
            ...(known.has(row.id) ? {} : {
                work_count: waiting('ADD_WORK_TAG', row.id),
                folder_count: waiting('ADD_FOLDER_TAG', row.id),
            }),
            ...(refused.has(row.id) ? { name_taken: refused.get(row.id) } : {}),
        }));
    }

    async function createTagDurably(fields, known) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.createTag !== 'function') {
            throw new Error('Tag creation is not available.');
        }
        const op = await sync.store.createTag(fields, known);
        if (typeof sync.changed === 'function') sync.changed();
        return op;
    }

    const SETTLE_MS = 10000;

    /** Resolves when the sync runtime reports something, or after a quarter of a second. */
    function nextSyncEvent(sync) {
        return new Promise(resolve => {
            const stop = sync.subscribe(done);
            const timer = setTimeout(done, 250);
            function done() {
                clearTimeout(timer);
                stop();
                resolve();
            }
        });
    }

    /**
     * Queue the Tag's new name or colour. A second choice made while the first
     * is on the wire waits for its answer, so that quick clicks through the
     * colours end at the last one. `base` is the acknowledged value and
     * revision that the user saw, so a newer change from elsewhere is refused.
     * `ownEdits` keeps the last edit of the caller's pane, by Tag and field:
     * its user saw it. Another pane has its own.
     */
    async function setTagFieldDurably(tagId, field, value, base, ownEdits = new Map()) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.setTagField !== 'function') {
            throw new Error('Changing a tag is not available.');
        }
        const until = Date.now() + SETTLE_MS;
        const key = tagId + '\u0000' + field;
        for (;;) {
            try {
                const op = await sync.store.setTagField(tagId, field, value, { ...base, ownOp: ownEdits.get(key) });
                if (op) ownEdits.set(key, op.op_id);
                if (typeof sync.changed === 'function') sync.changed();
                return op;
            } catch (error) {
                if (!error || error.prksLocalStoreCode !== 'scope_busy' || Date.now() > until) throw error;
                await nextSyncEvent(sync);
            }
        }
    }

    async function deleteTagDurably(tagId, label) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.deleteTag !== 'function') {
            throw new Error('Tag deletion is not available.');
        }
        const op = await sync.store.deleteTag(tagId, label);
        if (typeof sync.changed === 'function') sync.changed();
        return op;
    }

    async function mergeTagDurably(sourceTagId, targetTagId) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.mergeTag !== 'function') {
            throw new Error('Tag merge is not available.');
        }
        const op = await sync.store.mergeTag(sourceTagId, targetTagId);
        if (typeof sync.changed === 'function') sync.changed();
        return op;
    }

    const createHandler = {
        isResult: function (data, op) {
            if (!data || data.tag_id !== op.entity_id) return false;
            /* Terminal, and named: only the server sees every Tag name and
             * every id that was deleted or merged, and the answer will be the
             * same forever. */
            if (data.code === 'NAME_TAKEN' || data.code === 'TAG_DELETED' || data.code === 'TAG_MERGED') return true;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean' &&
                !!data.tag && data.tag.id === data.tag_id;
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileCreatedTag(data, op),
    };

    const revision = value => Number.isSafeInteger(value) && value >= 0;
    const fieldHandler = {
        isResult: function (data, op) {
            if (!data || data.tag_id !== op.entity_id) return false;
            if (data.code === 'TAG_DELETED' || data.code === 'ENTITY_NOT_FOUND') return true;
            if (data.code === 'TAG_MERGED') return typeof data.target_tag_id === 'string';
            if (data.field !== op.payload.field) return false;
            if (data.code === 'NAME_TAKEN') return typeof data.target_tag_id === 'string';
            if (data.code === 'REVISION_CONFLICT' || data.code === 'FUTURE_REVISION') {
                return revision(data.current_revision);
            }
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean' &&
                revision(data.server_revision) && !!data.tag && data.tag.id === data.tag_id &&
                typeof data.tag[data.field] === 'string' && Array.isArray(data.tag.aliases) &&
                Array.isArray(data.affected_work_ids) && Array.isArray(data.affected_folder_ids);
        },
        terminal: function (data) {
            const out = { code: data.code };
            for (const key of ['target_tag_id', 'current_revision', 'current_value']) {
                if (Object.prototype.hasOwnProperty.call(data, key)) out[key] = data[key];
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileTagField(data, op),
    };

    const deleteHandler = {
        isResult: function (data, op) {
            if (!data || data.tag_id !== op.entity_id) return false;
            if (data.code === 'TAG_MERGED') return typeof data.target_tag_id === 'string';
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean' &&
                Array.isArray(data.affected_work_ids) &&
                Array.isArray(data.affected_folder_ids);
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (typeof data.target_tag_id === 'string') out.target_tag_id = data.target_tag_id;
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileDeletedTag(data, op),
    };

    const mergeHandler = {
        isResult: function (data, op) {
            if (!data || data.tag_id !== op.entity_id) return false;
            if (data.code === 'TAG_MERGED') return typeof data.target_tag_id === 'string';
            if (data.code === 'TAG_DELETED') return true;
            if (data.code === 'ENTITY_NOT_FOUND') return true;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean' &&
                typeof data.canonical_tag_id === 'string' &&
                Array.isArray(data.affected_work_ids) &&
                Array.isArray(data.affected_folder_ids);
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (typeof data.target_tag_id === 'string') out.target_tag_id = data.target_tag_id;
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileMergedTag(data, op),
    };

    Object.assign(root, {
        prksPendingTagCreates: pendingCreates,
        prksPendingTagDeletions: pendingDeletions,
        prksPendingTagMerges: pendingMerges,
        prksPendingMergedTagSources: pendingMergedSources,
        prksTagRowFromOp: catalogRowFromOp,
        prksEffectiveTagCatalogue: effectiveTagCatalogue,
        prksEffectiveTagChips: effectiveTagChips,
        prksEffectiveTagUsage: effectiveTagUsage,
        prksTagFieldAcknowledgement: fieldAcknowledgement,
        prksCreateTagDurably: createTagDurably,
        prksSetTagFieldDurably: setTagFieldDurably,
        prksDeleteTagDurably: deleteTagDurably,
        prksMergeTagDurably: mergeTagDurably,
        prksTagCreateSyncHandler: createHandler,
        prksTagFieldSyncHandler: fieldHandler,
        prksTagDeleteSyncHandler: deleteHandler,
        prksTagMergeSyncHandler: mergeHandler,
    });
})(typeof window === 'undefined' ? globalThis : window);
