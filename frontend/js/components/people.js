const PERSON_YEAR_MIN = -99999;
const PERSON_YEAR_MAX = 99999;

function isLeapYearProleptic(y) {
    if (y % 400 === 0) return true;
    if (y % 100 === 0) return false;
    return y % 4 === 0;
}

/** A stored year -384 is 384 BC. The calendar counts a year 0, so there it is -383. */
function personCalendarYear(year) {
    return year < 0 ? year + 1 : year;
}

function daysInMonthPerson(year, month) {
    const dim = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month === 2 && isLeapYearProleptic(personCalendarYear(year))) return 29;
    return dim[month - 1];
}

function isValidPersonYearToken(s) {
    if (!/^-?\d+$/.test(s)) return false;
    const y = parseInt(s, 10);
    return y >= PERSON_YEAR_MIN && y <= PERSON_YEAR_MAX;
}

/**
 * Stored value → display in the text field:
 * - year only: "1903" or "-428"
 * - full calendar date: "DD/MM/YYYY" (year may be negative, e.g. 15/03/-384)
 */
function personDateToDisplayFormat(stored) {
    if (!stored || typeof stored !== 'string') return '';
    const t = stored.trim();
    if (/^-?\d+$/.test(t)) return t;
    const m = t.match(/^(-?\d+)-(\d{2})-(\d{2})$/);
    if (!m) return '';
    return `${m[3]}/${m[2]}/${m[1]}`;
}

/**
 * Parse birth/death field for the API. Empty → ''.
 * - Year only: "-428", "1903"
 * - Full date: dd/mm/yyyy (same separator twice), year last; e.g. 20/02/2001, 15/03/-384
 * - 8 digits: DDMMYYYY (Gregorian AD only)
 * Invalid → null.
 */
function parsePersonBirthDeathField(text) {
    let s = (text || '').trim();
    if (!s) return '';
    if (/^-?\d+$/.test(s)) {
        return isValidPersonYearToken(s) ? s : null;
    }
    if (/^\d{8}$/.test(s)) {
        s = `${s.slice(0, 2)}-${s.slice(2, 4)}-${s.slice(4, 8)}`;
    }
    const m = s.match(/^(\d{1,2})([/-])(\d{1,2})\2(-?\d+)$/);
    if (!m) return null;
    const day = parseInt(m[1], 10);
    const month = parseInt(m[3], 10);
    const yearStr = m[4];
    if (!isValidPersonYearToken(yearStr)) return null;
    const year = parseInt(yearStr, 10);
    if (month < 1 || month > 12) return null;
    const dim = daysInMonthPerson(year, month);
    if (day < 1 || day > dim) return null;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatPersonYearForLongDisplay(y) {
    if (y === 0) return '0';
    if (y < 0) return prksI18n.t('people.date.bc', { year: String(Math.abs(y)) });
    return String(y);
}

/** Readable lifetime text in About (not edit fields): in the region's date format; year-only 1903 or 428 BC. */
function personDateToLongDisplayFormat(stored) {
    if (!stored || typeof stored !== 'string') return '';
    const t = stored.trim();
    if (/^-?\d+$/.test(t)) {
        if (!isValidPersonYearToken(t)) return t;
        return formatPersonYearForLongDisplay(parseInt(t, 10));
    }
    const m = t.match(/^(-?\d+)-(\d{2})-(\d{2})$/);
    if (!m) return '';
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    const day = parseInt(m[3], 10);
    if (!year || month < 1 || month > 12 || day < 1 || day > daysInMonthPerson(year, month)) return personDateToDisplayFormat(t);
    return prksI18n.format.calendarDate(personCalendarYear(year), month, day);
}

function personLifespanDisplay(person) {
    const b = personDateToLongDisplayFormat(person.birth_date || '');
    const d = personDateToLongDisplayFormat(person.death_date || '');
    if (!b && !d) return '';
    if (b && d) return `${b} – ${d}`;
    if (b) return prksI18n.t('people.detail.born', { date: b });
    return prksI18n.t('people.detail.died', { date: d });
}
window.personDateToDisplayFormat = personDateToDisplayFormat;
window.personLifespanDisplay = personLifespanDisplay;

function safeHttpUrl(url) {
    const u = (url || '').trim();
    if (!u) return null;
    const lower = u.toLowerCase();
    if (lower.startsWith('https://') || lower.startsWith('http://')) return u;
    return null;
}
window.safeHttpUrl = safeHttpUrl;

/** Cached profile image via API (remote fetch + disk cache server-side). */
/* --- Offline policy for People routes (AGENTS.md "Offline / PWA") ------------
 * People mutations are local-first: create, profile fields, groups and delete
 * enqueue durable ops. Cached index/role views and Person profiles still render
 * from the disposable read cache. Graph navigation delegates availability to
 * its route. Linked Work cards and Group chips stay ordinary PRKS links so the
 * Work and Group routes decide for themselves. Controls carry these roles so
 * one helper can settle them all, including markup rerendered after the initial
 * bind. */
const PERSON_MUTATION_ROLE = 'person-mutation-control';

/* Editing a Person's PROFILE is durable too, so "Edit profile" is never
 * disabled: the fields are field-scoped operations that queue offline exactly
 * as they send online. Group membership became durable with the Person Group
 * families, and deletion with `DELETE_PERSON`, so none of those controls is
 * disabled by connectivity any more. What `PERSON_MUTATION_ROLE` still covers
 * is the Work-RELATIONSHIP editing on this page, which remains
 * connection-required from the Person profile (the same links are durable from
 * the Work's People panel). */
const PERSON_EDIT_ROLE = 'person-edit-control';

/* Deleting is durable, and carries its own role purely so tests and styling
 * can name the control. It is deliberately absent from
 * PERSON_CONTROL_SELECTOR: the protection on deletion is canonical -- a Person
 * credited on a file is refused -- and has never been about connectivity. */
const PERSON_DELETE_ROLE = 'person-delete-control';

/* Vue People routes own `data-prks-role="person-create-control"` and
 * `person-group-link` markup. Classic people.js no longer declares those role
 * constants. Group chips remain ordinary links and stay absent from
 * PERSON_CONTROL_SELECTOR. */
const PERSON_CONTROL_SELECTOR = '[data-prks-role="' + PERSON_MUTATION_ROLE + '"]';
/* The profile editor's own inputs: disabled while offline so a draft is held
 * rather than silently discarded. Cancel is deliberately excluded so the user
 * can always leave edit mode. */
/* Nothing inside an open editor requires the server any more.
 *
 * The profile fields, Save, and now the group controls are all durable, so an
 * editor that went inert the moment PRKS stopped answering would be the old
 * "two features" behaviour wearing a different shape -- the user would lose
 * the ability to record a change this device can perfectly well keep. The
 * selector stays as an empty registry rather than disappearing, so the next
 * control that genuinely IS server-bound has an obvious home. */
const PERSON_EDITOR_SELECTOR = '';

function prksPersonRuntimeState() {
    return typeof prksOfflineRuntimeState === 'function' ? prksOfflineRuntimeState() : 'online';
}

/** Blocks a canonical Person mutation while PRKS is unreachable. */
function prksPersonMutationBlocked(message) {
    return typeof prksOfflineGuardMutation === 'function' ? prksOfflineGuardMutation(message) : false;
}

function prksApplyPersonOfflineState(container) {
    if (!container || !container.querySelectorAll) return;
    const online = prksPersonRuntimeState() === 'online';
    const nodes = container.querySelectorAll(PERSON_CONTROL_SELECTOR);
    for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if ('disabled' in el) el.disabled = !online;
        if (online) {
            el.removeAttribute('aria-disabled');
            el.removeAttribute('title');
        } else {
            el.setAttribute('aria-disabled', 'true');
            el.setAttribute('title', prksI18n.t('people.requiresConnection'));
        }
    }
}

/**
 * The Person editor lives in the shared right panel, so it is only ever
 * settled when this context actually owns that panel -- a background Person tab
 * must never disable or rewrite the panel another tab owns.
 */
function prksApplyPersonPanelOfflineState(ctx) {
    const panel = document.getElementById('panel-content');
    if (!panel) return;
    if (typeof prksRightPanelOwnedBy === 'function' && !prksRightPanelOwnedBy(ctx, panel)) return;
    prksApplyPersonOfflineState(panel);
    if (!PERSON_EDITOR_SELECTOR) return;
    const online = prksPersonRuntimeState() === 'online';
    const editorNodes = panel.querySelectorAll(PERSON_EDITOR_SELECTOR);
    for (let i = 0; i < editorNodes.length; i++) {
        const el = editorNodes[i];
        if (!('disabled' in el)) continue;
        el.disabled = !online;
        if (online) el.removeAttribute('aria-disabled');
        else el.setAttribute('aria-disabled', 'true');
    }
}

/**
 * Keeps a mounted Person page's controls in step with connectivity: a page
 * built while online becomes read-only in place when PRKS stops answering, and
 * restores on reconnect. Cached content stays readable and linked Work cards
 * stay usable so the Work route can decide for itself.
 *
 * The subscription belongs to the route's owning TabContext, and each bind
 * replaces the previous one on the same container -- a TabContext container
 * survives route changes and rerenders, so re-binding must not accumulate
 * listeners (and there is no global Person runtime singleton).
 */
function prksBindPersonOfflineState(ctx, container) {
    if (!container) return function () {};
    if (typeof container.__prksPersonOfflineDispose === 'function') {
        try {
            container.__prksPersonOfflineDispose();
        } catch (_e) {
            /* a stale disposer must not block the new binding */
        }
    }
    function applyAll() {
        prksApplyPersonOfflineState(container);
        prksApplyPersonPanelOfflineState(ctx);
    }
    // Read current state immediately: a page rendered after the runtime already
    // left 'online' is never briefly mutable.
    applyAll();
    let unsubscribe = function () {};
    if (typeof prksOfflineRuntimeSubscribe === 'function') {
        unsubscribe =
            prksOfflineRuntimeSubscribe(function () {
                if (container.__prksPersonOfflineDispose !== dispose) return;
                applyAll();
            }) || function () {};
    }
    let unregister = function () {};
    function dispose() {
        if (container.__prksPersonOfflineDispose === dispose) container.__prksPersonOfflineDispose = null;
        unregister();
        unsubscribe();
    }
    if (ctx && typeof ctx.registerCleanup === 'function') {
        unregister = ctx.registerCleanup(dispose) || function () {};
    }
    container.__prksPersonOfflineDispose = dispose;
    return dispose;
}

/** No cached People index on this device -- distinct from a cached empty one. */
function renderPeopleListUnavailable(container, ctx) {
    if (!container) return;
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!owner) return;
    prksPresentVueRoute(owner, container, 'people', {
        availability: 'unavailable',
        items: [],
        generation: owner.generation,
    });
}

function parsePersonOtherLinkLine(line) {
    const trimmed = (line || '').trim();
    if (!trimmed) return null;
    const md = trimmed.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (!md) return null;
    const label = (md[1] || '').trim();
    const href = safeHttpUrl(md[2] || '');
    if (!label || !href) return null;
    return { label, href };
}

/* Edit using template is the Vue person template form's (#1036): it installs
 * openPersonProfileTemplateModal and fills the profile editor's fields. */

function truncatePersonPreviewText(text, maxLen) {
    if (!text || typeof text !== 'string') return '';
    const oneLine = text.replace(/\s+/g, ' ').trim();
    if (!oneLine) return '';
    if (oneLine.length <= maxLen) return oneLine;
    return `${oneLine.slice(0, maxLen - 1).trim()}…`;
}

function personReferenceCount(person) {
    let n = 0;
    if (safeHttpUrl(person.link_wikipedia)) n += 1;
    if (safeHttpUrl(person.link_stanford_encyclopedia)) n += 1;
    if (safeHttpUrl(person.link_iep)) n += 1;
    const otherLines = (person.links_other || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    otherLines.forEach((line) => {
        if (parsePersonOtherLinkLine(line) || safeHttpUrl(line)) n += 1;
    });
    return n;
}

function prksPersonViewInGraph() {
    const p = typeof prksFocusedEntity === 'function' ? prksFocusedEntity('person') : null;
    if (!p || !p.id) return;
    const hash =
        typeof window.prksGraphFocusHash === 'function'
            ? window.prksGraphFocusHash('person', p.id)
            : '#/graph?focus=' + encodeURIComponent('person:' + p.id);
    if (typeof window.prksNavigate === 'function') window.prksNavigate(hash);
}
window.prksPersonViewInGraph = prksPersonViewInGraph;

/**
 * `ctx` is the owning TabContext: the list subscribes to connectivity so its
 * creation control and Group chips follow live state, and that subscription is
 * registered with the route's context rather than leaked globally.
 */
function renderPeopleList(ctx, persons, container, options = {}) {
    if (!container) return;
    const roleFilter = options.roleFilter || '';
    prksPresentVueRoute(ctx, container, 'people', {
        availability: 'ready',
        items: Array.isArray(persons) ? persons : [],
        roleFilter: roleFilter,
        unknownRole: options.unknownRole === true,
        generation: ctx && ctx.generation,
    });
    prksBindPersonOfflineState(ctx, container);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(container);
}

function prksPersonDraftFromEntity(person) {
    const value = (key) => String(person && person[key] != null ? person[key] : '');
    return {
        personId: value('id'),
        first_name: value('first_name'),
        last_name: value('last_name'),
        aliases: value('aliases'),
        about: value('about'),
        birth_date: personDateToDisplayFormat(value('birth_date')),
        death_date: personDateToDisplayFormat(value('death_date')),
        image_url: value('image_url'),
        link_wikipedia: value('link_wikipedia'),
        link_stanford_encyclopedia: value('link_stanford_encyclopedia'),
        link_iep: value('link_iep'),
        links_other: value('links_other'),
        groups: (Array.isArray(person && person.groups) ? person.groups : []).map((group) => ({
            id: group.id,
            name: String(group.name == null ? '' : group.name),
        })),
    };
}

function prksCompareText(left, right) {
    const a = String(left);
    const b = String(right);
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

function prksSortedUniqueIds(ids) {
    return Array.from(new Set((ids || []).map((id) => String(id)))).sort(prksCompareText);
}

function prksPersonGroupIdSet(groups) {
    return prksSortedUniqueIds(
        (Array.isArray(groups) ? groups : [])
            .filter((group) => group && group.id != null)
            .map((group) => group.id)
    );
}

function prksPersonProfileDraftIsDirty(ctx, person) {
    if (!ctx || !ctx.ui || !person || person.id == null) return false;
    const draft = ctx.ui.personProfileDraft;
    if (!draft || String(draft.personId) !== String(person.id)) return false;
    if (draft.portraitChanged) return true;
    const scalarFields = [
        'first_name',
        'last_name',
        'aliases',
        'about',
        'birth_date',
        'death_date',
        'image_url',
        'link_wikipedia',
        'link_stanford_encyclopedia',
        'link_iep',
        'links_other',
    ];
    /* Edit-session baseline, not the live projection. A retained refresh can
     * change an untouched field; that must not make the draft look dirty. */
    const baseline = draft.fieldBaseline && typeof draft.fieldBaseline === 'object'
        ? draft.fieldBaseline
        : null;
    const original = baseline || prksPersonDraftFromEntity(person);
    if (scalarFields.some((key) => String(draft[key] == null ? '' : draft[key]) !== String(original[key] == null ? '' : original[key]))) {
        return true;
    }
    const draftGroupIds = prksPersonGroupIdSet(draft.groups);
    const originalGroupIds = Array.isArray(draft.baselineGroupIds)
        ? prksSortedUniqueIds(draft.baselineGroupIds)
        : prksPersonGroupIdSet(original.groups);
    return (
        draftGroupIds.length !== originalGroupIds.length ||
        draftGroupIds.some((id, index) => id !== originalGroupIds[index])
    );
}

/* The open editor's own draft differs from its session baseline. */
function prksPersonProfileSessionDirty(ctx, draft) {
    if (!ctx || ctx.destroyed || !ctx.ui || !ctx.ui.personDetailEditing || ctx.ui.personProfileDraft !== draft) return false;
    const person = ctx.getEntity ? ctx.getEntity('person') : null;
    if (person && String(person.id) === String(draft.personId)) return prksPersonProfileDraftIsDirty(ctx, person);
    /* A refresh cleared the entity; the bound baseline still decides. */
    return !!draft.fieldBaseline && prksPersonProfileDraftIsDirty(ctx, { id: draft.personId });
}

/* Holds the browser leave warning exactly while this owner's draft is dirty (#1553). */
function prksSyncPersonProfileLeaveGuard(ctx) {
    if (!ctx || typeof prksSyncPageLeave !== 'function') return;
    const key = 'person-profile:' + String(ctx.tabId);
    const draft = ctx.ui ? ctx.ui.personProfileDraft : null;
    if (!draft) {
        prksReleasePageLeave(key);
        return;
    }
    prksSyncPageLeave(key, prksPersonProfileSessionDirty(ctx, draft), function () {
        return prksPersonProfileSessionDirty(ctx, draft);
    });
}

function prksEnsurePersonProfileDraft(ctx, person) {
    if (!ctx || !ctx.ui || !person || person.id == null) return null;
    const personId = String(person.id);
    const draft = ctx.ui.personProfileDraft;
    if (!draft || String(draft.personId) !== personId) {
        ctx.ui.personProfileDraft = prksPersonDraftFromEntity(person);
    }
    return ctx.ui.personProfileDraft;
}

/**
 * Mutate the one profile draft object. Replacing it would make the group
 * picker and the leave guard disagree with the Vue form.
 */
function prksBindPersonProfileDraft(ctx, personId, fields, groups, replaceGroups) {
    if (!ctx || !ctx.ui || personId == null) return null;
    const id = String(personId);
    let draft = ctx.ui.personProfileDraft;
    if (!draft || String(draft.personId) !== id) {
        draft = { personId: id, groups: [] };
        ctx.ui.personProfileDraft = draft;
    }
    const source = fields && typeof fields === 'object' ? fields : {};
    PRKS_PERSON_PROFILE_FIELDS.forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
            draft[key] = String(source[key] == null ? '' : source[key]);
        }
    });
    if (replaceGroups) {
        draft.groups = (Array.isArray(groups) ? groups : []).map((group) => ({
            id: group && group.id,
            name: String(group && group.name != null ? group.name : ''),
        }));
        draft.portraitChanged = false;
        draft.fieldBaseline = {};
        PRKS_PERSON_PROFILE_FIELDS.forEach((key) => {
            draft.fieldBaseline[key] = String(draft[key] == null ? '' : draft[key]);
        });
        draft.baselineGroupIds = (draft.groups || []).map((group) => String(group && group.id));
        prksStartPersonProfileEditPin(ctx, id);
    }
    if (typeof prksSyncPersonProfileLeaveGuard === 'function') prksSyncPersonProfileLeaveGuard(ctx);
    return draft;
}

/** The form holds a picture, or its removal, that Save has not sent yet. */
function prksMarkPersonPortraitDraft(ctx, personId, changed) {
    const draft = ctx && ctx.ui && ctx.ui.personProfileDraft;
    if (!draft || String(draft.personId) !== String(personId)) return;
    draft.portraitChanged = !!changed;
    prksSyncPersonProfileLeaveGuard(ctx);
}
window.prksMarkPersonPortraitDraft = prksMarkPersonPortraitDraft;

function prksPersonProfileRouteStill(ctx, personId) {
    if (!ctx || ctx.destroyed) return false;
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || route.name !== 'person') return false;
    const routeId = route.params && route.params.personId;
    if (String(routeId || '') !== String(personId)) return false;
    const person = ctx.getEntity && ctx.getEntity('person');
    return !!(person && String(person.id) === String(personId));
}

function prksPersonProfileEditSessionCurrent(ctx, generation, personId, draft) {
    if (!ctx || !ctx.ui || !ctx.ui.personDetailEditing) return false;
    if (!draft || ctx.ui.personProfileDraft !== draft || String(draft.personId) !== String(personId)) return false;
    if (
        typeof prksTabContextOwnsEntityRoute === 'function' &&
        prksTabContextOwnsEntityRoute(ctx, generation, 'person', personId, 'person')
    ) {
        return true;
    }
    /* A retained same-person refresh bumps generation. The editor is still
     * this person when the live route says so. */
    return prksPersonProfileRouteStill(ctx, personId);
}

function prksPersonProfileEditorCurrent(ctx, generation, personId, draft, editor) {
    if (!prksPersonProfileEditSessionCurrent(ctx, generation, personId, draft) || !editor) return false;
    if (editor.isConnected === false || String(editor.getAttribute('data-person-edit-id') || '') !== String(personId)) {
        return false;
    }
    const panel = document.getElementById('panel-content');
    if (
        panel &&
        panel.querySelector('.person-panel-edit') === editor &&
        typeof prksRightPanelOwnedBy === 'function' &&
        prksRightPanelOwnedBy(ctx, editor)
    ) {
        return true;
    }
    const root = ctx && ctx.root;
    return !!(root && typeof root.contains === 'function' && root.contains(editor));
}

const PRKS_PERSON_DRAFT_FIELDS = {
    'pd-first-name': 'first_name',
    'pd-last-name': 'last_name',
    'pd-aliases': 'aliases',
    'pd-about': 'about',
    'pd-birth-date': 'birth_date',
    'pd-death-date': 'death_date',
    'pd-image-url': 'image_url',
    'pd-link-wikipedia': 'link_wikipedia',
    'pd-link-stanford': 'link_stanford_encyclopedia',
    'pd-link-iep': 'link_iep',
    'pd-links-other': 'links_other',
};

/**
 * Person profile leave answer. Captures the open editor and asks
 * prksPersonProfileDraftIsDirty. The styled confirm stays Keep editing /
 * Discard changes. Retires when the Vue Person surface registers this probe.
 */
function prksAssessPersonProfileLeave(ctx) {
    const prevRoute = ctx && ctx.lastResolvedRoute;
    if (!ctx || !ctx.ui || !prevRoute || prevRoute.name !== 'person' || !ctx.ui.personDetailEditing) {
        return null;
    }
    const person = ctx.getEntity ? ctx.getEntity('person') : null;
    const draft = ctx.ui.personProfileDraft;
    if (!(person && draft && String(draft.personId) === String(person.id))) return null;
    if (
        typeof prksRightPanelOwnedBy === 'function' &&
        prksRightPanelOwnedBy(ctx) &&
        typeof prksSyncPersonProfileDraftFromEditor === 'function'
    ) {
        const panel = document.getElementById('panel-content');
        const editor = panel && panel.querySelector('.person-panel-edit');
        if (editor) prksSyncPersonProfileDraftFromEditor(ctx, editor, person.id, ctx.generation);
    }
    if (typeof prksPersonProfileDraftIsDirty !== 'function' || !prksPersonProfileDraftIsDirty(ctx, person)) {
        return null;
    }
    if (typeof prksConfirmUnsavedRouteLeave !== 'function') {
        return { status: 'rejected-unsaved-edit', feature: 'person-profile' };
    }
    return prksConfirmUnsavedRouteLeave({
        message: prksI18n.t('people.discardMessage'),
    }).then(function (ok) {
        return ok ? null : { status: 'rejected-unsaved-edit', feature: 'person-profile' };
    });
}

function prksSyncPersonProfileDraftFromEditor(ctx, editor, personId, generation) {
    const draft = ctx && ctx.ui && ctx.ui.personProfileDraft;
    if (!prksPersonProfileEditorCurrent(ctx, generation, personId, draft, editor)) return false;
    Object.entries(PRKS_PERSON_DRAFT_FIELDS).forEach(([id, key]) => {
        const field = editor.querySelector('#' + id);
        if (field) draft[key] = field.value;
    });
    if (typeof prksSyncPersonProfileLeaveGuard === 'function') prksSyncPersonProfileLeaveGuard(ctx);
    return true;
}

function openPersonProfileEdit() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const person = ctx && ctx.getEntity ? ctx.getEntity('person') : null;
    if (!ctx || !ctx.ui || !person) return;
    /* No connectivity guard: profile fields are durable. What can stop a save
     * is not knowing this Person's revisions, a fact about this device's cache
     * that the edit pin reports. */
    if (ctx && ctx.ui) {
        ctx.ui.personWorksEditing = false;
        ctx.ui.personDetailEditing = true;
    }
    const draft = prksEnsurePersonProfileDraft(ctx, person);
    // The mobile drawer would cover the editor and squeeze its fields to the
    // width of the backdrop. Keep the desktop and tiled panel behavior.
    if (typeof prksIsSmallScreen === 'function' && prksIsSmallScreen() &&
        document.body.classList.contains('prks-right-panel-open')) {
        const generation = ctx.generation;
        const opener = document.activeElement;
        prksToggleRightPanelOverlay(false);
        // Vue mounts the editor and a successful template Apply closes its
        // dialog before the next paint. Don't override a later focus choice.
        requestAnimationFrame(() => {
            if (prksGetFocusedTabContext() !== ctx || prksAnyModalOpen()) return;
            if (document.body.classList.contains('prks-right-panel-open')) return;
            if (document.activeElement !== document.body && document.activeElement !== opener) return;
            const editor = ctx.root?.querySelector('.person-panel-edit');
            if (!prksPersonProfileEditorCurrent(ctx, generation, person.id, draft, editor)) return;
            editor.querySelector('#pd-first-name')?.focus();
        });
    }
    /* Warm the membership revisions: opening the editor is the last moment
     * this device can reliably ask. A failed read changes nothing asked for. */
    if (typeof prksReadPersonGroupsStateForPerson === 'function' && person.id) {
        void Promise.resolve(prksReadPersonGroupsStateForPerson(person.id)).catch(() => {});
    }
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
    prksRefreshPersonDetailMain(ctx);
    /* Settle the freshly rendered editor against the CURRENT connectivity.
     * The binding only reacts to changes, so an editor opened while already
     * offline would otherwise show its group controls live until connectivity
     * happened to change again. */
    prksApplyPersonPanelOfflineState(ctx);
}

/* Panel Done asks as in-app leave does: a dirty draft closes only after Discard changes (#403). */
function closePersonProfileEdit() {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    if (ctx && ctx.ui) {
        const current = Number(ctx.ui.personEditSession);
        ctx.ui.personEditSession = (Number.isFinite(current) ? current : 0) + 1;
        ctx.ui.personDetailEditing = false;
        ctx.ui.personProfileDraft = null;
        if (typeof prksSyncPersonProfileLeaveGuard === 'function') prksSyncPersonProfileLeaveGuard(ctx);
    }
    if (typeof updatePanelContent === 'function') updatePanelContent('details');
    prksRefreshPersonDetailMain(ctx);
}

window.prksEnsurePersonProfileDraft = prksEnsurePersonProfileDraft;
window.prksPersonProfileDraftIsDirty = prksPersonProfileDraftIsDirty;
window.prksPersonProfileEditSessionCurrent = prksPersonProfileEditSessionCurrent;
window.prksPersonProfileEditorCurrent = prksPersonProfileEditorCurrent;
window.prksSyncPersonProfileDraftFromEditor = prksSyncPersonProfileDraftFromEditor;
window.prksAssessPersonProfileLeave = prksAssessPersonProfileLeave;
if (typeof prksTabLeave !== 'undefined' && prksTabLeave && typeof prksTabLeave.registerProbe === 'function') {
    prksTabLeave.registerProbe({
        id: 'person-profile',
        order: 20,
        assess: prksAssessPersonProfileLeave,
    });
}

async function deletePerson(explicitCtx, explicitGeneration) {
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const ctx = explicitCtx && typeof explicitCtx.getEntity === 'function' ? explicitCtx : focused;
    const generation = arguments.length > 1 && explicitGeneration != null ? explicitGeneration : (ctx && ctx.generation);
    const p = ctx && ctx.getEntity ? ctx.getEntity('person') : null;
    const personId = p && p.id ? String(p.id) : '';
    if (!personId) return;
    /* No connectivity guard: deleting a Person is durable now. The PROTECTION
     * is unchanged and still canonical -- a Person credited on a file cannot be
     * deleted -- and the check below is the local, earlier half of it, exactly
     * as it was when this made a request. */
    const linkedWorks = p ? prksUniquePersonWorks(p).length : 0;
    if (linkedWorks > 0) {
        await prksAlertMessage(prksI18n.t('people.delete.hasLinks'), prksI18n.t('people.delete.notAllowed'));
        return;
    }
    const mentions = window.prksCountNoteMentions ? await window.prksCountNoteMentions('person', personId) : null;
    if (
        typeof prksTabContextOwnsEntityRoute === 'function' &&
        !prksTabContextOwnsEntityRoute(ctx, generation, 'person', personId, 'person')
    ) return;
    const confirmed = await prksConfirmDestructive({
        title: prksI18n.t('people.delete.title'),
        message: [mentions === null ? prksI18n.t('people.delete.mentionsUnknown')
            : mentions ? prksI18n.t('people.delete.mentions', { count: mentions }) : '', prksI18n.t('people.delete.message')]
            .filter(Boolean).join(' '),
        confirmLabel: prksI18n.t('people.delete.confirm'),
    });
    if (!confirmed) return;
    if (
        typeof prksTabContextOwnsEntityRoute === 'function' &&
        !prksTabContextOwnsEntityRoute(ctx, generation, 'person', personId, 'person')
    ) return;
    const deleteBtn = typeof document !== 'undefined' && document.querySelector
        ? document.querySelector('[data-prks-role="' + PERSON_DELETE_ROLE + '"]')
        : null;
    if (deleteBtn && typeof prksSetButtonBusy === 'function') {
        prksSetButtonBusy(deleteBtn, true, { busyLabel: prksI18n.t('common.status.deleting') });
    }
    try {
        /* A tombstone, not a destruction: the acknowledged cache is untouched,
         * so a server that refuses the deletion restores them by doing nothing.
         * A Person created here and never sent folds away entirely. */
        await prksDeletePersonDurably(personId,
            typeof personDisplayName === 'function' ? personDisplayName(p) : '');
        if (
            typeof prksTabContextOwnsEntityRoute === 'function' &&
            !prksTabContextOwnsEntityRoute(ctx, generation, 'person', personId, 'person')
        ) return;
        if (ctx && typeof ctx.setEntity === 'function') ctx.setEntity('person', null);
        if (ctx && ctx.ui) {
            ctx.ui.personDetailEditing = false;
            ctx.ui.personWorksEditing = false;
        }
        if (typeof prksNavigate === 'function') prksNavigate('#/people', { replace: true, tabId: ctx.tabId });
    } catch (error) {
        if (ctx && ctx.isCurrent && ctx.isCurrent(generation)) {
            await prksAlertMessage(
                (error && error.prksLocalStoreCode === 'entity_deleted')
                    ? prksI18n.t('people.delete.alreadyDeleting')
                    : prksI18n.t('people.delete.failed'), prksI18n.t('people.delete.failedTitle'));
        }
    } finally {
        if (deleteBtn && typeof prksSetButtonBusy === 'function') prksSetButtonBusy(deleteBtn, false);
    }
}

function prksTogglePersonWorksEdit(explicitCtx) {
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const ctx = explicitCtx && typeof explicitCtx.getEntity === 'function' ? explicitCtx : focused;
    const p = ctx && ctx.getEntity ? ctx.getEntity('person') : null;
    if (!p || !ctx) return;
    const nowEditing = !!(ctx.ui && ctx.ui.personWorksEditing);
    if (nowEditing) {
        // Leaving relationship-edit mode stays possible while offline.
        ctx.ui.personWorksEditing = false;
    } else {
        if (!p.works || p.works.length === 0) return;
        if (prksPersonMutationBlocked('Editing relationships requires a connection to PRKS.')) return;
        ctx.ui.personWorksEditing = true;
    }
    const root = ctx.root;
    if (root && typeof renderPersonDetails === 'function') {
        renderPersonDetails(ctx, p, root);
    }
    if (typeof updatePanelContent === 'function') {
        updatePanelContent('details');
    }
}

/** Opens the Person merge dialog for the focused tab's Person; online only. */
function prksOpenPersonMergeFromProfile(button) {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const person = ctx && ctx.getEntity ? ctx.getEntity('person') : null;
    const personId = person && person.id ? String(person.id) : '';
    if (!personId || typeof window.prksOpenPersonMerge !== 'function') return;
    if (prksPersonMutationBlocked('Merging people requires a connection to PRKS.')) return;
    const generation = ctx.generation;
    const name = `${String(person.first_name || '').trim()} ${String(person.last_name || '').trim()}`.trim();
    window.prksOpenPersonMerge({ id: personId, name: name }, {
        returnFocus: button || null,
        opener: {
            tabId: ctx.tabId,
            /* As deletePerson: the merge acts for this tab while it still shows this Person. */
            owns: () => typeof prksTabContextOwnsEntityRoute !== 'function' ||
                prksTabContextOwnsEntityRoute(ctx, generation, 'person', personId, 'person'),
        },
    });
}
window.prksOpenPersonMergeFromProfile = prksOpenPersonMergeFromProfile;

function prksUniquePersonWorks(person) {
    const works = Array.isArray(person && person.works) ? person.works : [];
    const byId = new Map();
    works.forEach((w, idx) => {
        const rawId = w && w.id != null ? String(w.id).trim() : '';
        const key = rawId || `__row_${idx}`;
        if (!byId.has(key)) {
            byId.set(key, w);
        }
    });
    return Array.from(byId.values());
}

function prksPersonWorkRolesById(person) {
    const works = Array.isArray(person && person.works) ? person.works : [];
    const byId = new Map();
    works.forEach((w, idx) => {
        const rawId = w && w.id != null ? String(w.id).trim() : '';
        const key = rawId || `__row_${idx}`;
        if (!byId.has(key)) byId.set(key, []);
        const roles = byId.get(key);
        const role = w && w.role_type != null ? String(w.role_type).trim() : '';
        if (role && !roles.includes(role)) roles.push(role);
    });
    return byId;
}

function renderPersonProfileDetailsSidebarHtml(person) {
    if (!person) return '';
    const nWorks = prksUniquePersonWorks(person).length;
    const nGroups = Array.isArray(person.groups) ? person.groups.length : 0;
    const nRefs = personReferenceCount(person);
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const editing = !!(focused && focused.ui && focused.ui.personDetailEditing);
    const name = typeof personDisplayName === 'function' ? personDisplayName(person) : '';
    const icon = (key) => typeof prksIcon === 'function' ? prksIcon(key, { size: 'nav' }) : '';
    const editBtn = editing
        ? ''
        : `<button type="button" class="prks-btn prks-btn--primary person-sidebar__cta" data-prks-role="${PERSON_EDIT_ROLE}" data-prks-action="person-edit-open">${icon('pencil')}${prksEscapeHtml(prksI18n.t('people.sidebar.editProfile'))}</button>`;
    const deleteAttrs = nWorks === 0
        ? `data-prks-role="${PERSON_DELETE_ROLE}" data-prks-action="person-delete"`
        : 'disabled aria-describedby="person-sidebar-unlink-hint"';
    const templateLabel = prksEscapeHtml(prksI18n.t('people.sidebar.template'));
    const graphLabel = prksEscapeHtml(prksI18n.t('common.action.viewGraph'));
    return `
        <div class="doc-meta-card person-sidebar-summary">
            <a href="#/people" class="route-sidebar__link">${icon('arrow-left')}${prksEscapeHtml(prksI18n.t('sidebar.link.allPeople'))}</a>
            <h3>${prksEscapeHtml(name || prksI18n.t('people.sidebar.profile'))}</h3>
            <ul class="person-sidebar__stats">
                <li>${icon('fileText')}${prksEscapeHtml(prksI18n.t('people.sidebar.linkedFiles', { count: nWorks }))}</li>
                <li>${icon('users')}${prksEscapeHtml(prksI18n.t('people.sidebar.groups', { count: nGroups }))}</li>
                <li>${icon('link')}${prksEscapeHtml(prksI18n.t('people.sidebar.references', { count: nRefs }))}</li>
            </ul>
            ${editBtn}
            <div class="person-sidebar__tools">
                <button type="button" class="prks-btn prks-btn--secondary" data-prks-action="person-template" title="${templateLabel}" aria-label="${templateLabel}">${icon('filePen')}${prksEscapeHtml(prksI18n.t('people.sidebar.templateShort'))}</button>
                <button type="button" class="prks-btn prks-btn--secondary" id="prks-person-view-graph" data-prks-action="person-view-graph" title="${graphLabel}" aria-label="${graphLabel}">${icon('share-2')}${prksEscapeHtml(prksI18n.t('shell.nav.graph'))}</button>
            </div>
            <details class="person-sidebar__advanced" data-prks-escape-closes>
                <summary>${prksEscapeHtml(prksI18n.t('people.sidebar.manage'))}${icon('chevronDown')}</summary>
                <div class="person-sidebar__advanced-actions">
                    <button type="button" class="prks-btn prks-btn--secondary" data-prks-action="person-merge">${icon('merge')}${prksEscapeHtml(prksI18n.t('people.sidebar.merge'))}</button>
                    <button type="button" class="prks-btn prks-btn--quiet-danger" ${deleteAttrs}>${icon('trash')}${prksEscapeHtml(prksI18n.t('people.delete.confirm'))}</button>
                </div>
                ${nWorks ? `<p id="person-sidebar-unlink-hint" class="prks-field__help">${prksEscapeHtml(prksI18n.t('people.sidebar.unlinkFirst'))}</p>` : ''}
            </details>
        </div>`;
}

/* The profile fields this editor owns, in the durable family's vocabulary.
 * One list: a field the form can change but the queue cannot carry would be
 * savable online and impossible offline. */
const PRKS_PERSON_PROFILE_FIELDS = Object.freeze([
    'first_name', 'last_name', 'aliases', 'about', 'image_url',
    'link_wikipedia', 'link_stanford_encyclopedia', 'link_iep',
    'links_other', 'birth_date', 'death_date',
]);

/* Reads the edit base this session saves against. Null when the revisions cannot be read here. */
async function prksReadPersonProfileEditPin(pin) {
    try {
        const ops = typeof prksDurableOperationsOrNone === 'function'
            ? await prksDurableOperationsOrNone() : [];
        const read = await prksPinPersonProfileEditBase(pin.personId, pin.shown, ops, pin.portrait);
        if (!read) return null;
        pin.awaiting = read.awaiting;
        return read.pinned;
    } catch (_e) {
        return null;
    }
}

/* The sync runtime retires an acknowledged row at once, so each open editor
 * keeps the ACKs for its Person until its session ends. Unrelated traffic
 * never evicts them. */
const prksPersonEditPins = new Set();
let prksPersonFieldAcksWatched = null;

function prksPersonEditPinLive(entry) {
    const ui = entry.ctx && !entry.ctx.destroyed ? entry.ctx.ui : null;
    return !!ui && ui.personProfileEditPin === entry.pin
        && entry.pin.session === prksPersonEditSessionToken(entry.ctx);
}

function prksPrunePersonEditPins() {
    prksPersonEditPins.forEach((entry) => {
        if (!prksPersonEditPinLive(entry)) prksPersonEditPins.delete(entry);
    });
}

function prksWatchPersonFieldAcks() {
    const sync = window.prksSync;
    if (!sync || sync === prksPersonFieldAcksWatched || typeof sync.subscribe !== 'function') return;
    prksPersonFieldAcksWatched = sync;
    sync.subscribe(event => {
        const ack = window.prksSyncReconcile.fieldAckOf(event, 'SET_PERSON_METADATA_FIELD');
        if (!ack) return;
        prksPrunePersonEditPins();
        prksPersonEditPins.forEach((entry) => {
            if (entry.pin.personId === ack.entity_id) entry.pin.acks.set(ack.op_id, ack);
        });
    });
}

/* Pins the base when an edit session starts, from the record the form opened on (#689). */
function prksStartPersonProfileEditPin(ctx, personId) {
    if (!ctx || !ctx.ui || typeof prksPinPersonProfileEditBase !== 'function') return;
    prksWatchPersonFieldAcks();
    const person = ctx.getEntity ? ctx.getEntity('person') : null;
    if (!person || String(person.id) !== String(personId)) return;
    const shown = {};
    PRKS_PERSON_PROFILE_FIELDS.forEach((key) => {
        shown[key] = String(person[key] == null ? '' : person[key]);
    });
    /* Tracked before the base is read, so an ACK that lands during the read is kept. */
    const pin = {
        personId: String(personId),
        session: prksPersonEditSessionToken(ctx),
        shown: shown,
        portrait: person.portrait,
        acks: new Map(),
        awaiting: {},
        base: null,
    };
    ctx.ui.personProfileEditPin = pin;
    prksPrunePersonEditPins();
    prksPersonEditPins.add({ ctx: ctx, pin: pin });
    pin.base = prksReadPersonProfileEditPin(pin);
}

function prksPersonProfileEditPin(ctx, personId, session) {
    const pin = ctx && ctx.ui ? ctx.ui.personProfileEditPin : null;
    if (!pin || pin.personId !== String(personId) || pin.session !== session) return null;
    return pin;
}

/** The groups the Person record on screen says they are in. */
function prksPersonEditGroupIds(ctx) {
    const person = ctx && ctx.getEntity ? ctx.getEntity('person') : null;
    return (person && Array.isArray(person.groups) ? person.groups : [])
        .map(g => String(g && g.id));
}

function prksPersonEditSessionToken(ctx) {
    const value = ctx && ctx.ui && ctx.ui.personEditSession;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function prksPersonEditSessionStill(ctx, personId, session) {
    if (!ctx || !ctx.ui || ctx.destroyed) return false;
    if (prksPersonEditSessionToken(ctx) !== session) return false;
    if (!ctx.ui.personDetailEditing) return false;
    return prksPersonProfileRouteStill(ctx, personId);
}

function prksPersonProfileSaveMessage(error) {
    const code = error && error.prksLocalStoreCode;
    if (code === 'scope_busy') return prksI18n.t('people.save.scopeBusy');
    if (code === 'pending_elsewhere') return prksI18n.t('people.save.pendingElsewhere');
    if (code === 'dependency_failed') return prksI18n.t('people.save.dependencyFailed');
    return prksI18n.t('people.save.failedLocally');
}

async function prksSavePersonGroupIds(personId, afterIds, beforeIds, stillOwns) {
    const before = prksSortedUniqueIds(beforeIds);
    const after = prksSortedUniqueIds(afterIds);
    const added = after.filter((id) => before.indexOf(id) === -1);
    const removed = before.filter((id) => after.indexOf(id) === -1);
    if (!added.length && !removed.length) return { ok: true, message: '' };
    const failures = [];
    const steps = [];
    for (const groupId of added.concat(removed)) {
        if (typeof stillOwns === 'function' && !stillOwns()) break;
        const present = added.indexOf(groupId) !== -1;
        try {
            const recorded = typeof prksSetPersonGroupMembership === 'function' &&
                await prksSetPersonGroupMembership(groupId, personId, present, true, stillOwns,
                    step => steps.push(step));
            if (typeof stillOwns === 'function' && !stillOwns()) break;
            if (!recorded) failures.push(groupId);
        } catch (_e) {
            if (typeof stillOwns === 'function' && !stillOwns()) break;
            failures.push(groupId);
        }
    }
    if (steps.length) window.prksShowChange?.({ text: prksI18n.t('undo.change.groups', { count: steps.length }), steps });
    if (typeof stillOwns === 'function' && !stillOwns()) return { ok: true, message: '' };
    if (!failures.length) return { ok: true, message: '' };
    return { ok: false, message: prksI18n.t('people.detail.groupsNotSaved', { count: failures.length }) };
}

function prksFinishPersonProfileSave(ctx, person) {
    if (person && typeof ctx.setEntity === 'function') ctx.setEntity('person', person);
    if (person) {
        ctx.routeSidebar = {
            personDisplayName: typeof personDisplayName === 'function' ? personDisplayName(person) || 'Person' : 'Person',
            linkedWorks: prksUniquePersonWorks(person).length,
        };
    }
    if (ctx.ui) {
        ctx.ui.personDetailEditing = false;
        ctx.ui.personProfileDraft = null;
        ctx.ui.personProfileEditPin = null;
        ctx.ui.personEditSession = prksPersonEditSessionToken(ctx) + 1;
        prksPrunePersonEditPins();
        if (typeof prksSyncPersonProfileLeaveGuard === 'function') prksSyncPersonProfileLeaveGuard(ctx);
    }
    if (person && ctx.root && ctx.mounted) renderPersonDetails(ctx, person, ctx.root);
    if (
        typeof updatePanelContent === 'function' &&
        typeof prksRightPanelOwnedBy === 'function' &&
        prksRightPanelOwnedBy(ctx)
    ) {
        updatePanelContent('details');
    }
}

function prksPersonProfileDesiredChanges(draftFields, baselineFields) {
    const desired = {};
    for (const key of PRKS_PERSON_PROFILE_FIELDS) {
        const next = String(draftFields[key] == null ? '' : draftFields[key]);
        const previous = String(baselineFields[key] == null ? '' : baselineFields[key]);
        if (next === previous) continue;
        if (key === 'birth_date' || key === 'death_date') {
            const iso = parsePersonBirthDeathField(next);
            if (iso === null) {
                return { error: prksI18n.t(key === 'birth_date' ? 'people.detail.birthInvalid' : 'people.detail.deathInvalid') };
            }
            desired[key] = iso;
        } else {
            desired[key] = next;
        }
    }
    return { desired: desired };
}

function prksPersonProfileWriteStillOwned(ctx, personId, session) {
    /* A retained refresh of this Person bumps route generation and restores
     * the same edit session. That save is still this Person. A different
     * Person, or a cancel that opened a new session, is not. */
    return prksPersonEditSessionStill(ctx, personId, session);
}

/** The bases of an edit session: pinned when Edit opened, moved on by the session's own acknowledged saves. */
async function prksSettledPersonEditBase(pin) {
    const held = pin ? await pin.base : null;
    return held && window.prksSyncReconcile.settleEditBase(held, pin.acks.values(), pin.awaiting);
}

async function prksPersonPortraitBase(ctx, personId) {
    const session = prksPersonEditSessionToken(ctx);
    const base = await prksSettledPersonEditBase(prksPersonProfileEditPin(ctx, personId, session));
    return base && { session: session, revision: base.image_url ? base.image_url.revision : null };
}
window.prksPersonPortraitBase = prksPersonPortraitBase;

function prksMovePersonPortraitBase(ctx, personId, session, revision) {
    const pin = prksPersonProfileEditPin(ctx, personId, session);
    if (!pin) return;
    pin.shown = Object.assign({}, pin.shown, { image_url: '' });
    pin.base = Promise.resolve(pin.base).then(base => base &&
        Object.assign({}, base, { image_url: { value: '', revision: revision } }));
}
window.prksMovePersonPortraitBase = prksMovePersonPortraitBase;

async function prksWriteDirtyPersonFields(ctx, personId, desired, session) {
    const pin = prksPersonProfileEditPin(ctx, personId, session);
    const pinned = await prksSettledPersonEditBase(pin);
    if (!prksPersonProfileWriteStillOwned(ctx, personId, session)) return { ok: true, skipped: true, message: '' };
    if (!pinned) {
        return {
            ok: false,
            message: prksI18n.t('people.save.notPrepared'),
        };
    }
    /* Measured against the revisions pinned when Edit opened: a field saved
     * elsewhere since then reaches the server as a revision conflict instead
     * of silently replacing that save. */
    const edits = window.prksSyncReconcile.pinnedEdits(pin.shown, desired, pinned);
    if (!Object.keys(edits.changes).length) return { ok: true, message: '' };
    if (edits.unknown.length) {
        return {
            ok: false,
            message: prksI18n.t('people.save.changedElsewhere'),
        };
    }
    const stillOwned = () => prksPersonProfileWriteStillOwned(ctx, personId, session);
    const written = await prksSavePersonFieldsDurably(personId, edits.changes, edits.base, stillOwned);
    if (!stillOwned()) return { ok: true, skipped: true, message: '' };
    /* The editor stays open when a later step fails, and its next Save must
     * replace these edits rather than refuse them as edits from another session. */
    const advanced = window.prksSyncReconcile.advanceEditBase(pinned, edits.changes,
        Array.isArray(written) ? written : []);
    pin.shown = Object.assign({}, pin.shown, edits.changes);
    pin.base = Promise.resolve(advanced);
    return { ok: true, message: '' };
}

/**
 * Persist one edit session. Only fields that differ from the session baseline
 * are sent. The live person route and this edit-session token are checked
 * immediately before each durable write, and those writers re-check it
 * after their own reads. Route generation is not that key:
 * a retained refresh of the same Person bumps it. An older session must not
 * write into, or close, a later one.
 */
/** `recordChanged`: Save changed the stored record already, so the page must not show the one it holds. */
async function savePersonProfileDraft(ctx, personId, draftFields, baselineFields, groupIds, baselineGroupIds, session, generation, recordChanged) {
    const fail = (message) => ({ ok: false, message: message || prksI18n.t('people.detail.couldNotSave') });
    const stillOwned = () => prksPersonProfileWriteStillOwned(ctx, personId, session);
    void generation;
    if (!ctx || !personId || !draftFields || !baselineFields) return fail(prksI18n.t('people.detail.couldNotSave'));
    if (!String(draftFields.last_name || '').trim()) return fail(prksI18n.t('people.detail.lastNameRequired'));
    const built = prksPersonProfileDesiredChanges(draftFields, baselineFields);
    if (built.error) return fail(built.error);
    const membershipChanged = prksSortedUniqueIds(groupIds).join('\0') !== prksSortedUniqueIds(baselineGroupIds).join('\0');
    const fieldNames = Object.keys(built.desired);
    if (!fieldNames.length && !membershipChanged && !recordChanged) {
        if (!prksPersonEditSessionStill(ctx, personId, session)) return { ok: true, message: '' };
        prksFinishPersonProfileSave(ctx, ctx.getEntity ? ctx.getEntity('person') : null);
        return { ok: true, message: '' };
    }
    if (fieldNames.length) {
        try {
            const written = await prksWriteDirtyPersonFields(ctx, personId, built.desired, session);
            if (written.skipped) return { ok: true, message: '' };
            if (!written.ok) return fail(written.message);
        } catch (error) {
            return fail(prksPersonProfileSaveMessage(error));
        }
    }
    if (membershipChanged) {
        if (!stillOwned()) return { ok: true, message: '' };
        const changedGroups = await prksSavePersonGroupIds(personId, groupIds, baselineGroupIds, stillOwned);
        if (!changedGroups.ok) return fail(changedGroups.message);
    }
    if (!prksPersonEditSessionStill(ctx, personId, session) || !stillOwned()) return { ok: true, message: '' };
    const person = typeof prksPersonRecordFor === 'function' ? await prksPersonRecordFor(personId) : null;
    if (!prksPersonEditSessionStill(ctx, personId, session) || !stillOwned()) return { ok: true, message: '' };
    prksFinishPersonProfileSave(ctx, person);
    return { ok: true, message: '' };
}
window.savePersonProfileDraft = savePersonProfileDraft;

const PRKS_PERSON_WORK_CARD_KEYS = [
    'file_path',
    'thumb_url',
    'thumb_page',
    'status',
    'doc_type',
    'year',
    'published_date',
    'file_size_bytes',
    'duration_ms',
    'picture_count',
    'copy_kind',
    'created_at',
    'last_opened_at',
    'linked_authors',
    'linked_people',
    'author_text',
    'primary_author',
    'primary_editor',
    'source_kind',
    'source_url',
    'provider',
    'provider_id',
];

function prksPersonWorkCardFields(row) {
    const card = {};
    PRKS_PERSON_WORK_CARD_KEYS.forEach((key) => {
        if (row && Object.prototype.hasOwnProperty.call(row, key)) card[key] = row[key];
    });
    return card;
}

function prksPersonViewRecord(ctx, person) {
    const worksEditing = !!(ctx && ctx.ui && ctx.ui.personWorksEditing);
    const rolesByWork = prksPersonWorkRolesById(person);
    const baseWorks = worksEditing ? (person.works || []) : prksUniquePersonWorks(person);
    const membership = typeof prksEffectivePersonWorks === 'function'
        ? prksEffectivePersonWorks(person, baseWorks)
        : baseWorks;
    const rows = typeof prksEffectiveWorkSummaryRows === 'function'
        ? prksEffectiveWorkSummaryRows(membership)
        : membership;
    const works = (rows || []).map((w) => {
        const workId = w && w.id != null ? String(w.id).trim() : '';
        if (!workId) return null;
        if (typeof prksIsLivePendingWorkDeletion === 'function' && prksIsLivePendingWorkDeletion(workId)) return null;
        const roles = rolesByWork.get(workId) || [];
        const role = (w && w.role_type) || roles[0] || 'Linked';
        let subtitle = role;
        if (!worksEditing) {
            const credit = (person.works || [])
                .filter((x) => x && String(x.id) === workId)
                .map((x) => (x.credit_name != null ? String(x.credit_name).trim() : ''))
                .find(Boolean) || '';
            const roleContext = (roles.length ? roles : [role]).join(' · ');
            subtitle = prksI18n.joinFacts([roleContext, credit]);
        }
        return Object.assign(prksPersonWorkCardFields(w), {
            id: workId,
            title: w && w.title,
            role_type: role,
            order_index: w && w.order_index != null && w.order_index !== '' ? String(w.order_index) : '0',
            subtitle: subtitle,
        });
    }).filter(Boolean);
    return Object.assign({}, person, { works: works });
}

function prksRefreshPersonDetailMain(ctx) {
    const owner = ctx || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!owner || !owner.root || owner.destroyed) return;
    const route = owner.lastResolvedRoute;
    if (!route || route.name !== 'person') return;
    const personId = route.params && route.params.personId ? String(route.params.personId) : '';
    if (!personId) return;
    const person = owner.getEntity ? owner.getEntity('person') : null;
    if (!person || person.id == null || String(person.id) !== personId) return;
    renderPersonDetails(owner, person, owner.root);
}

function prksRetainPersonEditAcrossRefresh(ctx, keepEditing, draft, keepWorksEditing) {
    if (!ctx || !ctx.ui) return;
    if (keepEditing) {
        ctx.ui.personDetailEditing = true;
        ctx.ui.personProfileDraft = draft || null;
    } else {
        ctx.ui.personDetailEditing = false;
        ctx.ui.personProfileDraft = null;
    }
    ctx.ui.personWorksEditing = !!keepWorksEditing;
    if (typeof prksSyncPersonProfileLeaveGuard === 'function') prksSyncPersonProfileLeaveGuard(ctx);
}
window.prksRetainPersonEditAcrossRefresh = prksRetainPersonEditAcrossRefresh;

function prksRememberPersonIndexCreate(owner) {
    const ctx = owner && owner.tabId
        ? owner
        : (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    const onIndex = !!(route && (route.name === 'people' || route.name === 'people-role'));
    window.__prksPersonIndexCreateOrigin = ctx && ctx.tabId && onIndex
        ? {
            tabId: String(ctx.tabId),
            generation: typeof ctx.generation === 'number' ? ctx.generation : null,
        }
        : null;
}

function prksClearPersonIndexCreateOrigin() {
    window.__prksPersonIndexCreateOrigin = null;
    window.__prksPersonIndexCreateArmed = false;
}

function prksOpenNewPersonModalFromPeoplePage(owner) {
    prksRememberPersonIndexCreate(owner);
    window.__prksPersonIndexCreateArmed = true;
    if (typeof openModal === 'function') openModal('person-modal');
}

function prksTakePersonIndexCreateTabId() {
    const origin = window.__prksPersonIndexCreateOrigin || null;
    window.__prksPersonIndexCreateOrigin = null;
    window.__prksPersonIndexCreateArmed = false;
    if (!origin || !origin.tabId) return '';
    const ctx = typeof prksGetTabContext === 'function' ? prksGetTabContext(origin.tabId) : null;
    if (!ctx || ctx.destroyed || !ctx.tabId) return '';
    if (origin.generation != null && ctx.generation !== origin.generation) return '';
    const route = ctx.lastResolvedRoute || ctx.route;
    if (!route || (route.name !== 'people' && route.name !== 'people-role')) return '';
    return String(ctx.tabId);
}
window.prksOpenNewPersonModalFromPeoplePage = prksOpenNewPersonModalFromPeoplePage;
window.prksTakePersonIndexCreateTabId = prksTakePersonIndexCreateTabId;
window.prksClearPersonIndexCreateOrigin = prksClearPersonIndexCreateOrigin;

function prksRefreshMountedPersonSurfaces() {
    if (typeof prksForEachMountedTabContext !== 'function') {
        prksRefreshPersonDetailMain();
        return;
    }
    prksForEachMountedTabContext((ctx) => prksRefreshPersonDetailMain(ctx));
}
window.prksRefreshPersonDetailMain = prksRefreshPersonDetailMain;
window.prksRefreshMountedPersonSurfaces = prksRefreshMountedPersonSurfaces;
window.prksBindPersonProfileDraft = prksBindPersonProfileDraft;

function prksInsetPersonEditorForDetailsOverlay(root) {
    const editor = root && root.querySelector ? root.querySelector('.person-panel-edit') : null;
    if (!editor) return;
    editor.style.marginRight = '';
    if (!document.body.classList.contains('prks-right-panel-open')) return;
    const panel = document.getElementById('right-panel');
    if (!panel) return;
    const editorBox = editor.getBoundingClientRect();
    const panelBox = panel.getBoundingClientRect();
    const overlap = Math.min(editorBox.right, panelBox.right) - Math.max(editorBox.left, panelBox.left);
    if (overlap > 1) editor.style.marginRight = Math.ceil(overlap) + 'px';
}

function prksInsetOpenPersonEditorsForDetailsOverlay() {
    if (typeof prksForEachMountedTabContext !== 'function') return;
    prksForEachMountedTabContext((ctx) => {
        if (!ctx || !ctx.root || !ctx.ui || !ctx.ui.personDetailEditing) return;
        prksInsetPersonEditorForDetailsOverlay(ctx.root);
    });
}
window.prksInsetOpenPersonEditorsForDetailsOverlay = prksInsetOpenPersonEditorsForDetailsOverlay;

function renderPersonDetails(ctx, person, container) {
    if (!container) return;
    if (person && ctx && typeof ctx.setEntity === 'function') ctx.setEntity('person', person);
    if (!person && ctx && typeof ctx.setEntity === 'function') ctx.setEntity('person', null);
    const route = ctx && (ctx.lastResolvedRoute || ctx.route);
    const personId = (person && person.id) || (route && route.params && route.params.personId) || '';
    const view = person ? prksPersonViewRecord(ctx, person) : null;
    prksPresentVueRoute(ctx, container, 'person', {
        availability: person ? 'ready' : 'not-found',
        person: view,
        personId: personId ? String(personId) : '',
        editing: !!(person && ctx && ctx.ui && ctx.ui.personDetailEditing),
        worksEditing: !!(person && ctx && ctx.ui && ctx.ui.personWorksEditing),
        offlineCached: !!(ctx && ctx.ui && ctx.ui.personOfflineCached),
        generation: ctx && ctx.generation,
    });
    if (typeof window.prksInitLazyWorkThumbs === 'function') {
        window.prksInitLazyWorkThumbs(container);
    }
    prksBindPersonOfflineState(ctx, container);
    if (typeof prksRefreshIcons === 'function') prksRefreshIcons(container);
    prksInsetPersonEditorForDetailsOverlay(container);
}
