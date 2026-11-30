'use strict';
/* #1465: generated operation sequences through the real browser queue
 * (local-store.js), drain (sync-runtime.js) and ACK reconciliation
 * (offline-runtime.js), against a server double that answers as the ledger
 * pinned by tests/pg/test_sync_ledger.py does. Families: Work and Folder Tag
 * links, Folder fields, Playlist fields, Person Group fields, Position fields,
 * Argument fields, and a Concept's definition and identity.
 *
 * Playlist edits go through the real caller: an edit session pins its base
 * when it opens (prksPinPlaylistEdit), checks it with pinnedEdits at Save,
 * and saves through updatePlaylist, which settles the pin
 * (prksSettlePinnedPlaylistBase) before savePlaylistFields. Group edits go
 * through savePersonGroupEditor the same way, from a base pinned by
 * prksPinPersonGroupEditBase. Two tabs share the device's queue and cache,
 * and a session may stay open across drains. Position edits go through the
 * api.js wrapper updatePosition, which reads its base when it saves.
 * Argument edits go through the editor's prksCommitArgumentEditorDraft,
 * from the session prksPrepareArgumentEdit pinned when Edit opened. A
 * Concept's definition, alias set and name are edited in sessions that pin
 * their base when they open (prksBeginConceptDefinitionEdit, and
 * prksBeginConceptAliasesEdit for both the alias editor and Rename), and
 * save through updateConcept and putConceptAliases.
 *
 * Every sequence checks, after each step:
 * - each op_id the server receives was queued by an edit, and a cancelled
 *   (coalesced away) op_id is never sent;
 * - every send of an op_id after one that may have executed carries the
 *   same envelope, so the ledger replays it and it takes effect at most once;
 * - the newest intent of every scope stays queued until its own op_id is
 *   ledgered, and no other row replaces it;
 * - once a live owner has drained, no row stays `syncing`.
 * Then it heals every fault, resolves conflicts and drains: the queue MUST be
 * empty, and every cached record read after the last remote change of its
 * scope MUST equal the server or be gone.
 *
 * PRKS_QUEUE_SEED and PRKS_QUEUE_RUNS choose the sequences. A failing
 * sequence is shrunk and printed; it then belongs in REGRESSIONS.
 */
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
const readOrder = require('./lib/read_order.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/work-tag-state.js');
require('../../frontend/js/folder-tag-state.js');
require('../../frontend/js/folder-state.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/playlist-state.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/person-group-state.js');
require('../../frontend/js/position-state.js');
require('../../frontend/js/argument-state.js');
require('../../frontend/js/concept-state.js');
globalThis.window = globalThis;
const { updatePlaylist } = require('../../frontend/js/components/playlists.js');
require('../../frontend/js/components/people-groups.js');
require('./lib/top_level_function.js').loadFrontendFunctions('js/api.js',
    ['prksPositionSaveMessage', 'prksPositionBaseUnavailable', 'prksPositionChangedElsewhere', 'updatePosition',
        'prksConceptSaveMessage', 'prksConceptBaseUnavailable', 'updateConcept', 'putConceptAliases']);

const WORK = 'W-1';
const FOLDER = 'F-1';
const TAGS = ['T-1', 'T-2'];
const TEXT_FIELDS = ['title', 'description'];
const VALUES = { title: ['Alpha', 'Beta', 'Gamma'], description: ['', 'One', 'Two'] };
const FAULTS = ['none', 'none', 'none', 'lost', 'duplicate', 'unavailable', 'unavailable_coded', 'unsatisfied',
    'refused', 'offline', 'reload', 'owner_gone', 'cache_fails', 'cache_kind_fails'];
/* The cache records one `cache_kind_fails` drain fails, one at a time: every
 * other write commits, so a reconciler that ignores this one write retires
 * its row while the record keeps the older value (#1509). */
const CACHE_KINDS = ['work', 'work-tag-options', 'folder', 'folder-tag-options', 'folder-state', 'folders:index',
    'playlist', 'playlist-state', 'playlist-edit-base', 'playlists:index',
    'person-group', 'person-group-state', 'person-group-edit-base', 'person-groups:index', 'people:index',
    'position', 'position-state', 'position-edit-base', 'positions:index', 'research-graph-core',
    'argument', 'argument-state', 'argument-edit-base', 'concept', 'concept-state', 'concepts:index'];
const LINKS = [['work', 'T-1'], ['work', 'T-2'], ['folder', 'T-1'], ['folder', 'T-2']];
const PLAYLIST = 'PL-1';
const PLAYLIST_FIELDS = ['title', 'description'];
/* What an editor may type: the server stores the text stripped as Python's
 * `str.strip()` strips it, and an empty title as the default name
 * (playlist_rules.canonical_wire). U+0085 is Python whitespace and U+FEFF is
 * not; JavaScript's `trim()` has it the other way round. */
const PLAYLIST_VALUES = { title: ['Alpha', 'Beta', ' Beta ', '', '\u0085Beta'],
    description: ['', 'One', ' One', '\ufeffOne'] };
const TABS = ['A', 'B'];
/* Every character `str.isspace()` accepts, written out here so the double
 * does not share the client's table. */
const PY_WHITESPACE = '[\t\n\u000b\u000c\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]';
const PY_STRIP = new RegExp('^' + PY_WHITESPACE + '+|' + PY_WHITESPACE + '+$', 'g');
const canonicalPlaylistValue = (field, value) => {
    const text = String(value == null ? '' : value).replace(PY_STRIP, '');
    return field === 'title' ? (text || 'Untitled playlist') : text;
};
const GROUP = 'PG-1';
const GROUP_FIELDS = ['name', 'description'];
/* group_rules.canonical_wire strips both fields. The editor refuses an
 * empty name and trims the name with JavaScript `trim()` before it saves. */
const GROUP_VALUES = { name: ['Alpha', 'Beta', ' Beta ', '\u0085Beta'],
    description: ['', 'One', ' One', '\ufeffOne'] };
const canonicalGroupValue = (_field, value) => String(value == null ? '' : value).replace(PY_STRIP, '');
const POSITION = 'P-1';
const POSITION_FIELDS = ['name', 'description'];
/* position_rules.canonical_wire stores a name as Python's
 * `" ".join(name.split())` and a description as typed. */
const POSITION_VALUES = { name: ['Alpha', 'Beta', ' Beta ', 'Beta \u3000Gamma', '\u0085Beta'],
    description: ['', 'One', ' One', '\ufeffOne'] };
const PY_RUNS = new RegExp(PY_WHITESPACE + '+', 'g');
const canonicalPositionValue = (field, value) => {
    const text = String(value == null ? '' : value);
    return field === 'name' ? text.replace(PY_STRIP, '').replace(PY_RUNS, ' ') : text;
};
const ARGUMENT = 'A-1';
const ARGUMENT_FIELDS = ['name', 'kind', 'main_text'];
/* argument_rules.canonical_wire stores a name as a Position name, a kind
 * stripped, and a body as typed. The editor saves only `argument` or `stance`. */
const ARGUMENT_VALUES = { name: POSITION_VALUES.name, kind: ['argument', 'stance'],
    main_text: POSITION_VALUES.description };
const canonicalArgumentValue = (field, value) => {
    const text = String(value == null ? '' : value);
    if (field === 'kind') return text.replace(PY_STRIP, '');
    return canonicalPositionValue(field === 'name' ? 'name' : 'description', text);
};
const CONCEPT = 'C-1';
/* Another Concept, whose cached detail names CONCEPT as its parent. */
const CHILD = 'C-2';
const CONCEPT_FIELDS = ['description'];
/* concept_rules stores a definition as typed. */
const CONCEPT_VALUES = { description: POSITION_VALUES.description };
const canonicalConceptValue = (_field, value) => String(value == null ? '' : value);
/* research_markup.canonical_concept_name: NFC, then Python's `" ".join(name.split())`. */
const canonicalConceptName = value => String(value).normalize('NFC').replace(PY_STRIP, '').replace(PY_RUNS, ' ');
/* What a rename may type, and the alias sets an alias edit may save. */
const CONCEPT_NAMES = ['Alpha', 'Beta', ' Beta ', 'Beta \u3000Gamma', 'alpha'];
const ALIAS_SETS = [[], ['Alt'], ['Alt', 'Other'], ['alt'], ['Other', ' Alt ']];
const IDENTITY_SCOPE = 'concept:identity';

const tagRow = id => ({ id, name: 'Tag ' + id, color: null, aliases: [] });
const linkScope = (owner, tag) => owner + ':' + tag;
const fieldScope = field => 'field:' + field;
const playlistScope = field => 'playlist:' + field;
const groupScope = field => 'group:' + field;
const positionScope = field => 'position:' + field;
const argumentScope = field => 'argument:' + field;
const conceptScope = field => 'concept:' + field;
const tick = () => new Promise(resolve => setImmediate(resolve));

/* The text field families whose server stores canonical text. */
const EDITORS = {
    playlist: { label: 'Playlist', operation: 'SET_PLAYLIST_FIELD', id: PLAYLIST, fields: PLAYLIST_FIELDS,
        values: PLAYLIST_VALUES, canonical: canonicalPlaylistValue, scope: playlistScope,
        baseKind: 'playlist-edit-base', history: server => server.playlistHistory,
        held: server => server.playlist },
    group: { label: 'Person Group', operation: 'SET_PERSON_GROUP_FIELD', id: GROUP, fields: GROUP_FIELDS,
        values: GROUP_VALUES, canonical: canonicalGroupValue, scope: groupScope,
        baseKind: 'person-group-edit-base', history: server => server.groupHistory,
        held: server => server.group },
    position: { label: 'Position', operation: 'SET_POSITION_FIELD', id: POSITION, fields: POSITION_FIELDS,
        values: POSITION_VALUES, canonical: canonicalPositionValue, scope: positionScope,
        baseKind: 'position-edit-base', history: server => server.positionHistory,
        held: server => server.position },
    argument: { label: 'Argument', operation: 'SET_ARGUMENT_FIELD', id: ARGUMENT, fields: ARGUMENT_FIELDS,
        values: ARGUMENT_VALUES, canonical: canonicalArgumentValue, scope: argumentScope,
        baseKind: 'argument-edit-base', history: server => server.argumentHistory,
        held: server => server.argument },
    /* The sync-state entry holds each definition with its revision, so it is the edit base. */
    concept: { label: 'Concept', operation: 'SET_CONCEPT_FIELD', id: CONCEPT, fields: CONCEPT_FIELDS,
        values: CONCEPT_VALUES, canonical: canonicalConceptValue, scope: conceptScope,
        baseKind: 'concept-state', history: server => server.conceptHistory,
        held: server => server.concept },
};
const editorOf = op => Object.values(EDITORS).find(editor => editor.operation === op.operation) || null;

/* The fake IndexedDB settles each request on a zero-delay timer; an
 * immediate keeps the same order without the 1 ms timer floor. */
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...args) => (ms ? realSetTimeout(fn, ms, ...args) : setImmediate(fn, ...args));
globalThis.clearTimeout = handle => (handle && handle.constructor && handle.constructor.name === 'Immediate'
    ? clearImmediate(handle) : realClearTimeout(handle));

function rng(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* ---- the server: ledger answers as tests/pg/test_sync_ledger.py pins them ---- */

function createServer() {
    const links = new Map(LINKS.map(([owner, tag]) => [linkScope(owner, tag), { present: false, revision: 0 }]));
    const fields = new Map(TEXT_FIELDS.map(f => [f, { value: VALUES[f][0], revision: 0 }]));
    /* Each text family's fields, and the value each field held at each revision. */
    const texts = {};
    for (const [key, editor] of Object.entries(EDITORS)) {
        const held = new Map(editor.fields.map(f => [f, { value: editor.canonical(f, editor.values[f][0]), revision: 0 }]));
        texts[key] = { held, history: new Map(editor.fields.map(f => [f, [held.get(f).value]])) };
    }
    /* The name and the alias set, one aggregate; `history[revision]` is what it held then. */
    const identity = { name: 'Alpha', aliases: [], revision: 0 };
    const identityHistory = [{ name: 'Alpha', aliases: [] }];
    const ledger = new Map();
    const received = [];
    const applied = new Set();
    const reused = [];

    function decideLink(op) {
        const owner = op.entity_type;
        const key = owner === 'work' ? 'work_id' : 'folder_id';
        const desired = op.operation.startsWith('ADD_');
        const link = links.get(linkScope(owner, op.payload.tag_id));
        const body = { [key]: op.entity_id, tag_id: op.payload.tag_id };
        if (op.base_revision > link.revision) {
            return [400, Object.assign(body, { code: 'FUTURE_REVISION', current_revision: link.revision,
                current_state: link.present, requested_state: desired })];
        }
        if (op.base_revision < link.revision && link.present !== desired) {
            return [409, Object.assign(body, { code: 'REVISION_CONFLICT', current_revision: link.revision,
                current_state: link.present, requested_state: desired })];
        }
        const changed = link.present !== desired;
        if (changed) { link.present = desired; link.revision += 1; }
        return [200, Object.assign(body, { code: 'ACKNOWLEDGED', present: desired, server_revision: link.revision,
            changed, tag: tagRow(op.payload.tag_id) })];
    }

    function decideField(op) {
        const { field, value } = op.payload;
        const held = fields.get(field);
        const body = { folder_id: op.entity_id, field };
        if (op.base_revision > held.revision) {
            return [400, Object.assign(body, { code: 'FUTURE_REVISION', current_revision: held.revision,
                current_value: held.value, requested_value: value })];
        }
        if (op.base_revision < held.revision && held.value !== value) {
            return [409, Object.assign(body, { code: 'REVISION_CONFLICT', current_revision: held.revision,
                current_value: held.value, requested_value: value })];
        }
        const changed = held.value !== value;
        if (changed) { held.value = value; held.revision += 1; }
        const out = Object.assign(body, { code: 'ACKNOWLEDGED', server_revision: held.revision, changed,
            value_omitted: true });
        /* As folder_rules does: a rename names the member Works it stales. */
        if (field === 'title' && changed) out.member_work_ids = [WORK];
        return [200, out];
    }

    /* apply_field_operation of backend/domain/organization/playlists.py,
     * people/groups.py and research/positions.py. */
    function decideText(key, idKey, op) {
        const { field } = op.payload;
        const editor = EDITORS[key];
        const desired = editor.canonical(field, op.payload.value);
        const held = texts[key].held.get(field);
        const body = { [idKey]: op.entity_id, field };
        if (op.base_revision > held.revision) {
            return [400, Object.assign(body, { code: 'FUTURE_REVISION', current_revision: held.revision,
                current_value: held.value, requested_value: desired })];
        }
        if (op.base_revision < held.revision && held.value !== desired) {
            return [409, Object.assign(body, { code: 'REVISION_CONFLICT', current_revision: held.revision,
                current_value: held.value, requested_value: desired })];
        }
        const changed = held.value !== desired;
        if (changed) { held.value = desired; held.revision += 1; texts[key].history.get(field).push(desired); }
        return [200, Object.assign(body, { code: 'ACKNOWLEDGED', server_revision: held.revision, changed,
            value_omitted: true })];
    }

    /* concepts.set_identity: a rename keeps the old name as an alias unless
     * the request already places its key; an alias with the key of the name
     * or of an earlier alias is dropped. */
    function nextIdentity(name, aliases) {
        const stored = storedIdentity(name, aliases);
        const key = conceptKey;
        if (key(stored.name) !== key(identity.name) && !stored.aliases.some(alias => key(alias) === key(identity.name))) {
            return storedIdentity(stored.name, stored.aliases.concat([identity.name]));
        }
        return stored;
    }
    const sameIdentity = (a, b) => a.name === b.name && JSON.stringify(a.aliases) === JSON.stringify(b.aliases);

    function setIdentity(name, aliases) {
        const next = nextIdentity(name, aliases);
        if (sameIdentity(next, identity)) return false;
        Object.assign(identity, next, { revision: identity.revision + 1 });
        identityHistory.push({ name: next.name, aliases: next.aliases.slice() });
        return true;
    }

    /* concepts.apply_identity_operation: a stale base always conflicts. */
    function decideIdentity(op) {
        const body = { concept_id: op.entity_id };
        const stale = { current_revision: identity.revision, current_value: identity.name,
            requested_value: op.payload.name };
        if (op.base_revision > identity.revision) return [400, Object.assign(body, { code: 'FUTURE_REVISION' }, stale)];
        if (op.base_revision < identity.revision) return [409, Object.assign(body, { code: 'REVISION_CONFLICT' }, stale)];
        const changed = setIdentity(op.payload.name, op.payload.aliases);
        return [200, Object.assign(body, { code: 'ACKNOWLEDGED', changed, server_revision: identity.revision,
            name: identity.name, aliases: identity.aliases.slice() })];
    }

    const DECIDE = { SET_FOLDER_FIELD: decideField,
        SET_PLAYLIST_FIELD: op => decideText('playlist', 'playlist_id', op),
        SET_PERSON_GROUP_FIELD: op => decideText('group', 'group_id', op),
        SET_POSITION_FIELD: op => decideText('position', 'position_id', op),
        SET_ARGUMENT_FIELD: op => decideText('argument', 'argument_id', op),
        SET_CONCEPT_FIELD: op => decideText('concept', 'concept_id', op),
        SET_CONCEPT_IDENTITY: decideIdentity };

    /** One delivery of an envelope: the ledger answers a replay, else the family decides once. */
    function serve(op) {
        received.push(op.op_id);
        const digest = JSON.stringify(op);
        const stored = ledger.get(op.op_id);
        if (stored) {
            if (stored.digest === digest) return [stored.status, stored.body];
            reused.push(op.op_id);
            return [409, { code: 'OP_ID_REUSE' }];
        }
        const unmet = (op.depends_on || []).some(id => !ledger.has(id) || ledger.get(id).body.code !== 'ACKNOWLEDGED');
        if (unmet) return [400, { code: 'UNSATISFIED_DEPENDENCY' }];
        const [status, body] = (DECIDE[op.operation] || decideLink)(op);
        ledger.set(op.op_id, { digest, status, body, op });
        if (body.code === 'ACKNOWLEDGED') applied.add(op.op_id);
        return [status, body];
    }

    /** Another device changes one scope. */
    function remoteEdit(scope, choose) {
        if (scope === IDENTITY_SCOPE) {
            /* Another device renames the Concept or replaces its aliases. */
            if (choose() < 0.5) {
                const names = Array.from(new Set(CONCEPT_NAMES.map(canonicalConceptName)))
                    .filter(name => name !== identity.name);
                setIdentity(names[Math.floor(choose() * names.length)], identity.aliases);
            } else {
                const sets = ALIAS_SETS.filter(set => !sameIdentity(nextIdentity(identity.name, set), identity));
                setIdentity(identity.name, sets[Math.floor(choose() * sets.length)]);
            }
            return;
        }
        const key = Object.keys(EDITORS).find(name => scope === EDITORS[name].scope(scope.split(':')[1]));
        if (key) {
            const name = scope.split(':')[1];
            const editor = EDITORS[key];
            const held = texts[key].held.get(name);
            const others = Array.from(new Set(editor.values[name].map(v => editor.canonical(name, v))))
                .filter(v => v !== held.value);
            held.value = others[Math.floor(choose() * others.length)];
            held.revision += 1;
            texts[key].history.get(name).push(held.value);
            return;
        }
        if (scope.startsWith('field:')) {
            const held = fields.get(scope.slice(6));
            const others = VALUES[scope.slice(6)].filter(v => v !== held.value);
            held.value = others[Math.floor(choose() * others.length)];
            held.revision += 1;
            return;
        }
        const link = links.get(scope);
        link.present = !link.present;
        link.revision += 1;
    }

    return { links, fields, playlist: texts.playlist.held, playlistHistory: texts.playlist.history,
        group: texts.group.held, groupHistory: texts.group.history,
        position: texts.position.held, positionHistory: texts.position.history,
        argument: texts.argument.held, argumentHistory: texts.argument.history,
        concept: texts.concept.held, conceptHistory: texts.concept.history, identity, identityHistory,
        ledger, received, applied, reused, serve, remoteEdit };
}

/* ---- the device: one durable queue, one cache, replaceable owners ---- */

async function createDevice(server) {
    let clock = Date.parse('2026-11-28T12:00:00Z');
    Date.now = () => clock;
    let sequence = 0;
    const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
    const factory = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid, now: () => clock });
    readOrder.useQueue(store);
    await store.getOrCreateDeviceId();
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: factory }));
    /* Writes and deletes of `device.failingKind` report failure, as an
     * aborted IndexedDB transaction does. */
    for (const method of ['putEntity', 'updateEntity', 'deleteEntity', 'putList', 'deleteList']) {
        const real = cache[method].bind(cache);
        cache[method] = (kind, ...rest) => (device.failingKind === kind ? Promise.resolve(false) : real(kind, ...rest));
    }
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('reads are seeded by read steps'); } });
    const delivered = [];
    const reconcilers = {
        work: (data, op) => offline.reconcileWorkTag(data, op),
        folder: (data, op) => offline.reconcileFolderTag(data, op),
        field: (data, op) => offline.reconcileFolderField(data, op),
        playlist: (data, op) => offline.reconcilePlaylistField(data, op),
        group: (data, op) => offline.reconcilePersonGroupField(data, op),
        position: (data, op) => offline.reconcilePositionField(data, op),
        argument: (data, op) => offline.reconcileArgumentField(data, op),
        concept: (data, op) => offline.reconcileConceptField(data, op),
        identity: (data, op) => offline.reconcileConceptIdentity(data, op),
    };
    function family(handler, reconcile) {
        return Object.assign({}, handler, { reconcile: async (data, op) => {
            delivered.push({ data, op: JSON.parse(JSON.stringify(op)) });
            return reconcile(data, op);
        } });
    }
    const workTags = family(globalThis.prksWorkTagSyncHandler, reconcilers.work);
    const folderTags = family(globalThis.prksFolderTagSyncHandler, reconcilers.folder);
    const handlers = {
        ADD_WORK_TAG: workTags, REMOVE_WORK_TAG: workTags,
        ADD_FOLDER_TAG: folderTags, REMOVE_FOLDER_TAG: folderTags,
        SET_FOLDER_FIELD: family(globalThis.prksFolderFieldSyncHandler, reconcilers.field),
        SET_PLAYLIST_FIELD: family(globalThis.prksPlaylistFieldSyncHandler, reconcilers.playlist),
        SET_PERSON_GROUP_FIELD: family(globalThis.prksPersonGroupFieldSyncHandler, reconcilers.group),
        SET_POSITION_FIELD: family(globalThis.prksPositionFieldSyncHandler, reconcilers.position),
        SET_ARGUMENT_FIELD: family(globalThis.prksArgumentFieldSyncHandler, reconcilers.argument),
        SET_CONCEPT_FIELD: family(globalThis.prksConceptFieldSyncHandler, reconcilers.concept),
        SET_CONCEPT_IDENTITY: family(globalThis.prksConceptIdentitySyncHandler, reconcilers.identity),
    };
    const device = {
        server, store, cache, factory, delivered, reconcilers,
        online: true, fault: 'none', hung: false,
        created: new Set(), cancelled: new Set(), owed: new Map(), remoteSinceRead: new Set(),
        sent: new Map(), drifted: [], unavailable: new Set(),
        runtime: null, tabs: {}, groupTabs: {}, conceptTabs: {}, aliasTabs: {}, pinSource: 'cache', remoteTouched: new Set(),
        advance(ms) { clock += ms; },
    };
    device.newOwner = function () {
        device.runtime = globalThis.createPrksSyncRuntime({ store, handlers, online: () => device.online,
            request: (path, init) => device.transport(JSON.parse(init.body)) });
    };
    /* A request may have executed unless the server proves it never did: a 403
     * admission refusal, or an unsatisfied dependency for an op_id not in the
     * ledger. Every later send of such an op_id MUST repeat its envelope, even
     * when no ledger row records it. */
    function record(op) {
        const proven = device.fault === 'refused' || (device.fault === 'unsatisfied' && !server.ledger.has(op.op_id));
        if (proven) return;
        const digest = JSON.stringify(op);
        const first = device.sent.get(op.op_id);
        if (first === undefined) device.sent.set(op.op_id, digest);
        else if (first !== digest) device.drifted.push(op.op_id);
    }
    device.transport = async function (op) {
        const respond = ([status, body]) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
        record(op);
        switch (device.fault) {
            case 'lost': server.serve(op); throw new Error('response lost');
            case 'duplicate': server.serve(op); return respond(server.serve(op));
            case 'unavailable': device.unavailable.add(op.op_id); return { ok: false, status: 503, json: async () => ({}) };
            // A proxy or a failing worker can answer 5xx with any body; only the status counts.
            case 'unavailable_coded':
                device.unavailable.add(op.op_id);
                return { ok: false, status: 503, json: async () => ({ code: 'INVALID_ENVELOPE' }) };
            // The ledger lookup precedes the dependency check: a stored op_id replays.
            case 'unsatisfied':
                return respond(server.ledger.has(op.op_id) ? server.serve(op) : [400, { code: 'UNSATISFIED_DEPENDENCY' }]);
            case 'refused': return respond([403, { code: 'FORBIDDEN' }]);
            case 'reload': server.serve(op); device.hung = true; return new Promise(() => {});
            case 'owner_gone': device.hung = true; return new Promise(() => {});
            default: return respond(server.serve(op));
        }
    };
    device.newOwner();
    /* The page globals playlist-state.js and playlists.js call. A read the
     * editor makes answers what the cache holds: an online Edit first reads
     * the server into it (see openPlaylist). */
    globalThis.prksSync = { store, changed() {} };
    globalThis.prksDurableOperationsOrNone = () => store.listOperations();
    globalThis.prksOfflinePeekEntity = (kind, id) => offline.peekEntity(kind, id);
    globalThis.prksOfflineMergeEntity = (kind, id, merge) => offline.mergeEntity(kind, id, merge);
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        const held = await cache.getEntity(kind, id);
        return { value: held ? held.value : null, source: device.pinSource };
    };
    globalThis.prksOfflineInvalidateEntity = (kind, id) => cache.deleteEntity(kind, id);
    return device;
}

/* The app fetches a detail and its revisioned projection with separate
 * GETs, so a read may refresh only one of them. */
const READ_PARTS = { all: ['detail', 'projection'], detail: ['detail'], projection: ['projection'] };

async function read(device, part) {
    const { server, cache } = device;
    const parts = READ_PARTS[part || 'all'];
    const wants = name => parts.includes(name);
    const linked = owner => TAGS.filter(t => server.links.get(linkScope(owner, t)).present);
    const options = (owner, key, id) => {
        const assigned = [];
        const absent = {};
        for (const tag of TAGS) {
            const link = server.links.get(linkScope(owner, tag));
            if (link.present) assigned.push({ tag_id: tag, relation_revision: link.revision });
            else if (link.revision > 0) absent[tag] = link.revision;
        }
        return { [key]: id, assigned, known_absent: absent };
    };
    const field = name => server.fields.get(name);
    if (wants('detail')) {
        await cache.putEntity('work', WORK, { id: WORK, title: 'Work', tags: linked('work').map(tagRow),
            folder_id: FOLDER, folder_title: field('title').value });
        await cache.putEntity('folder', FOLDER, { id: FOLDER, title: field('title').value,
            description: field('description').value, parent_id: null, tags: linked('folder').map(tagRow) });
        await cache.putList('folders:index', [{ id: FOLDER, title: field('title').value,
            description: field('description').value, parent_id: null }]);
        const row = { id: PLAYLIST, title: server.playlist.get('title').value,
            description: server.playlist.get('description').value, original_url: null };
        await cache.putEntity('playlist', PLAYLIST, Object.assign({ items: [{ id: WORK }] }, row));
        await cache.putList('playlists:index', [row]);
        const groupRow = { id: GROUP, name: server.group.get('name').value,
            description: server.group.get('description').value, parent_id: null, member_count: 0 };
        await cache.putEntity('person-group', GROUP, Object.assign({ parent: null, members: [] }, groupRow));
        await cache.putList('person-groups:index', [groupRow]);
        /* A People row embeds a chip with the Group name. */
        await cache.putList('people:index', [{ id: 'PE-1', name: 'Person', groups: [{ id: GROUP, name: groupRow.name }] }]);
        const position = { id: POSITION, name: server.position.get('name').value,
            description: server.position.get('description').value };
        await cache.putEntity('position', POSITION, Object.assign({ arguments: [] }, position));
        await cache.putList('positions:index', [position]);
        const argument = { id: ARGUMENT, name: server.argument.get('name').value,
            kind: server.argument.get('kind').value, main_text: server.argument.get('main_text').value };
        await cache.putEntity('argument', ARGUMENT, Object.assign({ sources: [], targets: [], responses: [] }, argument));
        const concept = { id: CONCEPT, name: server.identity.name, aliases: server.identity.aliases.slice(),
            description: server.concept.get('description').value };
        const child = { id: CHILD, name: 'Child', aliases: [], description: '' };
        await cache.putEntity('concept', CONCEPT, Object.assign({ parents: [], children: [{ id: CHILD, name: 'Child' }] }, concept));
        await cache.putEntity('concept', CHILD, Object.assign({ parents: [{ id: CONCEPT, name: concept.name }],
            children: [] }, child));
        await cache.putList('concepts:index', [concept, child]
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
        /* A Graph node carries the Position, Argument or Concept name as its label. */
        await cache.putEntity('research-graph-core', 'snapshot', { nodes: [
            { id: 'position:' + POSITION, type: 'position', record_id: POSITION, label: position.name },
            { id: 'argument:' + ARGUMENT, type: 'argument', record_id: ARGUMENT, label: argument.name },
            { id: 'concept:' + CONCEPT, type: 'concept', record_id: CONCEPT, label: concept.name }],
        edges: [] });
    }
    if (wants('projection')) {
        await cache.putEntity('work-tag-options', WORK, options('work', 'work_id', WORK));
        await cache.putEntity('folder-tag-options', FOLDER, options('folder', 'folder_id', FOLDER));
        await cache.putEntity('folder-state', FOLDER, { folder_id: FOLDER, fields: {
            title: { revision: field('title').revision }, description: { revision: field('description').revision },
            private_notes: { revision: 0 }, parent_id: { revision: 0 } } });
        await cache.putEntity('playlist-state', PLAYLIST, { playlist_id: PLAYLIST, fields: {
            title: { revision: server.playlist.get('title').revision },
            description: { revision: server.playlist.get('description').revision },
            original_url: { revision: 0 } }, order_revision: 0 });
        await cache.putEntity('person-group-state', GROUP, { group_id: GROUP, fields: {
            name: { revision: server.group.get('name').revision },
            description: { revision: server.group.get('description').revision },
            parent_id: { revision: 0 } }, members: [] });
        await cache.putEntity('position-state', POSITION, { position_id: POSITION, fields: {
            name: { revision: server.position.get('name').revision },
            description: { revision: server.position.get('description').revision } } });
        await cache.putEntity('argument-state', ARGUMENT, { argument_id: ARGUMENT,
            fields: Object.fromEntries(ARGUMENT_FIELDS.map(name => [name, { revision: server.argument.get(name).revision }])),
            sources: { revision: 0 }, targets: { revision: 0 } });
        /* One sync-state read holds each value with its revision. */
        await cache.putEntity('concept-state', CONCEPT, { concept_id: CONCEPT,
            fields: { description: Object.assign({}, server.concept.get('description')) },
            identity: { name: server.identity.name, aliases: server.identity.aliases.slice() },
            identity_revision: server.identity.revision, parent_ids: [], parents_revision: 0 });
    }
    for (const stale of Array.from(device.remoteSinceRead)) {
        if (wants(stale.split('|')[1])) device.remoteSinceRead.delete(stale);
    }
    // A later operation must not share the read's millisecond.
    device.advance(5);
}

const unsettled = op => op && op.status !== 'acknowledged';
function scopeOf(op) {
    if (op.operation === 'SET_CONCEPT_IDENTITY') return IDENTITY_SCOPE;
    const editor = editorOf(op);
    if (editor) return editor.scope(op.payload.field);
    return op.operation === 'SET_FOLDER_FIELD' ? fieldScope(op.payload.field)
        : linkScope(op.entity_type, op.payload.tag_id);
}
const intentOf = op => {
    if (op.operation === 'SET_CONCEPT_IDENTITY') return JSON.stringify(op.payload);
    return op.operation === 'SET_FOLDER_FIELD' || editorOf(op) ? op.payload.value : op.operation.startsWith('ADD_');
};

/* ---- steps ---- */

/** Queue one Folder field edit; null when no base is cached. */
async function editField(device, name, queued, choose) {
    const folder = await device.cache.getEntity('folder', FOLDER);
    const state = await device.cache.getEntity('folder-state', FOLDER);
    if (!folder || !state) return null;
    const base = globalThis.prksObservedFolderFields(folder.value, state.value)[name];
    const seen = queued ? queued.payload.value : base.value;
    const choices = VALUES[name].filter(v => v !== seen);
    const desired = choices[Math.floor(choose() * choices.length)];
    const out = await device.store.saveFolderFields(FOLDER, { [name]: desired }, { [name]: base });
    return { desired, written: out.length ? out[0] : null };
}

/** Toggle one Tag link as the user sees it; null when no base is cached. */
async function editLink(device, owner, tag, queued) {
    const cached = await device.cache.getEntity(owner + '-tag-options', owner === 'work' ? WORK : FOLDER);
    if (!cached) return null;
    const base = (owner === 'work' ? globalThis.prksWorkTagBase : globalThis.prksFolderTagBase)(cached.value, tag);
    const desired = !(queued ? intentOf(queued) : base.present);
    const written = await (owner === 'work'
        ? device.store.coalesceWorkTag(WORK, tag, desired, base.present, base.revision, tagRow(tag))
        : device.store.coalesceFolderTag(FOLDER, tag, desired, base.present, base.revision, tagRow(tag)));
    return { desired, written };
}

/** Open a Playlist edit session in `tab`: the form shows the effective detail and pins its base. */
async function openPlaylist(device, tab, online) {
    if (online) await read(device, 'all');
    device.pinSource = online ? 'server' : 'cache';
    try {
        const cached = await device.cache.getEntity('playlist', PLAYLIST);
        if (!cached) { device.tabs[tab] = null; return 'no detail'; }
        const detail = globalThis.prksEffectivePlaylistDetail(cached.value, await device.store.listOperations());
        const shown = Object.fromEntries(PLAYLIST_FIELDS.map(name => [name, detail[name] == null ? '' : detail[name]]));
        const pin = await globalThis.prksPinPlaylistEdit(PLAYLIST, Object.assign({}, shown));
        const rows = await device.store.listOperations();
        assertPinnedOwnFields(device, EDITORS.playlist, pin, rows);
        device.tabs[tab] = { shown, pin, seen: rows.map(op => op.op_id) };
        return pin ? 'pinned' : 'no base';
    } finally {
        device.pinSource = 'cache';
    }
}

/* Only another writer makes a field's base unknown: a field no other device
 * changed MUST be pinned once the base is known at all, unless an unsent edit
 * of it was measured from a revision another tab has moved past, which the
 * server will refuse. */
function assertPinnedOwnFields(device, editor, pin, rows) {
    if (!pin) return;
    if (pin.prksDeleted) throw new Error('Edit read the ' + editor.label + ' as deleted');
    for (const name of editor.fields) {
        const held = editor.held(device.server).get(name);
        const scope = editor.scope(name);
        const conflicted = rows.some(op => unsettled(op) && scopeOf(op) === scope &&
            op.base_revision < held.revision && editor.canonical(name, op.payload.value) !== held.value);
        if (pin[name] === null && !conflicted && !device.remoteTouched.has(scope)) {
            throw new Error('Edit pinned no base for ' + editor.label + ' ' + name + ' that only this device changed');
        }
    }
}

/** Open a Person Group edit session in `tab`: the form shows the effective detail and pins its base. */
async function openGroup(device, tab, online) {
    if (online) await read(device, 'all');
    device.pinSource = online ? 'server' : 'cache';
    try {
        const cached = await device.cache.getEntity('person-group', GROUP);
        if (!cached) { device.groupTabs[tab] = null; return 'no detail'; }
        const rows = await device.store.listOperations();
        const detail = globalThis.prksEffectivePersonGroupDetail(cached.value, rows, [], null);
        const shown = { name: String(detail.name || ''), description: String(detail.description || ''), parent_id: '' };
        /* What prksReadPersonGroupEditPin does, without its catch: a throw here is a harness fault. */
        const pin = await globalThis.prksPinPersonGroupEditBase(GROUP, Object.assign({}, shown), rows);
        assertPinnedOwnFields(device, EDITORS.group, pin, rows);
        device.groupTabs[tab] = { shown, pin, seen: rows.map(op => op.op_id) };
        return pin ? 'pinned' : 'no base';
    } finally {
        device.pinSource = 'cache';
    }
}

/* The queue's newest intent of `scope` after a write: a new op_id is owed,
 * and a row of the old one that left the queue unsent was cancelled. */
async function trackOwed(device, scope) {
    const rows = await device.store.listOperations();
    const previous = device.owed.get(scope);
    const own = rows.find(op => unsettled(op) && scopeOf(op) === scope);
    if (previous && !rows.some(op => op.op_id === previous.opId)) device.cancelled.add(previous.opId);
    if (own) {
        if (!previous || own.op_id !== previous.opId) device.created.add(own.op_id);
        device.owed.set(scope, { opId: own.op_id, value: intentOf(own) });
    } else if (previous && !rows.some(op => op.op_id === previous.opId)) {
        device.owed.delete(scope);
    }
    return own ? 'queued' : 'withdrawn';
}

/* The form never showed an unsent edit queued after it opened, unless
 * that edit has the text it shows and the base it saves from: the pinned
 * revision, or the one the ACK of the pinned edit produced. Replacing any
 * other would drop it. */
function assertNoUnseenEditReplaced(device, editor, session, name, shownValue, rows, after) {
    const pinned = session.pin[name];
    const bases = pinned ? pinnedBases(device, pinned) : [];
    for (const op of rows) {
        if (after.some(row => row.op_id === op.op_id) || session.seen.includes(op.op_id)) continue;
        if (editor.canonical(name, op.payload.value) !== shownValue || !bases.includes(op.base_revision)) {
            throw new Error('a ' + editor.label + ' save replaced an unsent edit its form never showed');
        }
    }
}

/* A write is measured from the revision its form pinned. Only the ACK of
 * the pinned unsent edit, found by its op id, moves that base on, to the
 * revision that edit produced: the form showed that edit. A value equal to
 * the shown one at a later revision proves nothing, since another writer
 * may have changed the field in between. */
function pinnedBases(device, pinned) {
    const allowed = [pinned.revision];
    const own = typeof pinned.pendingOp === 'string' ? device.server.ledger.get(pinned.pendingOp) : null;
    if (own && own.body.code === 'ACKNOWLEDGED') allowed.push(own.body.server_revision);
    return allowed;
}

function assertSavedFromPinnedBase(device, editor, session, name, rows, after) {
    const pinned = session.pin[name];
    const allowed = pinnedBases(device, pinned);
    for (const op of after) {
        if (rows.some(row => row.op_id === op.op_id) || op.operation !== editor.operation) continue;
        if (!allowed.includes(op.base_revision)) {
            throw new Error('a ' + editor.label + ' save was measured from revision ' + op.base_revision +
                ', not its pinned revision ' + pinned.revision);
        }
    }
}

/* A refused save MUST leave the queue as it found it. */
async function assertQueueUnchanged(device, editor, before) {
    if (JSON.stringify(await device.store.listOperations()) !== before) {
        throw new Error('a refused ' + editor.label + ' save changed the queue');
    }
}

/* A save queues exactly the value the step asked for, in the field it
 * edited, and leaves every other scope as it was. Only three saves may leave
 * the field with no row: one that returns to the pinned base while the
 * unsent edit the form was opened on is still queued, which cancels that
 * edit by its id; one of the acknowledged pinned value when nothing of the
 * field is queued or pending; and one whose text the server stores as the
 * text the form showed, when nothing of the field was queued. A pinned edit
 * that has since retired cannot be cancelled, so a revert from it MUST queue. */
function assertSavedIntent(editor, session, name, expected, rows, after) {
    const scope = editor.scope(name);
    const others = list => JSON.stringify(list.filter(op => scopeOf(op) !== scope));
    if (others(after) !== others(rows)) {
        throw new Error('a ' + editor.label + ' save of ' + name + ' changed a field it did not edit');
    }
    const own = after.find(op => unsettled(op) && scopeOf(op) === scope);
    const pinned = session.pin[name];
    const atBase = !!pinned && expected === pinned.value;
    const opened = atBase && typeof pinned.pendingOp === 'string' &&
        rows.some(op => op.op_id === pinned.pendingOp && unsettled(op)) &&
        !after.some(op => op.op_id === pinned.pendingOp);
    const idle = !rows.some(op => unsettled(op) && scopeOf(op) === scope);
    const already = atBase && typeof pinned.pending !== 'string' && idle;
    const shown = idle && editor.canonical(name, expected) === editor.canonical(name, session.shown[name]);
    if (own ? own.payload.value !== expected : !(opened || already || shown)) {
        throw new Error('a ' + editor.label + ' save of ' + name + ' queued ' +
            JSON.stringify(own ? own.payload.value : null) + ', not ' + JSON.stringify(expected));
    }
}

async function checkSaved(device, editor, session, name, rows, expected) {
    const after = await device.store.listOperations();
    assertSavedIntent(editor, session, name, expected, rows, after);
    const shownValue = editor.canonical(name, session.shown[name]);
    assertNoUnseenEditReplaced(device, editor, session, name, shownValue, rows, after);
    assertSavedFromPinnedBase(device, editor, session, name, rows, after);
    return trackOwed(device, editor.scope(name));
}

/** Save one field from the session in `tab`, as the Playlist editor does. */
async function savePlaylist(device, tab, name, choose) {
    const session = device.tabs[tab];
    if (!session) return 'no session';
    if (!session.pin) return 'no base';
    const choices = PLAYLIST_VALUES[name].filter(v => v !== session.shown[name]);
    const draft = Object.assign({}, session.shown, { [name]: choices[Math.floor(choose() * choices.length)] });
    const edits = globalThis.prksSyncReconcile.pinnedEdits(session.shown, draft, session.pin);
    if (edits.unknown.length) return 'changed elsewhere';
    const rows = await device.store.listOperations();
    const before = JSON.stringify(rows);
    try {
        await updatePlaylist(PLAYLIST, edits.changes, { base: edits.base, still: () => true });
    } catch (error) {
        const code = error && error.prksLocalStoreCode;
        if (code !== 'pending_elsewhere' && code !== 'scope_busy') throw error;
        await assertQueueUnchanged(device, EDITORS.playlist, before);
        return code === 'scope_busy' ? 'busy' : 'pending elsewhere';
    }
    device.tabs[tab] = null;
    return checkSaved(device, EDITORS.playlist, session, name, rows, draft[name]);
}

/** Save one field from the session in `tab` through savePersonGroupEditor. */
async function saveGroup(device, tab, name, choose) {
    const session = device.groupTabs[tab];
    if (!session) return 'no session';
    if (!session.pin) return 'no base';
    const choices = GROUP_VALUES[name].filter(v => v !== session.shown[name]);
    const draft = Object.assign({}, session.shown, { [name]: choices[Math.floor(choose() * choices.length)] });
    /* The editor trims the name with `trim()` and saves the description as typed. */
    const expected = name === 'name' ? draft.name.trim() : draft[name];
    const ctx = { destroyed: false, lastResolvedRoute: { name: 'person-group-detail', params: { groupId: GROUP } },
        getEntity: () => ({ id: GROUP }),
        ui: { personGroupEditing: true, personGroupEditSession: 1,
            personGroupEditPin: { groupId: GROUP, session: 1, base: Promise.resolve(session.pin) } } };
    const baseline = Object.assign({ groupId: GROUP, parent_name: '' }, session.shown);
    const rows = await device.store.listOperations();
    const before = JSON.stringify(rows);
    const save = globalThis.prksSavePersonGroupFieldsDurably;
    let refusal = null;
    globalThis.prksSavePersonGroupFieldsDurably = (...args) => save(...args).catch(error => {
        refusal = error;
        throw error;
    });
    globalThis.prksAlertMessage = async () => {};
    let result;
    try {
        result = await globalThis.savePersonGroupEditor(ctx, GROUP, draft, baseline, 1);
    } finally {
        globalThis.prksSavePersonGroupFieldsDurably = save;
    }
    if (!result.ok) {
        const code = refusal && refusal.prksLocalStoreCode;
        if (result.message === 'Could not save' && code !== 'pending_elsewhere' && code !== 'scope_busy') throw refusal;
        await assertQueueUnchanged(device, EDITORS.group, before);
        if (result.message === 'Changed elsewhere') return 'changed elsewhere';
        return code === 'scope_busy' ? 'busy' : 'pending elsewhere';
    }
    device.groupTabs[tab] = null;
    if (expected === session.shown[name]) {
        await assertQueueUnchanged(device, EDITORS.group, before);
        return 'unchanged';
    }
    return checkSaved(device, EDITORS.group, session, name, rows, expected);
}

/* The families whose caller reads its base when it saves: no edit session
 * pins one. `save` is that caller, given the effective detail the form shows. */
const argumentForm = detail => ({ name: detail.name, kind: detail.kind, main_text: detail.main_text,
    sources: detail.sources, targets: detail.targets });

const SAVED_AT_SAVE = {
    position: { id: POSITION, entity: 'position', storeMethod: 'savePositionFields',
        effective: (detail, rows) => globalThis.prksEffectivePositionDetail(detail, rows),
        save: (_detail, name, typed) => globalThis.updatePosition(POSITION, { [name]: typed }) },
    /* The Argument editor builds its form from the detail it shows, then
     * Edit prepares a session on that form, and Save commits the whole
     * draft, every field and both lists, against that session. */
    argument: { id: ARGUMENT, entity: 'argument', storeMethod: 'saveArgumentFields',
        effective: (detail, rows) => globalThis.prksEffectiveArgumentDetail(detail, rows),
        open: detail => globalThis.prksPrepareArgumentEdit(ARGUMENT, argumentForm(detail)),
        save: (detail, name, typed, session) => globalThis.prksCommitArgumentEditorDraft(ARGUMENT,
            Object.assign(argumentForm(detail), { [name]: typed }), session) },
};

/* A save that reads its base when it saves. The base MUST be a pair the
 * server held together, and the row MUST be measured from it. With no unsent
 * edit of the field, the base MUST hold what the form shows: the form shows
 * the cached detail, so a base it does not show would decide the edit on a
 * value the user never saw. The save MUST queue the typed value. It MAY
 * leave no row only when it returns to the base and cancels the unsent edit
 * of the field. */
function assertSavedAtSave(device, editor, name, typed, shown, base, rows, after) {
    const scope = editor.scope(name);
    const article = /^[AEIOU]/.test(editor.label) ? 'an ' : 'a ';
    const what = article + editor.label + ' save of ' + name;
    const others = list => JSON.stringify(list.filter(op => scopeOf(op) !== scope));
    if (others(after) !== others(rows)) throw new Error(what + ' changed a field it did not edit');
    const queued = rows.find(op => unsettled(op) && scopeOf(op) === scope);
    const own = after.find(op => unsettled(op) && scopeOf(op) === scope);
    const entry = base && base[name];
    if (!entry) throw new Error(what + ' dropped the typed value');
    const history = editor.history(device.server).get(name);
    if (history[entry.revision] !== editor.canonical(name, entry.value)) {
        throw new Error(what + ' paired ' + JSON.stringify(entry.value) + ' with revision ' +
            entry.revision + ', which the server never held together');
    }
    if (!queued && editor.canonical(name, shown) !== history[entry.revision]) {
        throw new Error(what + ' was measured from revision ' + entry.revision + ', whose value its form did not show');
    }
    if (!own) {
        if (queued && typed === entry.value) return;
        throw new Error(what + ' queued null, not ' + JSON.stringify(typed));
    }
    if (own.payload.value !== typed) {
        throw new Error(what + ' queued ' + JSON.stringify(own.payload.value) + ', not ' + JSON.stringify(typed));
    }
    if ((!queued || own.op_id !== queued.op_id) && own.base_revision !== entry.revision) {
        throw new Error(article + editor.label + ' save was measured from revision ' + own.base_revision +
            ', not its base ' + entry.revision);
    }
}

/** Save one field of `key` through its caller; `online` reads the server first. */
async function saveAtSave(device, key, name, choose, online) {
    const editor = EDITORS[key];
    const family = SAVED_AT_SAVE[key];
    /* An editor that opens a session builds its form from what the page
     * shows before Edit reads the server, and then saves offline. */
    let form = null;
    let session;
    if (family.open) {
        const cached = await device.cache.getEntity(family.entity, family.id);
        if (!cached) return 'no detail';
        form = family.effective(cached.value, await device.store.listOperations());
    }
    if (online) await read(device, 'all');
    device.pinSource = online ? 'server' : 'cache';
    if (family.open) {
        try { session = await family.open(form); } finally { device.pinSource = 'cache'; }
    }
    const write = device.store[family.storeMethod];
    let base = null;
    let refusal = null;
    /* Transparent: the editor's expected-row stamp reaches the writer too. */
    device.store[family.storeMethod] = (id, changes, measured, ...rest) => {
        /* An editor session names the unsent row each unit was measured from. */
        if (family.open && family.entity === 'argument' && rest[0] === undefined) {
            throw new Error('an Argument editor Save did not name the row it was measured from');
        }
        base = measured;
        return write(id, changes, measured, ...rest).catch(error => { refusal = error; throw error; });
    };
    try {
        const rows = await device.store.listOperations();
        const cached = await device.cache.getEntity(family.entity, family.id);
        if (!form && !cached) return 'no detail';
        const detail = form || family.effective(cached.value, rows);
        const shown = String(detail[name] || '');
        const choices = editor.values[name].filter(v => v !== shown);
        const typed = choices[Math.floor(choose() * choices.length)];
        const before = JSON.stringify(rows);
        try {
            await family.save(detail, name, typed, session);
        } catch (error) {
            const code = refusal && refusal.prksLocalStoreCode;
            const unknown = error && (error.prksPositionUnavailable || error.prksArgumentUnavailable);
            if (!unknown && code !== 'scope_busy') throw refusal || error;
            await assertQueueUnchanged(device, editor, before);
            return code === 'scope_busy' ? 'busy' : 'no base';
        }
        assertSavedAtSave(device, editor, name, typed, shown, base, rows, await device.store.listOperations());
        return trackOwed(device, editor.scope(name));
    } finally {
        device.store[family.storeMethod] = write;
        device.pinSource = 'cache';
    }
}

/** Open the Argument editor while connected: Edit reads its base first. */
async function prepareArgument(device) {
    await read(device, 'all');
    device.pinSource = 'server';
    try {
        const cached = await device.cache.getEntity('argument', ARGUMENT);
        const rows = await device.store.listOperations();
        await globalThis.prksPrepareArgumentEdit(ARGUMENT,
            cached ? argumentForm(globalThis.prksEffectiveArgumentDetail(cached.value, rows)) : {});
    } finally {
        device.pinSource = 'cache';
    }
    return 'prepared';
}

/* ---- Concepts ---- */

const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/* What the store queues for an alias set: each alias trimmed, blanks and repeats dropped. */
const conceptKey = text => canonicalConceptName(text).toLowerCase();
/* What the server stores for a name and alias set, before a rename adds the
 * old name: canonical names, an alias with the key of the name or of an
 * earlier alias dropped, and concepts._ALIAS_ORDER (ASCII-lowercased, then
 * by code unit). */
function storedIdentity(name, aliases) {
    const next = canonicalConceptName(name);
    const seen = new Set([conceptKey(next)]);
    const wanted = [];
    for (const alias of aliases.map(canonicalConceptName)) {
        if (!alias || seen.has(conceptKey(alias))) continue;
        seen.add(conceptKey(alias));
        wanted.push(alias);
    }
    const order = text => text.replace(/[A-Z]/g, c => c.toLowerCase());
    const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    wanted.sort((a, b) => compare(order(a), order(b)) || compare(a, b));
    return { name: next, aliases: wanted };
}

/* Each session keeps what its editor showed, and the rows it saw. */
async function openConceptSession(device, tabs, tab, online, begin) {
    if (online) await read(device, 'all');
    device.pinSource = online ? 'server' : 'cache';
    try {
        const rows = await device.store.listOperations();
        const session = await begin(CONCEPT, rows);
        tabs[tab] = session ? { session, seen: rows.map(op => op.op_id) } : null;
        return session ? 'opened' : 'no base';
    } finally {
        device.pinSource = 'cache';
    }
}

/* Calls `save` with the store method `method` watched: the base it was
 * given, and the refusal it threw. A refusal leaves the queue unchanged. */
async function watchedSave(device, method, label, save) {
    const write = device.store[method];
    const seen = { base: undefined, refusal: null, called: false };
    device.store[method] = (...args) => {
        seen.called = true;
        seen.base = args[method === 'saveConceptFields' ? 2 : 3];
        return write(...args).catch(error => { seen.refusal = error; throw error; });
    };
    const before = JSON.stringify(await device.store.listOperations());
    try {
        await save();
        return Object.assign(seen, { outcome: null });
    } catch (error) {
        const code = seen.refusal && seen.refusal.prksLocalStoreCode;
        let outcome = null;
        if (error && error.code === 'changed_elsewhere') outcome = 'changed elsewhere';
        else if (error && error.prksConceptUnavailable) outcome = 'no base';
        else if (code === 'scope_busy' || /is syncing or needs a conflict decision/.test(String(error && error.message))) {
            outcome = 'busy';
        }
        if (!outcome) throw seen.refusal || error;
        if (JSON.stringify(await device.store.listOperations()) !== before) {
            throw new Error('a refused ' + label + ' save changed the queue');
        }
        return Object.assign(seen, { outcome });
    } finally {
        device.store[method] = write;
    }
}

/* A session's Save MUST leave every other scope as it was, and MUST NOT
 * replace an unsent edit its editor never showed. */
function assertConceptRowsKept(label, scope, session, rows, after) {
    const others = list => JSON.stringify(list.filter(op => scopeOf(op) !== scope));
    if (others(after) !== others(rows)) throw new Error('a ' + label + ' save changed a scope it did not edit');
    for (const op of rows) {
        if (!unsettled(op) || scopeOf(op) !== scope || session.seen.includes(op.op_id)) continue;
        /* An unsent edit the editor never showed MUST survive unchanged:
         * neither removed nor rewritten in place under its own op_id. */
        const kept = after.find(row => row.op_id === op.op_id);
        if (!kept) throw new Error('a ' + label + ' save replaced an unsent edit its editor never showed');
        if (JSON.stringify(kept) !== JSON.stringify(op)) {
            throw new Error('a ' + label + ' save rewrote an unsent edit its editor never showed');
        }
    }
}

/* A Definition Save is measured from the base its editor opened on, or
 * from a newer acknowledged revision whose text is the text the editor
 * showed. It MUST queue the typed text, unless that text is the base it
 * was measured from. */
function assertDefinitionSaved(device, tab, typed, base, rows, after) {
    const { session } = tab;
    const scope = conceptScope('description');
    assertConceptRowsKept('Concept definition', scope, tab, rows, after);
    const entry = base && base.description;
    if (!entry) throw new Error('a Concept definition save had no base');
    const pinned = session.base.description;
    const history = device.server.conceptHistory.get('description');
    const samePin = entry.revision === pinned.revision && entry.value === pinned.value;
    /* Only the pin or a NEWER acknowledged revision: an older revision that
     * happens to hold the same text is not what the editor opened on. */
    if (!samePin && entry.revision < pinned.revision) {
        throw new Error('a Concept definition save was measured from revision ' + entry.revision +
            ', older than the pin ' + pinned.revision);
    }
    if (!samePin && (entry.value !== session.value || history[entry.revision] !== entry.value)) {
        throw new Error('a Concept definition save was measured from ' + JSON.stringify(entry.value) + ' at revision ' +
            entry.revision + ', which its editor neither opened on nor showed');
    }
    const own = after.find(op => unsettled(op) && scopeOf(op) === scope);
    if (!own) {
        if (typed === entry.value) return;
        throw new Error('a Concept definition save queued null, not ' + JSON.stringify(typed));
    }
    if (own.payload.value !== typed) {
        throw new Error('a Concept definition save queued ' + JSON.stringify(own.payload.value) + ', not ' + JSON.stringify(typed));
    }
    if (!rows.some(op => op.op_id === own.op_id) && own.base_revision !== entry.revision) {
        throw new Error('a Concept definition save was measured from revision ' + own.base_revision + ', not its base ' + entry.revision);
    }
}

/** Save the Definition editor open in `tab` through updateConcept. */
async function saveDefinition(device, tab, choose) {
    const open = device.conceptTabs[tab];
    if (!open) return 'no session';
    const { session } = open;
    const choices = CONCEPT_VALUES.description.filter(v => v !== session.value);
    const typed = choices[Math.floor(choose() * choices.length)];
    const rows = await device.store.listOperations();
    const seen = await watchedSave(device, 'saveConceptFields', 'Concept definition',
        () => globalThis.updateConcept(CONCEPT, { description: typed }, { definitionEdit: session }));
    if (seen.outcome) return seen.outcome;
    device.conceptTabs[tab] = null;
    const after = await device.store.listOperations();
    if (!seen.called) throw new Error('a changed Concept definition was not saved');
    assertDefinitionSaved(device, open, typed, seen.base, rows, after);
    return trackOwed(device, conceptScope('description'));
}

/* An identity base MUST be a name and alias set the server held together
 * at its revision. */
function assertHeldIdentity(device, what, observed) {
    const held = device.server.identityHistory[observed.revision];
    if (!held || held.name !== observed.name || !sameList(held.aliases, observed.aliases)) {
        throw new Error(what + ' was measured from ' + JSON.stringify({ name: observed.name, aliases: observed.aliases }) +
            ' at revision ' + observed.revision + ', which the server never held together');
    }
}

/* An identity Save MUST queue the name and alias set its editor shows,
 * with the typed half changed, unless that is the base it was measured from. */
function assertIdentityQueued(what, name, aliases, observed, rows, after) {
    const own = after.find(op => unsettled(op) && scopeOf(op) === IDENTITY_SCOPE);
    const wanted = storedIdentity(name, aliases);
    if (!own) {
        if (wanted.name === observed.name && sameList(wanted.aliases, observed.aliases)) return;
        throw new Error(what + ' queued null, not ' + JSON.stringify(wanted));
    }
    if (own.payload.name !== wanted.name || !sameList(own.payload.aliases, wanted.aliases)) {
        throw new Error(what + ' queued ' + JSON.stringify(own.payload) + ', not ' + JSON.stringify(wanted));
    }
    if (!rows.some(op => op.op_id === own.op_id) && own.base_revision !== observed.revision) {
        throw new Error(what + ' was measured from revision ' + own.base_revision + ', not its base ' + observed.revision);
    }
}

/* An identity Save from a session is measured from the identity its editor
 * opened on, or from a newer acknowledged one that holds what the editor
 * showed. A Rename keeps the alias set the session showed, and an alias
 * Save keeps its name. */
async function saveIdentity(device, tab, choose, rename) {
    const open = device.aliasTabs[tab];
    if (!open) return 'no session';
    const { session } = open;
    const label = rename ? 'Concept rename' : 'Concept alias';
    const what = 'a ' + label + ' save';
    let typed;
    let save;
    if (rename) {
        const choices = CONCEPT_NAMES.filter(name => name !== session.name);
        /* The Rename intent trims the prompt's text before it saves. */
        typed = choices[Math.floor(choose() * choices.length)].trim();
        save = () => globalThis.updateConcept(CONCEPT, { name: typed }, { identityEdit: session });
    } else {
        const choices = ALIAS_SETS.filter(set => !sameList(set, session.value));
        typed = choices[Math.floor(choose() * choices.length)];
        save = () => globalThis.putConceptAliases(CONCEPT, typed.slice(), { aliasesEdit: session });
    }
    const rows = await device.store.listOperations();
    const seen = await watchedSave(device, 'setConceptIdentity', label, save);
    if (seen.outcome) return seen.outcome;
    device.aliasTabs[tab] = null;
    const after = await device.store.listOperations();
    assertConceptRowsKept(label, IDENTITY_SCOPE, open, rows, after);
    if (!seen.called) {
        if (!rename && sameList(storedIdentity(session.name, typed).aliases, session.value)) return 'unchanged';
        throw new Error('a changed Concept identity was not saved');
    }
    const pinned = session.base.identity;
    const observed = seen.base;
    const samePin = observed.revision === pinned.revision && observed.name === pinned.name &&
        sameList(observed.aliases, pinned.aliases);
    if (!samePin && observed.revision < pinned.revision) {
        throw new Error(what + ' was measured from revision ' + observed.revision + ', older than the pin ' + pinned.revision);
    }
    if (!samePin) {
        assertHeldIdentity(device, what, observed);
        if (observed.name !== session.name || !sameList(observed.aliases, session.value)) {
            throw new Error(what + ' was measured from an identity its editor neither opened on nor showed');
        }
    }
    /* A Rename carries the name its prompt showed as an alias, as the server
     * keeps the old name (prksConceptRenameAliases). */
    const renamedAliases = conceptKey(typed) === conceptKey(session.name)
        ? session.value : session.value.concat([session.name]);
    assertIdentityQueued(what, rename ? typed : session.name, rename ? renamedAliases : typed, observed, rows, after);
    return trackOwed(device, IDENTITY_SCOPE);
}

async function checkConcept(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const detail = await cache.getEntity('concept', CONCEPT);
    const child = await cache.getEntity('concept', CHILD);
    const state = await cache.getEntity('concept-state', CONCEPT);
    const list = await cache.getList('concepts:index');
    const row = list && list.value.find(r => r && r.id === CONCEPT);
    /* Only the whole catalogue may be evicted: a kept one MUST list C-1. */
    if (list && !row) throw new Error('a cached Concept catalogue lost its Concept');
    const graph = await cache.getEntity('research-graph-core', 'snapshot');
    /* A retained Graph snapshot MUST keep the seeded node; only the whole
     * snapshot may be evicted. */
    const node = graph && graph.value.nodes.find(n => n.type === 'concept' && n.record_id === CONCEPT);
    if (graph && !node) throw new Error('a cached Graph snapshot lost its concept node');
    const held = server.concept.get('description');
    const descriptionScope = conceptScope('description');
    if (fresh(descriptionScope, 'detail')) {
        if (detail && detail.value.description !== held.value) throw new Error('cached Concept description is stale');
        if (row && row.description !== held.value) throw new Error('cached Concept list description is stale');
    }
    if (fresh(descriptionScope, 'projection') && state &&
        (state.value.fields.description.revision !== held.revision || state.value.fields.description.value !== held.value)) {
        throw new Error('cached Concept description state is stale');
    }
    const identity = server.identity;
    const shows = record => record.name === identity.name && sameList(record.aliases || [], identity.aliases);
    if (fresh(IDENTITY_SCOPE, 'detail')) {
        if (detail && !shows(detail.value)) throw new Error('cached Concept shows a stale identity');
        if (row && !shows(row)) throw new Error('cached Concept list row shows a stale identity');
        if (node && node.label !== identity.name) throw new Error('a cached Graph node shows a stale Concept name');
        if (child && child.value.parents[0].name !== identity.name) {
            throw new Error('a cached child Concept names its parent by a stale name');
        }
    }
    if (fresh(IDENTITY_SCOPE, 'projection') && state &&
        (state.value.identity_revision !== identity.revision || !shows(state.value.identity))) {
        throw new Error('cached Concept identity state is stale');
    }
}

async function edit(device, scope, choose) {
    if (scope === IDENTITY_SCOPE) {
        const opened = await openConceptSession(device, device.aliasTabs, 'edit', false,
            globalThis.prksBeginConceptAliasesEdit);
        if (opened !== 'opened') return opened;
        return saveIdentity(device, 'edit', choose, true);
    }
    if (scope === conceptScope('description')) {
        const opened = await openConceptSession(device, device.conceptTabs, 'edit', false,
            globalThis.prksBeginConceptDefinitionEdit);
        if (opened !== 'opened') return opened;
        return saveDefinition(device, 'edit', choose);
    }
    if (scope.startsWith('playlist:')) {
        const opened = await openPlaylist(device, 'edit', false);
        if (opened !== 'pinned') return opened;
        return savePlaylist(device, 'edit', scope.slice(9), choose);
    }
    if (scope.startsWith('group:')) {
        const opened = await openGroup(device, 'edit', false);
        if (opened !== 'pinned') return opened;
        return saveGroup(device, 'edit', scope.slice(6), choose);
    }
    const atSave = Object.keys(SAVED_AT_SAVE).find(key => scope.startsWith(key + ':'));
    if (atSave) return saveAtSave(device, atSave, scope.split(':')[1], choose, false);
    const rows = await device.store.listOperations();
    const queued = rows.find(op => unsettled(op) && scopeOf(op) === scope);
    const outcome = scope.startsWith('field:')
        ? await editField(device, scope.slice(6), queued, choose)
        : await editLink(device, ...scope.split(':'), queued);
    if (!outcome) return 'no base';
    const { desired, written } = outcome;
    const previous = device.owed.get(scope);
    if (previous && (!written || written.op_id !== previous.opId)) device.cancelled.add(previous.opId);
    if (written) {
        device.created.add(written.op_id);
        device.owed.set(scope, { opId: written.op_id, value: desired });
    } else {
        device.owed.delete(scope);
    }
    return written ? 'queued' : 'withdrawn';
}

async function guardedEdit(device, scope, choose) {
    try {
        return await edit(device, scope, choose);
    } catch (error) {
        if (error && error.prksLocalStoreCode === 'scope_busy') return 'busy';
        throw error;
    }
}

async function failedCommitEdit(device, scope, choose) {
    const before = JSON.stringify(await device.store.listOperations());
    const owed = JSON.stringify(Array.from(device.owed));
    const operations = device.factory.__databases.get('prks-local-v2:test')._stores.get('operations');
    operations.failCommit = true;
    let outcome;
    try {
        outcome = await edit(device, scope, choose);
    } catch (error) {
        outcome = 'rejected:' + (error && error.prksLocalStoreCode);
    } finally {
        operations.failCommit = false;
    }
    if (outcome === 'queued' || outcome === 'withdrawn') {
        throw new Error('an edit whose transaction aborted reported ' + outcome);
    }
    device.owed = new Map(JSON.parse(owed));
    if (JSON.stringify(await device.store.listOperations()) !== before) {
        throw new Error('an aborted edit changed the queue');
    }
    return outcome;
}

async function drain(device, fault, cacheKind) {
    device.advance(10 * 60 * 1000);
    device.fault = fault;
    device.online = fault !== 'offline';
    device.hung = false;
    device.unavailable.clear();
    // Every cache write of the drain aborts at commit.
    const cacheStores = ['entities', 'lists'].map(name =>
        device.factory.__databases.get('prks-offline-v2:test')._stores.get(name));
    cacheStores.forEach(st => { st.failCommit = fault === 'cache_fails'; });
    device.failingKind = fault === 'cache_kind_fails' ? cacheKind : null;
    const runtime = device.runtime;
    let finished = false;
    const run = runtime.wake().then(() => { finished = true; });
    while (!finished && !device.hung) await tick();
    cacheStores.forEach(st => { st.failCommit = false; });
    device.failingKind = null;
    if (device.hung) {
        // The page is gone mid-request; its rows are what it left behind.
        runtime.stop();
        device.newOwner();
        device.tabs = {};
        device.groupTabs = {};
        device.conceptTabs = {};
        device.aliasTabs = {};
        device.fault = 'none';
        return 'owner replaced';
    }
    await run;
    runtime.stop();
    // The server never decided an operation it answered with 5xx: it stays pending for a retry.
    for (const op of await device.store.listOperations()) {
        if (device.unavailable.has(op.op_id) && op.status !== 'pending') {
            throw new Error('a 5xx answer settled ' + op.operation + ' as ' + op.status);
        }
    }
    device.fault = 'none';
    device.online = true;
    return 'drained';
}

async function lateAck(device, choose) {
    const acks = device.delivered.filter(d => d.data.code === 'ACKNOWLEDGED');
    if (!acks.length) return 'none';
    const { data, op } = acks[Math.floor(choose() * acks.length)];
    const kind = { SET_FOLDER_FIELD: 'field', SET_PLAYLIST_FIELD: 'playlist',
        SET_PERSON_GROUP_FIELD: 'group', SET_POSITION_FIELD: 'position',
        SET_ARGUMENT_FIELD: 'argument', SET_CONCEPT_FIELD: 'concept',
        SET_CONCEPT_IDENTITY: 'identity' }[op.operation] || op.entity_type;
    await device.reconcilers[kind](data, op);
    return 'redelivered ' + op.op_id;
}

/* ---- properties ---- */

/** Each editor's cached edit base, by field. */
async function editBasesOf(device) {
    const out = {};
    for (const [key, editor] of Object.entries(EDITORS)) {
        const held = await device.cache.getEntity(editor.baseKind, editor.id);
        out[key] = held && held.value && held.value.fields ? held.value.fields : {};
    }
    return out;
}

/* Every pair an edit base holds is one the server held: the canonical text
 * at that revision. An older pair is valid. A stamp MUST name the
 * acknowledged write of this field that produced that revision. */
async function checkEditBases(device) {
    const bases = await editBasesOf(device);
    for (const [key, editor] of Object.entries(EDITORS)) {
        for (const name of editor.fields) {
            const entry = bases[key][name];
            if (entry == null) continue;
            const what = 'the ' + editor.label + ' ' + name + ' edit base';
            if (editor.history(device.server).get(name)[entry.revision] !== entry.value) {
                throw new Error(what + ' pairs ' + JSON.stringify(entry.value) + ' with revision ' + entry.revision +
                    ', which the server never held together');
            }
            if (entry.ackOp === undefined) continue;
            const stamped = device.server.ledger.get(entry.ackOp);
            if (!stamped || stamped.body.code !== 'ACKNOWLEDGED' || stamped.op.operation !== editor.operation ||
                stamped.op.payload.field !== name || stamped.body.server_revision !== entry.revision) {
                throw new Error(what + ' carries the stamp of a write that did not produce revision ' + entry.revision);
            }
        }
    }
}

/* An edit base at the base pair of a write that this drain acknowledged and
 * retired MUST move along it: left behind, the next Edit would conflict
 * with this device's own write. */
async function checkEditBasesMoved(device, before, queued) {
    const after = await editBasesOf(device);
    const left = new Set((await device.store.listOperations()).map(op => op.op_id));
    for (const op of queued) {
        const editor = editorOf(op);
        const key = Object.keys(EDITORS).find(name => EDITORS[name] === editor);
        const entry = before[key][op.payload.field];
        const answer = device.server.ledger.get(op.op_id);
        if (left.has(op.op_id) || !answer || answer.body.code !== 'ACKNOWLEDGED' || !answer.body.changed ||
            !entry || entry.revision !== op.base_revision) continue;
        const now = after[key][op.payload.field];
        if (!now || now.revision < answer.body.server_revision) {
            throw new Error('the ' + editor.label + ' ' + op.payload.field +
                ' edit base stayed behind this device\'s own acknowledged write');
        }
    }
}

/** A drain, then the edit bases checked against the writes it retired. */
async function drainStep(device, step) {
    const before = await editBasesOf(device);
    const queued = (await device.store.listOperations()).filter(editorOf);
    const outcome = await drain(device, step.fault, step.cache);
    if (outcome === 'drained') await checkEditBasesMoved(device, before, queued);
    return outcome;
}

async function checkSafety(device, live) {
    const { server } = device;
    for (const id of server.received) {
        if (!device.created.has(id)) throw new Error('the server received an op_id no edit queued: ' + id);
        if (device.cancelled.has(id)) throw new Error('a cancelled op_id was sent: ' + id);
    }
    // The ledger keeps one effect per op_id only while every delivery of it carries the same envelope.
    const drifted = server.reused.concat(device.drifted);
    if (drifted.length) throw new Error('an op_id was resent with another envelope: ' + drifted[0]);
    const rows = await device.store.listOperations();
    for (const [scope, owed] of device.owed) {
        const holders = rows.filter(op => unsettled(op) && scopeOf(op) === scope);
        const own = holders.find(op => op.op_id === owed.opId);
        if (holders.some(op => op.op_id !== owed.opId)) {
            throw new Error('another row replaced the newest intent of ' + scope);
        }
        if (own && intentOf(own) !== owed.value) throw new Error('the queued intent of ' + scope + ' changed');
        const ledgered = server.ledger.get(owed.opId);
        if (!own && !(ledgered && ledgered.body.code === 'ACKNOWLEDGED')) {
            throw new Error('the newest intent of ' + scope + ' left the queue unapplied');
        }
        if (!own) device.owed.delete(scope);
    }
    if (live && rows.some(op => op.status === 'syncing')) {
        throw new Error('a row stayed syncing after its owner drained');
    }
    await checkEditBases(device);
}

async function converge(device) {
    for (let round = 0; round < 8; round += 1) {
        for (const op of await device.store.listOperations()) {
            if (op.status !== 'conflict') continue;
            await device.store.resolveConflict(op.op_id, false);
            device.owed.delete(scopeOf(op));
        }
        await drainStep(device, { fault: 'none' });
        await checkSafety(device, true);
        if (!(await device.store.listOperations()).length) break;
    }
    const left = await device.store.listOperations();
    if (left.length) throw new Error('the queue did not empty: ' + JSON.stringify(left.map(op => [op.operation, op.status])));
    await checkCache(device);
}

const freshFor = device => (scope, part) => !device.remoteSinceRead.has(scope + '|' + part);

async function checkLinks(device, owner) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const id = owner === 'work' ? WORK : FOLDER;
    const detail = await cache.getEntity(owner, id);
    const options = await cache.getEntity(owner + '-tag-options', id);
    for (const tag of TAGS) {
        const scope = linkScope(owner, tag);
        const link = server.links.get(scope);
        if (detail && fresh(scope, 'detail') && detail.value.tags.some(t => t.id === tag) !== link.present) {
            throw new Error('cached ' + owner + ' shows ' + tag + ' wrongly');
        }
        if (!options || !fresh(scope, 'projection')) continue;
        const assigned = options.value.assigned.find(t => t.tag_id === tag);
        const revision = assigned ? assigned.relation_revision : (options.value.known_absent[tag] || 0);
        if (!!assigned !== link.present || revision !== link.revision) {
            throw new Error('cached ' + owner + ' options disagree on ' + tag);
        }
    }
}

async function checkFields(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const folder = await cache.getEntity('folder', FOLDER);
    const state = await cache.getEntity('folder-state', FOLDER);
    const list = await cache.getList('folders:index');
    for (const name of TEXT_FIELDS) {
        const scope = fieldScope(name);
        const held = server.fields.get(name);
        const detailFresh = fresh(scope, 'detail');
        if (detailFresh && folder && folder.value[name] !== held.value) {
            throw new Error('cached Folder ' + name + ' is stale');
        }
        if (detailFresh && list && list.value[0][name] !== held.value) {
            throw new Error('cached Folder list ' + name + ' is stale');
        }
        if (state && fresh(scope, 'projection') && state.value.fields[name].revision !== held.revision) {
            throw new Error('cached Folder ' + name + ' revision is stale');
        }
    }
    /* The member Work embeds the Folder title; a rename evicts it. */
    const work = await cache.getEntity('work', WORK);
    if (work && fresh(fieldScope('title'), 'detail') && work.value.folder_title !== server.fields.get('title').value) {
        throw new Error('cached member Work shows a stale Folder title');
    }
}

async function checkPlaylist(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const detail = await cache.getEntity('playlist', PLAYLIST);
    const state = await cache.getEntity('playlist-state', PLAYLIST);
    const list = await cache.getList('playlists:index');
    for (const name of PLAYLIST_FIELDS) {
        const scope = playlistScope(name);
        const held = server.playlist.get(name);
        if (fresh(scope, 'detail') && detail && detail.value[name] !== held.value) {
            throw new Error('cached Playlist ' + name + ' is stale');
        }
        if (fresh(scope, 'detail') && list && list.value[0][name] !== held.value) {
            throw new Error('cached Playlist list ' + name + ' is stale');
        }
        if (fresh(scope, 'projection') && state && state.value.fields[name].revision !== held.revision) {
            throw new Error('cached Playlist ' + name + ' revision is stale');
        }
    }
}

async function checkGroup(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const detail = await cache.getEntity('person-group', GROUP);
    const state = await cache.getEntity('person-group-state', GROUP);
    const list = await cache.getList('person-groups:index');
    const people = await cache.getList('people:index');
    if (fresh(groupScope('name'), 'detail') && people && people.value[0].groups[0].name !== server.group.get('name').value) {
        throw new Error('a cached People row shows a stale Person Group chip');
    }
    for (const name of GROUP_FIELDS) {
        const scope = groupScope(name);
        const held = server.group.get(name);
        if (fresh(scope, 'detail') && detail && detail.value[name] !== held.value) {
            throw new Error('cached Person Group ' + name + ' is stale');
        }
        if (fresh(scope, 'detail') && list && list.value[0][name] !== held.value) {
            throw new Error('cached Person Group list ' + name + ' is stale');
        }
        if (fresh(scope, 'projection') && state && state.value.fields[name].revision !== held.revision) {
            throw new Error('cached Person Group ' + name + ' revision is stale');
        }
    }
}

async function checkPosition(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const detail = await cache.getEntity('position', POSITION);
    const state = await cache.getEntity('position-state', POSITION);
    const list = await cache.getList('positions:index');
    const graph = await cache.getEntity('research-graph-core', 'snapshot');
    /* A retained Graph snapshot MUST keep the seeded node; only the whole
     * snapshot may be evicted. */
    const node = graph && graph.value.nodes.find(n => n.type === 'position' && n.record_id === POSITION);
    if (graph && !node) throw new Error('a cached Graph snapshot lost its position node');
    if (fresh(positionScope('name'), 'detail') && node && node.label !== server.position.get('name').value) {
        throw new Error('a cached Graph node shows a stale Position name');
    }
    for (const name of POSITION_FIELDS) {
        const scope = positionScope(name);
        const held = server.position.get(name);
        if (fresh(scope, 'detail') && detail && detail.value[name] !== held.value) {
            throw new Error('cached Position ' + name + ' is stale');
        }
        if (fresh(scope, 'detail') && list && list.value[0][name] !== held.value) {
            throw new Error('cached Position list ' + name + ' is stale');
        }
        if (fresh(scope, 'projection') && state && state.value.fields[name].revision !== held.revision) {
            throw new Error('cached Position ' + name + ' revision is stale');
        }
    }
}

async function checkCache(device) {
    await checkLinks(device, 'work');
    await checkLinks(device, 'folder');
    await checkFields(device);
    await checkPlaylist(device);
    await checkGroup(device);
    await checkPosition(device);
    await checkArgument(device);
    await checkConcept(device);
}

async function checkArgument(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const detail = await cache.getEntity('argument', ARGUMENT);
    const state = await cache.getEntity('argument-state', ARGUMENT);
    const graph = await cache.getEntity('research-graph-core', 'snapshot');
    /* A retained Graph snapshot MUST keep the seeded node; only the whole
     * snapshot may be evicted. */
    const node = graph && graph.value.nodes.find(n => n.type === 'argument' && n.record_id === ARGUMENT);
    if (graph && !node) throw new Error('a cached Graph snapshot lost its argument node');
    if (fresh(argumentScope('name'), 'detail') && node && node.label !== server.argument.get('name').value) {
        throw new Error('a cached Graph node shows a stale Argument name');
    }
    for (const name of ARGUMENT_FIELDS) {
        const scope = argumentScope(name);
        const held = server.argument.get(name);
        if (fresh(scope, 'detail') && detail && detail.value[name] !== held.value) {
            throw new Error('cached Argument ' + name + ' is stale');
        }
        if (fresh(scope, 'projection') && state && state.value.fields[name].revision !== held.revision) {
            throw new Error('cached Argument ' + name + ' revision is stale');
        }
    }
}

/* ---- sequences ---- */

const SCOPES = LINKS.map(([owner, tag]) => linkScope(owner, tag)).concat(TEXT_FIELDS.map(fieldScope),
    PLAYLIST_FIELDS.map(playlistScope), GROUP_FIELDS.map(groupScope), POSITION_FIELDS.map(positionScope),
    ARGUMENT_FIELDS.map(argumentScope), CONCEPT_FIELDS.map(conceptScope), [IDENTITY_SCOPE]);

function generate(seed, length) {
    const random = rng(seed);
    const pick = list => list[Math.floor(random() * list.length)];
    const steps = [{ kind: 'read' }];
    for (let i = 0; i < length; i += 1) {
        const roll = random();
        if (roll < 0.24) steps.push({ kind: 'edit', scope: pick(SCOPES), choice: random() });
        else if (roll < 0.29) steps.push({ kind: 'pl_open', tab: pick(TABS), online: random() < 0.5 });
        else if (roll < 0.35) {
            steps.push({ kind: 'pl_save', tab: pick(TABS), field: pick(PLAYLIST_FIELDS), choice: random() });
        } else if (roll < 0.40) steps.push({ kind: 'pg_open', tab: pick(TABS), online: random() < 0.5 });
        else if (roll < 0.46) {
            steps.push({ kind: 'pg_save', tab: pick(TABS), field: pick(GROUP_FIELDS), choice: random() });
        } else if (roll < 0.49) {
            steps.push({ kind: 'ps_save', field: pick(POSITION_FIELDS), online: random() < 0.5, choice: random() });
        } else if (roll < 0.52) {
            steps.push({ kind: 'as_save', field: pick(ARGUMENT_FIELDS), online: random() < 0.5, choice: random() });
        } else if (roll < 0.53) steps.push({ kind: 'as_prepare' });
        else if (roll < 0.55) steps.push({ kind: 'cd_open', tab: pick(TABS), online: random() < 0.5 });
        else if (roll < 0.57) steps.push({ kind: 'cd_save', tab: pick(TABS), choice: random() });
        else if (roll < 0.59) steps.push({ kind: 'ca_open', tab: pick(TABS), online: random() < 0.5 });
        else if (roll < 0.61) steps.push({ kind: 'ca_save', tab: pick(TABS), choice: random() });
        else if (roll < 0.63) steps.push({ kind: 'cn_save', tab: pick(TABS), choice: random() });
        else if (roll < 0.79) {
            const fault = pick(FAULTS);
            steps.push(fault === 'cache_kind_fails' ? { kind: 'drain', fault, cache: pick(CACHE_KINDS) } : { kind: 'drain', fault });
        }
        else if (roll < 0.85) steps.push({ kind: 'read', part: pick(['all', 'all', 'detail', 'projection']) });
        else if (roll < 0.91) steps.push({ kind: 'remote', scope: pick(SCOPES), choice: random() });
        else if (roll < 0.96) steps.push({ kind: 'late_ack', choice: random() });
        else steps.push({ kind: 'failed_commit', scope: pick(SCOPES), choice: random() });
    }
    return steps;
}

/* A step's choices: its own value first, then a fixed walk from it. */
function chooser(step) {
    let c = step.choice || 0;
    return () => { const v = c; c = (c * 7.3) % 1; return v; };
}

function remoteStep(device, step, choose) {
    device.server.remoteEdit(step.scope, choose);
    device.remoteTouched.add(step.scope);
    device.remoteSinceRead.add(step.scope + '|detail');
    device.remoteSinceRead.add(step.scope + '|projection');
    return 'remote';
}

const STEPS = {
    read: async (device, step) => { await read(device, step.part); return 'read'; },
    edit: (device, step, choose) => guardedEdit(device, step.scope, choose),
    drain: drainStep,
    remote: remoteStep,
    late_ack: (device, step, choose) => lateAck(device, choose),
    failed_commit: (device, step, choose) => failedCommitEdit(device, step.scope, choose),
    pl_open: (device, step) => openPlaylist(device, step.tab, step.online),
    pl_save: (device, step, choose) => savePlaylist(device, step.tab, step.field, choose),
    pg_open: (device, step) => openGroup(device, step.tab, step.online),
    pg_save: (device, step, choose) => saveGroup(device, step.tab, step.field, choose),
    ps_save: (device, step, choose) => saveAtSave(device, 'position', step.field, choose, step.online),
    as_save: (device, step, choose) => saveAtSave(device, 'argument', step.field, choose, step.online),
    as_prepare: prepareArgument,
    cd_open: (device, step) => openConceptSession(device, device.conceptTabs, step.tab, step.online,
        globalThis.prksBeginConceptDefinitionEdit),
    cd_save: (device, step, choose) => saveDefinition(device, step.tab, choose),
    ca_open: (device, step) => openConceptSession(device, device.aliasTabs, step.tab, step.online,
        globalThis.prksBeginConceptAliasesEdit),
    ca_save: (device, step, choose) => saveIdentity(device, step.tab, choose, false),
    cn_save: (device, step, choose) => saveIdentity(device, step.tab, choose, true),
};

/* A named case may pin a step's outcome, how many rows it leaves queued, and
 * whether a drain ends with a conflict. */
async function checkPins(device, step, outcome) {
    if (step.expect && outcome !== step.expect) {
        throw new Error(step.kind + ' answered ' + outcome + ', not ' + step.expect);
    }
    const rows = await device.store.listOperations();
    if (step.queued !== undefined && rows.length !== step.queued) {
        throw new Error(step.kind + ' left ' + rows.length + ' rows, not ' + step.queued);
    }
    /* A failed ACK projection write MUST leave the operation pending, to be
     * retired by its replay; a conflict would let convergence discard it. */
    if (step.pending && rows.some(op => op.status !== 'pending')) {
        throw new Error(step.kind + ' left a row ' + rows.find(op => op.status !== 'pending').status + ', not pending');
    }
    if (step.kind === 'drain' && step.clean && rows.some(op => op.status === 'conflict')) {
        throw new Error('a drain of this device\'s own edits ended in a conflict');
    }
    if (step.kind === 'drain' && step.conflict && !rows.some(op => op.status === 'conflict')) {
        throw new Error('a drain of an edit from a superseded base ended without a conflict');
    }
}

function describe(step, outcome) {
    const fault = step.fault ? '(' + step.fault + (step.cache ? ' ' + step.cache : '') + ')' : '';
    const part = step.part ? '(' + step.part + ')' : '';
    const where = ['scope', 'tab', 'field'].filter(key => step[key]).map(key => ' ' + step[key]).join('');
    return step.kind + fault + part + where + ' -> ' + outcome;
}

async function runSteps(steps) {
    const server = createServer();
    const device = await createDevice(server);
    const trace = [];
    for (const step of steps) {
        const run = STEPS[step.kind];
        if (!run) throw new Error('unknown step ' + step.kind);
        const outcome = await run(device, step, chooser(step));
        await checkPins(device, step, outcome);
        trace.push(describe(step, outcome));
        await checkSafety(device, step.kind === 'drain' && outcome === 'drained');
    }
    await converge(device);
    return { trace, sent: server.received.length, applied: server.applied.size };
}

/** The run's result, or the error it failed with. */
async function attempt(steps) {
    try {
        return { result: await runSteps(steps) };
    } catch (error) {
        return { error };
    }
}

async function fails(steps) {
    return (await attempt(steps)).error || null;
}

/** Remove steps while the sequence still fails the same way, then report the smallest. */
async function shrink(steps, message) {
    let current = steps;
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 1; i < current.length; i += 1) {
            const candidate = current.slice(0, i).concat(current.slice(i + 1));
            const error = await fails(candidate);
            if (error && error.message === message) { current = candidate; changed = true; break; }
        }
    }
    return current;
}

/* Shrunk counterexamples, kept as named cases. Each stays green once fixed. */
const REGRESSIONS = {
    // A rename replaced an unsent alias edit with the acknowledged alias set (#1465).
    concept_rename_keeps_unsent_aliases: [
        { kind: 'read' },
        { kind: 'ca_open', tab: 'A', online: true },
        { kind: 'ca_save', tab: 'A', choice: 0.08768576150760055, expect: 'queued' },
        { kind: 'ca_open', tab: 'B', online: false },
        { kind: 'cn_save', tab: 'B', choice: 0.29275093507021666, expect: 'queued', queued: 1 },
        { kind: 'drain', fault: 'none', clean: true },
    ],
    // A rename in one tab replaced another tab's unsent rename its prompt never showed (#1465).
    concept_rename_two_tabs: [
        { kind: 'read' },
        { kind: 'ca_open', tab: 'A', online: true },
        { kind: 'ca_open', tab: 'B', online: true },
        { kind: 'cn_save', tab: 'B', choice: 0.8729655768256634, expect: 'queued' },
        { kind: 'cn_save', tab: 'A', choice: 0.5811447044834495, expect: 'changed elsewhere' },
    ],
    // A rename read its base at Save: another device's newer name, which the prompt never showed, was replaced (#1465).
    concept_rename_pins_shown_name: [
        { kind: 'read' },
        { kind: 'ca_open', tab: 'B', online: false },
        { kind: 'remote', scope: 'concept:identity', choice: 0.1 },
        { kind: 'read' },
        { kind: 'cn_save', tab: 'B', choice: 0.5, expect: 'changed elsewhere' },
    ],
    // Tab B's Definition editor opened before tab A queued its text: B's Save
    // MUST leave A's unsent row as it is, not rewrite it in place (#1562 review).
    concept_unseen_row_kept: [
        { kind: 'read' },
        { kind: 'cd_open', tab: 'B', online: true },
        { kind: 'cd_open', tab: 'A', online: true },
        { kind: 'cd_save', tab: 'A', choice: 0.49 },
        { kind: 'cd_save', tab: 'B', choice: 0.01 },
    ],
    // A late definition ACK repainted a detail read after another device's change (#1425).
    concept_late_ack_definition: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:description', choice: 0.4 },
        { kind: 'drain', fault: 'none' },
        { kind: 'remote', scope: 'concept:description', choice: 0.3 },
        { kind: 'read', part: 'detail' },
        { kind: 'late_ack', choice: 0 },
    ],
    // #1509: only the concept-state write of a definition ACK fails.
    concept_state_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:description', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concept-state', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the Concept detail write of a definition ACK fails.
    concept_detail_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:description', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concept', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the concepts:index write of a definition ACK fails.
    concept_list_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:description', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concepts:index', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: a replayed definition ACK reaches the concept-state write while every cache write fails.
    concept_state_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:description', choice: 0.4 },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the concept-state write of an identity ACK fails.
    identity_state_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concept-state', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the detail write of an identity ACK fails; the earlier ACK already dropped the child detail.
    identity_detail_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'none' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.7, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concept', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the concepts:index write of an identity ACK fails.
    identity_list_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concepts:index', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the Graph label write of an identity ACK fails.
    identity_graph_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'research-graph-core', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: the detail already shows the name, so only the child detail drop fails.
    identity_neighbour_drop_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'concept', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: a replayed identity ACK reaches the concept-state write while every cache write fails.
    identity_state_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1556 review: the form shows a name another device has since changed; Edit reads the
    // newer record. A Save of the body alone MUST NOT queue the shown name over it.
    argument_stale_form_body_only: [
        { kind: 'read' },
        { kind: 'remote', scope: 'argument:name', choice: 0.5 },
        { kind: 'as_save', field: 'main_text', online: true, choice: 0.5, expect: 'queued', queued: 1 },
        { kind: 'drain', fault: 'none', clean: true },
    ],
    // A Folder field ACK retired its row although the folder-state revision write failed (#1509).
    folder_state_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'field:title', choice: 0.93 },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_fails' },
    ],
    // A Playlist field ACK wrote the payload, not the stored text, into the cached body and list (#1465).
    playlist_canonical_body: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.375 },
    ],
    // The ACK stamped the payload into the edit base, so an offline Edit after a
    // detail read saw ' One' against 'One' and refused as changed elsewhere (#1472).
    playlist_canonical_edit_base: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:description', choice: 0.5 },
        { kind: 'drain', fault: 'none' },
        { kind: 'read', part: 'detail' },
        { kind: 'edit', scope: 'playlist:description', choice: 1 / 6, expect: 'queued' },
    ],
    // After a lost answer, a read holding the unsent '' as the default title pinned no base (#1472).
    playlist_canonical_pending_pin: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.625 },
        { kind: 'drain', fault: 'lost' },
        { kind: 'pl_open', tab: 'A', online: true, expect: 'pinned' },
    ],
    // A late ACK repainted a Playlist body read after another device's change (#1425).
    playlist_late_ack_body: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:description', choice: 0.20033798716031015 },
        { kind: 'drain', fault: 'none' },
        { kind: 'remote', scope: 'playlist:description', choice: 0.25 },
        { kind: 'read', part: 'detail' },
        { kind: 'late_ack', choice: 0.7610253039747477 },
    ],
    // The replayed ACK reaches the playlist-state write while every cache write fails (#1509).
    playlist_state_write_fails: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0 },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_fails' },
    ],
    // #1472: another tab queued an edit after this form opened; the Save MUST refuse (#1471).
    two_tab_pending_elsewhere: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0 },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.375, expect: 'pending elsewhere' },
    ],
    // #1472: a read already holding the unsent edit pins the newer revision (the max case).
    max_case_pin: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:description', choice: 1 / 6 },
        { kind: 'drain', fault: 'lost' },
        { kind: 'pl_open', tab: 'A', online: true, expect: 'pinned' },
        { kind: 'drain', fault: 'none' },
        { kind: 'pl_save', tab: 'A', field: 'description', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'none', clean: true },
    ],
    // #1472: a pin settles only on its own edit's stamp, never on a newer read of another change.
    settle_on_own_stamp_only: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0 },
        { kind: 'pl_open', tab: 'A', online: false, expect: 'pinned' },
        { kind: 'drain', fault: 'none' },
        { kind: 'remote', scope: 'playlist:title', choice: 0.9 },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.625, expect: 'queued' },
    ],
    // #1472: another edit replaces the pinned unsent edit and its ACK stamps the base:
    // that stamp MUST NOT settle the pin, whose form never showed its text.
    settle_skips_replacing_stamp: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0 },
        { kind: 'pl_open', tab: 'A', online: false, expect: 'pinned' },
        { kind: 'edit', scope: 'playlist:title', choice: 0.625 },
        { kind: 'drain', fault: 'none' },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.375, expect: 'queued' },
    ],
    // A pin compared the form's U+0085 title with the stored, Python-stripped text by JavaScript trim() (#1472).
    pin_python_whitespace: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.47068973910063505 },
        { kind: 'drain', fault: 'none' },
        { kind: 'edit', scope: 'playlist:title', choice: 0.8084880104288459 },
        { kind: 'edit', scope: 'playlist:title', choice: 0.2054593632929027 },
    ],
    // #1534 review: a sequence ending on the ACK of a canonicalised title MUST leave the stored pair.
    playlist_edit_base_after_final_ack: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.375 },
        { kind: 'drain', fault: 'none' },
    ],
    // #1509: a Folder Tag ACK retired its row although the folder-tag-options write failed.
    tag_options_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'folder:T-2', choice: 0.883746620034799 },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'drain', fault: 'none' },
        { kind: 'edit', scope: 'folder:T-2', choice: 0.13712646695785224 },
        { kind: 'drain', fault: 'cache_fails' },
    ],
    // #1509: only the playlist-state write fails, so no other failed write keeps the row.
    playlist_state_kind_fails: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.18192544695921242 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlist-state' },
    ],
    // #1509: only the folder-state write fails. Once a rename names its member Work, a
    // cache_fails drain also fails that Work's deletion, which keeps the row by itself.
    folder_state_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'field:title', choice: 0.3449800154194236 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'folder-state' },
    ],
    // #1542 review: only the member Work deletion of a Folder rename fails; the ACK MUST stay queued.
    folder_member_work_drop_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'field:title', choice: 0 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1543 review: another device writes 'One' then '' again. A save from the form
    // that showed '' at revision 0 MUST keep that base and conflict, not rebase to 2.
    group_recurring_value_keeps_pinned_base: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true, expect: 'pinned' },
        { kind: 'remote', scope: 'group:description', choice: 0 },
        { kind: 'remote', scope: 'group:description', choice: 0 },
        { kind: 'read' },
        { kind: 'pg_save', tab: 'A', field: 'description', choice: 0, expect: 'queued', queued: 1 },
        { kind: 'drain', fault: 'none', conflict: true },
    ],
    // #1543 review: a second editor opened on an unsent edit cancels it by reverting.
    group_revert_cancels_unsent: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'pg_save', tab: 'A', field: 'description', choice: 0, expect: 'queued' },
        { kind: 'pg_open', tab: 'B', online: false, expect: 'pinned' },
        { kind: 'pg_save', tab: 'B', field: 'description', choice: 0, expect: 'withdrawn', queued: 0 },
    ],
    // #1543 review: once that edit is acknowledged and retired, the revert MUST queue (#1472).
    group_revert_after_retired_pending: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'pg_save', tab: 'A', field: 'description', choice: 0, expect: 'queued' },
        { kind: 'pg_open', tab: 'B', online: false, expect: 'pinned' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'pg_save', tab: 'B', field: 'description', choice: 0, expect: 'queued', queued: 1 },
    ],
    playlist_revert_cancels_unsent: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'pl_save', tab: 'A', field: 'description', choice: 0, expect: 'queued' },
        { kind: 'pl_open', tab: 'B', online: false, expect: 'pinned' },
        { kind: 'pl_save', tab: 'B', field: 'description', choice: 0, expect: 'withdrawn', queued: 0 },
    ],
    playlist_revert_after_retired_pending: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'pl_save', tab: 'A', field: 'description', choice: 0, expect: 'queued' },
        { kind: 'pl_open', tab: 'B', online: false, expect: 'pinned' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'pl_save', tab: 'B', field: 'description', choice: 0, expect: 'queued', queued: 1 },
    ],
    // #1543 review: a description typed as U+FEFF + 'One' MUST queue with U+FEFF, which Python keeps.
    group_description_keeps_bom: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'pg_save', tab: 'A', field: 'description', choice: 0.8, expect: 'queued', queued: 1 },
    ],
    // #1509: only the Work detail write of a Tag ACK fails; the row MUST stay queued.
    tag_detail_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'work:T-1', choice: 0.10876627964898944 },
        { kind: 'edit', scope: 'work:T-1', choice: 0.2535025733523071 },
        { kind: 'edit', scope: 'work:T-1', choice: 0.057556392857804894 },
        { kind: 'edit', scope: 'work:T-1', choice: 0.092460707295686 },
        { kind: 'edit', scope: 'work:T-2', choice: 0.874372667632997 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work' },
    ],
    // A Person Group field ACK wrote the payload, not the stored text, into the edit base (#1465).
    group_canonical_edit_base: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'pg_save', tab: 'A', field: 'name', choice: 0.8114467572886497, expect: 'queued' },
    ],
    // A read that holds an unsent Group edit as the server stores it pins that edit (#1465).
    group_pin_owned_by_read: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'group:description', choice: 0.10268112411722541 },
        { kind: 'drain', fault: 'none' },
        { kind: 'pg_save', tab: 'A', field: 'description', choice: 0.341058277990669, expect: 'queued' },
        { kind: 'edit', scope: 'group:name', choice: 0.2288147087674588, expect: 'queued' },
    ],
    // A Group ACK older than a later read MUST still move the edit base along this device's write (#1465).
    group_superseded_ack_edit_base: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'group:description', choice: 0.06348498933948576 },
        { kind: 'drain', fault: 'reload' },
        { kind: 'remote', scope: 'group:description', choice: 0.5325875994749367 },
        { kind: 'read' },
    ],
    // Seed 3691: the form shows the default title of an acknowledged '' edit. A typed ''
    // is the text the server holds, so the Save MAY queue nothing.
    playlist_default_title_unchanged: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.579870747635141 },
        { kind: 'pl_open', tab: 'A', online: false },
        { kind: 'drain', fault: 'duplicate' },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.7182075870223343, expect: 'withdrawn', queued: 0 },
    ],
    // A Position field ACK wrote the payload ' Beta ', not the stored 'Beta', into the
    // detail, the list and the Graph label (#1465).
    position_canonical_name: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0.3, expect: 'queued' },
    ],
    // Seed 1553: a detail read after another device's change, beside the older cached
    // revisions. An offline Save paired the newer text with the older revision (#1465).
    position_detail_newer_than_edit_base: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'remote', scope: 'position:description', choice: 0 },
        { kind: 'read', part: 'detail' },
        { kind: 'edit', scope: 'position:description', choice: 0.4, expect: 'no base', queued: 1 },
    ],
    // The other way round: a revisions read alone paired the older text with the newer
    // revision, and the Save overwrote the change it never showed. It MUST conflict (#1465).
    position_state_newer_than_detail: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'remote', scope: 'position:description', choice: 0 },
        { kind: 'read', part: 'projection' },
        { kind: 'edit', scope: 'position:description', choice: 0.4, expect: 'queued', queued: 2 },
        { kind: 'drain', fault: 'none', conflict: true },
    ],
    // #1509: the replayed ACK reaches the position-state write while every cache write fails.
    position_state_write_fails: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_fails', queued: 1 },
    ],
    // #1509: only the position-state write fails, so no other failed write keeps the row.
    position_state_kind_fails: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'position-state', queued: 1 },
    ],
    // #1509: only the edit-base write fails; the row MUST stay queued.
    position_edit_base_kind_fails: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'position-edit-base', queued: 1 },
    ],
    // The server strips U+0085 from a name, which JavaScript's trim() keeps (#1465).
    position_python_whitespace_name: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'name', online: true, choice: 0.8, expect: 'queued' },
    ],
    // A Position ACK older than a later read MUST still move the edit base along this device's write.
    position_superseded_ack_edit_base: [
        { kind: 'read' },
        { kind: 'ps_save', field: 'description', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'reload' },
        { kind: 'remote', scope: 'position:description', choice: 0.5 },
        { kind: 'read' },
    ],
    // An Argument field ACK wrote the payload ' Beta ', not the stored 'Beta', into the
    // detail and the Graph label (#1465).
    argument_canonical_name: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0.3, expect: 'queued' },
    ],
    // The server strips U+0085 from a name, which JavaScript's trim() keeps (#1465).
    argument_python_whitespace_name: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0.8, expect: 'queued' },
    ],
    // Seed 1553: a detail read after another device's change, beside the older cached
    // revisions. An offline Save paired the newer text with the older revision (#1465).
    argument_detail_newer_than_edit_base: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'remote', scope: 'argument:main_text', choice: 0 },
        { kind: 'read', part: 'detail' },
        { kind: 'edit', scope: 'argument:main_text', choice: 0.4, expect: 'no base', queued: 1 },
    ],
    // A revisions read alone, as Edit made it, paired the older text with the newer
    // revision, and the Save overwrote the change it never showed. It MUST conflict (#1465).
    argument_state_newer_than_detail: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'remote', scope: 'argument:main_text', choice: 0 },
        { kind: 'read', part: 'projection' },
        { kind: 'edit', scope: 'argument:main_text', choice: 0.4, expect: 'queued', queued: 2 },
        { kind: 'drain', fault: 'none', conflict: true },
    ],
    // Edit opened while connected MUST leave a base an offline Save can use.
    argument_prepare_reads_pair: [
        { kind: 'read' },
        { kind: 'as_prepare' },
        { kind: 'edit', scope: 'argument:main_text', choice: 0, expect: 'queued', queued: 1 },
    ],
    // #1509: the replayed ACK reaches the argument-state write while every cache write fails.
    argument_state_write_fails: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'reload' },
        { kind: 'read', part: 'detail' },
        { kind: 'drain', fault: 'cache_fails', queued: 1 },
    ],
    // #1509: only one projection write of an Argument field ACK fails; the row MUST stay queued.
    argument_state_kind_fails: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'argument-state', queued: 1 },
    ],
    argument_edit_base_kind_fails: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'argument-edit-base', queued: 1 },
    ],
    argument_detail_kind_fails: [
        { kind: 'read' },
        { kind: 'as_save', field: 'main_text', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'argument', queued: 1 },
    ],
    argument_graph_kind_fails: [
        { kind: 'read' },
        { kind: 'as_save', field: 'name', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'research-graph-core', queued: 1 },
    ],
    // An Argument ACK older than a later read MUST still move the edit base along this device's write.
    argument_superseded_ack_edit_base: [
        { kind: 'read' },
        { kind: 'as_save', field: 'main_text', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'reload' },
        { kind: 'remote', scope: 'argument:main_text', choice: 0.5 },
        { kind: 'read' },
    ],
    // Seed 21552: the pinned edit '' was acknowledged, then another Edit queued '' again at
    // the revision that ACK produced. The first form showed that text, so its Save MAY replace it.
    playlist_replace_same_edit_after_ack: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.5088537493720651 },
        { kind: 'pl_open', tab: 'A', online: false },
        { kind: 'drain', fault: 'duplicate' },
        { kind: 'edit', scope: 'playlist:title', choice: 0.6234644062351435 },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.46312885731458664, expect: 'queued' },
    ],
    // A 503 reaches no ledger row; the retry MUST still repeat the first envelope.
    retry_after_unavailable: [
        { kind: 'read' },
        { kind: 'edit', scope: 'work:T-1', choice: 0 },
        { kind: 'drain', fault: 'unavailable' },
        { kind: 'drain', fault: 'none' },
    ],
    // A 503 whose body carries a protocol code settled as a terminal refusal (#1465).
    unavailable_with_protocol_code: [
        { kind: 'read' },
        { kind: 'edit', scope: 'field:title', choice: 0 },
        { kind: 'drain', fault: 'unavailable_coded' },
        { kind: 'drain', fault: 'none' },
    ],
};

async function main() {
    const seed = Number(process.env.PRKS_QUEUE_SEED || 1465);
    const runs = Number(process.env.PRKS_QUEUE_RUNS || 300);
    let sent = 0;
    let applied = 0;
    for (const [name, steps] of Object.entries(REGRESSIONS)) {
        const error = await fails(steps);
        if (error) throw new Error('regression ' + name + ': ' + error.message);
    }
    for (let i = 0; i < runs; i += 1) {
        const steps = generate(seed + i, 30);
        const { result, error } = await attempt(steps);
        if (error) {
            const smallest = await shrink(steps, error.message);
            console.error('FAIL seed ' + (seed + i) + ': ' + error.message);
            console.error('Shrunk sequence:\n' + JSON.stringify(smallest, null, 1));
            try { await runSteps(smallest); } catch (shrunk) { console.error('Shrunk failure: ' + shrunk.message); }
            process.exit(1);
        }
        sent += result.sent;
        applied += result.applied;
    }
    console.log('All ' + runs + ' generated sync queue sequences passed (' + sent + ' deliveries, ' +
        applied + ' operations applied, ' + Object.keys(REGRESSIONS).length + ' regressions)');
    process.exit(0);
}

main().catch(error => { console.error(error); process.exit(1); });
