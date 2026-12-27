function escapeHtmlGroup(s) {
    if (typeof window.prksEscapeHtml === 'function') return window.prksEscapeHtml(s);
    if (s == null) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* No connectivity gating in this file any more.
 *
 * Creating a group, renaming it, moving it, deleting it and changing who is in
 * it are all durable intents now, so a cached Group page is exactly as usable
 * as a connected one -- the same feature, not two. What can still stop a save
 * is not knowing this group's revisions, which is a fact about this device's
 * cache rather than about the network. Those revisions are pinned when Edit
 * opens (`prksReadPersonGroupEditPin`), so a Save is measured against what the
 * form showed and a change saved elsewhere meanwhile is a conflict, not
 * silently overwritten (#783).
 */

/** Pins the edit base when Edit opens. Null when the revisions cannot be read here. */
async function prksReadPersonGroupEditPin(groupId, shown) {
    try {
        const ops = typeof prksDurableOperationsOrNone === 'function'
            ? await prksDurableOperationsOrNone() : [];
        return await prksPinPersonGroupEditBase(groupId, shown, ops);
    } catch (_e) {
        return null;
    }
}

function prksPersonGroupEditPin(ctx, groupId, session) {
    const pin = ctx && ctx.ui ? ctx.ui.personGroupEditPin : null;
    if (!pin || pin.groupId !== String(groupId) || pin.session !== session) return null;
    return pin.base;
}

/**
 * What this device believes the parent should be, as an id.
 *
 * The combobox writes an id; a free-typed name is resolved against the
 * EFFECTIVE catalogue, which includes groups created on this device and not
 * yet sent. A name that matches nothing is a parent this save still has to
 * create. That creation commits with the Group update, so a refused update
 * cannot leave the parent queued on its own.
 *
 * Returns `{id}` for an existing parent or top level, `{create}` when the
 * name is new, or undefined when the edit session is gone. A new parent is
 * not stored here: the Group field save creates it in the same transaction.
 */
async function prksMatchPersonGroupParent(parentId, parentName, selfId, stillOwns) {
    const dropped = () => typeof stillOwns === 'function' && !stillOwns();
    const typed = String(parentName || '').trim();
    // Both answers are known without reading anything. The catalogue read
    // below goes through the ordinary read-through, which offline has to let a
    // request fail before the cache answers -- so it is worth not doing.
    if (String(parentId || '').trim()) return { id: String(parentId).trim() };
    if (!typed) return { id: '' };
    if (dropped()) return undefined;
    const catalogue = typeof prksEffectivePersonGroupCatalogue === 'function'
        ? await prksEffectivePersonGroupCatalogue() : [];
    if (dropped()) return undefined;
    const label = row => (row && String(row.name || '')).toLowerCase();
    const match = (catalogue || []).find(row => row && row.id !== selfId &&
        (label(row) === typed.toLowerCase() ||
            prksGroupRowLabel(row, catalogue).toLowerCase() === typed.toLowerCase()));
    if (match) return dropped() ? undefined : { id: match.id };
    if (dropped()) return undefined;
    return { create: { name: typed, description: '' } };
}

/**
 * Resolve a parent id, creating a brand-new group when the name is new.
 *
 * The new-group modal uses this. Reparenting an existing group does not:
 * that creation has to commit with the field update or not at all.
 *
 * Returns the id, '' for "top level", or undefined when it was refused.
 */
async function prksResolvePersonGroupParent(parentId, parentName, selfId, stillOwns) {
    const dropped = () => typeof stillOwns === 'function' && !stillOwns();
    const matched = await prksMatchPersonGroupParent(parentId, parentName, selfId, stillOwns);
    if (matched === undefined) return undefined;
    if (!matched.create) return matched.id;
    try {
        const created = await prksCreatePersonGroupDurably(matched.create, stillOwns);
        if (dropped()) return undefined;
        if (!created || !created.entity_id) {
            await prksAlertMessage(prksPersonGroupSaveMessage(
                { prksLocalStoreCode: 'invalid_envelope' }, 'createParent'),
                prksI18n.t('common.dialogTitle.couldNotSave'));
            return undefined;
        }
        return created.entity_id;
    } catch (error) {
        if (dropped() || (error && error.prksLocalStoreCode === 'ownership_lost')) return undefined;
        await prksAlertMessage(prksPersonGroupSaveMessage(error, 'createParent'),
            prksI18n.t('common.dialogTitle.couldNotSave'));
        return undefined;
    }
}

const PRKS_PERSON_GROUP_ACTION_FAILED = Object.freeze({
    createParent: 'personGroups.save.createParentFailed',
    membership: 'personGroups.save.membershipFailed',
    save: 'personGroups.save.saveFailed',
    delete: 'personGroups.save.deleteFailed',
    create: 'personGroups.save.createFailed',
});

/**
 * One message per refusal the store can produce. Never a generic bucket.
 * `action` is a key of PRKS_PERSON_GROUP_ACTION_FAILED.
 */
function prksPersonGroupSaveMessage(error, action) {
    switch (error && error.prksLocalStoreCode) {
        case 'scope_busy':
            return prksI18n.t('personGroups.save.scopeBusy');
        case 'dependency_failed':
            return String(error.message || prksI18n.t('personGroups.save.dependencyFailed'));
        case 'entity_deleted':
            return prksI18n.t('personGroups.save.entityDeleted');
        case 'pending_elsewhere':
            return prksI18n.t('personGroups.save.pendingElsewhere');
        case 'invalid_envelope':
            return String(error.message || prksI18n.t('personGroups.save.invalid'));
        default:
            return prksI18n.t(PRKS_PERSON_GROUP_ACTION_FAILED[action]);
    }
}

/** Another edit or delete got there first: the editor shows it as a conflict. */
function prksPersonGroupRefusalKind(error) {
    const code = error && error.prksLocalStoreCode;
    return code === 'pending_elsewhere' || code === 'entity_deleted' ? 'conflict' : 'error';
}

/**
 * Add or remove one membership durably. Returns true when it was recorded.
 *
 * `quiet` suppresses the message: a caller changing SEVERAL pairs at once --
 * the Person editor saves a whole selection -- reports one refusal rather than
 * one dialog per pair. It takes each change in `onChange` and tells them all
 * in one message.
 */
async function prksSetPersonGroupMembership(groupId, personId, present, quiet, stillOwns, onChange) {
    const say = async (message, title) => {
        if (!quiet) await prksAlertMessage(message, title);
        return false;
    };
    const dropped = () => typeof stillOwns === 'function' && !stillOwns();
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    if (dropped()) return false;
    const observed = await prksAcknowledgedPersonGroupMembership(
        groupId, personId, ops, stillOwns);
    if (dropped() || (observed && observed.prksOwnershipLost)) return false;
    if (!observed) {
        return await say(
            'This group\u2019s members cannot be changed offline yet. Open it once while '
            + 'connected to PRKS so its synchronization state is prepared.', 'Unavailable');
    }
    const step = { kind: 'member', id: groupId, part: personId, after: !!present };
    /* Asked for before the write and awaited after it: the queue answers in order, and the write does not wait. */
    const before = window.prksValueBeforeChange?.(step, observed.present);
    try {
        step.revision = observed.revision;
        step.saved = await prksSetPersonGroupMemberDurably(groupId, personId, present, observed, stillOwns);
    } catch (error) {
        if (dropped()) return false;
        return await say(
            prksPersonGroupSaveMessage(error, 'membership'), prksI18n.t('common.dialogTitle.couldNotSave'));
    }
    Object.assign(step, await before);
    if (onChange) onChange(step);
    else window.prksShowChange?.({ text: prksI18n.t(present ? 'undo.change.memberAdded' : 'undo.change.memberRemoved'), steps: [step] });
    if (dropped()) return false;
    return true;
}

function groupPathLabel(groupId, byId) {
    const parts = [];
    let cur = byId.get(groupId);
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
        guard.add(cur.id);
        parts.unshift(cur.name);
        cur = cur.parent_id ? byId.get(cur.parent_id) : null;
    }
    return parts.join(' → ');
}

function prksGroupRowLabel(g, allList, byId = new Map((allList || []).map((x) => [x.id, x]))) {
    const path = groupPathLabel(g.id, byId);
    return path === g.name ? g.name : `${g.name} (${path})`;
}

/* The Group catalogue every picker and label reads, through the offline
 * read-through and with this device's pending intent applied: a group created
 * here and not yet sent is a real group, and a picker that could not offer it
 * would make offline creation useless the moment it succeeded. */
async function prksEnsureAllGroupsCache() {
    window.allGroups = typeof prksEffectivePersonGroupCatalogue === 'function'
        ? await prksEffectivePersonGroupCatalogue()
        : await fetchPersonGroups();
    return window.allGroups || [];
}

/**
 * Parent selection stores an id for Save. A profile pick instead adds an
 * existing group to the live draft immediately, without creating a group.
 */
function prksBindGroupSearchComboboxElements(input, results, { hidden, excludedIds, isLive, onPick }) {
    if (!input || !results || (!hidden && !onPick)) return;
    let request = 0;
    let reopenOnClick = false;

    function renderList() {
        const list = window.allGroups || [];
        const byId = new Map(list.map((x) => [x.id, x]));
        const excluded = excludedIds();
        const query = input.value;
        const val = prksNameFilterKey(query);
        results.innerHTML = '';
        const choices = [];
        for (const g of list) {
            if (excluded.has(String(g.id))) continue;
            const label = prksGroupRowLabel(g, list, byId);
            if (!val || prksKeyHas(prksNameFilterKey(label), val)) choices.push({ g, label });
        }
        for (const { g, label } of prksSpelledFirst(choices, query, (choice) => choice.g.name || '').slice(0, 80)) {
            const div = document.createElement('div');
            div.className = 'result-item';
            div.textContent = label;
            div.onmousedown = (e) => {
                if (e.button !== 0 || !isLive() || input.disabled) return;
                e.preventDefault();
                // A pointer event can still target a row from the previous query.
                if (input.value !== query) return;
                request++;
                reopenOnClick = true;
                if (onPick) onPick(g.id, g.name);
                else {
                    hidden.value = g.id;
                    input.value = label;
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                }
                prksHideInlineComboboxResults(results);
            };
            results.appendChild(div);
        }
        if (!results.childElementCount) {
            const match = onPick && prksPersonEditFindGroupByNameInsensitive(query, list);
            const message = !onPick ? prksI18n.t('personGroups.detail.parentNoMatch')
                : match && excluded.has(String(match.id)) ? prksI18n.t('personGroups.chips.selected')
                : prksI18n.t('personGroups.chips.noMatch');
            results.innerHTML = '<div class="result-item no-results">' + escapeHtmlGroup(message) + '</div>';
        }
        if (typeof prksShowInlineComboboxResults === 'function') {
            prksShowInlineComboboxResults(input, results);
        } else {
            results.classList.remove('hidden');
        }
    }

    function refresh() {
        if (!isLive() || input.disabled) return;
        reopenOnClick = false;
        const current = ++request;
        void prksEnsureAllGroupsCache().then(() => {
            if (current === request && isLive() && !input.disabled) renderList();
        });
    }

    input.onfocus = refresh;
    input.oninput = () => {
        if (hidden) hidden.value = '';
        // A profile result is a one-click action. Retire it immediately so
        // it cannot offer a tap that the stale-query guard will discard.
        if (onPick) results.replaceChildren();
        refresh();
    };
    if (onPick) {
        // Picking keeps the field focused. Tapping it again reopens the list.
        input.onclick = () => {
            if (reopenOnClick) refresh();
        };
    }
    input.onkeydown = (event) => {
        if (event.key === 'Escape') {
            request++;
            reopenOnClick = true;
        }
    };
    input.onblur = () => {
        request++;
        setTimeout(() => {
            // A refocus within the delay reopened the list; this stale blur must not close it.
            if (document.activeElement === input) return;
            if (isLive()) prksHideInlineComboboxResults(results);
        }, 200);
    };
}

function prksPersonGroupRouteStill(ctx, groupId) {
    if (!ctx || ctx.destroyed) return false;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || route.name !== 'person-group-detail') return false;
    const routeId = route.params && route.params.groupId;
    if (String(routeId || '') !== String(groupId)) return false;
    /* beginRoute clears the entity before the same-group record is read back.
     * A missing entity is that gap. A different entity means the pane moved on. */
    const live = ctx.getEntity && ctx.getEntity('personGroup');
    if (live && String(live.id) !== String(groupId)) return false;
    return true;
}

function prksPersonGroupEditSessionStill(ctx, groupId, session) {
    if (!prksPersonGroupRouteStill(ctx, groupId) || !ctx.ui || !ctx.ui.personGroupEditing) return false;
    return ctx.ui.personGroupEditSession === session;
}

function prksPersonGroupMemberSessionStill(ctx, groupId, session) {
    if (!prksPersonGroupRouteStill(ctx, groupId) || !ctx.ui || !ctx.ui.personGroupMembersEditing) return false;
    return ctx.ui.personGroupMemberSession === session;
}

function prksBumpPersonGroupEditSession(ctx) {
    if (!ctx) return 0;
    if (!ctx.ui) ctx.ui = {};
    const next = (typeof ctx.ui.personGroupEditSession === 'number' ? ctx.ui.personGroupEditSession : 0) + 1;
    ctx.ui.personGroupEditSession = next;
    return next;
}

function prksBumpPersonGroupMemberSession(ctx) {
    if (!ctx) return 0;
    if (!ctx.ui) ctx.ui = {};
    const next = (typeof ctx.ui.personGroupMemberSession === 'number' ? ctx.ui.personGroupMemberSession : 0) + 1;
    ctx.ui.personGroupMemberSession = next;
    return next;
}

function prksFocusedPersonGroupContext() {
    return typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
}

function prksPersonGroupActionContext(owner) {
    if (owner && owner.tabId) return owner;
    return prksFocusedPersonGroupContext();
}

function prksRefreshPersonGroupMain(ctx) {
    const owner = ctx || prksFocusedPersonGroupContext();
    if (!owner || !owner.root || owner.destroyed) return;
    const route = owner.lastResolvedRoute || owner.route;
    if (!route || route.name !== 'person-group-detail') return;
    const groupId = route.params && route.params.groupId ? String(route.params.groupId) : '';
    const group = owner.getEntity && owner.getEntity('personGroup');
    if (!group || String(group.id) !== groupId) return;
    prksPresentVueRoute(owner, owner.root, 'person-group-detail', {
        availability: 'ready',
        group: group,
        groupId: groupId,
        editing: !!(owner.ui && owner.ui.personGroupEditing),
        membersEditing: !!(owner.ui && owner.ui.personGroupMembersEditing),
        generation: owner.generation,
    });
}

function prksRetainPersonGroupEditAcrossRefresh(ctx, keepEditing, keepMembers) {
    if (!ctx || !ctx.ui) return;
    ctx.ui.personGroupEditing = !!keepEditing;
    ctx.ui.personGroupMembersEditing = keepEditing ? false : !!keepMembers;
    if (!keepEditing) {
        ctx.ui.personGroupFieldBaseline = null;
        ctx.ui.personGroupEditPin = null;
    }
}
window.prksRetainPersonGroupEditAcrossRefresh = prksRetainPersonGroupEditAcrossRefresh;
window.prksRefreshPersonGroupMain = prksRefreshPersonGroupMain;

function prksRememberPersonGroupIndexCreate(owner) {
    const ctx = owner && owner.tabId
        ? owner
        : prksFocusedPersonGroupContext();
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    const onIndex = !!(route && route.name === 'people-groups');
    window.__prksPersonGroupIndexCreateOrigin = ctx && ctx.tabId && onIndex
        ? {
            tabId: String(ctx.tabId),
            generation: typeof ctx.generation === 'number' ? ctx.generation : null,
        }
        : null;
}

function prksClearPersonGroupIndexCreateOrigin() {
    window.__prksPersonGroupIndexCreateOrigin = null;
    window.__prksPersonGroupIndexCreateArmed = false;
}

function prksOpenNewGroupModalFromGroupsPage(owner) {
    prksRememberPersonGroupIndexCreate(owner);
    window.__prksPersonGroupIndexCreateArmed = true;
    if (typeof openModal === 'function') openModal('group-modal');
}

function prksTakePersonGroupCreateNavigation() {
    const origin = window.__prksPersonGroupIndexCreateOrigin || null;
    window.__prksPersonGroupIndexCreateOrigin = null;
    window.__prksPersonGroupIndexCreateArmed = false;
    if (!origin || !origin.tabId) return { mode: 'unscoped' };
    const ctx = typeof prksGetTabContext === 'function' ? prksGetTabContext(origin.tabId) : null;
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    if (!ctx || ctx.destroyed || !route || route.name !== 'people-groups') return { mode: 'stale' };
    return { mode: 'owner', tabId: String(ctx.tabId) };
}
window.prksOpenNewGroupModalFromGroupsPage = prksOpenNewGroupModalFromGroupsPage;
window.prksTakePersonGroupCreateNavigation = prksTakePersonGroupCreateNavigation;
window.prksClearPersonGroupIndexCreateOrigin = prksClearPersonGroupIndexCreateOrigin;

/* A record read from the server only, for an Edit refused as changed
 * elsewhere: the cache-first read would hand back the held version the
 * refusal was about. Null when the server is out of reach. */
async function prksFreshPersonGroupRecordFor(groupId) {
    let fresh = null;
    try {
        if (typeof prksOfflineReadEntity === 'function') {
            const result = await prksOfflineReadEntity('person-group', groupId,
                '/api/person-groups/' + encodeURIComponent(groupId),
                { domain: typeof PRKS_PERSON_GROUPS_DOMAIN === 'string' ? PRKS_PERSON_GROUPS_DOMAIN : undefined,
                    validate: value => typeof prksIsPersonGroupShape !== 'function' ||
                    prksIsPersonGroupShape(value, groupId) });
            fresh = result && result.source === 'server' ? result.value : null;
        }
    } catch (_e) { fresh = null; }
    if (!fresh) return null;
    return typeof prksEffectivePersonGroupRecord === 'function'
        ? await prksEffectivePersonGroupRecord(fresh) : fresh;
}

/* An older read may hold an edit the server has since refused, so it never
 * paints over a newer repaint that painted. A newer one that gave up does not
 * stop it. */
const prksPersonGroupRepaintStarted = new WeakMap();
const prksPersonGroupRepaintPainted = new WeakMap();

async function prksRerenderPersonGroupDetail(ctx, groupId, options) {
    if (!ctx || ctx.destroyed) return;
    const live = ctx.getEntity ? ctx.getEntity('personGroup') : null;
    if (!live || String(live.id) !== String(groupId)) return;
    const generation = ctx.generation;
    const sequence = (prksPersonGroupRepaintStarted.get(ctx) || 0) + 1;
    prksPersonGroupRepaintStarted.set(ctx, sequence);
    const fresh = !!(options && options.fresh);
    const group = fresh
        ? await prksFreshPersonGroupRecordFor(groupId)
        : (typeof prksPersonGroupRecordFor === 'function' ? await prksPersonGroupRecordFor(groupId) : null);
    if (!group || ctx.destroyed || ctx.generation !== generation) return;
    const stillLive = ctx.getEntity ? ctx.getEntity('personGroup') : null;
    if (!stillLive || String(stillLive.id) !== String(groupId)) return;
    if (sequence <= (prksPersonGroupRepaintPainted.get(ctx) || 0)) return 'superseded';
    prksPersonGroupRepaintPainted.set(ctx, sequence);
    if (fresh && ctx.ui && ctx.ui.personGroupStale === String(groupId)) {
        ctx.ui.personGroupStale = null;
        ctx.ui.personGroupEditNotice = null;
    }
    ctx.setEntity('personGroup', group);
    prksRefreshPersonGroupMain(ctx);
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
    if (typeof prksRefreshMountedPersonSurfaces === 'function') prksRefreshMountedPersonSurfaces();
    return true;
}

/* After a pending_elsewhere refusal the effective record on this device
 * already holds the other tab's edit, so no server read is needed. Edit
 * waits for this read, or it pins the record the form refused. */
function prksRepaintPersonGroupLocally(ctx, groupId) {
    const id = String(groupId);
    const inFlight = ctx.ui.personGroupLocalRead;
    if (inFlight && inFlight.groupId === id) return inFlight.promise;
    const read = { groupId: id, promise: null };
    /* 'superseded': a newer repaint already shows the current record. */
    read.promise = prksRerenderPersonGroupDetail(ctx, id).then((result) => {
        const shown = result === true || result === 'superseded';
        if (ctx.ui && ctx.ui.personGroupLocalRead === read) ctx.ui.personGroupLocalRead = null;
        if (shown && ctx.ui && ctx.ui.personGroupLocalRefresh === id) {
            ctx.ui.personGroupLocalRefresh = null;
            if (ctx.ui.personGroupEditNotice) {
                ctx.ui.personGroupEditNotice = null;
                prksRefreshPersonGroupMain(ctx);
                if (typeof updatePanelContent === 'function') updatePanelContent('details');
            }
        }
        return shown;
    });
    ctx.ui.personGroupLocalRead = read;
    return read.promise;
}

function prksCollectDescendantIds(groupId, allList) {
    const out = new Set();
    function walk(id) {
        allList.filter((x) => x.parent_id === id).forEach((ch) => {
            // Moves that wait on this device can form a loop.
            if (out.has(ch.id)) return;
            out.add(ch.id);
            walk(ch.id);
        });
    }
    walk(groupId);
    return out;
}

function renderPersonGroupSummarySidebarHtml(g, notice) {
    const nMem = Array.isArray(g.members) ? g.members.length : 0;
    const nSub = Array.isArray(g.children) ? g.children.length : 0;
    const shown = notice && String(notice.groupId) === String(g.id) ? notice : null;
    return `
        <div class="group-sidebar-pane group-sidebar-summary">
            <p class="saved-view-detail__kicker">${escapeHtmlGroup(prksI18n.t('personGroups.index.fallbackName'))}</p>
            <strong class="group-sidebar__name">${escapeHtmlGroup(g.name || '')}</strong>
            <ul class="person-sidebar__stats">
                <li>${escapeHtmlGroup(prksI18n.t('personGroups.index.members', { count: nMem }))}</li>
                <li>${escapeHtmlGroup(prksI18n.t('personGroups.index.subgroups', { count: nSub }))}</li>
            </ul>
            <button type="button" class="prks-btn prks-btn--primary group-sidebar__primary-btn" data-prks-role="group-mutation-control" data-prks-action="person-group-edit">${typeof prksIcon === 'function' ? prksIcon('pencil', { size: 'sm' }) : ''}${escapeHtmlGroup(prksI18n.t('personGroups.detail.edit'))}</button>
            <div class="prks-edit-status" aria-live="polite" data-prks-group-edit-notice="${prksEscapeHtml(String(g.id))}">${prksPersonGroupEditNoticeHtml(shown)}</div>
            <p class="route-sidebar__action"><a href="#/people/groups" class="route-sidebar__link">${escapeHtmlGroup(prksI18n.t('personGroups.detail.all'))}</a></p>
        </div>`;
}

function prksPersonGroupEditNoticeHtml(notice) {
    const message = notice ? String(notice.message || '') : '';
    if (!message) return '';
    const conflict = notice.kind === 'conflict';
    return `<p class="prks-inline-message${conflict ? '' : ' prks-inline-message--error'}" `
        + `data-prks-role="group-edit-notice" data-prks-edit-status="${conflict ? 'conflict' : 'error'}">`
        + `<span class="${conflict ? 'prks-op-conflict' : 'prks-status prks-status--danger'}">`
        + `<span class="prks-status__dot" aria-hidden="true"></span>${conflict ? 'Conflict' : 'Error'}</span> `
        + `<span data-prks-edit-status-message>${prksEscapeHtml(message)}</span></p>`;
}

function prksPersonGroupEditNoticeNode(notice) {
    const conflict = notice.kind === 'conflict';
    const p = document.createElement('p');
    p.className = conflict ? 'prks-inline-message' : 'prks-inline-message prks-inline-message--error';
    p.setAttribute('data-prks-role', 'group-edit-notice');
    p.setAttribute('data-prks-edit-status', conflict ? 'conflict' : 'error');
    const marker = document.createElement('span');
    marker.className = conflict ? 'prks-op-conflict' : 'prks-status prks-status--danger';
    const dot = document.createElement('span');
    dot.className = 'prks-status__dot';
    dot.setAttribute('aria-hidden', 'true');
    marker.append(dot, conflict ? 'Conflict' : 'Error');
    const text = document.createElement('span');
    text.setAttribute('data-prks-edit-status-message', '');
    text.textContent = String(notice.message || '');
    p.append(marker, ' ', text);
    return p;
}

/* Why Edit did not open, shown under the Edit group button. The region is
 * already mounted, so filling it in place is what screen readers announce. */
function prksShowPersonGroupEditNotice(ctx, groupId, kind, message) {
    if (!ctx || !ctx.ui) return;
    const notice = { groupId: String(groupId), kind: kind, message: message };
    ctx.ui.personGroupEditNotice = notice;
    const focused = typeof prksTabContextIsFocused !== 'function' || prksTabContextIsFocused(ctx);
    const region = focused && typeof document !== 'undefined'
        ? Array.from(document.querySelectorAll('#panel-content [data-prks-group-edit-notice]'))
            .find(el => el.getAttribute('data-prks-group-edit-notice') === notice.groupId)
        : null;
    if (region) region.replaceChildren(prksPersonGroupEditNoticeNode(notice));
    else if (typeof updatePanelContent === 'function') updatePanelContent('details');
}

function openPersonGroupEdit(owner) {
    const ctx = prksPersonGroupActionContext(owner);
    if (!ctx || !ctx.ui) return;
    const g = ctx.getEntity ? ctx.getEntity('personGroup') : null;
    if (!g) return;
    /* A refused Save showed a held version; the next Edit waits for the
     * current one, or it would pin that held version again. */
    if (!ctx.ui.personGroupEditing && ctx.ui.personGroupStale === String(g.id)) {
        const generation = ctx.generation;
        void prksRerenderPersonGroupDetail(ctx, g.id, { fresh: true }).then(() => {
            const shown = ctx.getEntity ? ctx.getEntity('personGroup') : null;
            if (ctx.destroyed || ctx.generation !== generation || !shown || String(shown.id) !== String(g.id)) return;
            if (ctx.ui && ctx.ui.personGroupStale === String(g.id)) {
                prksShowPersonGroupEditNotice(ctx, g.id, 'conflict', 'PRKS could not load the current version of this group. '
                    + 'Try again when the server is reachable.');
            } else {
                openPersonGroupEdit(ctx);
            }
        });
        return;
    }
    if (!ctx.ui.personGroupEditing && ctx.ui.personGroupLocalRefresh === String(g.id)) {
        const generation = ctx.generation;
        void prksRepaintPersonGroupLocally(ctx, g.id).then((painted) => {
            const shown = ctx.getEntity ? ctx.getEntity('personGroup') : null;
            if (ctx.destroyed || ctx.generation !== generation || !shown || String(shown.id) !== String(g.id)) return;
            if (painted) {
                openPersonGroupEdit(ctx);
            } else {
                prksShowPersonGroupEditNotice(ctx, g.id, 'error',
                    'PRKS could not load this group on this device. Try again.');
            }
        });
        return;
    }
    ctx.ui.personGroupEditNotice = null;
    const same = !!(ctx.ui.personGroupEditing && ctx.ui.personGroupFieldBaseline &&
        String(ctx.ui.personGroupFieldBaseline.groupId) === String(g.id));
    if (ctx.ui.personGroupMembersEditing) prksBumpPersonGroupMemberSession(ctx);
    ctx.ui.personGroupMembersEditing = false;
    ctx.ui.personGroupEditing = true;
    if (!same) {
        const session = prksBumpPersonGroupEditSession(ctx);
        const parent = g.parent && g.parent.id ? g.parent : null;
        const baseline = {
            groupId: String(g.id),
            name: String(g.name || ''),
            description: String(g.description || ''),
            parent_id: parent ? String(parent.id) : '',
            parent_name: parent ? String(parent.name || '') : '',
        };
        ctx.ui.personGroupFieldBaseline = baseline;
        ctx.ui.personGroupEditPin = {
            groupId: baseline.groupId,
            session: session,
            base: prksReadPersonGroupEditPin(baseline.groupId, {
                name: baseline.name,
                description: baseline.description,
                parent_id: baseline.parent_id,
            }),
        };
    }
    prksRefreshPersonGroupMain(ctx);
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
    // The metadata editor lives in the page, underneath the mobile drawer.
    if (typeof prksIsSmallScreen === 'function' && prksIsSmallScreen() &&
        ctx === prksFocusedPersonGroupContext() && document.body.classList.contains('prks-right-panel-open')) {
        const session = ctx.ui.personGroupEditSession;
        const generation = ctx.generation;
        const opener = document.activeElement;
        prksToggleRightPanelOverlay(false);
        requestAnimationFrame(() => {
            if (ctx !== prksFocusedPersonGroupContext() || generation !== ctx.generation ||
                !prksPersonGroupEditSessionStill(ctx, g.id, session) || prksAnyModalOpen()) return;
            if (document.body.classList.contains('prks-right-panel-open')) return;
            if (document.activeElement !== document.body && document.activeElement !== opener) return;
            const name = ctx.root?.querySelector('#gd-name');
            name?.scrollIntoView({ block: 'center' });
            name?.focus({ preventScroll: true });
        });
    }
}

function closePersonGroupEdit(owner) {
    const ctx = prksPersonGroupActionContext(owner);
    const group = ctx && ctx.getEntity ? ctx.getEntity('personGroup') : null;
    /* The refusal asked the user to cancel and edit again: the next Edit
     * has to open on the current version, not the held one it refused. */
    const stale = !!(group && ctx && ctx.ui && ctx.ui.personGroupStale === String(group.id));
    if (ctx && ctx.ui) {
        prksBumpPersonGroupEditSession(ctx);
        ctx.ui.personGroupEditing = false;
        ctx.ui.personGroupFieldBaseline = null;
        ctx.ui.personGroupEditPin = null;
    }
    prksRefreshPersonGroupMain(ctx);
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
    if (!group || !group.id) return;
    if (!stale && ctx.ui && ctx.ui.personGroupLocalRefresh === String(group.id)) {
        void prksRepaintPersonGroupLocally(ctx, group.id);
    } else {
        void prksRerenderPersonGroupDetail(ctx, group.id, { fresh: stale });
    }
}
window.openPersonGroupEdit = openPersonGroupEdit;
window.closePersonGroupEdit = closePersonGroupEdit;

function prksTogglePersonGroupMembersEdit(owner) {
    const ctx = prksPersonGroupActionContext(owner);
    const g = ctx && ctx.getEntity ? ctx.getEntity('personGroup') : null;
    if (!ctx || !ctx.ui || !g) return;
    if (ctx.ui.personGroupEditing) {
        prksBumpPersonGroupEditSession(ctx);
        ctx.ui.personGroupEditing = false;
        ctx.ui.personGroupFieldBaseline = null;
        ctx.ui.personGroupEditPin = null;
    }
    prksBumpPersonGroupMemberSession(ctx);
    ctx.ui.personGroupMembersEditing = !ctx.ui.personGroupMembersEditing;
    prksRefreshPersonGroupMain(ctx);
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
}
window.prksTogglePersonGroupMembersEdit = prksTogglePersonGroupMembersEdit;

async function savePersonGroupEditor(ctx, groupId, draft, baseline, session) {
    const stillOwns = () => prksPersonGroupEditSessionStill(ctx, groupId, session);
    if (!stillOwns()) return { ok: true, quiet: true };
    const name = String(draft && draft.name || '').trim();
    if (!name) return { ok: false, kind: 'error', reason: 'invalid', message: prksI18n.t('personGroups.save.nameRequired') };
    let pinned = await prksPersonGroupEditPin(ctx, groupId, session);
    if (!stillOwns()) return { ok: true, quiet: true };
    if (!pinned) {
        /* The pin read at open can fail (a disconnect while it was in
         * flight). The Save pins again against the values the form showed,
         * so a field changed elsewhere meanwhile still reads as unknown
         * rather than as a base. */
        const fields = baseline || {};
        const base = prksReadPersonGroupEditPin(String(groupId), {
            name: String(fields.name == null ? '' : fields.name),
            description: String(fields.description == null ? '' : fields.description),
            parent_id: String(fields.parent_id == null ? '' : fields.parent_id),
        });
        ctx.ui.personGroupEditPin = { groupId: String(groupId), session: session, base: base };
        pinned = await base;
        if (!stillOwns()) return { ok: true, quiet: true };
    }
    if (pinned && pinned.prksDeleted) {
        return { ok: false, kind: 'conflict', reason: 'deleted',
            message: prksI18n.t('personGroups.save.deletedElsewhere') };
    }
    if (!pinned) {
        return { ok: false, kind: 'error', reason: 'unavailable',
            message: prksI18n.t('personGroups.save.notPrepared') };
    }
    const baseFields = baseline || {};
    const parentDraftId = String(draft && draft.parent_id || '').trim();
    const parentDraftName = String(draft && draft.parent_name || '');
    const parentShownId = String(baseFields.parent_id == null ? '' : baseFields.parent_id);
    const parentShownName = String(baseFields.parent_name == null ? '' : baseFields.parent_name);
    let parentId = parentDraftId;
    let createParent = null;
    if (parentDraftId !== parentShownId || parentDraftName.trim() !== parentShownName.trim()) {
        const matchedParent = await prksMatchPersonGroupParent(
            parentDraftId, parentDraftName, groupId, stillOwns);
        if (matchedParent === undefined || !stillOwns()) return { ok: false, quiet: !stillOwns() };
        if (matchedParent.create) createParent = matchedParent.create;
        else parentId = matchedParent.id;
    }
    const next = {
        name: name,
        description: String(draft && draft.description != null ? draft.description : ''),
        parent_id: createParent
            ? String(baseFields.parent_id == null ? '' : baseFields.parent_id)
            : String(parentId || ''),
    };
    const shown = {};
    ['name', 'description', 'parent_id'].forEach((field) => {
        shown[field] = String(baseFields[field] == null ? '' : baseFields[field]);
    });
    /* Measured against the revisions pinned when Edit opened, never the ones
     * PRKS holds now: a field saved elsewhere since then reaches the server
     * as a revision conflict instead of silently replacing that save. */
    const edits = window.prksSyncReconcile.pinnedEdits(shown, next, pinned);
    const changes = edits.changes;
    const base = edits.base;
    if (!Object.keys(changes).length && !createParent) return { ok: true };
    if (edits.unknown.length || (createParent && !base.parent_id)) {
        if (ctx && ctx.ui) ctx.ui.personGroupStale = String(groupId);
        return { ok: false, kind: 'conflict', reason: 'changed_elsewhere',
            message: prksI18n.t('personGroups.save.changedElsewhere') };
    }
    try {
        await prksSavePersonGroupFieldsDurably(groupId, changes, base, stillOwns, createParent);
    } catch (error) {
        if (!stillOwns()) return { ok: true, quiet: true };
        if (error && error.prksLocalStoreCode === 'pending_elsewhere' && ctx && ctx.ui) {
            ctx.ui.personGroupLocalRefresh = String(groupId);
        }
        return { ok: false, kind: prksPersonGroupRefusalKind(error), reason: 'save_failed',
            message: prksPersonGroupSaveMessage(error, 'save') };
    }
    if (!stillOwns()) return { ok: true, quiet: true };
    return { ok: true };
}
window.savePersonGroupEditor = savePersonGroupEditor;

async function deletePersonGroupEditor(ctx, groupId, session) {
    const stillOwns = () => prksPersonGroupEditSessionStill(ctx, groupId, session);
    if (!stillOwns()) return { ok: true, quiet: true };
    const group = ctx && ctx.getEntity ? ctx.getEntity('personGroup') : null;
    const confirmed = await prksConfirmDestructive({
        title: group && group.name
            ? prksI18n.t('personGroups.delete.title', { name: group.name })
            : prksI18n.t('personGroups.delete.titleUnnamed'),
        message: prksI18n.t('personGroups.delete.message'),
        confirmLabel: prksI18n.t('personGroups.detail.delete'),
    });
    if (!confirmed || !stillOwns()) return { ok: true, quiet: true };
    try {
        await prksDeletePersonGroupDurably(groupId, group && group.name);
    } catch (error) {
        if (!stillOwns()) return { ok: true, quiet: true };
        return { ok: false, kind: prksPersonGroupRefusalKind(error), reason: 'delete_failed',
            message: prksPersonGroupSaveMessage(error, 'delete') };
    }
    if (!stillOwns()) return { ok: true, quiet: true };
    // The confirmed deletion has committed. There is no longer a draft to protect.
    ctx.ui.personGroupEditing = false;
    if (typeof prksNavigate === 'function') {
        prksNavigate('#/people/groups', { tabId: ctx.tabId });
    }
    return { ok: true };
}
window.deletePersonGroupEditor = deletePersonGroupEditor;

async function prksBindPersonGroupParentSearch(editor, group, ownerCtx) {
    const all = await prksEnsureAllGroupsCache();
    if (!editor || !editor.isConnected || !ownerCtx || !ownerCtx.ui || !ownerCtx.ui.personGroupEditing) return;
    if (!prksPersonGroupRouteStill(ownerCtx, group.id)) return;
    const descendants = prksCollectDescendantIds(group.id, all);
    descendants.add(group.id);
    const live = () => editor.isConnected && ownerCtx.ui && ownerCtx.ui.personGroupEditing &&
        prksPersonGroupRouteStill(ownerCtx, group.id);
    prksBindGroupSearchComboboxElements(
        editor.querySelector('[data-gd-parent-search]'),
        editor.querySelector('[data-gd-parent-results]'),
        { hidden: editor.querySelector('[data-gd-parent-id]'), excludedIds: () => descendants, isLive: live }
    );
    const searchEl = editor.querySelector('[data-gd-parent-search]');
    // Vue already populated the baseline. Never restore the old parent over
    // a clear or an edit made while the catalogue was loading.
    if (searchEl && document.activeElement === searchEl) searchEl.onfocus();
}

function prksBindPersonGroupDetailChrome(ownerCtx) {
    const ctx = ownerCtx || prksFocusedPersonGroupContext();
    if (!ctx || !ctx.root) return;
    const group = ctx.getEntity ? ctx.getEntity('personGroup') : null;
    if (!group) return;
    const editor = ctx.root.querySelector('.group-sidebar-pane--edit');
    if (editor && ctx.ui && ctx.ui.personGroupEditing && editor.dataset.prksParentBound !== '1') {
        editor.dataset.prksParentBound = '1';
        void prksBindPersonGroupParentSearch(editor, group, ctx);
    }
    if (ctx.ui && ctx.ui.personGroupMembersEditing) {
        mountPersonGroupMemberRemoveButtons(group, ctx);
        void mountPersonGroupAddMemberControls(group, ctx);
    }
}
window.prksBindPersonGroupDetailChrome = prksBindPersonGroupDetailChrome;

function mountPersonGroupMemberRemoveButtons(g, ownerCtx) {
    const buttons = ownerCtx && ownerCtx.queryAll
        ? ownerCtx.queryAll('[data-remove-member]')
        : (ownerCtx && ownerCtx.root ? ownerCtx.root.querySelectorAll('[data-remove-member]') : []);
    const session = ownerCtx && ownerCtx.ui ? ownerCtx.ui.personGroupMemberSession : 0;
    buttons.forEach((btn) => {
        if (!btn || btn.__prksMemberRemoveBound) return;
        btn.__prksMemberRemoveBound = true;
        btn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const stillOwns = () => prksPersonGroupMemberSessionStill(ownerCtx, g.id, session);
            if (!stillOwns()) return;
            const pid = btn.getAttribute('data-remove-member');
            if (!pid) return;
            const member = (g.members || []).find((m) => String(m.id) === String(pid));
            const personName = member
                ? `${member.first_name || ''} ${member.last_name || ''}`.trim()
                : '';
            const confirmed = await prksConfirmDestructive({
                title: personName
                    ? prksI18n.t('personGroups.removeMember.title', { name: personName })
                    : prksI18n.t('personGroups.removeMember.titleUnnamed'),
                message: g.name
                    ? prksI18n.t('personGroups.removeMember.message', { group: g.name })
                    : prksI18n.t('personGroups.removeMember.messageUnnamed'),
                confirmLabel: prksI18n.t('personGroups.detail.removeFromGroup'),
            });
            if (!confirmed || !stillOwns()) return;
            if (typeof prksSetButtonBusy === 'function') prksSetButtonBusy(btn, true);
            try {
                if (!await prksSetPersonGroupMembership(g.id, pid, false, false, stillOwns)) return;
                await prksRerenderPersonGroupDetail(ownerCtx, g.id);
            } catch (e) {
                console.error(e);
                if (stillOwns()) await prksAlertMessage(prksI18n.t('personGroups.removeMember.failed'), prksI18n.t('common.dialogTitle.error'));
            } finally {
                if (typeof prksSetButtonBusy === 'function') prksSetButtonBusy(btn, false);
            }
        });
    });
}

function prksReplacePersonGroupMemberExclude(input, members) {
    const nextIds = (members || []).map((member) => String(member && member.id || '')).filter(Boolean);
    let set = input.__prksMemberExclude;
    if (!(set instanceof Set)) {
        set = new Set();
        input.__prksMemberExclude = set;
    }
    Array.from(set).forEach((id) => {
        if (nextIds.indexOf(id) === -1) set.delete(id);
    });
    nextIds.forEach((id) => set.add(id));
    return set;
}

/** Members-section searchable Person combobox. */
async function mountPersonGroupAddMemberControls(g, ownerCtx) {
    const input = ownerCtx && ownerCtx.query ? ownerCtx.query('[data-group-add-member-search]') : null;
    if (!input || input.__prksMemberMounting) return;
    if (input.__prksMemberBound) {
        const liveGroup = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('personGroup') : null;
        if (!liveGroup || String(liveGroup.id) !== String(g.id)) return;
        prksReplacePersonGroupMemberExclude(input, liveGroup.members);
        return;
    }
    const generation = ownerCtx && typeof ownerCtx.generation === 'number' ? ownerCtx.generation : undefined;
    input.__prksMemberMounting = true;

    /* The People this device holds, effective: someone created offline is a
     * real person and must be addable to a group. The mounting flag stays set
     * through the await so a second paint cannot bind the same input twice. */
    const persons = await (async () => {
        try {
            if (typeof prksOfflinePeopleFetch === 'function') {
                return ((await prksOfflinePeopleFetch()).value || []);
            }
            return await fetchPersons();
        } finally {
            input.__prksMemberMounting = false;
        }
    })();
    const liveGroup = ownerCtx && ownerCtx.getEntity ? ownerCtx.getEntity('personGroup') : null;
    const liveInput = ownerCtx && ownerCtx.query ? ownerCtx.query('[data-group-add-member-search]') : null;
    if (
        !ownerCtx ||
        (typeof generation === 'number' && typeof ownerCtx.isCurrent === 'function' && !ownerCtx.isCurrent(generation)) ||
        !ownerCtx.ui ||
        !ownerCtx.ui.personGroupMembersEditing ||
        !liveGroup ||
        String(liveGroup.id) !== String(g.id) ||
        !liveInput ||
        liveInput !== input
    ) {
        return;
    }
    input.__prksMemberBound = true;
    allPersons = persons;
    window.allPersons = persons;
    const memberIds = prksReplacePersonGroupMemberExclude(input, liveGroup.members || []);
    const addBtn = ownerCtx.query('[data-group-add-member-btn]');
    let deferredPick = '';
    initSearchableCombobox('group-add-member-search', 'group-add-member-results', 'group-add-member-id', 'person', {
        lookup: (key) => ownerCtx.query('[data-' + key + ']'),
        excludePersonIds: memberIds,
        initialPersonLimit: 20,
        onPersonPick: (person) => {
            deferredPick = addBtn?.disabled ? String(person.id) : '';
            if (!deferredPick) addBtn?.focus({ preventScroll: true });
        },
    });
    // Manage can focus the field before the offline catalogue finishes loading.
    if (input.ownerDocument?.activeElement === input) input.onfocus();
    if (addBtn) {
        const session = ownerCtx.ui.personGroupMemberSession;
        // Holding Enter to pick a result must not also confirm the addition.
        addBtn.onkeydown = (event) => {
            if (event.key === 'Enter' && event.repeat) event.preventDefault();
        };
        addBtn.onclick = async () => {
            const stillOwns = () => prksPersonGroupMemberSessionStill(ownerCtx, g.id, session);
            if (!stillOwns()) return;
            const idInput = ownerCtx && ownerCtx.query ? ownerCtx.query('[data-group-add-member-id]') : null;
            const pid = idInput ? idInput.value : '';
            if (!pid) {
                await prksAlertMessage(prksI18n.t('personGroups.addMember.choose'), prksI18n.t('common.dialogTitle.validation'));
                return;
            }
            if (typeof prksSetButtonBusy === 'function') prksSetButtonBusy(addBtn, true, { busyLabel: prksI18n.t('common.status.adding') });
            try {
                if (!await prksSetPersonGroupMembership(g.id, pid, true, false, stillOwns)) return;
                if (idInput && idInput.value === pid) {
                    idInput.value = '';
                    input.value = '';
                }
                await prksRerenderPersonGroupDetail(ownerCtx, g.id);
            } catch (e) {
                console.error(e);
                if (stillOwns()) await prksAlertMessage(prksI18n.t('personGroups.addMember.failed'), prksI18n.t('common.dialogTitle.error'));
            } finally {
                if (typeof prksSetButtonBusy === 'function') prksSetButtonBusy(addBtn, false);
                if (deferredPick && idInput?.value === deferredPick &&
                    input.ownerDocument.activeElement === input && stillOwns()) {
                    addBtn.focus({ preventScroll: true });
                }
                deferredPick = '';
            }
        };
    }
}

function prksPersonEditFindGroupByNameInsensitive(name, list) {
    const t = (name || '').trim().toLowerCase();
    if (!t) return null;
    return (list || []).find((g) => String(g.name || '').trim().toLowerCase() === t) || null;
}

function prksRenderPersonGroupChips(container, groups) {
    if (!container) return;
    const list = groups || [];
    if (!list.length) {
        container.innerHTML = '<span class="meta-row meta-row--compact-empty">' + escapeHtmlGroup(prksI18n.t('personGroups.chips.empty')) + '</span>';
        return;
    }
    container.innerHTML = list
        .map((g) => {
            const nm = escapeHtmlGroup(g.name || '');
            const id = escapeHtmlGroup(g.id);
            const remove = escapeHtmlGroup(prksI18n.t('common.action.remove'));
            const removeNamed = escapeHtmlGroup(prksI18n.t('personGroups.chips.remove', { name: g.name || '' }));
            return `<span class="tag pd-group-chip prks-chip" data-group-id="${id}">
                ${nm}
                <button type="button" class="pd-group-chip-remove prks-chip__remove" data-group-id="${id}" title="${remove}" aria-label="${removeNamed}">&times;</button>
            </span>`;
        })
        .join(' ');
}

function prksGetPersonProfileDraftGroupIds(ctx, personId) {
    const draft = ctx && ctx.ui && ctx.ui.personProfileDraft;
    if (!draft || String(draft.personId) !== String(personId)) return undefined;
    return (Array.isArray(draft.groups) ? draft.groups : []).map((group) => group.id);
}

async function prksMountPersonProfileGroupPicker(ctx, person, editor) {
    if (!ctx || !person || !editor || person.id == null) return;
    const generation = ctx.generation;
    const personId = String(person.id);
    const draft = typeof prksEnsurePersonProfileDraft === 'function'
        ? prksEnsurePersonProfileDraft(ctx, person)
        : ctx.ui && ctx.ui.personProfileDraft;
    const chips = editor.querySelector('#pd-group-chips');
    const search = editor.querySelector('#pd-group-search');
    const results = editor.querySelector('#pd-group-results');
    const addBtn = editor.querySelector('#pd-group-add-btn');
    if (!chips || !search || !results || !addBtn || !draft) return;

    const logicalSessionCurrent = () =>
        typeof prksPersonProfileEditSessionCurrent === 'function' &&
        prksPersonProfileEditSessionCurrent(ctx, generation, personId, draft);
    const originalEditorCurrent = () => {
        if (
            typeof prksPersonProfileEditorCurrent !== 'function' ||
            !prksPersonProfileEditorCurrent(ctx, generation, personId, draft, editor)
        ) return false;
        return (
            editor.querySelector('#pd-group-chips') === chips &&
            editor.querySelector('#pd-group-search') === search &&
            editor.querySelector('#pd-group-results') === results &&
            editor.querySelector('#pd-group-add-btn') === addBtn
        );
    };
    const selectedFromDraft = () => new Map(
        (Array.isArray(draft.groups) ? draft.groups : []).map((group) => [String(group.id), group])
    );
    const replaceDraftGroups = (selected) => {
        if (!logicalSessionCurrent()) return false;
        draft.groups = [...selected.values()].map((group) => ({ id: group.id, name: String(group.name || '') }));
        if (typeof prksSyncPersonProfileLeaveGuard === 'function') prksSyncPersonProfileLeaveGuard(ctx);
        return true;
    };
    const renderOwnedDraftGroups = () => {
        if (!logicalSessionCurrent()) return;
        const hosts = [];
        const panel = document.getElementById('panel-content');
        if (panel && (typeof prksRightPanelOwnedBy !== 'function' || prksRightPanelOwnedBy(ctx, panel))) {
            hosts.push(panel);
        }
        if (ctx && ctx.root) hosts.push(ctx.root);
        hosts.forEach((host) => {
            const currentEditor = host.querySelector('.person-panel-edit');
            if (!currentEditor || String(currentEditor.getAttribute('data-person-edit-id') || '') !== personId) return;
            const currentChips = currentEditor.querySelector('#pd-group-chips');
            if (currentChips) prksRenderPersonGroupChips(currentChips, draft.groups);
        });
    };

    prksRenderPersonGroupChips(chips, draft.groups);
    await prksEnsureAllGroupsCache();
    if (!originalEditorCurrent()) return;
    prksBindGroupSearchComboboxElements(search, results, {
        excludedIds: selectedFromDraft,
        isLive: originalEditorCurrent,
        onPick: addGroupId,
    });
    prksRenderPersonGroupChips(chips, draft.groups);

    chips.onclick = (ev) => {
        if (!originalEditorCurrent()) return;
        const rm = ev.target.closest('.pd-group-chip-remove');
        if (!rm) return;
        ev.preventDefault();
        const id = String(rm.getAttribute('data-group-id') || '');
        const selected = selectedFromDraft();
        selected.delete(id);
        if (!replaceDraftGroups(selected)) return;
        prksRenderPersonGroupChips(chips, draft.groups);
        // Some browsers keep the input focused when a remove button is tapped.
        if (document.activeElement === search) search.onfocus();
        else search.focus();
    };

    function addGroupId(gid, nameHint, typedAtPick = search.value.trim()) {
        if (!logicalSessionCurrent() || !gid) return;
        const selected = selectedFromDraft();
        const key = String(gid);
        if (selected.has(key)) return;
        let meta = (window.allGroups || []).find((x) => String(x.id) === key);
        if (!meta) meta = { id: gid, name: nameHint || gid };
        selected.set(key, { id: meta.id, name: meta.name });
        if (!replaceDraftGroups(selected)) return;
        renderOwnedDraftGroups();
        if (originalEditorCurrent() && search.value.trim() === typedAtPick) search.value = '';
    }

    addBtn.onclick = async () => {
        if (!originalEditorCurrent()) return;
        const typed = search.value.trim();
        if (!typed) {
            await prksAlertMessage(prksI18n.t('personGroups.chips.pickOrType'), prksI18n.t('common.dialogTitle.validation'));
            return;
        }
        const existing = prksPersonEditFindGroupByNameInsensitive(typed, window.allGroups);
        if (existing) {
            // Picking an existing Group only edits the unsaved local draft, so
            // it stays available offline; the Person PATCH that would persist
            // it is guarded on its own.
            addGroupId(existing.id, existing.name);
            return;
        }
        /* A brand-new Group is durable and carries an id this device minted, so
         * it is a real group the moment it is created -- with or without a
         * server. Uniqueness of the NAME stays canonical: only the server sees
         * every group, so a collision comes back as a refusal the user
         * resolves, rather than being guessed at here. */
        try {
            const created = await prksCreatePersonGroupDurably({ name: typed, description: '' });
            await prksEnsureAllGroupsCache();
            if (!logicalSessionCurrent()) return;
            addGroupId(created.entity_id, typed, typed);
        } catch (error) {
            if (logicalSessionCurrent() && typeof prksRightPanelOwnedBy === 'function' && prksRightPanelOwnedBy(ctx)) {
                await prksAlertMessage(
                    prksPersonGroupSaveMessage(error, 'create'), prksI18n.t('common.dialogTitle.couldNotSave'));
            }
        }
    };
}

window.prksMountPersonProfileGroupPicker = prksMountPersonProfileGroupPicker;
window.prksGetPersonProfileDraftGroupIds = prksGetPersonProfileDraftGroupIds;
