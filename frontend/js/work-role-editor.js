/**
 * Work-Person links on the Work detail panel, on the durable path.
 *
 * Online and offline take the SAME route: the operation is written locally
 * first and synchronized afterwards. There is no direct-API branch, because a
 * semantic action that is durable offline and a direct POST online is two
 * mutation boundaries for one decision -- and only one of them advances the
 * relationship revision every other device measures staleness against.
 *
 * This module owns the observed BASE for each element: its state and revision,
 * read from the relationship-state projection. Saving against a base this
 * session could not establish would overwrite a decision it never saw, so the
 * controls are refused rather than guessed at.
 */
(function (root) {
    'use strict';

    const T = (key, params) => root.prksI18n.t(key, params);
    const editorBase = () => root.prksEditorBase ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./editor-base.js') : null);
    const BASE_TEXTS = {
        loading: 'sync.roleEditor.loading', loadFailed: 'sync.roleEditor.loadFailed', unavailable: 'sync.roleEditor.unavailable',
    };
    const missingText = state => editorBase().missingText(state, BASE_TEXTS);

    function panelOf() { return document.getElementById('panel-content'); }

    /* Looked up at use: tests may load the core after this file. */
    function reconcileCore() {
        return root.prksSyncReconcile ||
            (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./sync-reconcile.js') : null);
    }
    const operationOrder = op => typeof root.prksOfflineOperationOrder === 'function'
        ? root.prksOfflineOperationOrder(op) : null;

    /* The relationship state read just before each corrective Work answer,
     * keyed by that answer: its revisions never run ahead of those roles. */
    const readScopes = new WeakMap();

    /* Fresh, never joined: an older in-flight GET could hold the roles from
     * before another device's save. */
    async function correctiveRead(workId) {
        const fresh = { requestPolicy: { dedupe: false } };
        let scopes = null;
        try {
            const state = await root.prksOfflineReadEntity('work-people-state', workId,
                '/api/works/' + encodeURIComponent(workId) + '/people-state',
                Object.assign({ validate: shape(workId) }, fresh));
            scopes = state && state.source === 'server' && state.value ? state.value.scopes : null;
        } catch (_) {
            scopes = null;
        }
        const read = await root.prksOfflineReadEntity('work', workId,
            '/api/works/' + encodeURIComponent(workId),
            Object.assign({ validate: value => !!value && value.id === workId }, fresh));
        if (read && read.value && typeof read.value === 'object' && scopes) readScopes.set(read.value, scopes);
        return read;
    }

    /* Repaint the mounted panel with the corrected roles, and move each base
     * to the revision read with them unless it already holds a later one. */
    function adoptRoles(ctx, workId, own) {
        const state = ctx.getResource('workRoleEditor');
        if (!state || !live(ctx, state) || state.workId !== workId) return;
        const scopes = readScopes.get(own);
        if (scopes && state.observed) {
            const next = state.observed.scopes.slice();
            scopes.forEach(scope => {
                const at = next.findIndex(s => s.person_id === scope.person_id && s.role_type === scope.role_type);
                if (at === -1) next.push(scope);
                else if (next[at].revision < scope.revision) next[at] = scope;
            });
            state.observed = Object.assign({}, state.observed, { scopes: next });
        }
        void safePaint(ctx, state);
    }

    /* One role ACK into this owner's Work under `applyOwnerAck`. An unproven
     * Work takes only its roles from a fresh read, so another family's newer
     * value on the held Work survives. */
    function applyRoleAck(ctx, ack, op, heldRevision) {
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
            agrees: work => !root.prksPatchWorkDetailRoles(work, ack) ||
                JSON.stringify(root.prksPatchWorkDetailRoles(work, ack)) === JSON.stringify(work),
            patch: work => root.prksPatchWorkDetailRoles(work, ack) || Object.assign({}, work),
            read: () => correctiveRead(ack.work_id),
            merge: (held, read) => Object.assign({}, held, { roles: read.roles }),
            adopted: (_value, _fresh, own) => adoptRoles(ctx, ack.work_id, own),
            correction: { scope: ctx, entity: ack.work_id, family: 'work-roles', part: 'roles' },
        });
    }

    function live(ctx, state) {
        return ctx && !ctx.destroyed && ctx.generation === state.generation &&
            ctx.getEntity('work') && ctx.getEntity('work').id === state.workId &&
            ctx.getResource('workRoleEditor') === state;
    }
    function owns(ctx, state) {
        return live(ctx, state) && root.prksRightPanelOwnedBy(ctx) &&
            root.prksOwnerTabIsFocused(ctx);
    }

    function shape(workId) {
        return value => !!value && typeof value === 'object' && value.work_id === workId &&
            Array.isArray(value.scopes) && value.scopes.every(scope => scope &&
                typeof scope.person_id === 'string' && typeof scope.role_type === 'string' &&
                Number.isSafeInteger(scope.revision) && typeof scope.present === 'boolean');
    }

    /**
     * The base for one element, from the projection plus the Work's own links.
     *
     * The projection carries revisions and tombstones; the credit name lives on
     * the Work record, which already has it. Reading the state from one place
     * and the revision from another is deliberate -- duplicating Person data
     * into a second cached projection would double what every read costs for
     * values the client already holds.
     */
    function baseFor(state, work, personId, roleType) {
        if (!state.observed) return null;
        const scope = state.observed.scopes.find(s =>
            s.person_id === personId && s.role_type === roleType);
        const revision = scope ? scope.revision : 0;
        const links = Array.isArray(work && work.roles) ? work.roles : [];
        const link = links.find(r => String((r && (r.person_id || r.id)) || '') === personId &&
            r.role_type === roleType);
        if (!link) return { state: null, revision };
        return {
            state: String(link.credit_name == null ? '' : link.credit_name).trim(),
            revision,
        };
    }

    function readBase(ctx, state) {
        return editorBase().reading(state, () => void safePaint(ctx, state), () => readObserved(ctx, state));
    }

    async function readObserved(ctx, state) {
        const readVersion = state.readVersion = (state.readVersion || 0) + 1;
        try {
            /* Pending CREATE_WORK: no people-state row on the server yet.
             * Seed an empty projection so the panel does not 404. */
            let pendingCreate = false;
            if (typeof root.prksPendingWorkCreates === 'function' &&
                root.prksSync && root.prksSync.store &&
                typeof root.prksSync.store.listOperations === 'function') {
                try {
                    const ops = await root.prksSync.store.listOperations();
                    pendingCreate = root.prksPendingWorkCreates(ops).some(
                        op => op && op.entity_id === state.workId);
                } catch (_e) { pendingCreate = false; }
            }
            if (!live(ctx, state) || readVersion !== state.readVersion) return;
            if (pendingCreate) {
                state.observed = { work_id: state.workId, scopes: [] };
                return;
            }
            const result = await root.prksOfflineReadEntity('work-people-state', state.workId,
                '/api/works/' + encodeURIComponent(state.workId) + '/people-state',
                { validate: shape(state.workId) });
            if (!live(ctx, state) || readVersion !== state.readVersion) return;
            /* "Not read" is not "revision 0" for every element. Saving against
             * a base this session could not establish would overwrite a
             * decision it never saw, so the control stays disabled instead. */
            state.observed = result && result.source !== 'unavailable' && result.value
                ? result.value : null;
        } catch (_) {
            if (!live(ctx, state)) return;
            state.observed = null;
        }
    }

    /**
     * An acknowledgement moves the base the NEXT edit on that element is
     * measured against. Without it a second change is created against the
     * revision the first already superseded, and the user conflicts with their
     * own previous edit on a link nobody else touched.
     */
    function acceptAck(ctx, state, ack, op) {
        if (!live(ctx, state) || ack.work_id !== state.workId) return;
        if (!Number.isSafeInteger(ack.server_revision) || !state.observed) return;
        const held = state.observed.scopes.find(s =>
            s.person_id === ack.person_id && s.role_type === ack.role_type);
        /* The tab's own Work is what the panel renders from, and the cache
         * reconciliation cannot reach it. Patched through the SAME helper, so
         * the panel and the cached Work cannot disagree about this link. */
        if (applyRoleAck(ctx, ack, op, held ? held.revision : null) === 'superseded') return;
        const scopes = state.observed.scopes.filter(s => s !== held);
        scopes.push({ person_id: ack.person_id, role_type: ack.role_type,
            revision: ack.server_revision, present: !!ack.present });
        state.observed = Object.assign({}, state.observed, { scopes });
    }

    function statusText(operations) {
        if (operations.some(o => o.status === 'conflict')) return T('sync.roleEditor.conflict');
        if (operations.some(o => o.status === 'syncing')) return T('sync.editor.syncing');
        if (operations.length) return root.prksUnsentStatus(operations);
        return T('sync.editor.allSynced');
    }

    async function paint(ctx, state) {
        if (!live(ctx, state)) return;
        const paintVersion = state.paintVersion = (state.paintVersion || 0) + 1;
        const rows = await root.prksRefreshPendingWorkRoles();
        if (!live(ctx, state) || paintVersion !== state.paintVersion) return;
        state.operations = root.prksWorkRoleOperations(rows, state.workId);
        root.prksRefreshWorkHeader?.(ctx, ctx.getEntity('work'));
        if (!owns(ctx, state)) return;
        const panel = panelOf();
        if (!panel) return;

        const host = panel.querySelector('.work-linked-persons-by-role');
        const effective = root.prksEffectiveWorkDetailRoles(ctx.getEntity('work'));
        /* View mode publishes through the owned read. Tags and other modes
         * keep the classic host: that helper returns false and must not
         * swallow the chip update. */
        const refreshed = !state.editable && owns(ctx, state) &&
            typeof root.prksRefreshOwnedWorkPanelRead === 'function' &&
            root.prksRefreshOwnedWorkPanelRead(ctx, ctx.getEntity('work')) === true;
        if (!refreshed && host && typeof root.buildWorkLinkedPersonsHtml === 'function') {
            const html = root.buildWorkLinkedPersonsHtml(effective, { editable: state.editable });
            if (host.innerHTML !== html) host.innerHTML = html;
        }
        const editable = !!state.observed;
        const linkButton = panel.querySelector('.work-link-person-btn');
        if (linkButton) {
            linkButton.disabled = !editable;
            linkButton.title = editable ? T('sync.roleEditor.link') : missingText(state);
        }
        const status = panel.querySelector('[data-prks-role="work-people-sync"]');
        if (status) {
            status.textContent = state.error ||
                (editable ? statusText(state.operations) : missingText(state));
        }
    }

    function safePaint(ctx, state) { return paint(ctx, state).catch(() => {}); }

    /**
     * Warm park drops the non-suspendable editor sessions, and with them the
     * listeners that copy an acknowledgement onto this tab's Work. The pending
     * overlay then retires while the entity stays stale, and resume rebuilds
     * the editor from that stale Work.
     *
     * This subscription is owner-scoped: registerCleanup survives warm suspend
     * and dies with the tab. While an editor session is mounted it owns both
     * the observed base and the entity, so this path only patches the entity
     * when that session is absent. It does not paint and it is not a registry
     * slot.
     */
    function applyParkedWorkAcknowledgement(ctx, event) {
        if (!ctx || ctx.destroyed || (!ctx.mounted && !ctx.suspended)) return;
        if (!event || !event.acknowledged || !event.operation) return;
        const ack = event.acknowledged;
        const op = event.operation;
        if ((root.PRKS_WORK_ROLE_OPERATION_TYPES || []).indexOf(op) !== -1) {
            if (ctx.getResource('workRoleEditor')) return;
            if (!Number.isSafeInteger(ack.server_revision) || typeof root.prksPatchWorkDetailRoles !== 'function') return;
            applyRoleAck(ctx, ack, event.op, null);
            return;
        }
        if (op === 'ADD_WORK_TAG' || op === 'REMOVE_WORK_TAG') {
            if (ctx.getResource('workTagEditor')) return;
            if (typeof root.prksApplyWorkTagEntityAck === 'function') root.prksApplyWorkTagEntityAck(ctx, ack, event.op);
            return;
        }
        // No editor session applies this one: a tag's name belongs to no single Work.
        if (op === 'SET_TAG_FIELD') {
            const named = root.prksWithAcknowledgedTagField?.(ctx.getEntity('work'), ack);
            if (named) ctx.setEntity('work', named);
            return;
        }
        if (op === 'SET_WORK_FOLDER') {
            if (typeof root.prksApplyWorkFolderEntityAck === 'function') void root.prksApplyWorkFolderEntityAck(ctx, ack, event.op);
            return;
        }
        if (op === 'SET_WORK_PLAYLIST') {
            if (typeof root.prksApplyWorkPlaylistEntityAck === 'function') void root.prksApplyWorkPlaylistEntityAck(ctx, ack, event.op);
            return;
        }
        if (op === 'SET_WORK_SOURCE') {
            if (ctx.getResource('workSourceEditor')) return;
            if (typeof root.prksApplyWorkSourceEntityAck === 'function') root.prksApplyWorkSourceEntityAck(ctx, ack, event.op);
            return;
        }
        if (op === 'SET_WORK_METADATA_FIELD') {
            if (ctx.getResource('workMetadataEditor')) return;
            const effective = typeof root.prksEffectiveMetadataAck === 'function'
                ? root.prksEffectiveMetadataAck(ack, event.op)
                : ack;
            if (typeof root.prksApplyWorkMetadataEntityAck === 'function') {
                root.prksApplyWorkMetadataEntityAck(ctx, effective, event.op);
            }
        }
    }

    function bindOwnerWorkAcknowledgement(ctx) {
        if (!ctx || ctx.destroyed || ctx.__prksWorkEntityAck) return;
        if (typeof ctx.registerCleanup !== 'function') return;
        if (!root.prksSync || typeof root.prksSync.subscribe !== 'function') return;
        const stop = root.prksSync.subscribe(function (event) {
            applyParkedWorkAcknowledgement(ctx, event);
        });
        ctx.__prksWorkEntityAck = true;
        ctx.registerCleanup(function () {
            ctx.__prksWorkEntityAck = false;
            if (typeof stop === 'function') stop();
        });
    }

    function mount(ctx, workId, options) {
        if (!ctx || !root.prksSync) return;
        let state = ctx.getResource('workRoleEditor');
        if (!state || state.workId !== workId || state.generation !== ctx.generation) {
            /* Capture the ticket before subscriptions or async prepare.
             * setResource would mint a later ticket. A rejected registration
             * does not subscribe, paint, prepare, or mutate this owner. */
            const ticket = typeof ctx.resourceTicket === 'function' ? ctx.resourceTicket() : null;
            const next = { workId, generation: ctx.generation, operations: [], observed: null,
                error: null, editable: !!(options && options.editable) };
            const stops = { sync: null, connectivity: null };
            const attached = typeof ctx.registerResource === 'function'
                ? ctx.registerResource(ticket, {
                    kind: 'workRoleEditor',
                    value: next,
                    suspendable: false,
                    dispose: function () {
                        if (stops.sync) stops.sync();
                        if (stops.connectivity) stops.connectivity();
                    },
                })
                : 'rejected';
            if (attached === 'rejected') return;
            stops.sync = root.prksSync.subscribe(event => {
                if (event && event.operation &&
                    (root.PRKS_WORK_ROLE_OPERATION_TYPES || []).indexOf(event.operation) === -1) {
                    return;
                }
                if (event && event.acknowledged) acceptAck(ctx, next, event.acknowledged, event.op);
                void safePaint(ctx, next);
            });
            stops.connectivity = root.prksOfflineRuntimeSubscribe(() => {
                if (!next.observed && root.prksOfflineRuntimeState() === 'online') {
                    void readBase(ctx, next).then(() => safePaint(ctx, next));
                    return;
                }
                void safePaint(ctx, next);
            });
            bindOwnerWorkAcknowledgement(ctx);
            next.preparing = readBase(ctx, next).then(() => safePaint(ctx, next));
            return;
        }
        state.editable = !!(options && options.editable);
        void safePaint(ctx, state);
    }

    /**
     * Save one element's desired state.
     *
     * `desired` is null (unlinked) or the credit name (linked; '' means no
     * override). `person` is what the detail panel needs to render the link
     * before any acknowledgement carries it. `newPerson` is created with the
     * link, in one local transaction.
     */
    /**
     * The base for any Work, whether or not an editor is mounted for it.
     *
     * The role modal links a Person to a Work chosen INSIDE the modal, which
     * need not be the one on screen -- and that is the same semantic action as
     * the panel's Link button. One save path serves both, or the same decision
     * would be durable on one surface and a direct POST on the other.
     */
    async function baseForAnyWork(workId, personId, roleType) {
        const [stateResult, workResult] = await Promise.all([
            root.prksOfflineReadEntity('work-people-state', workId,
                '/api/works/' + encodeURIComponent(workId) + '/people-state',
                { validate: shape(workId) }),
            root.prksOfflineReadEntity('work', workId,
                '/api/works/' + encodeURIComponent(workId), {}),
        ]);
        const usable = stateResult && stateResult.source !== 'unavailable' && stateResult.value &&
            workResult && workResult.source !== 'unavailable' && workResult.value;
        if (!usable) return null;
        return baseFor({ observed: stateResult.value }, workResult.value, personId, roleType);
    }

    async function save(workId, personId, roleType, desired, person, work, still, newPerson) {
        if (!root.prksSync) return { code: 'unavailable' };
        if (desired !== null && typeof desired !== 'string') return { code: 'unavailable' };
        if (desired !== null &&
            root.prksWorkFieldUtf8Bytes(desired) > root.PRKS_MAX_CREDIT_NAME_BYTES) {
            return { code: 'too-long' };
        }
        const ctx = root.prksGetFocusedTabContext ? root.prksGetFocusedTabContext() : null;
        const state = ctx && ctx.getResource('workRoleEditor');
        const mounted = state && live(ctx, state) && state.workId === workId;
        let base = null;
        if (mounted) {
            if (state.preparing) await state.preparing;
            if (state.observed) base = baseFor(state, ctx.getEntity('work'), personId, roleType);
        } else {
            base = await baseForAnyWork(workId, personId, roleType);
        }
        if (!base) return { code: 'unavailable' };
        if (mounted && !live(ctx, state)) return { code: 'unavailable' };
        const panel = panelOf();
        if (mounted && panel && panel.dataset.prksOwnerTabId &&
            panel.dataset.prksOwnerTabId !== String(ctx.tabId)) return { code: 'unavailable' };
        /* Unmounted modal saves have no editor session. The captured opener
         * is rechecked after the base read, immediately before the write.
         * `stale` is not an unprepared base: Create Link must not show the
         * offline-prep copy for an opener that has already moved on. */
        if (typeof still === 'function' && !still()) return { code: 'stale' };
        const known = person || (root.prksFindPersonInCache ? root.prksFindPersonInCache(personId) : null);
        const step = { kind: 'role', id: workId, part: personId, role: roleType, after: desired,
            context: known ? { person: { id: personId, first_name: known.first_name || '', last_name: known.last_name || '' } } : null };
        /* Asked for before the write and awaited after it: the queue answers in order, and the write does not wait. */
        const before = root.prksValueBeforeChange && root.prksValueBeforeChange(step, base.state);
        try {
            step.revision = base.revision;
            step.saved = await root.prksSync.store.saveWorkPersonRole(workId,
                { person_id: personId, role_type: roleType, state: desired },
                base, (person || work) ? { person: person || undefined, work: work || undefined } : null,
                newPerson || null);
        } catch (error) {
            /* Named codes, never one bucket. `dependency-failed` is not a
             * failure of THIS save at all -- the link is fine, the Person it
             * names is the thing the server refused -- and "Could not create
             * link" would send the user looking in the wrong place. */
            const code = error && error.prksLocalStoreCode;
            if (code === 'scope_busy') return { code: 'busy' };
            if (code === 'dependency_failed') return { code: 'dependency-failed' };
            return { code: 'failed' };
        }
        if (mounted && live(ctx, state)) {
            state.error = null;
            await safePaint(ctx, state);
        }
        root.prksSync.changed();
        Object.assign(step, await before);
        const key = desired === null ? 'undo.change.personUnlinked'
            : step.before === null ? 'undo.change.personLinked' : 'undo.change.personCredit';
        if (root.prksShowChange) root.prksShowChange({ text: T(key), steps: [step] });
        return { code: 'saved' };
    }

    root.prksMountWorkRoleEditor = mount;
    root.prksSaveWorkPersonRoleDurably = save;
    root.prksWorkPersonRoleBase = baseForAnyWork;
    root.prksBindOwnerWorkAcknowledgement = bindOwnerWorkAcknowledgement;
})(typeof window === 'undefined' ? globalThis : window);
