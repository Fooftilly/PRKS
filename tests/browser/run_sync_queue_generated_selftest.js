'use strict';
/* #1465: generated operation sequences through the real browser queue
 * (local-store.js), drain (sync-runtime.js) and ACK reconciliation
 * (offline-runtime.js), against a server double that answers as the ledger
 * pinned by tests/pg/test_sync_ledger.py does. Families: Work and Folder Tag
 * links, Folder fields, Playlist fields, Person Group fields, Position fields,
 * Argument fields, the Work's Folder and Playlist, the Playlist order,
 * creating and deleting Folders and Playlists, and a Concept's definition
 * and identity.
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
 * Filings, drags, creations and deletions go through their page callers
 * (prksFileWorkInFolder, prksSetWorkPlaylist, reorderPlaylist, createFolder,
 * deleteFolderCanonical, createPlaylist, deletePlaylistCanonical).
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
 * PRKS_QUEUE_SEED and PRKS_QUEUE_RUNS choose the sequences: a pull request
 * runs the same ones every time, and hypothesis-nightly.yml runs new ones. A
 * failing sequence is shrunk and printed; it then belongs in REGRESSIONS.
 */
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { hookCacheMethods } = require('./lib/cache_faults.js');
/* The page has one offline runtime, and the domain sweeps a reconciler starts
 * (prksOfflineMarkPlaylistsChanged and the like) run on it. Its store is the
 * cache of the device the current sequence runs on. */
let currentCache = null;
globalThis.createPrksOfflineStore = () => new Proxy({}, {
    get: (_target, method) => (...args) => currentCache[method](...args),
});
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
globalThis.createPrksOfflineStore = createPrksOfflineStore;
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
const { updatePlaylist, reorderPlaylist } = require('../../frontend/js/components/playlists.js');
require('../../frontend/js/i18n.js');
require('../../frontend/js/components/people-groups.js');
const { loadFrontendFunctions } = require('./lib/top_level_function.js');
loadFrontendFunctions('js/api.js',
    ['prksPositionSaveMessage', 'prksPositionBaseUnavailable', 'prksPositionChangedElsewhere', 'updatePosition',
        'prksFolderSaveMessage', 'prksFileWorkInFolder', 'createFolder', 'deleteFolderCanonical',
        'prksConceptSaveMessage', 'prksConceptBaseUnavailable', 'updateConcept', 'putConceptAliases']);
loadFrontendFunctions('js/components/playlists.js',
    ['prksPlaylistSaveMessage', 'prksPlaylistBaseUnavailable', 'prksSetWorkPlaylist', 'prksMoveWorkToPlaylist', 'createPlaylist',
        'deletePlaylistCanonical']);

const WORK = 'W-1';
const FOLDER = 'F-1';
const TAGS = ['T-1', 'T-2'];
const TEXT_FIELDS = ['title', 'description'];
const VALUES = { title: ['Alpha', 'Beta', 'Gamma'], description: ['', 'One', 'Two'] };
const FAULTS = ['none', 'none', 'none', 'lost', 'duplicate', 'unavailable', 'unavailable_coded', 'unsatisfied',
    'refused', 'offline', 'reload', 'owner_gone', 'cache_fails', 'cache_kind_fails', 'final', 'final'];
/* The final answers a `final` drain gives: no retry of the same envelope ever
 * applies. They are the refusals the operation's handler declares on the
 * server, which tests/test_frontend_sync_queue_generated.py compares, without
 * the revision answers the double decides by itself. */
const TAG_REFUSALS = ['TAG_DELETED', 'TAG_MERGED', 'ENTITY_NOT_FOUND'];
const FINAL_REFUSALS = {
    ADD_WORK_TAG: TAG_REFUSALS, REMOVE_WORK_TAG: TAG_REFUSALS,
    ADD_FOLDER_TAG: TAG_REFUSALS, REMOVE_FOLDER_TAG: TAG_REFUSALS,
    SET_FOLDER_FIELD: ['TITLE_TAKEN', 'ENTITY_NOT_FOUND'],
    SET_PLAYLIST_FIELD: ['ENTITY_NOT_FOUND'],
    SET_PERSON_GROUP_FIELD: ['NAME_TAKEN', 'ENTITY_NOT_FOUND'],
    SET_POSITION_FIELD: ['ENTITY_NOT_FOUND'],
    SET_ARGUMENT_FIELD: ['ENTITY_NOT_FOUND'],
    SET_CONCEPT_FIELD: ['ENTITY_NOT_FOUND'],
    SET_CONCEPT_IDENTITY: ['CONCEPT_EXISTS', 'ALIAS_CONFLICT', 'ENTITY_NOT_FOUND'],
    SET_WORK_FOLDER: ['FOLDER_NOT_FOUND', 'ENTITY_NOT_FOUND'],
    SET_WORK_PLAYLIST: ['PLAYLIST_NOT_FOUND', 'ENTITY_NOT_FOUND'],
    REORDER_PLAYLIST_ITEMS: ['ENTITY_NOT_FOUND'],
    CREATE_FOLDER: ['TITLE_TAKEN'],
    DELETE_FOLDER: ['FOLDER_NOT_EMPTY', 'FOLDER_HAS_SUBFOLDERS'],
    CREATE_PLAYLIST: [], DELETE_PLAYLIST: [],
};
/* The field of an answer that names the record its operation is about. */
const ANSWER_ID = { work: 'work_id', folder: 'folder_id', playlist: 'playlist_id', 'person-group': 'group_id',
    position: 'position_id', argument: 'argument_id', concept: 'concept_id' };
/** The answers that refuse `op` for good. Only a name can be taken. Every
 * operation can meet `INVALID_JSON`, the body check in front of the ledger
 * (backend/web/dispatch.py). */
function finalCodes(op) {
    const named = !op.payload.field || ['title', 'name'].includes(op.payload.field);
    return FINAL_REFUSALS[op.operation].filter(code => named || !code.endsWith('_TAKEN')).concat(['INVALID_JSON']);
}
/** The final answer `code` to `op`. */
function finalRefusal(op, code) {
    if (code === 'INVALID_JSON') return [400, { error: 'invalid_json', code: 'invalid_request' }];
    const body = { [ANSWER_ID[op.entity_type]]: op.entity_id, code };
    for (const key of ['field', 'tag_id']) if (op.payload[key] !== undefined) body[key] = op.payload[key];
    if (code === 'TAG_MERGED') body.target_tag_id = 'T-9';
    return [code.endsWith('NOT_FOUND') ? 404 : 409, body];
}
/* The cache records one `cache_kind_fails` drain fails, one at a time: every
 * other write commits, so a reconciler that ignores this one write retires
 * its row while the record keeps the older value (#1509). */
const CACHE_KINDS = ['work', 'work-tag-options', 'folder', 'folder-tag-options', 'folder-state', 'folders:index',
    'playlist', 'playlist-state', 'playlist-edit-base', 'playlists:index',
    'person-group', 'person-group-state', 'person-group-edit-base', 'person-groups:index', 'people:index',
    'position', 'position-state', 'position-edit-base', 'positions:index', 'research-graph-core',
    'work-folder-state', 'work-playlist-state', 'playlist-order-base',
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

/* Where Work W-1 is filed, which Playlist holds it, and Playlist PL-1's order.
 * W-2 and W-3 are other members of PL-1, so an order has something to move. */
const FOLDER_2 = 'F-2';
const PLAYLIST_2 = 'PL-2';
const MEMBERS = [WORK, 'W-2', 'W-3'];
const WORK_FOLDER = 'wf:' + WORK;
const WORK_PLAYLIST = 'wp:' + WORK;
const ORDER = 'order:' + PLAYLIST;
const sameList = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
/* playlist_rules.resolve_order: unknown and repeated ids drop out, and a
 * member the request omits keeps its relative place at the end. */
const resolveOrder = (present, desired) => {
    const order = [];
    for (const id of desired) if (id && !order.includes(id) && present.includes(id)) order.push(id);
    return order.concat(present.filter(id => !order.includes(id)));
};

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
    /* Folders other than F-1, whose fields are `fields`, and Playlists other
     * than PL-1, whose fields are the playlist text family. */
    const folders = new Map([[FOLDER_2, { title: 'Folder ' + FOLDER_2, description: '' }]]);
    const playlists = new Map([[PLAYLIST_2, { title: 'Playlist ' + PLAYLIST_2, description: '' }]]);
    const folderExists = id => id === FOLDER || folders.has(id);
    const folderTitle = id => (id === FOLDER ? fields.get('title').value : folders.get(id).title);
    const playlistTitle = id => (id === PLAYLIST ? texts.playlist.held.get('title').value : playlists.get(id).title);
    /* W-1's filing, and the Folder it held at each revision. */
    const workFolder = { folder: FOLDER, revision: 0, history: [FOLDER] };
    /* Each Work's Playlist, and each Playlist's order with the order it held at each revision. */
    const memberships = new Map(MEMBERS.map(id => [id, { playlist: PLAYLIST, revision: 0, history: [PLAYLIST] }]));
    const orders = new Map([[PLAYLIST, { items: MEMBERS.slice(), revision: 0, history: [MEMBERS.slice()] }],
        [PLAYLIST_2, { items: [], revision: 0, history: [[]] }]]);
    const advanceOrder = id => {
        const order = orders.get(id);
        order.revision += 1;
        order.history.push(order.items.slice());
    };
    /* playlists._move: out of one Playlist, appended to the other; both orders move. */
    function moveWork(workId, desired) {
        const membership = memberships.get(workId);
        const current = membership.playlist;
        if (current) {
            orders.get(current).items = orders.get(current).items.filter(id => id !== workId);
            advanceOrder(current);
        }
        if (desired) {
            orders.get(desired).items.push(workId);
            advanceOrder(desired);
        }
        membership.playlist = desired;
        membership.revision += 1;
        membership.history.push(desired);
    }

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
        if (field === 'title' && changed) out.member_work_ids = workFolder.folder === FOLDER ? [WORK] : [];
        return [200, out];
    }

    /* folders.apply_work_folder_operation. */
    function decideWorkFolder(op) {
        const desired = String(op.payload.folder_id).trim();
        const { folder: current, revision } = workFolder;
        const body = { work_id: op.entity_id };
        if (op.base_revision > revision) {
            return [400, Object.assign(body, { code: 'FUTURE_REVISION', current_revision: revision,
                current_value: current, requested_value: desired })];
        }
        if (op.base_revision < revision && current !== desired) {
            return [409, Object.assign(body, { code: 'REVISION_CONFLICT', current_revision: revision,
                current_value: current, requested_value: desired })];
        }
        const changed = current !== desired;
        if (changed && desired && !folderExists(desired)) {
            return [404, Object.assign(body, { code: 'FOLDER_NOT_FOUND', current_revision: revision })];
        }
        if (changed) {
            workFolder.folder = desired;
            workFolder.revision += 1;
            workFolder.history.push(desired);
        }
        return [200, Object.assign(body, { code: 'ACKNOWLEDGED', changed, folder_id: desired,
            server_revision: workFolder.revision, folder_title: desired ? folderTitle(desired) : '' })];
    }

    /* playlists.apply_work_playlist_operation. */
    function decideWorkPlaylist(op) {
        const desired = String(op.payload.playlist_id).trim();
        const membership = memberships.get(op.entity_id);
        const { playlist: current, revision } = membership;
        const body = { work_id: op.entity_id };
        if (op.base_revision > revision) {
            return [400, Object.assign(body, { code: 'FUTURE_REVISION', current_revision: revision,
                current_value: current, requested_value: desired })];
        }
        if (op.base_revision < revision && current !== desired) {
            return [409, Object.assign(body, { code: 'REVISION_CONFLICT', current_revision: revision,
                current_value: current, requested_value: desired })];
        }
        const changed = current !== desired;
        if (changed && desired && !orders.has(desired)) {
            return [404, Object.assign(body, { code: 'PLAYLIST_NOT_FOUND', current_revision: revision })];
        }
        if (changed) moveWork(op.entity_id, desired);
        return [200, Object.assign(body, { code: 'ACKNOWLEDGED', changed, playlist_id: desired,
            server_revision: membership.revision, playlist_title: desired ? playlistTitle(desired) : '' })];
    }

    /* playlists.apply_order_operation. */
    function decideOrder(op) {
        const body = { playlist_id: op.entity_id };
        const order = orders.get(op.entity_id);
        if (!order) return [404, Object.assign(body, { code: 'ENTITY_NOT_FOUND' })];
        const resolved = resolveOrder(order.items, op.payload.work_ids);
        const counts = { current_count: order.items.length, requested_count: resolved.length };
        if (op.base_revision > order.revision) {
            return [400, Object.assign(body, { code: 'FUTURE_REVISION', current_revision: order.revision }, counts)];
        }
        const changed = !sameList(resolved, order.items);
        if (op.base_revision < order.revision && changed) {
            return [409, Object.assign(body, { code: 'REVISION_CONFLICT', current_revision: order.revision }, counts)];
        }
        if (changed) { order.items = resolved; advanceOrder(op.entity_id); }
        return [200, Object.assign(body, { code: 'ACKNOWLEDGED', changed, server_revision: order.revision,
            work_ids: order.items.slice() })];
    }

    /* folders.apply_create: a create of an id that exists converges. */
    function decideCreateFolder(op) {
        const id = op.entity_id;
        const existed = folderExists(id);
        if (!existed) folders.set(id, { title: op.payload.title, description: op.payload.description });
        const row = folders.get(id);
        return [200, { code: 'ACKNOWLEDGED', folder_id: id, changed: !existed, folder: { id, title: row.title,
            description: row.description, parent_id: null, private_notes: '', work_count: 0, child_count: 0 } }];
    }

    /* handlers/folder.apply_delete: a Folder that holds a file is protected. */
    function decideDeleteFolder(op) {
        const id = op.entity_id;
        if (!folders.has(id)) return [200, { code: 'ACKNOWLEDGED', folder_id: id, changed: false }];
        if (workFolder.folder === id) return [409, { code: 'FOLDER_NOT_EMPTY', folder_id: id }];
        folders.delete(id);
        return [200, { code: 'ACKNOWLEDGED', folder_id: id, changed: true }];
    }

    function decideCreatePlaylist(op) {
        const id = op.entity_id;
        const existed = orders.has(id);
        if (!existed) {
            playlists.set(id, { title: op.payload.title, description: op.payload.description });
            orders.set(id, { items: [], revision: 0, history: [[]] });
        }
        const row = playlists.get(id);
        return [200, { code: 'ACKNOWLEDGED', playlist_id: id, changed: !existed, playlist: { id, title: row.title,
            description: row.description, original_url: null, item_count: orders.get(id).items.length } }];
    }

    /* playlists.delete: every member is released, and its Playlist scope advances. */
    function decideDeletePlaylist(op) {
        const id = op.entity_id;
        const order = orders.get(id);
        if (order) {
            for (const workId of order.items.slice()) moveWork(workId, '');
            orders.delete(id);
            playlists.delete(id);
        }
        return [200, { code: 'ACKNOWLEDGED', playlist_id: id, changed: !!order }];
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
        SET_WORK_FOLDER: decideWorkFolder, SET_WORK_PLAYLIST: decideWorkPlaylist, REORDER_PLAYLIST_ITEMS: decideOrder,
        CREATE_FOLDER: decideCreateFolder, DELETE_FOLDER: decideDeleteFolder,
        CREATE_PLAYLIST: decideCreatePlaylist, DELETE_PLAYLIST: decideDeletePlaylist,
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

    /** Refuse `op`, which the ledger does not hold, for good. The ledger keeps
     * the refusal, unless the body check answered before it. */
    function refuse(op, [status, body]) {
        received.push(op.op_id);
        if (body.code !== 'invalid_request') ledger.set(op.op_id, { digest: JSON.stringify(op), status, body, op });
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
        const other = list => list[Math.floor(choose() * list.length)];
        if (scope === WORK_FOLDER) {
            const targets = ['', FOLDER, ...folders.keys()].filter(id => id !== workFolder.folder);
            workFolder.folder = other(targets);
            workFolder.revision += 1;
            workFolder.history.push(workFolder.folder);
            return;
        }
        if (scope === WORK_PLAYLIST) {
            moveWork(WORK, other(['', ...orders.keys()].filter(id => id !== memberships.get(WORK).playlist)));
            return;
        }
        if (scope === ORDER) {
            const order = orders.get(PLAYLIST);
            const items = order.items.slice();
            /* Another device drags one member to the front. */
            const moved = items.length > 1 ? items.splice(1 + Math.floor(choose() * (items.length - 1)), 1) : [];
            order.items = moved.concat(items);
            advanceOrder(PLAYLIST);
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
        folders, playlists, folderTitle, playlistTitle, workFolder, memberships, orders,
        argument: texts.argument.held, argumentHistory: texts.argument.history,
        concept: texts.concept.held, conceptHistory: texts.concept.history, identity, identityHistory,
        ledger, received, applied, reused, serve, refuse, remoteEdit };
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
    hookCacheMethods(cache, ['putEntity', 'updateEntity', 'deleteEntity', 'putList', 'deleteList', 'deleteEntitiesByKind'],
        (_method, [kind]) => (device.failingKind === kind ? false : undefined));
    currentCache = cache;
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
        SET_WORK_FOLDER: (data, op) => offline.reconcileWorkFolder(data, op),
        SET_WORK_PLAYLIST: (data, op) => offline.reconcileWorkPlaylist(data, op),
        REORDER_PLAYLIST_ITEMS: (data, op) => offline.reconcilePlaylistOrder(data, op),
        CREATE_FOLDER: (data, op) => offline.reconcileCreatedFolder(data, op),
        DELETE_FOLDER: data => offline.reconcileDeletedFolder(data),
        CREATE_PLAYLIST: (data, op) => offline.reconcileCreatedPlaylist(data, op),
        DELETE_PLAYLIST: data => offline.reconcileDeletedPlaylist(data),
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
        SET_WORK_FOLDER: family(globalThis.prksWorkFolderSyncHandler, reconcilers.SET_WORK_FOLDER),
        SET_WORK_PLAYLIST: family(globalThis.prksWorkPlaylistSyncHandler, reconcilers.SET_WORK_PLAYLIST),
        REORDER_PLAYLIST_ITEMS: family(globalThis.prksPlaylistOrderSyncHandler, reconcilers.REORDER_PLAYLIST_ITEMS),
        CREATE_FOLDER: family(globalThis.prksFolderCreateSyncHandler, reconcilers.CREATE_FOLDER),
        DELETE_FOLDER: family(globalThis.prksFolderDeleteSyncHandler, reconcilers.DELETE_FOLDER),
        CREATE_PLAYLIST: family(globalThis.prksPlaylistCreateSyncHandler, reconcilers.CREATE_PLAYLIST),
        DELETE_PLAYLIST: family(globalThis.prksPlaylistDeleteSyncHandler, reconcilers.DELETE_PLAYLIST),
        SET_ARGUMENT_FIELD: family(globalThis.prksArgumentFieldSyncHandler, reconcilers.argument),
        SET_CONCEPT_FIELD: family(globalThis.prksConceptFieldSyncHandler, reconcilers.concept),
        SET_CONCEPT_IDENTITY: family(globalThis.prksConceptIdentitySyncHandler, reconcilers.identity),
    };
    const device = {
        server, store, cache, factory, delivered, reconcilers,
        online: true, fault: 'none', hung: false,
        created: new Set(), cancelled: new Set(), owed: new Map(), remoteSinceRead: new Set(),
        sent: new Map(), drifted: [], unavailable: new Set(), refused: new Map(), refusal: null,
        runtime: null, tabs: {}, groupTabs: {}, conceptTabs: {}, aliasTabs: {}, pinSource: 'cache', remoteTouched: new Set(),
        createdFolders: [], createdPlaylists: [],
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
            // About half of the operations are refused for good, or each one that `code` can answer.
            case 'final': {
                const { choose, code } = device.refusal;
                const codes = finalCodes(op);
                if (server.ledger.has(op.op_id) || (code ? !codes.includes(code) : choose() >= 0.5)) {
                    return respond(server.serve(op));
                }
                const answer = server.refuse(op, finalRefusal(op, code || codes[Math.floor(choose() * codes.length)]));
                device.refused.set(op.op_id, server.received.length);
                return respond(answer);
            }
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
    globalThis.prksOfflineCacheEditBase = (kind, id, read) => offline.cacheEditBase(kind, id, read);
    globalThis.prksOfflineCacheOrderBase = (id, read, since) => offline.cacheOrderBase(id, read, since);
    globalThis.prksOfflineReadEntity = async (kind, id) => {
        const held = await cache.getEntity(kind, id);
        return { value: held ? held.value : null, source: device.pinSource };
    };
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
    const filed = server.workFolder.folder;
    const listed = server.memberships.get(WORK).playlist;
    if (wants('detail')) {
        await cache.putEntity('work', WORK, { id: WORK, title: 'Work', tags: linked('work').map(tagRow),
            folder_id: filed || null, folder_title: filed ? server.folderTitle(filed) : '',
            playlist_id: listed || null, playlist_title: listed ? server.playlistTitle(listed) : null });
        await cache.putEntity('folder', FOLDER, { id: FOLDER, title: field('title').value,
            description: field('description').value, parent_id: null, tags: linked('folder').map(tagRow) });
        await cache.putList('folders:index', [{ id: FOLDER, title: field('title').value,
            description: field('description').value, parent_id: null }].concat(Array.from(server.folders,
            ([id, folder]) => ({ id, title: folder.title, description: folder.description, parent_id: null }))));
        const row = { id: PLAYLIST, title: server.playlist.get('title').value,
            description: server.playlist.get('description').value, original_url: null };
        await cache.putEntity('playlist', PLAYLIST, Object.assign({
            items: server.orders.get(PLAYLIST).items.map(id => ({ id })) }, row));
        await cache.putList('playlists:index', [row].concat(Array.from(server.playlists,
            ([id, playlist]) => ({ id, title: playlist.title, description: playlist.description, original_url: null }))));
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
            private_notes: { revision: 0 }, parent_id: { revision: 0 }, color: { revision: 0 }, symbol: { revision: 0 } } });
        await cache.putEntity('playlist-state', PLAYLIST, { playlist_id: PLAYLIST, fields: {
            title: { revision: server.playlist.get('title').revision },
            description: { revision: server.playlist.get('description').revision },
            original_url: { revision: 0 } }, order_revision: server.orders.get(PLAYLIST).revision });
        /* The revisions of the Folders and Playlists this device created and the server holds. */
        for (const id of device.createdFolders.filter(created => server.folders.has(created))) {
            await cache.putEntity('folder-state', id, { folder_id: id, fields: { title: { revision: 0 },
                description: { revision: 0 }, private_notes: { revision: 0 }, parent_id: { revision: 0 },
                color: { revision: 0 }, symbol: { revision: 0 } } });
        }
        for (const id of device.createdPlaylists.filter(created => server.orders.has(created))) {
            await cache.putEntity('playlist-state', id, { playlist_id: id, fields: { title: { revision: 0 },
                description: { revision: 0 }, original_url: { revision: 0 } },
                order_revision: server.orders.get(id).revision });
        }
        await cache.putEntity('work-folder-state', WORK, { work_id: WORK, folder_id: filed,
            revision: server.workFolder.revision });
        await cache.putEntity('work-playlist-state', WORK, { work_id: WORK, playlist_id: listed,
            revision: server.memberships.get(WORK).revision });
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

/* An edit the server refused by a naming rule: no page shows its value, and
 * the next edit of its scope replaces it (local-store.js EDIT_REFUSALS). */
const NAMING_REFUSALS = {
    SET_CONCEPT_IDENTITY: ['CONCEPT_EXISTS', 'AMBIGUOUS_CONCEPT', 'ALIAS_CONFLICT'],
    SET_PERSON_GROUP_FIELD: ['NAME_TAKEN'],
};
const replaceable = op => op.status === 'conflict' && !!op.server_result &&
    (NAMING_REFUSALS[op.operation] || []).includes(op.server_result.code);
const unsettled = op => op && op.status !== 'acknowledged' && !replaceable(op);
/* The membership families, and construction and deletion, which are one
 * intent per record. */
const RECORD_SCOPES = {
    SET_WORK_FOLDER: op => ['wf:' + op.entity_id, op.payload.folder_id],
    SET_WORK_PLAYLIST: op => ['wp:' + op.entity_id, op.payload.playlist_id],
    REORDER_PLAYLIST_ITEMS: op => ['order:' + op.entity_id, JSON.stringify(op.payload.work_ids)],
    CREATE_FOLDER: op => ['create:' + op.entity_id, 'create'],
    CREATE_PLAYLIST: op => ['create:' + op.entity_id, 'create'],
    DELETE_FOLDER: op => ['delete:' + op.entity_id, 'delete'],
    DELETE_PLAYLIST: op => ['delete:' + op.entity_id, 'delete'],
};
function scopeOf(op) {
    if (op.operation === 'SET_CONCEPT_IDENTITY') return IDENTITY_SCOPE;
    const editor = editorOf(op);
    if (editor) return editor.scope(op.payload.field);
    if (RECORD_SCOPES[op.operation]) return RECORD_SCOPES[op.operation](op)[0];
    return op.operation === 'SET_FOLDER_FIELD' ? fieldScope(op.payload.field)
        : linkScope(op.entity_type, op.payload.tag_id);
}
const intentOf = op => {
    if (RECORD_SCOPES[op.operation]) return RECORD_SCOPES[op.operation](op)[1];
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

/* A withdrawn row is never sent. One the server refused for good was sent
 * already, and `refused` watches that it is not sent again. */
function withdraw(device, opId) {
    if (!device.refused.has(opId)) device.cancelled.add(opId);
}

/* The queue's newest intent of `scope` after a write: a new op_id is owed,
 * and a row of the old one that left the queue unsent was cancelled. */
async function trackOwed(device, scope) {
    const rows = await device.store.listOperations();
    const previous = device.owed.get(scope);
    const own = rows.find(op => unsettled(op) && scopeOf(op) === scope);
    if (previous && !rows.some(op => op.op_id === previous.opId)) withdraw(device, previous.opId);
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
        if (after.some(row => row.op_id === op.op_id) || session.seen.includes(op.op_id) || replaceable(op)) continue;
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
        if (result.reason === 'save_failed' && code !== 'pending_elsewhere' && code !== 'scope_busy') throw refusal;
        await assertQueueUnchanged(device, EDITORS.group, before);
        if (result.reason === 'changed_elsewhere') return 'changed elsewhere';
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

/** Calls `call` with the durable writer `name` watched: the arguments it was given and its refusal. */
async function throughWriter(name, call) {
    const real = globalThis[name];
    const seen = { args: null, refusal: null, error: null, outcome: undefined };
    globalThis[name] = (...args) => {
        seen.args = args;
        return real(...args).catch(error => { seen.refusal = error; throw error; });
    };
    try {
        seen.outcome = await call();
    } catch (error) {
        seen.error = error;
    } finally {
        globalThis[name] = real;
    }
    return seen;
}

const REFUSALS = { scope_busy: 'busy', entity_deleted: 'deleted', dependency_failed: 'dependency failed' };

/* A write the caller refused, or one the queue refused, MUST leave the queue as it found it. */
async function refusedWrite(device, seen, before, unavailable) {
    const code = seen.refusal && seen.refusal.prksLocalStoreCode;
    const outcome = !seen.refusal && unavailable(seen.error) ? 'no base' : REFUSALS[code];
    if (!outcome) throw seen.refusal || seen.error;
    if (JSON.stringify(await device.store.listOperations()) !== before) {
        throw new Error('a refused ' + (seen.args ? 'write' : 'read') + ' changed the queue');
    }
    return outcome;
}

/* What an editor offers: no Folder or Playlist, both existing ones, and every one this device created. */
const folderTargets = device => ['', FOLDER, FOLDER_2, ...device.createdFolders];
const playlistTargets = device => ['', PLAYLIST, PLAYLIST_2, ...device.createdPlaylists];

/* A filing reads its base when it saves. That base MUST be a pair the
 * server held together, and the queue MUST then hold the chosen target
 * measured from it, or no row when the target is the base. */
async function fileWork(device, kind, choose) {
    const spec = kind === 'folder'
        ? { writer: 'prksSetWorkFolderDurably', key: 'folder_id', scope: WORK_FOLDER, state: 'work-folder-state',
            targets: folderTargets(device), history: device.server.workFolder.history,
            unavailable: error => error && error.prksFolderUnavailable,
            call: target => globalThis.prksFileWorkInFolder(WORK, target || null) }
        : { writer: 'prksSetWorkPlaylistDurably', key: 'playlist_id', scope: WORK_PLAYLIST, state: 'work-playlist-state',
            targets: playlistTargets(device), history: device.server.memberships.get(WORK).history,
            unavailable: error => error && error.prksPlaylistUnavailable,
            call: target => globalThis.prksSetWorkPlaylist(WORK, target || null, null) };
    const rows = await device.store.listOperations();
    const queued = rows.find(op => unsettled(op) && scopeOf(op) === spec.scope);
    const state = await device.cache.getEntity(spec.state, WORK);
    const shown = queued ? intentOf(queued) : state ? state.value[spec.key] : null;
    const choices = spec.targets.filter(id => id !== shown);
    const target = choices[Math.floor(choose() * choices.length)];
    const before = JSON.stringify(rows);
    const seen = await throughWriter(spec.writer, () => spec.call(target));
    if (seen.error) return refusedWrite(device, seen, before, spec.unavailable);
    const observed = seen.args[2];
    if (spec.history[observed.revision] !== observed[spec.key]) {
        throw new Error('a Work ' + kind + ' filing paired ' + JSON.stringify(observed[spec.key]) + ' with revision ' +
            observed.revision + ', which the server never held together');
    }
    const own = (await device.store.listOperations()).find(op => unsettled(op) && scopeOf(op) === spec.scope);
    if (own ? intentOf(own) !== target : target !== observed[spec.key]) {
        throw new Error('a Work ' + kind + ' filing queued ' + JSON.stringify(own ? intentOf(own) : null) +
            ', not ' + JSON.stringify(target));
    }
    if (own && (!queued || own.op_id !== queued.op_id) && own.base_revision !== observed.revision) {
        throw new Error('a Work ' + kind + ' filing was measured from revision ' + own.base_revision +
            ', not its base ' + observed.revision);
    }
    return trackOwed(device, spec.scope);
}

/** Drag one item of Playlist PL-1, as the detail page shows it, to another place; `online` reads the server first. */
async function editOrder(device, choose, online) {
    if (online) await read(device, 'all');
    device.pinSource = online ? 'server' : 'cache';
    try {
        return await dragItem(device, choose);
    } finally {
        device.pinSource = 'cache';
    }
}

async function dragItem(device, choose) {
    const rows = await device.store.listOperations();
    const cached = await device.cache.getEntity('playlist', PLAYLIST);
    if (!cached) return 'no detail';
    const shown = globalThis.prksEffectivePlaylistDetail(cached.value, rows).items.map(item => item.id);
    if (shown.length < 2) return 'nothing to order';
    const from = Math.floor(choose() * shown.length);
    let to = Math.floor(choose() * (shown.length - 1));
    if (to >= from) to += 1;
    const dragged = shown.slice();
    dragged.splice(to, 0, dragged.splice(from, 1)[0]);
    const before = JSON.stringify(rows);
    const seen = await throughWriter('prksReorderPlaylistItemsDurably', () => reorderPlaylist(PLAYLIST, dragged));
    if (seen.error) return refusedWrite(device, seen, before, error => error && error.prksPlaylistUnavailable);
    /* The base pairs the cached items with the cached order revision. */
    const observed = seen.args[2];
    const held = device.server.orders.get(PLAYLIST).history[observed.revision];
    if (!held || !sameList(held, observed.work_ids)) {
        throw new Error('a reorder paired ' + JSON.stringify(observed.work_ids) + ' with revision ' + observed.revision +
            ', which the server never held together');
    }
    /* `shown` is the cached detail with the pending reorder and memberships
     * over it: the base MUST be the acknowledged order under them. */
    const acknowledged = cached.value.items.map(item => item.id);
    if (!sameList(observed.work_ids, acknowledged)) {
        throw new Error('a reorder was measured from ' + JSON.stringify(observed.work_ids) + ', not the order ' +
            JSON.stringify(acknowledged) + ' the page rendered');
    }
    const own = (await device.store.listOperations()).find(op => unsettled(op) && scopeOf(op) === ORDER);
    if (own ? !sameList(own.payload.work_ids, dragged) : !sameList(dragged, observed.work_ids)) {
        throw new Error('a reorder queued ' + JSON.stringify(own ? own.payload.work_ids : null) + ', not ' +
            JSON.stringify(dragged));
    }
    /* A row this drag wrote is measured from the pair it read; one it
     * replaced in place keeps the base it was typed on. */
    const queued = rows.find(op => unsettled(op) && scopeOf(op) === ORDER);
    if (own && (!queued || own.op_id !== queued.op_id) && own.base_revision !== observed.revision) {
        throw new Error('a reorder was measured from revision ' + own.base_revision + ', not its base ' +
            observed.revision);
    }
    return trackOwed(device, ORDER);
}

/** Create a Folder or a Playlist through its page's caller. */
async function createRecord(device, what) {
    const title = 'New ' + (device.createdFolders.length + device.createdPlaylists.length + 1);
    const folder = what === 'folder';
    const seen = await throughWriter(folder ? 'prksCreateFolderDurably' : 'prksCreatePlaylistDurably',
        () => (folder ? globalThis.createFolder(title) : globalThis.createPlaylist(title, '')));
    if (seen.error) throw seen.refusal || seen.error;
    (folder ? device.createdFolders : device.createdPlaylists).push(seen.outcome);
    return trackOwed(device, 'create:' + seen.outcome);
}

/* A delete cancels only rows that name its record and changed nothing on the
 * server: never-sent ones and refused ones. It leaves every
 * other row as it was, and queues the deletion behind what was sent. */
async function deleteRecord(device, what, choose) {
    const folder = what === 'folder';
    const ids = folder ? device.createdFolders : device.createdPlaylists;
    if (!ids.length) return 'nothing created';
    const id = ids[Math.floor(choose() * ids.length)];
    const rows = await device.store.listOperations();
    const seen = await throughWriter(folder ? 'prksDeleteFolderDurably' : 'prksDeletePlaylistDurably',
        () => (folder ? globalThis.deleteFolderCanonical(id) : globalThis.deletePlaylistCanonical(id)));
    if (seen.error) throw seen.refusal || seen.error;
    const after = await device.store.listOperations();
    const key = folder ? 'folder_id' : 'playlist_id';
    const naming = op => op.entity_id === id || (op.payload && op.payload[key] === id);
    const unsent = op => op.status === 'pending' && !op.attempt_count;
    for (const op of rows) {
        const now = after.find(row => row.op_id === op.op_id);
        if (now) {
            if (JSON.stringify(now) !== JSON.stringify(op)) throw new Error('a ' + what + ' delete rewrote ' + op.operation);
            continue;
        }
        if (!naming(op) || !(unsent(op) || op.status === 'conflict')) {
            throw new Error('a ' + what + ' delete cancelled ' + op.operation + ' of ' + op.entity_id);
        }
        if (unsent(op)) device.cancelled.add(op.op_id);
        const owed = device.owed.get(scopeOf(op));
        if (owed && owed.opId === op.op_id) device.owed.delete(scopeOf(op));
    }
    /* A record created here that the server never held is deleted by
     * cancelling everything that names it: nothing of it may be sent. */
    const mine = rows.filter(naming);
    const neverHeld = mine.some(op => op.operation === (folder ? 'CREATE_FOLDER' : 'CREATE_PLAYLIST')) &&
        mine.every(op => unsent(op) || op.status === 'conflict');
    if (neverHeld && after.some(naming)) {
        throw new Error('a ' + what + ' delete of a create the server never applied left ' + after.find(naming).operation + ' queued');
    }
    /* Any other record may exist on the server: its delete MUST be queued. */
    const deletion = folder ? 'DELETE_FOLDER' : 'DELETE_PLAYLIST';
    if (!neverHeld && !after.some(op => op.operation === deletion && op.entity_id === id)) {
        throw new Error('a ' + what + ' delete of a record the server may hold queued no ' + deletion);
    }
    return trackOwed(device, 'delete:' + id);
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
    if (scope === WORK_FOLDER) return fileWork(device, 'folder', choose);
    if (scope === WORK_PLAYLIST) return fileWork(device, 'playlist', choose);
    if (scope === ORDER) return editOrder(device, choose, false);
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
    if (previous && (!written || written.op_id !== previous.opId)) withdraw(device, previous.opId);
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

/* A final refusal ends its operation: it becomes the user's to resolve and is
 * never retried. It holds up only what waits on it. Every other row was sent,
 * unless a cache write failed: that ends the drain and marks its row. */
function assertRefusalsSettled(device, rows) {
    const waiting = rows.filter(op => op.status === 'pending' || op.status === 'syncing');
    const retried = waiting.find(op => device.refused.has(op.op_id));
    if (retried) throw new Error('a final refusal left ' + retried.operation + ' ' + retried.status);
    if (waiting.some(op => op.last_error)) return;
    const held = waiting.find(op => !(op.depends_on || []).some(id => rows.some(row => row.op_id === id &&
        row.status !== 'acknowledged')));
    if (held) throw new Error('a final refusal held up ' + held.operation);
}

async function drain(device, step, choose) {
    const { fault } = step;
    device.advance(10 * 60 * 1000);
    device.fault = fault;
    device.online = fault !== 'offline';
    device.hung = false;
    device.unavailable.clear();
    device.refusal = fault === 'final' ? { choose, code: step.code } : null;
    // Every cache write of the drain aborts at commit.
    const cacheStores = ['entities', 'lists'].map(name =>
        device.factory.__databases.get('prks-offline-v2:test')._stores.get(name));
    cacheStores.forEach(st => { st.failCommit = fault === 'cache_fails'; });
    device.failingKind = fault === 'cache_kind_fails' ? step.cache : null;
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
    if (fault === 'final') assertRefusalsSettled(device, await device.store.listOperations());
    device.fault = 'none';
    device.online = true;
    return 'drained';
}

/* A late ACK is reconciled in a later drain's place. A creation's ACK is
 * never reconciled after its record's deletion was: DELETE waits for a
 * CREATE that is not settled, and a retired CREATE is not reconciled again. */
async function lateAck(device, choose) {
    const deleted = new Set(device.delivered.filter(d => d.data.code === 'ACKNOWLEDGED' &&
        d.op.operation.startsWith('DELETE_')).map(d => d.op.entity_id));
    const acks = device.delivered.filter(d => d.data.code === 'ACKNOWLEDGED' &&
        !(d.op.operation.startsWith('CREATE_') && deleted.has(d.op.entity_id)));
    if (!acks.length) return 'none';
    const { data, op } = acks[Math.floor(choose() * acks.length)];
    const kind = { SET_FOLDER_FIELD: 'field', SET_PLAYLIST_FIELD: 'playlist',
        SET_PERSON_GROUP_FIELD: 'group', SET_POSITION_FIELD: 'position',
        SET_ARGUMENT_FIELD: 'argument', SET_CONCEPT_FIELD: 'concept',
        SET_CONCEPT_IDENTITY: 'identity' }[op.operation] ||
        (device.reconcilers[op.operation] ? op.operation : op.entity_type);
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
async function drainStep(device, step, choose) {
    const before = await editBasesOf(device);
    const orderBase = await device.cache.getEntity('playlist-order-base', PLAYLIST);
    const rows = await device.store.listOperations();
    const queued = rows.filter(editorOf);
    const outcome = await drain(device, step, choose);
    if (outcome === 'drained') {
        await checkEditBasesMoved(device, before, queued);
        await checkOrderBaseMoved(device, orderBase, rows);
    }
    return outcome;
}

/* An order base at the base of a reorder this drain acknowledged and
 * retired MUST NOT stay behind it, as for the field edit bases above. */
async function checkOrderBaseMoved(device, before, queued) {
    const left = new Set((await device.store.listOperations()).map(op => op.op_id));
    const after = await device.cache.getEntity('playlist-order-base', PLAYLIST);
    const retired = op => {
        const answer = device.server.ledger.get(op.op_id);
        return !left.has(op.op_id) && answer && answer.body.code === 'ACKNOWLEDGED' ? answer.body : null;
    };
    /* A membership ACK in the same drain moved every order revision by an
     * amount this device cannot state, and drops every pair. */
    const swept = queued.some(op => {
        const body = op.operation === 'SET_WORK_PLAYLIST' && retired(op);
        return body && (body.changed || body.server_revision > op.base_revision);
    });
    for (const op of queued) {
        const body = op.operation === 'REORDER_PLAYLIST_ITEMS' && retired(op);
        if (!body || !body.changed || !before || before.value.revision !== op.base_revision) continue;
        if (!after) {
            if (swept) continue;
            throw new Error('this device\'s own acknowledged reorder dropped the Playlist order base');
        }
        if (after.value.revision < body.server_revision) {
            throw new Error('the Playlist order base stayed behind this device\'s own acknowledged reorder');
        }
        if (after.value.revision === body.server_revision && !sameList(after.value.work_ids, body.work_ids)) {
            throw new Error('the Playlist order base holds another order than the reorder acknowledged at its revision');
        }
    }
}

async function checkSafety(device, live) {
    const { server } = device;
    for (const id of server.received) {
        if (!device.created.has(id)) throw new Error('the server received an op_id no edit queued: ' + id);
        if (device.cancelled.has(id)) throw new Error('a cancelled op_id was sent: ' + id);
    }
    for (const [id, deliveries] of device.refused) {
        if (server.received.indexOf(id, deliveries) !== -1) throw new Error('an op_id was sent again after its final refusal: ' + id);
    }
    // The ledger keeps one effect per op_id only while every delivery of it carries the same envelope.
    const drifted = server.reused.concat(device.drifted);
    if (drifted.length) throw new Error('an op_id was resent with another envelope: ' + drifted[0]);
    const rows = await device.store.listOperations();
    for (const [scope, owed] of device.owed) {
        const holders = rows.filter(op => unsettled(op) && scopeOf(op) === scope);
        const own = rows.find(op => op.op_id === owed.opId && op.status !== 'acknowledged');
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
    /* A prerequisite whose dependent was discarded or replaced stays
     * acknowledged: residue that only the next page's startup retires. */
    const residue = await device.store.listOperations();
    if (residue.length && residue.every(op => op.status === 'acknowledged')) {
        device.runtime.stop();
        device.newOwner();
        await drainStep(device, { fault: 'none' });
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
        const row = list && list.value.find(r => r.id === FOLDER);
        if (detailFresh && row && row[name] !== held.value) {
            throw new Error('cached Folder list ' + name + ' is stale');
        }
        if (state && fresh(scope, 'projection') && state.value.fields[name].revision !== held.revision) {
            throw new Error('cached Folder ' + name + ' revision is stale');
        }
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
        const row = list && list.value.find(r => r.id === PLAYLIST);
        if (fresh(scope, 'detail') && row && row[name] !== held.value) {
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

/* The Work embeds the title of its Folder and of its Playlist: a filing
 * or a rename of either changes what it MUST show. */
async function checkWorkFiling(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const work = await cache.getEntity('work', WORK);
    const filed = server.workFolder.folder;
    if (work && fresh(WORK_FOLDER, 'detail') && fresh(fieldScope('title'), 'detail') &&
        ((work.value.folder_id || '') !== filed || work.value.folder_title !== (filed ? server.folderTitle(filed) : ''))) {
        throw new Error('the cached Work shows a stale Folder');
    }
    const listed = server.memberships.get(WORK).playlist;
    if (work && fresh(WORK_PLAYLIST, 'detail') && fresh(playlistScope('title'), 'detail') &&
        ((work.value.playlist_id || '') !== listed ||
            (work.value.playlist_title || null) !== (listed ? server.playlistTitle(listed) : null))) {
        throw new Error('the cached Work shows a stale Playlist');
    }
    const folderState = await cache.getEntity('work-folder-state', WORK);
    if (folderState && fresh(WORK_FOLDER, 'projection') && (folderState.value.folder_id !== filed ||
        folderState.value.revision !== server.workFolder.revision)) {
        throw new Error('the cached Work folder revision is stale');
    }
    const playlistState = await cache.getEntity('work-playlist-state', WORK);
    const membership = server.memberships.get(WORK);
    if (playlistState && fresh(WORK_PLAYLIST, 'projection') && (playlistState.value.playlist_id !== listed ||
        playlistState.value.revision !== membership.revision)) {
        throw new Error('the cached Work playlist revision is stale');
    }
}

/* Playlist PL-1's items and order revision, and the Folders and Playlists
 * the indexes list: a record created or deleted here changes them. */
async function checkOrderAndRecords(device) {
    const { server, cache } = device;
    const fresh = freshFor(device);
    const order = server.orders.get(PLAYLIST);
    const detail = await cache.getEntity('playlist', PLAYLIST);
    if (detail && fresh(ORDER, 'detail') && !sameList(detail.value.items.map(item => item.id), order.items)) {
        throw new Error('the cached Playlist shows a stale order');
    }
    const state = await cache.getEntity('playlist-state', PLAYLIST);
    if (state && fresh(ORDER, 'projection') && state.value.order_revision !== order.revision) {
        throw new Error('the cached Playlist order revision is stale');
    }
    /* An order base is a pair the server held: the order at that revision. */
    for (const id of [PLAYLIST, ...device.createdPlaylists]) {
        const base = await cache.getEntity('playlist-order-base', id);
        const created = server.orders.get(id);
        if (!base || !created) continue;
        const held = created.history[base.value.revision];
        if (!held || !sameList(held, base.value.work_ids)) {
            throw new Error('the order base pairs ' + JSON.stringify(base.value.work_ids) + ' with revision ' +
                base.value.revision + ', which the server never held together');
        }
    }
    const folders = await cache.getList('folders:index');
    const folderIds = [FOLDER, ...server.folders.keys()].sort();
    if (folders && !sameList(folders.value.map(row => row.id).sort(), folderIds)) {
        throw new Error('the cached Folder index lists ' + JSON.stringify(folders.value.map(row => row.id)) +
            ', not ' + JSON.stringify(folderIds));
    }
    const playlists = await cache.getList('playlists:index');
    const playlistIds = [PLAYLIST, ...server.playlists.keys()].sort();
    if (playlists && !sameList(playlists.value.map(row => row.id).sort(), playlistIds)) {
        throw new Error('the cached Playlist index lists ' + JSON.stringify(playlists.value.map(row => row.id)) +
            ', not ' + JSON.stringify(playlistIds));
    }
    for (const id of device.createdFolders) {
        const held = await cache.getEntity('folder-state', id);
        if (held && !server.folders.has(id)) throw new Error('a deleted Folder keeps its cached revisions');
    }
    for (const id of device.createdPlaylists) {
        const held = await cache.getEntity('playlist-state', id);
        const created = server.orders.get(id);
        if (held && (!created || (fresh('order:*', 'projection') && held.value.order_revision !== created.revision))) {
            throw new Error('a created Playlist keeps a stale order revision');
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
    await checkWorkFiling(device);
    await checkOrderAndRecords(device);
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
    [WORK_FOLDER, WORK_PLAYLIST, ORDER], ARGUMENT_FIELDS.map(argumentScope), CONCEPT_FIELDS.map(conceptScope), [IDENTITY_SCOPE]);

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
            steps.push({ kind: 'po_save', online: random() < 0.5, choice: random() });
        } else if (roll < 0.55) {
            steps.push({ kind: 'as_save', field: pick(ARGUMENT_FIELDS), online: random() < 0.5, choice: random() });
        } else if (roll < 0.56) steps.push({ kind: 'as_prepare' });
        else if (roll < 0.58) steps.push({ kind: 'cd_open', tab: pick(TABS), online: random() < 0.5 });
        else if (roll < 0.60) steps.push({ kind: 'cd_save', tab: pick(TABS), choice: random() });
        else if (roll < 0.62) steps.push({ kind: 'ca_open', tab: pick(TABS), online: random() < 0.5 });
        else if (roll < 0.64) steps.push({ kind: 'ca_save', tab: pick(TABS), choice: random() });
        else if (roll < 0.66) steps.push({ kind: 'cn_save', tab: pick(TABS), choice: random() });
        else if (roll < 0.80) {
            const fault = pick(FAULTS);
            steps.push(fault === 'cache_kind_fails' ? { kind: 'drain', fault, cache: pick(CACHE_KINDS) }
                : fault === 'final' ? { kind: 'drain', fault, choice: random() } : { kind: 'drain', fault });
        }
        else if (roll < 0.85) steps.push({ kind: 'read', part: pick(['all', 'all', 'detail', 'projection']) });
        else if (roll < 0.90) steps.push({ kind: 'remote', scope: pick(SCOPES), choice: random() });
        else if (roll < 0.94) steps.push({ kind: 'late_ack', choice: random() });
        else if (roll < 0.97) steps.push({ kind: 'failed_commit', scope: pick(SCOPES), choice: random() });
        else if (roll < 0.985) steps.push({ kind: 'create', what: pick(['folder', 'playlist']) });
        else steps.push({ kind: 'delete', what: pick(['folder', 'playlist']), choice: random() });
    }
    return steps;
}

/* A step's choices: its own value first, then a fixed walk from it. */
function chooser(step) {
    let c = step.choice || 0;
    return () => { const v = c; c = (c * 7.3) % 1; return v; };
}

function remoteStep(device, step, choose) {
    const membership = device.server.memberships.get(WORK);
    const left = membership.playlist;
    device.server.remoteEdit(step.scope, choose);
    /* Moving W-1 changes the order of the Playlists it leaves and joins too:
     * PL-1's only when the move left or joined it. */
    const moved = [step.scope, 'order:*'].concat([left, membership.playlist].includes(PLAYLIST) ? [ORDER] : []);
    for (const scope of step.scope === WORK_PLAYLIST ? moved : [step.scope]) {
        device.remoteTouched.add(scope);
        device.remoteSinceRead.add(scope + '|detail');
        device.remoteSinceRead.add(scope + '|projection');
    }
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
    po_save: (device, step, choose) => editOrder(device, choose, step.online),
    create: (device, step) => createRecord(device, step.what),
    delete: (device, step, choose) => deleteRecord(device, step.what, choose),
};

/* A named case may pin a step's outcome, how many rows it leaves queued,
 * whether a drain ends with a conflict, and what the cache holds after it:
 * `cached` maps 'kind id' to null (absent) or fields the value MUST hold. */
async function checkPins(device, step, outcome) {
    for (const [where, fields] of Object.entries(step.cached || {})) {
        const [kind, id] = where.split(' ');
        const held = await device.cache.getEntity(kind, id);
        if (fields === null ? held : !held || Object.entries(fields).some(([k, v]) => held.value[k] !== v)) {
            throw new Error(step.kind + ' left ' + where + ' as ' + JSON.stringify(held && held.value) + ', not ' +
                JSON.stringify(fields));
        }
    }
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
    if (step.settled && rows.some(op => op.status !== 'conflict')) {
        throw new Error(step.kind + ' left a row ' + rows.find(op => op.status !== 'conflict').status + ', not in conflict');
    }
    if (step.kind === 'drain' && step.conflict && !rows.some(op => op.status === 'conflict')) {
        throw new Error('a drain of an edit from a superseded base ended without a conflict');
    }
}

function describe(step, outcome) {
    const fault = step.fault ? '(' + step.fault + (step.cache ? ' ' + step.cache : '') + ')' : '';
    const part = step.part ? '(' + step.part + ')' : '';
    const where = ['scope', 'tab', 'field', 'what'].filter(key => step[key]).map(key => ' ' + step[key]).join('');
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

/* An id numbers the edits made before it, so it changes as steps are removed. */
const withoutIds = message => message.replace(/[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}/g, '#');

/** Remove steps while the sequence still fails the same way, then report the smallest. */
async function shrink(steps, message) {
    let current = steps;
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 1; i < current.length; i += 1) {
            const candidate = current.slice(0, i).concat(current.slice(i + 1));
            const error = await fails(candidate);
            if (error && withoutIds(error.message) === withoutIds(message)) { current = candidate; changed = true; break; }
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
    // #1509: only the Graph drop of an identity ACK fails.
    identity_graph_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'concept:identity', choice: 0.4 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'research-graph-core', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: the detail already shows the name, so only the detail drops fail.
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
    // Moving W-1 out of PL-1 moved PL-1's order revision too; the cached one stayed behind (#1465).
    work_playlist_move_stales_order: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.24321655533276498, expect: 'queued' },
    ],
    // A Playlist rename found its member Works only in the cached detail, which a
    // membership ACK had dropped: W-1 kept the old Playlist title (#1465). W-1
    // leaves PL-1 and comes back, so PL-1's detail is gone and W-1 is cached in it.
    playlist_rename_without_detail: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0,
            cached: { 'playlist PL-1': null, 'work W-1': { playlist_id: 'PL-1' } } },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.7729729360435158, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // A deleted Playlist released W-1, which no cached detail listed: W-1 kept the
    // Playlist and its older membership revision (#1465).
    playlist_delete_releases_uncached_member: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // A detail read after another device's reorder, beside the older order
    // revision: the drag paired an order with a revision the server never held it at (#1465).
    order_detail_newer_than_revision: [
        { kind: 'read' },
        { kind: 'remote', scope: 'order:PL-1', choice: 0.6430867651943117 },
        { kind: 'read', part: 'detail' },
        { kind: 'edit', scope: 'order:PL-1', choice: 0.06155451061204076, expect: 'no base', queued: 0 },
    ],
    // The other way round: a revisions read alone put the newer revision beside the
    // order the page shows, and the drag overwrote a reorder it never showed. It MUST conflict.
    order_revision_newer_than_detail: [
        { kind: 'read' },
        { kind: 'po_save', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'remote', scope: 'order:PL-1', choice: 0.5 },
        { kind: 'read', part: 'projection' },
        { kind: 'edit', scope: 'order:PL-1', choice: 0.5, expect: 'queued', queued: 1 },
        { kind: 'drain', fault: 'none', conflict: true },
    ],
    // A reorder ACK older than a later read MUST still move the order base along this device's write.
    order_base_superseded_ack: [
        { kind: 'read' },
        { kind: 'po_save', online: true, choice: 0.15767791611142457, expect: 'queued' },
        { kind: 'drain', fault: 'lost' },
        { kind: 'remote', scope: 'wp:W-1', choice: 0.6658973810262978 },
        { kind: 'read', part: 'projection' },
    ],
    // A filing into a created Folder conflicts; once it is discarded, the acknowledged
    // CREATE_FOLDER is residue the next page's startup retires.
    created_folder_residue: [
        { kind: 'read' },
        { kind: 'create', what: 'folder', expect: 'queued' },
        { kind: 'edit', scope: 'wf:W-1', choice: 0.991795540554449, expect: 'queued' },
        { kind: 'remote', scope: 'wf:W-1', choice: 0.019364506471902132 },
    ],
    // #1509: only the work-folder-state write of a filing ACK fails; the row MUST stay queued.
    work_folder_state_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wf:W-1', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work-folder-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the Work write of a filing ACK fails; the row MUST stay queued.
    work_folder_work_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wf:W-1', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the work-playlist-state write of a Playlist filing ACK fails; the row MUST stay queued.
    work_playlist_state_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work-playlist-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the Work write of a Playlist filing ACK fails; the row MUST stay queued.
    work_playlist_work_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the sweep of the cached order revisions a Playlist filing moved fails; the row MUST stay queued.
    work_playlist_order_sweep_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlist-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the playlist-state write of a reorder ACK fails; the row MUST stay queued.
    order_state_kind_fails: [
        { kind: 'read' },
        { kind: 'po_save', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlist-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the Playlist detail write of a reorder ACK fails; the row MUST stay queued.
    order_detail_kind_fails: [
        { kind: 'read' },
        { kind: 'po_save', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlist', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the order base write of a reorder ACK fails; the row MUST stay queued.
    order_base_kind_fails: [
        { kind: 'read' },
        { kind: 'po_save', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlist-order-base', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the index write of a CREATE_PLAYLIST ACK fails; the row MUST stay queued.
    created_playlist_index_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist', expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlists:index', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the index write of a DELETE_FOLDER ACK fails; the row MUST stay queued.
    deleted_folder_index_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'folder' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'delete', what: 'folder', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'folders:index', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the folder-state drop of a DELETE_FOLDER ACK fails; the row MUST stay queued.
    deleted_folder_state_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'folder' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'delete', what: 'folder', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'folder-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the Work write of a DELETE_PLAYLIST ACK fails; the row MUST stay queued.
    deleted_playlist_work_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the membership drop of a DELETE_PLAYLIST ACK fails; the row MUST stay queued.
    deleted_playlist_membership_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'work-playlist-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the index write of a DELETE_PLAYLIST ACK fails; the row MUST stay queued.
    deleted_playlist_index_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlists:index', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the playlist-state drop of a DELETE_PLAYLIST ACK fails; the row MUST stay queued.
    deleted_playlist_state_kind_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'playlist-state', queued: 1 },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // A deleted Playlist released W-1, whose cached Work a Folder rename had dropped:
    // only W-1's membership revisions named the Playlist (#1465).
    playlist_delete_releases_membership_without_work: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'edit', scope: 'wp:W-1', choice: 0.99, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'edit', scope: 'field:title', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // A kept order pair the cached detail no longer shows is no base offline: the drag
    // would start from an order the user never saw (#1465).
    order_base_behind_shown_detail: [
        { kind: 'read' },
        { kind: 'po_save', online: true, choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'remote', scope: 'order:PL-1', choice: 0.5 },
        { kind: 'read', part: 'detail' },
        { kind: 'edit', scope: 'order:PL-1', choice: 0.5, expect: 'no base', queued: 0 },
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
    // #1472 C2: a revert cancels only the edit its form opened on (`pendingOp`). Tab A pinned
    // tab B's first 'Beta', which retired; B then queued another 'Beta'. A's revert to 'Alpha'
    // MUST be queued, not cancel B's edit as if it were A's own.
    playlist_revert_keeps_other_tab_edit: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'edit', scope: 'playlist:title', choice: 0.1 },
        { kind: 'pl_open', tab: 'A', online: false },
        { kind: 'drain', fault: 'none' },
        { kind: 'pl_save', tab: 'B', field: 'title', choice: 0.1 },
        { kind: 'remote', scope: 'playlist:title', choice: 0.1 },
        { kind: 'pl_open', tab: 'B', online: true },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0, expect: 'queued' },
    ],
    // #1566: tab B opens offline on tab A's unsent title, which then drains; a remote title
    // follows. B's Save MUST be measured from its pin and MUST NOT replace an unsent edit B
    // never showed. The issue's shrunk sequence, with its tabs and choices made explicit.
    playlist_save_after_drained_shown_edit: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.5, expect: 'queued' },
        { kind: 'pl_open', tab: 'B', online: false, expect: 'pinned' },
        { kind: 'drain', fault: 'duplicate' },
        { kind: 'remote', scope: 'playlist:title', choice: 0.5 },
        { kind: 'pl_save', tab: 'B', field: 'title', choice: 0.5, expect: 'queued' },
    ],
    // #1566: the same sequence in one tab.
    playlist_save_after_drained_own_edit: [
        { kind: 'read' },
        { kind: 'pl_open', tab: 'A', online: true },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.5, expect: 'queued' },
        { kind: 'pl_open', tab: 'A', online: false, expect: 'pinned' },
        { kind: 'drain', fault: 'none' },
        { kind: 'remote', scope: 'playlist:title', choice: 0.5 },
        { kind: 'pl_save', tab: 'A', field: 'title', choice: 0.5, expect: 'queued' },
    ],
    // #1509: only the person-group-state write of a Group field ACK fails; the row MUST stay queued.
    group_state_kind_fails: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'group:name', choice: 0.3 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'person-group-state', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the Group edit-base write fails; the row MUST stay queued.
    group_edit_base_kind_fails: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'group:name', choice: 0.3 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'person-group-edit-base', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the Group list write fails; the row MUST stay queued.
    group_list_kind_fails: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'group:name', choice: 0.3 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'person-groups:index', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: only the Group detail write fails; the row MUST stay queued.
    group_detail_kind_fails: [
        { kind: 'read' },
        { kind: 'pg_open', tab: 'A', online: true },
        { kind: 'edit', scope: 'group:name', choice: 0.3 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'person-group', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0, clean: true },
    ],
    // #1509: a read after the first Tag edit was sent cannot prove its order, so that ACK
    // drops the Work detail. The second ACK then writes only work-tag-options; under
    // cache_fails that failed write MUST keep the row queued.
    tag_work_options_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'work:T-2', choice: 0.9 },
        { kind: 'drain', fault: 'unavailable', queued: 1 },
        { kind: 'read' },
        { kind: 'drain', fault: 'none', cached: { 'work W-1': null } },
        { kind: 'edit', scope: 'work:T-2', choice: 0.1 },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: only the Folder detail write of a Folder Tag ACK fails; the row MUST stay queued.
    tag_folder_detail_kind_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'folder:T-2', choice: 0.9 },
        { kind: 'drain', fault: 'cache_kind_fails', cache: 'folder', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: every cache write of a Playlist filing ACK fails; the row MUST stay queued.
    work_playlist_write_fails: [
        { kind: 'read' },
        { kind: 'edit', scope: 'wp:W-1', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: every cache write of a CREATE_FOLDER ACK fails; the row MUST stay queued.
    created_folder_write_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'folder', expect: 'queued' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: every cache write of a CREATE_PLAYLIST ACK fails; the row MUST stay queued.
    created_playlist_write_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist', expect: 'queued' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: every cache write of a DELETE_FOLDER ACK fails; the row MUST stay queued.
    deleted_folder_write_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'folder' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'delete', what: 'folder', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // #1509: every cache write of a DELETE_PLAYLIST ACK fails; the row MUST stay queued.
    deleted_playlist_write_fails: [
        { kind: 'read' },
        { kind: 'create', what: 'playlist' },
        { kind: 'drain', fault: 'none', queued: 0 },
        { kind: 'read' },
        { kind: 'delete', what: 'playlist', choice: 0, expect: 'queued' },
        { kind: 'drain', fault: 'cache_fails', queued: 1, pending: true },
        { kind: 'drain', fault: 'none', queued: 0 },
    ],
    // A 503 reaches no ledger row; the retry MUST still repeat the first envelope.
    retry_after_unavailable: [
        { kind: 'read' },
        { kind: 'edit', scope: 'work:T-1', choice: 0 },
        { kind: 'drain', fault: 'unavailable' },
        { kind: 'drain', fault: 'none' },
    ],
    // A refused Folder creation ends the filing that waits on it.
    refused_create_ends_dependents: [
        { kind: 'read' },
        { kind: 'create', what: 'folder' },
        { kind: 'edit', scope: 'wf:W-1', choice: 0.9, expect: 'queued', queued: 2 },
        { kind: 'drain', fault: 'final', code: 'TITLE_TAKEN', queued: 2, settled: true },
    ],
    // Deleting a Folder whose creation the server refused drops the creation; nothing is sent.
    delete_refused_create: [
        { kind: 'read' },
        { kind: 'create', what: 'folder' },
        { kind: 'drain', fault: 'final', code: 'TITLE_TAKEN', queued: 1, settled: true },
        { kind: 'delete', what: 'folder', choice: 0, queued: 0 },
    ],
    // A 503 whose body carries a protocol code settled as a terminal refusal (#1465).
    unavailable_with_protocol_code: [
        { kind: 'read' },
        { kind: 'edit', scope: 'field:title', choice: 0 },
        { kind: 'drain', fault: 'unavailable_coded' },
        { kind: 'drain', fault: 'none' },
    ],
};

/* One short sequence for each operation and each final refusal it can get. The
 * row MUST end in a conflict and stay one, also after the next drain, and the
 * next edit of the same scope MUST replace a naming refusal and wait for any other. */
const byScope = scope => ({ kind: 'edit', scope });
const EDITS = {
    ADD_WORK_TAG: byScope('work:T-1'), REMOVE_WORK_TAG: byScope('work:T-1'),
    ADD_FOLDER_TAG: byScope('folder:T-1'), REMOVE_FOLDER_TAG: byScope('folder:T-1'),
    SET_FOLDER_FIELD: byScope(fieldScope('title')), SET_PLAYLIST_FIELD: byScope(playlistScope('title')),
    SET_PERSON_GROUP_FIELD: byScope(groupScope('name')), SET_POSITION_FIELD: { kind: 'ps_save', field: 'name', online: true },
    SET_ARGUMENT_FIELD: { kind: 'as_save', field: 'name', online: true },
    SET_CONCEPT_FIELD: byScope(conceptScope('description')), SET_CONCEPT_IDENTITY: byScope(IDENTITY_SCOPE),
    SET_WORK_FOLDER: byScope(WORK_FOLDER), SET_WORK_PLAYLIST: byScope(WORK_PLAYLIST), REORDER_PLAYLIST_ITEMS: { kind: 'po_save', online: true },
};
/* What an offline edit needs first: the edit base an online editor read. */
const EDIT_BASE = { SET_PLAYLIST_FIELD: { kind: 'pl_open', tab: 'A', online: true },
    SET_PERSON_GROUP_FIELD: { kind: 'pg_open', tab: 'A', online: true } };
function refusalCase(operation, code) {
    const refused = [{ kind: 'drain', fault: 'final', code, queued: 1, settled: true },
        { kind: 'drain', fault: 'none', queued: 1, settled: true }];
    const applied = [{ kind: 'drain', fault: 'none', queued: 0 }, { kind: 'read' }];
    const steps = [{ kind: 'read' }].concat(EDIT_BASE[operation] || []);
    if (EDITS[operation]) {
        const edit = Object.assign({ choice: 0.3, expect: 'queued', queued: 1 }, EDITS[operation]);
        const again = Object.assign({}, edit, { expect: (NAMING_REFUSALS[operation] || []).includes(code) ? 'queued' : 'busy' });
        return steps.concat(operation.startsWith('REMOVE_') ? [edit, ...applied] : [], edit, refused, again);
    }
    const what = operation.endsWith('FOLDER') ? 'folder' : 'playlist';
    const deleted = operation.startsWith('DELETE_') ? [...applied, { kind: 'delete', what, choice: 0 }] : [];
    return steps.concat({ kind: 'create', what }, deleted, refused);
}
function refusalCases() {
    return Object.fromEntries(Object.keys(FINAL_REFUSALS).flatMap(operation => {
        const field = EDITS[operation] && (EDITS[operation].field || (EDITS[operation].scope || '').split(':')[1]);
        return finalCodes({ operation, payload: { field } })
            .map(code => [operation + ' ' + code, refusalCase(operation, code)]);
    }));
}

async function main() {
    if (process.argv[2] === '--final-refusals') {
        console.log(JSON.stringify(FINAL_REFUSALS));
        process.exit(0);
    }
    const seed = Number(process.env.PRKS_QUEUE_SEED || 1465);
    const runs = Number(process.env.PRKS_QUEUE_RUNS || 300);
    let sent = 0;
    let applied = 0;
    const refusals = refusalCases();
    for (const [name, steps] of Object.entries(refusals).concat(Object.entries(REGRESSIONS))) {
        const error = await fails(steps);
        if (error) throw new Error('regression ' + name + ': ' + error.message);
    }
    for (let i = 0; i < runs; i += 1) {
        const steps = generate(seed + i, 30);
        const { result, error } = await attempt(steps);
        if (error) {
            const smallest = await shrink(steps, error.message);
            console.error('FAIL seed ' + (seed + i) + ': ' + error.message);
            console.error('Replay with PRKS_QUEUE_SEED=' + (seed + i) + ' PRKS_QUEUE_RUNS=1');
            console.error('Shrunk sequence:\n' + JSON.stringify(smallest, null, 1));
            try { await runSteps(smallest); } catch (shrunk) { console.error('Shrunk failure: ' + shrunk.message); }
            process.exit(1);
        }
        sent += result.sent;
        applied += result.applied;
    }
    console.log('All ' + runs + ' generated sync queue sequences passed (' + sent + ' deliveries, ' +
        applied + ' operations applied, ' + Object.keys(REGRESSIONS).length + ' regressions, ' + Object.keys(refusals).length + ' refusals)');
    process.exit(0);
}

main().catch(error => { console.error(error); process.exit(1); });
