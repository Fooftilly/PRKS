/* Folder Tags UI. The TabContext owns the observed base and editor lifetime. */
(function (root) {
    'use strict';
    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./sync-reconcile.js') : null);
    const operationOrder = op => typeof root.prksOfflineOperationOrder === 'function'
        ? root.prksOfflineOperationOrder(op) : null;
    const unavailableKey = 'sync.tagEditor.unavailableFolder';
    function live(ctx, state) {
        return ctx && !ctx.destroyed && ctx.generation === state.generation &&
            ctx.getEntity('folder') && ctx.getEntity('folder').id === state.folderId &&
            ctx.getResource('folderTagEditor') === state;
    }
    function owns(ctx, state) { return live(ctx, state) && root.prksRightPanelOwnedBy(ctx) && root.prksOwnerTabIsFocused(ctx); }
    function statusText(ops) {
        const t = root.prksI18n.t;
        if (ops.some(o => o.status === 'conflict')) return t('sync.editor.conflict');
        if (ops.some(o => o.status === 'syncing')) return t('sync.editor.syncing');
        if (ops.some(o => o.last_error)) return t('sync.editor.failed');
        if (ops.length) return t(root.prksOfflineRuntimeState() === 'online' ? 'sync.status.waiting' : 'sync.status.offline');
        return t('sync.editor.allSynced');
    }
    function blocked(state, tagId) {
        return state.operations.some(o => o.payload.tag_id === tagId && (o.status !== 'pending' || o.attempt_count > 0));
    }
    async function paint(ctx, state) {
        if (!live(ctx, state)) return;
        const paintVersion = state.paintVersion = (state.paintVersion || 0) + 1;
        const rows = await root.prksSync.store.listOperations();
        if (!live(ctx, state) || paintVersion !== state.paintVersion) return;
        state.operations = rows.filter(o => o.entity_type === 'folder' && o.entity_id === state.folderId &&
            ['ADD_FOLDER_TAG', 'REMOVE_FOLDER_TAG'].includes(o.operation) && o.status !== 'acknowledged');
        if (!owns(ctx, state)) return;
        const panel = document.getElementById('panel-content');
        const list = panel.querySelector('#folder-panel-tags-list');
        if (!list) return;
        const work = ctx.getEntity('folder');
        const effective = { ...work, tags: root.prksEffectiveFolderTags(work, state.operations) };
        const editable = true;
        // Identical markup is not a repaint. Rewriting innerHTML needlessly
        // churns the DOM other tiles may be reading, and the first paint now
        // produces exactly what the panel was rendered with.
        const chips = root.renderFolderTagsChipsHtml(effective, { editable });
        if (list.innerHTML !== chips) list.innerHTML = chips;
        list.querySelectorAll('[data-tag-id]').forEach(button => {
            button.disabled = !state.options || blocked(state, button.dataset.tagId);
            if (button.disabled) button.title = root.prksI18n.t(state.options ? 'sync.tagEditor.busy' : unavailableKey);
        });
        let status = panel.querySelector('[data-folder-tag-sync]');
        if (!status) {
            status = document.createElement('div'); status.dataset.folderTagSync = '';
            status.className = 'meta-row'; status.setAttribute('aria-live', 'polite');
            list.after(status);
        }
        status.textContent = state.error || (editable && !state.options ? root.prksI18n.t(unavailableKey) : statusText(state.operations));
        for (const op of state.operations.filter(o => o.status === 'conflict')) {
            const result = op.server_result || {};
            const name = op.local_context && op.local_context.tag ? op.local_context.tag.name : root.prksI18n.t('bulk.tag');
            const item = document.createElement('div');
            const t = root.prksI18n.t;
            let message;
            if (result.code === 'REVISION_CONFLICT') {
                const adding = op.operation === 'ADD_FOLDER_TAG';
                const key = result.current_state
                    ? (adding ? 'sync.tagEditor.addPresent' : 'sync.tagEditor.removePresent')
                    : (adding ? 'sync.tagEditor.addAbsent' : 'sync.tagEditor.removeAbsent');
                message = t(key, { name: name });
            } else if (result.code === 'TAG_MERGED') {
                const target = (state.catalog || []).find(t => t.id === result.target_tag_id);
                message = t('sync.tagEditor.merged', { name: name, target: target ? target.name : result.target_tag_id });
            } else if (result.code === 'TAG_DELETED') message = t('sync.tagEditor.deleted', { name: name });
            else if (result.code === 'ENTITY_NOT_FOUND') message = t('sync.tagEditor.notFoundFolder');
            else message = t('sync.editor.protocol', { code: result.code || t('sync.editor.protocolError') });
            item.textContent = message + ' ';
            function action(label, apply) {
                const button = document.createElement('button'); button.type = 'button';
                button.className = 'prks-btn prks-btn--secondary prks-btn--sm'; button.textContent = label;
                button.onclick = async () => {
                    if (!live(ctx, state)) return;
                    button.disabled = true;
                    try {
                        if (!apply && result.code === 'REVISION_CONFLICT') {
                            const ack = { folder_id: state.folderId, tag_id: op.payload.tag_id,
                                present: result.current_state, server_revision: result.current_revision,
                                tag: op.local_context.tag };
                            if (!await root.prksOfflineReconcileFolderTag(ack)) throw new Error();
                            if (!live(ctx, state)) return;
                            acceptAck(ctx, state, ack);
                        } else if (!apply) {
                            if (!live(ctx, state)) return;
                            // Explicitly discard the intent and stale relationship.
                            // Catalog/lifecycle conflicts do not fabricate a target.
                            const work = ctx.getEntity('folder');
                            root.prksOfflineMarkEntityChanged('folder', state.folderId);
                            root.prksOfflineMarkEntityChanged('folder-tag-options', state.folderId);
                            ctx.setEntity('folder', { ...work, tags: work.tags.filter(t => t.id !== op.payload.tag_id) });
                            state.options = null;
                        }
                        if (!live(ctx, state)) return;
                        await root.prksSync.store.resolveConflict(op.op_id, apply);
                        if (!live(ctx, state)) return;
                        state.error = null; root.prksSync.changed();
                    } catch (_) {
                        if (!live(ctx, state)) return;
                        state.error = root.prksI18n.t('sync.editor.resolutionFailed');
                    }
                    await paint(ctx, state);
                };
                item.appendChild(button);
            }
            action(root.prksI18n.t(result.code === 'REVISION_CONFLICT' ? 'sync.tagEditor.useServer' : 'sync.discardLocal'), false);
            if (result.code === 'REVISION_CONFLICT') action(root.prksI18n.t('sync.tagEditor.applyMine'), true);
            status.appendChild(item);
        }
        const input = panel.querySelector('#folder-tag-search');
        if (input) {
            input.disabled = !state.options || !state.catalog;
            input.placeholder = root.prksI18n.t(input.disabled ? 'sync.tagEditor.tagsUnavailable' : 'sync.tagEditor.search');
        }
    }
    /* One Tag-link ACK into this owner's Folder, under the shared ordering
     * rule (`prksSyncReconcile.applyOwnerAck`, #1088): an older ACK never
     * replaces a newer link, and a Folder this tab cannot prove older than the
     * ACK (by `op`'s creation time) is patched, then re-read from the server. */
    function acceptAck(ctx, state, ack, op) {
        if (!live(ctx, state) || ack.folder_id !== state.folderId) return;
        state.readVersion = (state.readVersion || 0) + 1;
        const plan = reconcileCore.applyOwnerAck({
            ackRevision: ack.server_revision,
            heldRevision: state.options ? root.prksFolderTagBase(state.options, ack.tag_id).revision : null,
            operationOrder: operationOrder(op),
        }, {
            get: () => {
                const folder = ctx.getEntity('folder');
                return folder && folder.id === ack.folder_id && Array.isArray(folder.tags) ? folder : null;
            },
            set: value => ctx.setEntity('folder', value),
            agrees: folder => folder.tags.some(t => t.id === ack.tag_id) === !!ack.present,
            patch: folder => {
                const tags = folder.tags.filter(t => t.id !== ack.tag_id);
                if (ack.present) tags.push(ack.tag);
                return { ...folder, tags };
            },
            // A corrective read must start after the ACK, never join an older flight.
            read: () => root.prksOfflineReadEntity('folder', ack.folder_id,
                '/api/folders/' + encodeURIComponent(ack.folder_id), {
                    validate: v => !!(v && typeof v === 'object' && v.id === ack.folder_id),
                    domain: 'folders',
                    requestPolicy: { dedupe: false },
                }),
            // Only the links come from the re-read: the held Folder also
            // carries pending edits and ACKs of other families.
            merge: (held, fresh) => ({ ...held, tags: Array.isArray(fresh.tags) ? fresh.tags : held.tags }),
            // The editor mounted when the re-read lands, not the one that started it.
            adopted: () => {
                const current = ctx.getResource('folderTagEditor');
                if (current && current.folderId === ack.folder_id) refreshOptions(ctx, current);
            },
        });
        if (plan === 'superseded') return;
        if (state.options) {
            state.options.assigned = state.options.assigned.filter(t => t.tag_id !== ack.tag_id);
            delete state.options.known_absent[ack.tag_id];
            if (ack.present) state.options.assigned.push({ tag_id: ack.tag_id, relation_revision: ack.server_revision });
            else if (ack.server_revision) state.options.known_absent[ack.tag_id] = ack.server_revision;
        }
        // An ACK during a refresh cancelled its read (readVersion): read again.
        if (state.refreshing) refreshOptions(ctx, state);
    }
    /* A re-read moved the Folder past the options base (another device's link
     * change), so an edit made against the old base could be a no-op or the
     * wrong direction. Editing waits for options read after it. */
    function refreshOptions(ctx, state) {
        if (!live(ctx, state)) return;
        state.options = null;
        state.refreshing = true;
        state.refreshTries = 0;
        state.preparing = prepare(ctx, state, { dedupe: false });
    }
    /* The links of the held Folder, read again from the server. Only the links
     * are taken, and only while this tab still holds the value it read past. */
    async function rereadLinks(ctx, state, readVersion) {
        const id = state.folderId;
        const held = ctx.getEntity('folder');
        if (!held || held.id !== id) return;
        await reconcileCore.adoptFresh(
            () => root.prksOfflineReadEntity('folder', id, '/api/folders/' + encodeURIComponent(id), { validate: v => !!(v && typeof v === 'object' && v.id === id), domain: 'folders', requestPolicy: { dedupe: false } }),
            // A parked or superseded editor no longer owns the held links.
            () => (live(ctx, state) && readVersion === state.readVersion ? ctx.getEntity('folder') : null), held,
            fresh => ctx.setEntity('folder', reconcileCore.carryObservation(fresh,
                { ...held, tags: Array.isArray(fresh.tags) ? fresh.tags : held.tags })));
    }
    /* A corrective refresh takes only a server answer that agrees with the
     * adopted links. A cached fallback still holds the delayed ACK's base, and
     * two server reads can straddle another device's change: either would let
     * an edit coalesce against the wrong base, so editing stays off. */
    function consistentOptions(ctx, state, read) {
        if (!read || read.source !== 'server' || !read.value) return false;
        const owner = ctx.getEntity('folder');
        if (!owner || owner.id !== state.folderId || !Array.isArray(owner.tags)) return false;
        const shown = new Set(owner.tags.map(t => t.id));
        const based = new Set(read.value.assigned.map(t => t.tag_id));
        return shown.size === based.size && [...shown].every(id => based.has(id));
    }
    async function prepare(ctx, state, requestPolicy) {
        const readVersion = state.readVersion = (state.readVersion || 0) + 1;
        try {
            const [options, catalog] = await Promise.allSettled([
                root.prksReadFolderTagOptions(state.folderId, requestPolicy ? { requestPolicy } : undefined),
                root.prksReadTagsIndex(),
            ]);
            if (!live(ctx, state) || readVersion !== state.readVersion) return;
            if (state.refreshing) {
                const read = options.status === 'fulfilled' ? options.value : null;
                if (!consistentOptions(ctx, state, read)) {
                    state.options = null;
                    // Another device may have moved a link between the reads: read again, a bounded number of times.
                    if (read && read.source === 'server' && (state.refreshTries = (state.refreshTries || 0) + 1) < 3) {
                        // Either read may be the older one, so both are read again.
                        await rereadLinks(ctx, state, readVersion);
                        if (!live(ctx, state) || readVersion !== state.readVersion) return;
                        await (state.preparing = prepare(ctx, state, { dedupe: false }));
                        return;
                    }
                    state.catalog = catalog.status === 'fulfilled' ? catalog.value.value : null;
                    state.catalogGeneration = root.prksOfflineDomainGeneration('tags');
                    await paint(ctx, state);
                    return;
                }
            }
            state.refreshing = false;
            state.options = options.status === 'fulfilled' ? options.value.value : null;
            state.catalog = catalog.status === 'fulfilled' ? catalog.value.value : null;
            state.catalogGeneration = root.prksOfflineDomainGeneration('tags');
        } catch (_) {
            if (!live(ctx, state)) return;
            state.error = root.prksI18n.t(unavailableKey);
        }
        await paint(ctx, state);
    }
    /** Every unsynchronized operation, or an empty list. */
    async function vocabularyOperations() {
        try {
            if (root.prksSync && root.prksSync.store) {
                return await root.prksSync.store.listOperations();
            }
        } catch (_e) { /* an unreadable store overlays nothing */ }
        return [];
    }

    /* The picker lives in the shared right panel, so its key binding follows
     * the panel, not the owner's durable tag resource. */
    let panelBinding = null;
    function releasePicker(owner) {
        if (!panelBinding || (owner && panelBinding.state !== owner)) return;
        const unbind = panelBinding.unbind;
        panelBinding = null;
        unbind();
    }
    function bindPicker(ctx, state) {
        releasePicker();
        const input = document.getElementById('folder-tag-search');
        const results = document.getElementById('folder-tag-search-results');
        if (!input || !results) return;
        async function dropdown() {
            if (!owns(ctx, state) || input.disabled) return;
            if (state.catalogGeneration !== root.prksOfflineDomainGeneration('tags')) await prepare(ctx, state);
            if (!owns(ctx, state) || !state.catalog) return;
            /* The vocabulary overlay is applied HERE rather than trusted from
             * the last prepare. A Tag created or deleted on this device changes
             * nothing canonical, so the tags domain generation does not move --
             * and a picker that still offered a Tag with a pending deletion
             * would only produce an operation the server refuses. */
            const catalog = typeof root.prksEffectiveTagCatalogue === 'function'
                ? root.prksEffectiveTagCatalogue(state.catalog, await vocabularyOperations())
                : state.catalog;
            if (!owns(ctx, state)) return;
            const value = input.value.trim(); const query = value.toLowerCase();
            const tags = root.prksEffectiveTagChips
                ? root.prksEffectiveTagChips(
                    root.prksEffectiveFolderTags(ctx.getEntity('folder'), state.operations),
                    await vocabularyOperations())
                : root.prksEffectiveFolderTags(ctx.getEntity('folder'), state.operations);
            const assigned = new Set(tags.map(t => t.id));
            results.innerHTML = '';
            const available = catalog.filter(t => !assigned.has(t.id));
            function item(text, action, disabled, modifier) {
                const div = document.createElement('div');
                div.className = 'result-item' + (modifier ? ' ' + modifier : ''); div.textContent = text;
                if (disabled) div.setAttribute('aria-disabled', 'true');
                else div.onmousedown = ev => { ev.preventDefault(); void action(); };
                results.appendChild(div);
            }
            if (value && !catalog.some(t => root.prksTagExactMatch(t, query))) {
                /* The shared create affordance every other PRKS combobox uses,
                 * with or without a server: the Tag's id is minted on this
                 * device, so it is a real Tag the moment it is written, and the
                 * attachment that follows is ordered behind its creation. */
                item(root.prksI18n.t('sync.tagEditor.create', { name: value }),
                    () => root.prksSubmitNewTag('folder', state.folderId, value, ctx, input),
                    false, 'result-item--create');
            }
            available.filter(t => root.prksTagMatchesQuery(t, query)).slice(0, 40).forEach(tag => {
                item(root.prksTagComboboxLabel(tag, query), () => edit(ctx, tag.id, true), blocked(state, tag.id));
            });
            if (results.childElementCount) root.prksShowInlineComboboxResults(input, results);
            else root.prksHideInlineComboboxResults(results);
        }
        input.onfocus = () => void dropdown(); input.oninput = () => void dropdown();
        input.onblur = () => setTimeout(() => root.prksHideInlineComboboxResults(results), 200);
        if (typeof root.prksBindComboboxKeys === 'function') {
            panelBinding = {
                state,
                unbind: root.prksBindComboboxKeys(input, results, {
                    enterCreates: true,
                    onEscape: function () { root.prksHideInlineComboboxResults(results); },
                }),
            };
        }
    }
    function mount(ctx, folderId) {
        if (!ctx || !root.prksSync) return;
        let state = ctx.getResource('folderTagEditor');
        if (!state || state.folderId !== folderId || state.generation !== ctx.generation) {
            /* Capture the ticket before subscriptions or async prepare.
             * setResource would mint a later ticket. A rejected registration
             * does not subscribe, paint, prepare, or mutate this owner. */
            const ticket = typeof ctx.resourceTicket === 'function' ? ctx.resourceTicket() : null;
            const next = { folderId, generation: ctx.generation, operations: [], options: null, catalog: null, error: null };
            const stops = { sync: null };
            const attached = typeof ctx.registerResource === 'function'
                ? ctx.registerResource(ticket, {
                    kind: 'folderTagEditor',
                    value: next,
                    suspendable: false,
                    dispose: function () {
                        if (stops.sync) stops.sync();
                        releasePicker(next);
                    },
                })
                : 'rejected';
            if (attached === 'rejected') return;
            stops.sync = root.prksSync.subscribe(event => {
                /* Only THIS family's acknowledgements. The durable queue is
                 * shared, and another family's ACK carries no tag_id -- feeding
                 * it to acceptAck() bumps readVersion, which silently cancels
                 * an in-flight prepare() and leaves the picker disabled with no
                 * catalog and nothing to retry it. */
                if (event.acknowledged && ['ADD_FOLDER_TAG', 'REMOVE_FOLDER_TAG'].includes(event.operation)) {
                    acceptAck(ctx, next, event.acknowledged, event.op);
                }
                void paint(ctx, next).catch(() => {});
            });
            state = next;
        }
        void paint(ctx, state).catch(() => {});
        bindPicker(ctx, state);
        state.preparing = prepare(ctx, state);
    }
    /**
     * `knownTag` is a Tag this device has just CREATED and not yet sent.
     *
     * It is in no catalogue the server could have answered with -- its id was
     * minted here a moment ago -- so the caller hands the row over directly.
     * Without it the picker would create a Tag and then be unable to attach the
     * very Tag it created, which is the whole point of creating one.
     */
    async function edit(ctx, tagId, present, knownTag) {
        const state = ctx && ctx.getResource('folderTagEditor');
        if (!state || !live(ctx, state)) return;
        let queued = false;
        try {
            if (state.preparing) await state.preparing;
            if (!state.options) throw new Error();
            if (present && !knownTag &&
                state.catalogGeneration !== root.prksOfflineDomainGeneration('tags')) {
                await prepare(ctx, state);
            }
            const tag = knownTag || (state.catalog || []).find(t => t.id === tagId) ||
                ctx.getEntity('folder').tags.find(t => t.id === tagId) ||
                state.operations.map(o => o.local_context && o.local_context.tag).find(t => t && t.id === tagId);
            if (!tag || (present && !state.catalog && !knownTag)) throw new Error();
            if (knownTag && Array.isArray(state.catalog) &&
                !state.catalog.some(t => t.id === tagId)) {
                state.catalog = state.catalog.concat([knownTag]);
            }
            const base = root.prksFolderTagBase(state.options, tagId);
            if (!live(ctx, state)) return;
            await root.prksSync.store.coalesceFolderTag(state.folderId, tagId, present, base.present, base.revision, tag);
            queued = true;
            if (!live(ctx, state)) { root.prksSync.changed(); return true; }
            state.error = null;
            if (owns(ctx, state)) {
                const input = document.getElementById('folder-tag-search');
                if (input) input.value = '';
                const results = document.getElementById('folder-tag-search-results');
                if (results) root.prksHideInlineComboboxResults(results);
            }
            await paint(ctx, state); // committed before optimistic paint
            root.prksSync.changed();
            return true;
        } catch (_) {
            if (!live(ctx, state)) return queued;
            state.error = queued
                ? root.prksI18n.t('sync.tagEditor.refreshFailed')
                : root.prksI18n.t('sync.tagEditor.saveFailed');
            await paint(ctx, state);
            return queued;
        }
    }
    root.prksMountFolderTags = mount;
    root.prksReleaseFolderTagPicker = function () { releasePicker(); };
    root.prksFolderTagEdit = edit;
})(typeof window === 'undefined' ? globalThis : window);
