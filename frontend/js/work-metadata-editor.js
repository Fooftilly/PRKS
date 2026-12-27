/* Bibliographic metadata UI: one Save for the synchronized group, and a
 * conflict that belongs to a FIELD rather than to the whole form.
 *
 * If only DOI conflicts, only DOI is unusable. Turning the entire editor into
 * one CONFLICT state would be telling the user that edits which never collided
 * with anything need resolving.
 */
(function (root) {
    'use strict';
    const editorBase = () => root.prksEditorBase ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./editor-base.js') : null);
    const BASE_TEXTS = {
        loading: 'sync.metadataEditor.loading', loadFailed: 'sync.metadataEditor.loadFailed', unavailable: 'sync.metadataEditor.unavailable',
    };
    const missingText = state => editorBase().missingText(state, BASE_TEXTS);
    /* Durable storage could not be read. The editor still opens -- the
     * online-only controls above are unaffected -- but these fields must not
     * become editable from a base we cannot trust: a pending edit may exist
     * that this session simply could not see, and saving over it would destroy
     * work. Falling back to a direct PATCH is equally out: online and offline
     * keep the same durable-first contract, always. */
    const unreadable = () => root.prksI18n.t('sync.metadataEditor.unreadable');
    const unbasedText = () => root.prksI18n.t('sync.metadataEditor.unbased');

    /* Looked up at use: tests may load the core after this file. */
    function reconcileCore() {
        return root.prksSyncReconcile ||
            (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./sync-reconcile.js') : null);
    }
    const operationOrder = op => typeof root.prksOfflineOperationOrder === 'function'
        ? root.prksOfflineOperationOrder(op) : null;

    function live(ctx, state) {
        return ctx && !ctx.destroyed && ctx.generation === state.generation &&
            ctx.getEntity('work') && ctx.getEntity('work').id === state.workId &&
            ctx.getResource('workMetadataEditor') === state;
    }
    function owns(ctx, state) {
        return live(ctx, state) && root.prksRightPanelOwnedBy(ctx) && root.prksOwnerTabIsFocused(ctx);
    }
    function panelOf() { return document.getElementById('panel-content'); }

    /* Each group is its own durable transaction. Status decides which
     * Progress group a Work belongs to and must not share a transaction with
     * bibliographic fields, nor the reverse. One Save writes each dirty group
     * in turn. */
    const SAVE_GROUPS = Object.freeze([
        { name: 'identity', role: 'work-identity-editor', saveId: 'save-work-identity-btn',
          syncRole: 'work-identity-sync',
          failure: 'sync.metadataEditor.failedIdentity' },
        { name: 'status', role: 'work-status-editor', saveId: 'save-work-status-btn',
          syncRole: 'work-status-sync',
          failure: 'sync.metadataEditor.failedStatus' },
        { name: 'bib', role: 'work-bib-editor', saveId: 'save-work-bib-btn',
          syncRole: 'work-bib-sync',
          failure: 'sync.metadataEditor.failedBib' },
    ]);

    function groupSection(group) {
        const panel = panelOf();
        return panel && panel.querySelector('[data-prks-role="' + group.role + '"]');
    }

    function groupInputs(section) {
        return Array.prototype.slice.call(section.querySelectorAll('[data-prks-work-field]'));
    }

    function groupOperations(state, section) {
        const fields = groupInputs(section).map(input => input.dataset.prksWorkField);
        return state.operations.filter(op => fields.indexOf(op.payload.field) !== -1);
    }

    function errorFor(state, group) {
        return (state.errors && state.errors[group.name]) || null;
    }

    function setError(state, group, text) {
        if (!state.errors) state.errors = {};
        state.errors[group.name] = text;
    }

    function statusText(ops) {
        const t = root.prksI18n.t;
        if (ops.some(o => o.status === 'conflict')) return t('sync.metadataEditor.conflict');
        if (ops.some(o => o.status === 'syncing')) return t('sync.editor.syncing');
        if (ops.length) return root.prksUnsentStatus(ops);
        return t('sync.editor.allSynced');
    }
    /* A byte-limited field whose session pin has no revision has no base to save against. */
    function unbased(state, field) {
        const entry = state.observed && state.observed.fields && state.observed.fields[field];
        return root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(field) && !!entry && !Number.isSafeInteger(entry.revision);
    }

    function busy(state, field) {
        return state.operations.some(o => o.payload.field === field &&
            (o.status !== 'pending' || o.attempt_count > 0));
    }

    function fieldsFor(group, work) {
        const kind = work && typeof root.prksInferWorkSourceKind === 'function'
            ? root.prksInferWorkSourceKind(work) : '';
        if (typeof root.prksWorkMetadataGroupFields === 'function') {
            return root.prksWorkMetadataGroupFields(group.name, kind);
        }
        const section = groupSection(group);
        return section ? groupInputs(section).map(input => input.dataset.prksWorkField) : [];
    }

    function sessionStill(ctx, workId, session) {
        return typeof root.prksWorkMetaSessionStill !== 'function' ||
            root.prksWorkMetaSessionStill(ctx, workId, session);
    }

    /* A tab and its page show the Work's title also while another pane has the panel. */
    function retitleTabs(ctx, state) {
        if (typeof root.prksRetitleRecordRoute !== 'function') return;
        const work = root.prksEffectiveWorkMetadata(ctx.getEntity('work'), state.operations);
        const title = String(work.title || '').trim() || 'File';
        root.prksRetitleRecordRoute('#/works/' + encodeURIComponent(state.workId), title);
        if (ctx.root) root.prksNameWorkBackRow(ctx.root, title);
        root.prksRefreshWorkHeader?.(ctx, work);
    }

    /** Acknowledged Work + durable pending edits, for the read-only card. */
    async function repaintDisplay(ctx, state) {
        const host = document.querySelector('[data-prks-role="work-bib-rows"]');
        if (!host || !owns(ctx, state)) return;
        const work = ctx.getEntity('work');
        const effective = root.prksEffectiveWorkMetadata(work, state.operations);
        if (typeof root.prksWorkPanelReadOwns === 'function' && root.prksWorkPanelReadOwns(ctx)) {
            const hydration = typeof root.prksPendingWorkMetadataState === 'function'
                ? root.prksPendingWorkMetadataState() : 'ready';
            if (hydration !== 'unavailable' && typeof root.prksVueRefreshWorkPanelRead === 'function') {
                const publishedRaw = effective && effective.published_date;
                const publishedDisplay = typeof root.prksFormatPublishedForDisplay === 'function'
                    ? root.prksFormatPublishedForDisplay(publishedRaw)
                    : (publishedRaw == null ? '' : String(publishedRaw));
                const effectiveMetadata = Object.assign({}, effective);
                delete effectiveMetadata.roles;
                const docMeta = typeof root.prksDocTypeMeta === 'function'
                    ? root.prksDocTypeMeta(effective && effective.doc_type) : null;
                const statusLabel = String((effective && effective.status) || '').trim() || 'Not Started';
                const statusIcon = typeof root.PRKS_PROGRESS_STATUS_ICON === 'object' && root.PRKS_PROGRESS_STATUS_ICON
                    ? root.PRKS_PROGRESS_STATUS_ICON[statusLabel] || ''
                    : '';
                root.prksVueRefreshWorkPanelRead({
                    ownerTabId: String(ctx.tabId),
                    ownerGeneration: ctx.generation,
                    workId: state.workId,
                    effectiveWork: effectiveMetadata,
                    publishedDisplay: publishedDisplay == null ? '' : String(publishedDisplay),
                    docType: docMeta ? {
                        value: docMeta.value,
                        label: docMeta.label,
                        color: docMeta.color,
                        border: docMeta.border,
                    } : null,
                    statusIcon: statusIcon,
                });
            }
            return;
        }
        const rows = root.prksWorkBibRowsHtml(effective);
        if (host.innerHTML !== rows) host.innerHTML = rows;
        const empty = document.querySelector('[data-prks-role="work-meta-empty"]');
        if (empty) empty.hidden = !!host.textContent.trim();
    }

    async function paint(ctx, state) {
        if (!live(ctx, state)) return;
        const paintVersion = state.paintVersion = (state.paintVersion || 0) + 1;
        // One read serves both this editor and the synchronous overlay other
        // surfaces consult (the leave guard, the form's initial values, the
        // Recently Added filter), so nothing re-reads the queue per consumer --
        // and this is the read that hydrates that overlay in the first place.
        const rows = await root.prksRefreshPendingWorkMetadata();
        if (!live(ctx, state) || paintVersion !== state.paintVersion) return;
        state.operations = root.prksWorkMetadataFieldOperations(rows, state.workId);
        retitleTabs(ctx, state);
        if (!owns(ctx, state)) return;
        await repaintDisplay(ctx, state);
        const panel = panelOf();
        if (!panel) return;

        const durable = typeof root.prksPendingWorkMetadataState === 'function'
            ? root.prksPendingWorkMetadataState() : 'ready';
        const readable = durable !== 'unavailable';
        const editable = !!state.observed && readable;
        const blockedText = readable ? missingText(state) : unreadable();

        if (typeof root.prksVueApplyWorkMetadataChrome === 'function' &&
            typeof root.prksVueWorkMetadataEditorOwns === 'function' &&
            root.prksVueWorkMetadataEditorOwns(ctx)) {
            const work = ctx.getEntity('work');
            const groups = SAVE_GROUPS.map(group => {
                const fields = fieldsFor(group, work);
                const ops = state.operations.filter(op => fields.indexOf(op.payload.field) !== -1);
                const fieldChrome = {};
                fields.forEach(field => {
                    const noBase = editable && unbased(state, field);
                    const blocked = !editable || busy(state, field) || noBase;
                    fieldChrome[field] = {
                        disabled: blocked,
                        title: blocked
                            ? (!readable ? unreadable() : (noBase ? unbasedText()
                                : (state.observed ? root.prksI18n.t('sync.metadataEditor.busy') : missingText(state))))
                            : '',
                    };
                });
                return {
                    name: group.name,
                    hasError: !!errorFor(state, group) || ops.some(o => o.last_error),
                    status: errorFor(state, group) || (editable ? statusText(ops) : blockedText),
                    saveDisabled: !editable,
                    fields: fieldChrome,
                    conflicts: ops.filter(o => o.status === 'conflict').map(op => conflictDescriptor(op, group.name)),
                };
            });
            root.prksVueApplyWorkMetadataChrome(String(ctx.tabId), state.workId, groups);
            return;
        }

        for (const group of SAVE_GROUPS) {
            const section = groupSection(group);
            if (!section) continue;
            groupInputs(section).forEach(input => {
                const noBase = editable && unbased(state, input.dataset.prksWorkField);
                const blocked = !editable || busy(state, input.dataset.prksWorkField) || noBase;
                input.disabled = blocked;
                input.title = blocked
                    ? (!readable ? unreadable() : (noBase ? unbasedText()
                        : (state.observed ? root.prksI18n.t('sync.metadataEditor.busy') : missingText(state))))
                    : '';
                /* A segmented control's field value lives on a HIDDEN input,
                 * so disabling that alone leaves the buttons the user actually
                 * clicks fully live -- a control that looks editable while its
                 * save is refused. Disable the presentation with the value. */
                const wrap = typeof input.closest === 'function'
                    ? input.closest('.prks-segmented-wrap') : null;
                if (wrap) {
                    wrap.querySelectorAll('.prks-segmented__btn').forEach(btn => {
                        btn.disabled = blocked;
                        btn.title = input.title;
                    });
                }
            });
            const save = section.querySelector('#' + group.saveId);
            if (save) save.disabled = !editable;

            const status = section.querySelector('[data-prks-role="' + group.syncRole + '"]');
            if (!status) continue;
            /* A group reports only its OWN fields. A DOI conflict must not
             * tell the user their Status needs a decision, and a Status
             * conflict must not make the bibliographic group look broken. */
            const ops = groupOperations(state, section);
            status.replaceChildren();
            status.appendChild(document.createTextNode(
                errorFor(state, group) || (editable ? statusText(ops) : blockedText)));
            for (const op of ops.filter(o => o.status === 'conflict')) {
                status.appendChild(conflictRow(ctx, state, op, group));
            }
        }
        /* There is nothing left here that saves over HTTP: every user-editable
         * Work metadata value belongs to one of the durable groups above, so
         * the editor has no online-only mutation path to gate on connectivity
         * and no note to show about one. */
    }

    /* Painting must never become an unhandled rejection. The durable store
     * REJECTS when IndexedDB is unavailable() -- that is its whole contract --
     * and a browser with storage blocked has to keep working online exactly as
     * it did before, not surface a page error from a background repaint. */
    function safePaint(ctx, state) {
        return paint(ctx, state).catch(() => {});
    }

    /* What to say when a codec refuses a value. A refusal has to name the
     * shape the field wants, because "invalid" tells the user nothing they can
     * act on -- and silence is worse still: the save would appear to do
     * nothing at all. Each message belongs to the field whose codec can
     * produce the refusal. */
    const FIELD_ERRORS = Object.freeze({
        published_date: 'createForms.newFile.error.badDate',
        thumb_page: 'sync.metadataEditor.badThumbPage',
    });

    /** The error element that belongs to one field's control, by convention. */
    function fieldErrorElement(input) {
        return input && input.id ? document.getElementById(input.id + '-error') : null;
    }

    /** Inline, field-local feedback for a value the codec rejected. */
    function showFieldError(ctx, field) {
        const message = root.prksI18n.t(FIELD_ERRORS[field] || 'sync.metadataEditor.badValue');
        if (typeof root.prksVueSetWorkMetadataFieldError === 'function' &&
            typeof root.prksVueWorkMetadataEditorOwns === 'function' &&
            root.prksVueWorkMetadataEditorOwns(ctx)) {
            root.prksVueSetWorkMetadataFieldError(field, message);
            return;
        }
        const input = document.querySelector('[data-prks-work-field="' + field + '"]');
        if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); }
        const error = fieldErrorElement(input);
        if (error) error.textContent = message;
    }

    function clearFieldErrors(ctx) {
        /* The Vue editor owns its error text. Clearing the DOM here races a
         * same-message set: Vue batches them into no patch, and the emptied
         * node never gets the text back. */
        if (typeof root.prksVueWorkMetadataEditorOwns === 'function' &&
            root.prksVueWorkMetadataEditorOwns(ctx)) {
            return;
        }
        document.querySelectorAll('[data-prks-work-field]').forEach(input => {
            input.removeAttribute('aria-invalid');
            const error = fieldErrorElement(input);
            if (error) error.textContent = '';
        });
    }

    const PREVIEW_CHARS = 160;

    // Keep the same 160-point display budget, but use all the server preview
    // to locate a difference. Never scan an entire large abstract for the UI.
    function comparisonPreviews(mine, server, serverBytes) {
        const remote = Array.from(server);
        const local = Array.from(mine.slice(0, server.length + 2 * PREVIEW_CHARS + 2));
        const common = Math.min(local.length, remote.length);
        let first = 0;
        while (first < common && local[first] === remote[first]) first++;
        const truncated = serverBytes > root.prksWorkFieldUtf8Bytes(server);
        // An identical prefix ending at the server limit is not evidence
        // that the server deleted everything after it.
        const unknown = truncated && first === remote.length;
        const start = unknown || first < PREVIEW_CHARS ? 0 : first - PREVIEW_CHARS / 2;
        const end = start + PREVIEW_CHARS;
        function clip(points, more) {
            return (start ? '…' : '') + points.slice(start, end).join('') +
                (more || points.length > end ? '…' : '');
        }
        return {
            local: clip(unknown ? local.slice(0, common) : local, unknown && local.length > common),
            server: clip(remote, truncated),
        };
    }

    function sizeLabel(bytes) {
        if (!Number.isSafeInteger(bytes)) return root.prksI18n.t('sync.metadataEditor.unknownSize');
        return bytes < 1024
            ? root.prksI18n.t('sync.metadataEditor.bytes', { count: bytes })
            : root.prksI18n.t('common.fileSize.kilobytes', { size: Math.ceil(bytes / 1024) });
    }

    function conflictDescriptor(op, groupName) {
        const result = op.server_result || {};
        const field = op.payload.field;
        const label = root.PRKS_SYNCED_WORK_FIELD_LABELS[field] || field;
        let text, comparison;
        if (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION') {
            /* Never dump a megabyte of Abstract into a one-line conflict
             * sentence. A byte-limited field reports bounded previews and
             * sizes, which is what the user needs to tell the two apart. */
            if (typeof result.current_preview === 'string') {
                const mine = op.payload.value;
                comparison = {
                    field: label,
                    localSize: sizeLabel(root.prksWorkFieldUtf8Bytes(mine)),
                    ...comparisonPreviews(mine, result.current_preview, result.current_bytes),
                    serverSize: sizeLabel(result.current_bytes),
                };
                text = root.prksI18n.t('sync.metadataEditor.differsSized', comparison) + ' ';
            } else {
                comparison = {
                    field: label,
                    local: String(op.payload.value ?? ''),
                    server: String(result.current_value ?? ''),
                };
                text = root.prksI18n.t('sync.metadataEditor.differs', comparison) + ' ';
            }
        } else if (result.code === 'ENTITY_NOT_FOUND') {
            text = root.prksI18n.t('sync.metadataEditor.notFound') + ' ';
        } else if (result.code === 'WRONG_OPERATION_FOR_SOURCE') {
            text = root.prksI18n.t('sync.metadataEditor.videoUrl') + ' ';
        } else {
            text = root.prksI18n.t('sync.metadataEditor.protocol', {
                field: label,
                code: result.code || root.prksI18n.t('sync.editor.protocolError'),
            }) + ' ';
        }
        const reappliable = result.code === 'REVISION_CONFLICT' && Number.isSafeInteger(result.current_revision);
        const actions = [{
            label: root.prksI18n.t(reappliable ? 'sync.metadataEditor.useServer' : 'sync.metadataEditor.discardMine'),
            apply: false,
        }];
        if (reappliable) actions.push({ label: root.prksI18n.t('sync.metadataEditor.applyMine'), apply: true });
        return { opId: op.op_id, field: field, group: groupName, text: text, actions: actions,
            comparison: reappliable ? comparison : undefined };
    }

    function conflictRow(ctx, state, op, group) {
        const described = conflictDescriptor(op, group.name);
        const result = op.server_result || {};
        const field = op.payload.field;
        const item = document.createElement('div');
        item.dataset.prksWorkFieldConflict = field;
        item.appendChild(document.createTextNode(described.text));
        described.actions.forEach(choice => action(item, ctx, state, op, choice.label, choice.apply, group));
        return item;
    }

    function action(item, ctx, state, op, label, apply, group) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'prks-btn prks-btn--secondary prks-btn--sm';
        button.textContent = label;
        button.onclick = async () => {
            button.disabled = true;
            await actionResolve(ctx, state, op, apply, group);
        };
        item.appendChild(button);
    }

    /* An acknowledgement moves both the cached Work and the observed base this
     * editor measures its next save against. `replace` is the user's explicit
     * "Use server": it discards an unsaved edit. */
    function acceptAck(ctx, state, ack, op, replace) {
        if (!live(ctx, state) || ack.work_id !== state.workId) return;
        const entry = state.observed && state.observed.fields[ack.field];
        const held = root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(ack.field)
            ? detailRevision(ctx, ack) : (entry ? entry.revision : null);
        /* A superseded ACK changes nothing, so a read in flight stays valid. */
        if (applyFieldAck(ctx, ack, op, held) === 'superseded') return;
        state.readVersion = (state.readVersion || 0) + 1;
        const acknowledged = root.prksMetadataStateAckPatch(ack.field, ack.server_revision, ack.value);
        if (entry) {
            setObservedField(ctx, state, ack.field, acknowledged);
        } else {
            /* The session pin outlives a read this ACK just discarded. */
            raisePin(ctx, state, ack.field, acknowledged);
        }
        if (!state.observed && state.reading) state.preparing = prepare(ctx, state);
        /* The entity write above is scoped to THIS ctx, but the panel is
         * shared: a global lookup would find whichever Work's editor is on
         * screen right now, which is not necessarily this one. An unfocused
         * Work's acknowledgement writing its value into the focused Work's
         * input is the acknowledgement publishing into another Work. Only the
         * owner of the panel may touch the panel, and only within it. */
        const panel = owns(ctx, state) ? panelOf() : null;
        if (typeof root.prksVueAcceptWorkMetadataField === 'function' &&
            root.prksVueAcceptWorkMetadataField(ctx, ack.field, shownText(ack.value), !!replace)) {
            return;
        }
        const input = panel && panel.querySelector('[data-prks-work-field="' + ack.field + '"]');
        /* Not conditioned on the control being enabled: it is disabled
         * precisely BECAUSE this operation is in flight, so an enabled-only
         * write would never run -- and the field would keep showing the text
         * the user typed even where the server canonicalizes it. Text the user
         * is typing right now is what must not be overwritten. */
        if (input && document.activeElement !== input) input.value = ack.value;
    }

    const toEntity = (field, value) => typeof root.prksWorkFieldToEntity === 'function'
        ? root.prksWorkFieldToEntity(field, value) : value;
    const shownText = value => (value == null ? '' : String(value));

    /* The metadata-state revisions read just before each corrective Work
     * answer, keyed by that answer: a pair taken from them never holds an
     * older value than its revision. */
    const readRevisions = new WeakMap();

    async function correctiveRead(workId) {
        const fresh = { requestPolicy: { dedupe: false } };
        let fields = null;
        try {
            const state = await root.prksReadWorkMetadataState(workId, fresh);
            fields = state && state.source === 'server' && state.value ? state.value.fields : null;
        } catch (_) {
            fields = null;
        }
        const read = await root.prksOfflineReadEntity('work', workId,
            '/api/works/' + encodeURIComponent(workId),
            { validate: value => !!value && value.id === workId, requestPolicy: { dedupe: false } });
        if (read && read.value && typeof read.value === 'object' && fields) readRevisions.set(read.value, fields);
        return read;
    }

    /* Show a corrected field where this owner painted the ACK, wherever that
     * text is still what the field shows: typed text and the base it was
     * typed on are kept. */
    function adoptCorrection(ctx, workId, field, painted, fresh, own) {
        const state = ctx.getResource('workMetadataEditor');
        if (!state || !live(ctx, state) || state.workId !== workId) return;
        const revisions = readRevisions.get(own) || null;
        /* A retained draft outlives the panel: an unfocused session still
         * holds the base its draft was typed on. */
        const draft = ctx.ui && ctx.ui.workMetaDraftWorkId === workId ? ctx.ui.workMetaDraft : null;
        const baseline = draft ? ctx.ui.workMetaBaseline : null;
        const panel = owns(ctx, state) ? panelOf() : null;
        const text = shownText(fresh[field]);
        let clean = true;
        if (draft && Object.prototype.hasOwnProperty.call(draft, field)) {
            clean = shownText(draft[field]) === painted && !!baseline && shownText(baseline[field]) === painted;
            if (clean && !(typeof root.prksVueAcceptWorkMetadataField === 'function' &&
                root.prksVueAcceptWorkMetadataField(ctx, field, text))) {
                draft[field] = baseline[field] = text;
            }
            /* A focused field refuses the correction. */
            clean = clean && shownText(draft[field]) === text;
        } else {
            const input = panel && panel.querySelector('[data-prks-work-field="' + field + '"]');
            if (input) {
                clean = input.value === painted && document.activeElement !== input;
                if (clean) input.value = text;
            }
        }
        const entry = root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(field)
            ? { revision: root.prksWorkDetailFieldRevision(fresh, field),
                value: root.prksCanonicalWorkField(fresh[field]) }
            : revisions && revisions[field];
        if (clean && entry && Number.isSafeInteger(entry.revision)) {
            if (state.observed && state.observed.fields[field]) {
                state.readVersion = (state.readVersion || 0) + 1;
                setObservedField(ctx, state, field, entry);
            } else {
                raisePin(ctx, state, field, entry);
            }
        }
        void safePaint(ctx, state);
    }

    /* A byte-limited field's revision, held on this owner's Work beside its value. */
    function detailRevision(ctx, ack) {
        const work = ctx.getEntity('work');
        return work && work.id === ack.work_id ? root.prksWorkDetailFieldRevision(work, ack.field) : null;
    }

    /* One field ACK into this owner's Work under `applyOwnerAck`. An
     * unproven Work takes its corrected field from a fresh read, so another
     * family's newer value on the held Work survives. */
    function applyFieldAck(ctx, ack, op, heldRevision) {
        const entity = toEntity(ack.field, ack.value);
        const painted = shownText(ack.value);
        const pairedOnWork = root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(ack.field);
        return reconcileCore().applyOwnerAck({
            ackRevision: ack.server_revision,
            heldRevision,
            operationOrder: operationOrder(op),
        }, {
            get: () => {
                const work = ctx.getEntity('work');
                return work && work.id === ack.work_id ? work : null;
            },
            set: value => ctx.setEntity('work', value),
            /* A byte-limited value agrees only with its revision: an equal
             * value at an older or missing revision still takes the ACK's. */
            agrees: work => work[ack.field] === entity && (!pairedOnWork ||
                root.prksWorkDetailFieldRevision(work, ack.field) === ack.server_revision),
            patch: work => root.prksWorkFieldPatch(work, ack.field, entity, ack.server_revision),
            read: () => correctiveRead(ack.work_id),
            merge: (held, fresh) => root.prksWorkFieldPatch(held, ack.field, fresh[ack.field],
                root.prksWorkDetailFieldRevision(fresh, ack.field)),
            adopted: (_value, fresh, own) => adoptCorrection(ctx, ack.work_id, ack.field, painted, fresh, own),
            correction: { scope: ctx, entity: ack.work_id, family: 'work-metadata', part: 'metadata:' + ack.field },
        });
    }

    /** Entity-only field acknowledgement for a parked owner. No observed base, no paint. */
    function applyWorkMetadataEntityAck(ctx, ack, op) {
        if (!ctx || !ack || !ack.field || !Number.isSafeInteger(ack.server_revision)) return;
        applyFieldAck(ctx, ack, op, detailRevision(ctx, ack));
    }

    /* The byte-limited pairs of this edit session. They live with the
     * session, not the panel: a remount or same-route refresh keeps the draft,
     * so it keeps the base the draft was opened on. */
    function sessionPin(ctx, workId) {
        const ui = ctx.ui;
        const pin = ui && ui.workMetaDetailBase;
        return pin && pin.workId === workId && pin.session === ui.workMetaEditSession ? pin : null;
    }

    function openPin(ctx, workId) {
        const opened = ctx.getEntity('work');
        const work = opened && opened.id === workId ? opened : null;
        const pin = { workId, session: ctx.ui ? ctx.ui.workMetaEditSession : null,
            fields: root.prksPinWorkDetailBase({ fields: {} }, work).fields };
        if (work && ctx.ui) ctx.ui.workMetaDetailBase = pin;
        return pin;
    }

    /* A pinned field without a revision is disabled, so its draft is clean:
     * it takes the live Work's pair, and the form shows that value. */
    function adoptKnownBases(ctx, workId, pin) {
        const live = ctx.getEntity('work');
        if (!live || live.id !== workId) return;
        const ui = ctx.ui;
        const draft = ui && ui.workMetaDraftWorkId === workId ? ui.workMetaDraft : null;
        const baseline = draft ? ui.workMetaBaseline : null;
        root.PRKS_BYTE_LIMITED_WORK_FIELDS.forEach(field => {
            const pinned = pin.fields[field];
            const revision = root.prksWorkDetailFieldRevision(live, field);
            if (!pinned || Number.isSafeInteger(pinned.revision) || revision === null) return;
            if (draft && Object.prototype.hasOwnProperty.call(draft, field) &&
                (!baseline || shownText(draft[field]) !== shownText(baseline[field]))) return;
            const value = root.prksCanonicalWorkField(live[field]);
            /* The form shows the effective value: a pending edit stays on
             * screen, and only the acknowledged pair under it is recovered. */
            const effective = typeof root.prksEffectiveWorkSync === 'function'
                ? root.prksCanonicalWorkField(root.prksEffectiveWorkSync(live)[field]) : value;
            const shown = !draft || !Object.prototype.hasOwnProperty.call(draft, field) ||
                shownText(draft[field]) === effective ||
                (effective === value && typeof root.prksVueAcceptWorkMetadataField === 'function' &&
                    root.prksVueAcceptWorkMetadataField(ctx, field, value) &&
                    shownText(draft[field]) === value);
            if (shown) pin.fields[field] = { revision, value };
        });
    }

    /* Without an observed base the pin alone carries the field; it never moves back. */
    function raisePin(ctx, state, field, entry) {
        const pin = root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(field) ? sessionPin(ctx, state.workId) : null;
        const pinned = pin && pin.fields[field];
        if (pin && !(pinned && Number.isSafeInteger(pinned.revision) && pinned.revision >= entry.revision)) {
            pin.fields[field] = entry;
        }
    }

    function setObservedField(ctx, state, field, entry) {
        state.observed.fields[field] = entry;
        const pin = root.PRKS_BYTE_LIMITED_WORK_FIELDS.has(field) ? sessionPin(ctx, state.workId) : null;
        if (pin) pin.fields[field] = entry;
    }

    async function prepare(ctx, state) {
        const repaint = () => void safePaint(ctx, state);
        if (await editorBase().reading(state, repaint, () => readObserved(ctx, state))) await safePaint(ctx, state);
    }

    /** True when this read settled the base, or that there is none. */
    async function readObserved(ctx, state) {
        const readVersion = state.readVersion = (state.readVersion || 0) + 1;
        const pin = sessionPin(ctx, state.workId) || openPin(ctx, state.workId);
        adoptKnownBases(ctx, state.workId, pin);
        state.reading = true;
        try {
            const result = await root.prksReadWorkMetadataState(state.workId);
            if (readVersion === state.readVersion) state.reading = false;
            if (!live(ctx, state) || readVersion !== state.readVersion) return false;
            state.observed = result.value && result.value.fields
                ? Object.assign({}, result.value, { fields: Object.assign({}, result.value.fields, pin.fields) })
                : result.value;
        } catch (_) {
            /* A rejected read is the same generation of work as a successful
             * one. Closing and reopening Edit metadata reuses this state and
             * starts a newer read; the older rejection must not clear the
             * base that newer read installed, or repaint from the failure. */
            if (!live(ctx, state) || readVersion !== state.readVersion) return false;
            state.reading = false;
            state.observed = null;
        }
        return true;
    }

    /**
     * Mounted for every Work detail render, not only while editing: the
     * read-only card has to show pending values too, and after a reload that
     * overlay can only come from the durable queue. The observed base is
     * fetched only when the editor is actually open -- viewing a Work must not
     * cost a request for synchronization bookkeeping nothing on screen needs.
     */
    function mount(ctx, workId, options) {
        if (!ctx || !root.prksSync) return;
        let state = ctx.getResource('workMetadataEditor');
        if (!state || state.workId !== workId || state.generation !== ctx.generation) {
            /* Capture the ticket before subscriptions or async prepare.
             * setResource would mint a later ticket. A rejected registration
             * does not subscribe, paint, prepare, or mutate this owner. */
            const ticket = typeof ctx.resourceTicket === 'function' ? ctx.resourceTicket() : null;
            const next = { workId, generation: ctx.generation, operations: [], observed: null, error: null };
            const stops = { sync: null, connectivity: null };
            const attached = typeof ctx.registerResource === 'function'
                ? ctx.registerResource(ticket, {
                    kind: 'workMetadataEditor',
                    value: next,
                    suspendable: false,
                    dispose: function () {
                        if (stops.sync) stops.sync();
                        if (stops.connectivity) stops.connectivity();
                    },
                })
                : 'rejected';
            if (attached === 'rejected') return;
            if (typeof root.prksBindOwnerWorkAcknowledgement === 'function') {
                root.prksBindOwnerWorkAcknowledgement(ctx);
            }
            stops.sync = root.prksSync.subscribe(event => {
                if (event.acknowledged && event.operation === 'SET_WORK_METADATA_FIELD') {
                    acceptAck(ctx, next, root.prksEffectiveMetadataAck(event.acknowledged, event.op), event.op);
                }
                void safePaint(ctx, next);
            });
            stops.connectivity = root.prksOfflineRuntimeSubscribe(() => {
                void safePaint(ctx, next);
            });
            state = next;
        }
        void safePaint(ctx, state);
        if (options && options.editing) state.preparing = prepare(ctx, state);
    }

    /**
     * One group, one transaction, however many fields it touched. Only values that actually differ from the observed
     * server state become operations: the form submits every field every time,
     * and one operation per field per Save would be one chance to conflict
     * over nothing per field.
     */
    function focusedContext() {
        return root.prksGetFocusedTabContext ? root.prksGetFocusedTabContext() : null;
    }

    async function save(workId, groupName, origin, submitted) {
        const ctx = origin || focusedContext();
        if (origin && focusedContext() !== origin) return;
        const state = ctx && ctx.getResource('workMetadataEditor');
        if (!state || !live(ctx, state) || state.workId !== workId) return;
        const group = SAVE_GROUPS.find(g => g.name === (groupName || 'bib'));
        if (!group) return;
        const session = ctx.ui && typeof ctx.ui.workMetaEditSession === 'number' ? ctx.ui.workMetaEditSession : 0;
        const hasSession = !!(ctx.ui && ctx.ui.workMetaDraft);
        const sessionOwned = () => {
            const liveSession = !!(ctx.ui && ctx.ui.workMetaDraft);
            if (!liveSession) return !hasSession;
            return sessionStill(ctx, workId, session);
        };
        if (!sessionOwned()) return;
        const section = groupSection(group);
        const button = section && section.querySelector('#' + group.saveId);
        if (button && root.prksSetButtonBusy) root.prksSetButtonBusy(button, true, { busyLabel: root.prksI18n.t('common.status.saving') });
        try {
            if (state.preparing) await state.preparing;
            if (!sessionOwned()) return;
            if (!state.observed) throw new Error('no observed base');
            if (typeof root.prksVueSetWorkMetadataFieldError === 'function') {
                root.prksVueSetWorkMetadataFieldError('', '');
            }
            clearFieldErrors(ctx);
            const names = fieldsFor(group, ctx.getEntity('work'));
            const source = submitted || (ctx.ui && ctx.ui.workMetaDraft);
            const draft = {};
            if (source) {
                names.forEach(field => {
                    if (submitted && !Object.prototype.hasOwnProperty.call(submitted, field)) return;
                    draft[field] = source[field] == null ? '' : String(source[field]);
                });
                if (!Object.keys(draft).length) return;
            } else if (section) {
                groupInputs(section).forEach(input => {
                    draft[input.dataset.prksWorkField] = input.value;
                });
            } else {
                return;
            }
            const snapshot = Object.assign({}, draft);
            // A byte-limited field's acknowledged base lives on the Work
            // record, not in the projection -- see prksObservedWorkFields().
            // The draft above is the edit session. observed.fields is the
            // server base. effectiveWork is neither.
            const observed = { fields: root.prksObservedWorkFields(state.observed, ctx.getEntity('work')) };
            /* A value the codec cannot interpret -- `31/02/2026` -- must not
             * become an operation. The existing inline date error says so, the
             * draft stays, and nothing is stored or sent. */
            for (const field of Object.keys(draft)) {
                if (root.prksWorkFieldToCanonical(field, draft[field]) !== null) continue;
                if (!sessionOwned()) return;
                setError(state, group, null);
                showFieldError(ctx, field);
                await safePaint(ctx, state);
                return;
            }
            const changes = root.prksDirtyWorkMetadataFields(draft, observed, state.operations);
            /* Refuse visibly rather than enqueue something the server will
             * reject: the draft stays on screen, nothing is stored, and nothing
             * is sent. Silently truncating would destroy the user's text. */
            for (const field of Object.keys(changes)) {
                /* Named the way the FORM names it: a video's control says
                 * "Channel name", and a refusal naming a control the user
                 * cannot see is a refusal they cannot act on. */
                const control = section && section.querySelector('[data-prks-work-field="' + field + '"]');
                const labelEl = control && control.id && section
                    ? section.querySelector('label[for="' + control.id + '"]') : null;
                const label = labelEl ? labelEl.textContent.trim() : (root.PRKS_SYNCED_WORK_FIELD_LABELS[field] || '');
                const tooLong = root.prksWorkFieldLimitError(field, changes[field], label);
                if (tooLong) {
                    if (!sessionOwned()) return;
                    setError(state, group, tooLong);
                    await safePaint(ctx, state);
                    return;
                }
            }
            if (!sessionOwned()) return;
            if (!live(ctx, state)) return;
            const step = { kind: 'status', id: workId, after: changes.status };
            /* Asked for before the write and awaited after it: the queue answers in order, and the write does not wait. */
            const before = step.after !== undefined && root.prksValueBeforeChange
                && root.prksValueBeforeChange(step, observed.fields.status.value);
            step.saved = await root.prksSync.store.saveWorkMetadataFields(workId, changes, observed.fields);
            root.prksSync.changed();
            Object.assign(step, await before);
            if (observed.fields.status) step.revision = observed.fields.status.revision;
            if (step.after !== undefined && root.prksShowChange) {
                const target = root.prksWorkStatusLabel ? root.prksWorkStatusLabel(step.after) : step.after;
                root.prksShowChange({ text: root.prksI18n.t('undo.change.status', { count: 1, target }), target, steps: [step] });
            }
            // This session already owns the durable write. Commit its baseline
            // even if a focus switch gave another Work the shared panel while
            // IndexedDB was resolving. Never paint or update the other panel.
            if (typeof root.prksCommitWorkMetaBaseline === 'function') {
                root.prksCommitWorkMetaBaseline(ctx, workId, session, snapshot, Object.keys(snapshot));
            }
            if (!sessionOwned()) return;
            if (!live(ctx, state)) return;
            setError(state, group, null);
            await safePaint(ctx, state);
        } catch (error) {
            if (!sessionOwned()) return;
            if (!live(ctx, state)) return;
            setError(state, group, error && error.prksLocalStoreCode === 'scope_busy'
                ? root.prksI18n.t('sync.metadataEditor.stillSyncing')
                : root.prksI18n.t(group.failure));
            await safePaint(ctx, state);
        } finally {
            if (button && root.prksSetButtonBusy) root.prksSetButtonBusy(button, false);
        }
    }

    /** The editor's one Save: every group with an unsaved edit, in form order. */
    async function saveEdits(workId) {
        const ctx = focusedContext();
        const state = ctx && ctx.getResource('workMetadataEditor');
        if (!state || !live(ctx, state) || state.workId !== workId || state.savingEdits) return;
        const session = ctx.ui && typeof ctx.ui.workMetaEditSession === 'number' ? ctx.ui.workMetaEditSession : 0;
        /* Saves the edits on screen at Save. Typing during the writes stays unsaved.
         * A clean field is left out: an ACK may move it while an earlier group writes. */
        const source = ctx.ui && ctx.ui.workMetaDraft;
        const baseline = (ctx.ui && ctx.ui.workMetaBaseline) || {};
        const work = ctx.getEntity('work');
        const draft = source ? {} : null;
        const dirty = SAVE_GROUPS.filter(group => {
            if (!source) return true;
            let edited = false;
            fieldsFor(group, work).forEach(field => {
                const value = source[field] == null ? '' : String(source[field]);
                if (value === String(baseline[field] == null ? '' : baseline[field])) return;
                draft[field] = value;
                edited = true;
            });
            return edited;
        });
        if (!dirty.length) return;
        const panel = panelOf();
        const button = panel && panel.querySelector('#save-work-metadata-btn');
        if (button && root.prksSetButtonBusy) root.prksSetButtonBusy(button, true, { busyLabel: root.prksI18n.t('common.status.saving') });
        state.savingEdits = true;
        try {
            for (const group of dirty) {
                // A focus switch hands the panel to another pane's draft.
                // The rest of this opening's edits stay unsaved.
                if (focusedContext() !== ctx || !live(ctx, state)) return;
                if (draft && !sessionStill(ctx, workId, session)) return;
                await save(workId, group.name, ctx, draft);
            }
        } finally {
            state.savingEdits = false;
            if (button && root.prksSetButtonBusy) root.prksSetButtonBusy(button, false);
        }
    }

    function resolveFieldConflict(ctx, state, op, apply, group) {
        return actionResolve(ctx, state, op, apply, group);
    }

    async function actionResolve(ctx, state, op, apply, group) {
        if (!live(ctx, state)) return;
        // A double-click must not resolve an already resolved conflict again.
        if (!state.resolvingOps) state.resolvingOps = new Set();
        if (state.resolvingOps.has(op.op_id)) return;
        state.resolvingOps.add(op.op_id);
        try {
            await resolveOnce(ctx, state, op, apply, group);
        } finally {
            state.resolvingOps.delete(op.op_id);
        }
    }

    async function resolveOnce(ctx, state, op, apply, group) {
        const session = ctx.ui && typeof ctx.ui.workMetaEditSession === 'number' ? ctx.ui.workMetaEditSession : 0;
        const still = () => sessionStill(ctx, state.workId, session);
        try {
            const result = op.server_result || {};
            /* With only a preview there is no authoritative value to write,
             * so taking the server's version discards the local intent and
             * lets the next read fetch the real text rather than trusting a
             * truncated copy. */
            let choice = apply ? 'apply' : 'discard';
            if (!apply && typeof result.current_value === 'string') {
                const ack = { work_id: state.workId, field: op.payload.field,
                    value: result.current_value, server_revision: result.current_revision,
                    changed: false, code: 'ACKNOWLEDGED' };
                if (!await root.prksOfflineReconcileWorkField(ack, op)) throw new Error();
                if (!still() || !live(ctx, state)) return;
                acceptAck(ctx, state, ack, op, true);
                choice = 'adopted';
            } else if (!apply) {
                if (!still() || !live(ctx, state)) return;
                state.observed = null;
            }
            if (!still() || !live(ctx, state)) return;
            try {
                await root.prksSync.resolveConflict(op, choice);
            } catch (error) {
                // Another tab resolved it first.
                if (!error || error.prksLocalStoreCode !== 'not_conflict') throw error;
            }
            if (!still()) return;
            if (!live(ctx, state)) return;
            setError(state, group, null);
        } catch (_) {
            if (!still()) return;
            if (!live(ctx, state)) return;
            setError(state, group, root.prksI18n.t('sync.editor.resolutionFailedThat'));
        }
        if (!still()) return;
        if (!live(ctx, state)) return;
        await safePaint(ctx, state);
    }

    root.prksResolveWorkMetadataFieldConflict = function (opId, apply, groupName) {
        const ctx = root.prksGetFocusedTabContext ? root.prksGetFocusedTabContext() : null;
        const state = ctx && ctx.getResource('workMetadataEditor');
        if (!state || !live(ctx, state)) return;
        const session = ctx.ui && typeof ctx.ui.workMetaEditSession === 'number' ? ctx.ui.workMetaEditSession : 0;
        if (!sessionStill(ctx, state.workId, session)) return;
        const op = (state.operations || []).find(item => item.op_id === opId);
        const group = SAVE_GROUPS.find(item => item.name === groupName);
        if (!op || !group) return;
        return resolveFieldConflict(ctx, state, op, apply, group);
    };

    /** Open pages of a Work take one field of it that a read of the server found. */
    root.prksShowWorkFieldValue = function (workId, field, value) {
        root.prksForEachLiveTabContext(function (ctx) {
            const held = ctx.getEntity('work');
            if (!held || String(held.id) !== String(workId)) return;
            ctx.setEntity('work', Object.assign({}, held, { [field]: value }));
            const state = ctx.getResource('workMetadataEditor');
            if (state && state.workId === workId) void safePaint(ctx, state);
        });
    };
    root.prksMountWorkMetadataEditor = mount;
    root.prksSaveWorkMetadataFields = save;
    root.prksSaveWorkMetadataEdits = saveEdits;
    root.prksApplyWorkMetadataEntityAck = applyWorkMetadataEntityAck;
})(typeof window === 'undefined' ? globalThis : window);
