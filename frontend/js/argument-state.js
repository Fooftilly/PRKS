/**
 * Arguments and Stances: pending overlays, bases, and the five operation shapes.
 *
 * Three INDEPENDENT fields, because `update_argument` writes each column on its
 * own and nothing derived changes when `kind` does. Two AGGREGATES, because the
 * server replaces each list whole -- and the target list is one aggregate over
 * both Positions and Arguments, since that is the single ordered list the user
 * chose.
 *
 * An Argument's name is read by more surfaces than its own pages -- a Position
 * lists the Arguments answering it, another Argument lists what it responds to,
 * and the target picker renders them all -- so a pending rename is hydrated
 * into a synchronous map, the way Position and Concept names are.
 *
 * Everything here is a projection over the durable operation list. Nothing
 * writes a pending value into the disposable cache.
 */
(function (root) {
    'use strict';
    const compareNames = root.prksCompareNames ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./name-order.js').compareNames : null);
    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./sync-reconcile.js') : null);
    const python = root.prksPythonWords ? { pythonWords: root.prksPythonWords, pythonStrip: root.prksPythonStrip }
        : (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./python-text.js') : null);

    const rowRules = root.prksArgumentSourceRow
        ? { source: root.prksArgumentSourceRow, target: root.prksArgumentTargetRow,
            withoutPassages: root.prksArgumentSourcesWithoutPassages }
        : (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? (store => ({ source: store.prksArgumentSourceRow, target: store.prksArgumentTargetRow,
                withoutPassages: store.prksArgumentSourcesWithoutPassages }))(require('./local-store.js'))
            : null);

    const FIELDS = root.PRKS_LOCAL_ARGUMENT_FIELDS ||
        Object.freeze(['name', 'kind', 'main_text']);

    const LABELS = Object.freeze({
        name: 'fieldLabel.argument.name', kind: 'fieldLabel.argument.kind',
        main_text: 'fieldLabel.argument.mainText',
    });
    /* Field names in the reader's language, read when shown. */
    const LABEL_TEXT = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(LABELS).map(
        field => [field, { enumerable: true, get: () => root.prksI18n.t(LABELS[field]) }]))));

    function isSupportedField(field) {
        return typeof field === 'string' && FIELDS.indexOf(field) !== -1;
    }

    /* What the server stores for a field value (argument_rules.canonical_wire). */
    function canonicalFieldValue(field, value) {
        const text = String(value == null ? '' : value);
        if (field === 'name') return python.pythonWords(text);
        if (field === 'kind') return python.pythonStrip(text);
        return text;
    }

    function unsettled(operations, operation, argumentId) {
        return (operations || []).filter(op => op &&
            op.entity_type === 'argument' && op.operation === operation &&
            (argumentId == null || op.entity_id === argumentId) &&
            op.status !== 'acknowledged');
    }

    function ordered(ops) {
        return ops.slice().sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
    }

    /* ---- construction ---- */

    function catalogRowFromOp(op) {
        if (!op || op.entity_type !== 'argument' || typeof op.entity_id !== 'string') return null;
        const payload = op.payload && typeof op.payload === 'object' ? op.payload : {};
        return {
            id: op.entity_id,
            name: String(payload.name == null ? '' : payload.name),
            kind: payload.kind === 'stance' ? 'stance' : 'argument',
            main_text: String(payload.main_text == null ? '' : payload.main_text),
            sources: Array.isArray(payload.sources) ? payload.sources.slice() : [],
            targets: Array.isArray(payload.targets) ? payload.targets.slice() : [],
        };
    }

    /**
     * Full detail shape for an Argument the server cannot know yet.
     *
     * Responses and note mentions are empty facts: no canonical row can point
     * at an id that has not been constructed. Verdict vocabulary is left empty
     * rather than guessed; an existing selected verdict id is still preserved
     * on each target row by the renderer.
     */
    function detailFromOp(op) {
        const row = catalogRowFromOp(op);
        if (!row) return null;
        return Object.assign({}, row, {
            responses: [], mentions: [], verdicts: [],
        });
    }

    function pendingCreates(operations) {
        return unsettled(operations, 'CREATE_ARGUMENT', null);
    }

    /* A refused deletion stops hiding its entity: see
     * `prksDurableDeletionAwaitsServer` in local-store.js for why. */
    const deletionAwaitsServer = root.prksDurableDeletionAwaitsServer ||
        function (op) {
            return !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
        };
    const creationAwaitsServer = root.prksDurableCreationAwaitsServer || deletionAwaitsServer;

    function pendingDeletions(operations) {
        return new Set(unsettled(operations, 'DELETE_ARGUMENT', null)
            .filter(deletionAwaitsServer).map(op => op.entity_id));
    }

    /* ---- fields ---- */

    function pendingFieldValues(operations, argumentId) {
        const values = new Map();
        ordered(unsettled(operations, 'SET_ARGUMENT_FIELD', argumentId))
            .forEach(function (op) {
                const field = op.payload && op.payload.field;
                if (!isSupportedField(field)) return;
                values.set(field, String((op.payload && op.payload.value) || ''));
            });
        return values;
    }

    function applyFields(row, values) {
        if (!row || !values.size) return row;
        const out = Object.assign({}, row);
        values.forEach(function (value, field) { out[field] = value; });
        return out;
    }

    /* ---- aggregates ---- */

    /* The LAST unsettled replacement wins, because each one names the whole
     * list: an earlier one is not a separate change to compose with, it is a
     * decision this device has already replaced. */
    function pendingAggregate(operations, operation, argumentId, key) {
        const ops = ordered(unsettled(operations, operation, argumentId));
        if (!ops.length) return null;
        const payload = ops[ops.length - 1].payload;
        const list = payload && payload[key];
        return Array.isArray(list) ? list : null;
    }

    function pendingSources(operations, argumentId) {
        return pendingAggregate(operations, 'SET_ARGUMENT_SOURCES', argumentId, 'sources');
    }

    function pendingTargets(operations, argumentId) {
        return pendingAggregate(operations, 'SET_ARGUMENT_TARGETS', argumentId, 'targets');
    }

    /* ---- effective projections ---- */

    /**
     * The Argument list a user should see.
     *
     * A deletion is a TOMBSTONE: the Argument is hidden and nothing
     * acknowledged is destroyed, so a server that refuses -- one research notes
     * still name, or one another Argument still answers -- restores it by doing
     * nothing.
     */
    function effectiveArguments(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const byId = new Map(rows.map(row => [row && row.id, row]));
        pendingCreates(operations).filter(creationAwaitsServer).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (row) byId.set(row.id, row);
        });
        const out = [];
        byId.forEach(function (row) {
            if (row) out.push(effectiveArgumentDetail(row, operations));
        });
        pendingDeletions(operations).forEach(function (argumentId) {
            for (let i = out.length - 1; i >= 0; i -= 1) {
                if (out[i] && out[i].id === argumentId) out.splice(i, 1);
            }
        });
        /* NOT filtered by kind here. One cache key holds the whole collection
         * and the route selects its subset with `prksFilterArgumentsByKind`,
         * so a pending `kind` edit moves a row between the tabs by being
         * applied above -- filtering twice would be two places to keep true. */
        return out.sort(function (a, b) {
            const name = compareNames(a.name, b.name);
            return name || String(a.id).localeCompare(String(b.id));
        });
    }

    /** One Argument, as a detail or as a row of the list, with its pending fields and aggregates applied. */
    function effectiveArgumentDetail(argument, operations) {
        if (!argument || typeof argument !== 'object') return argument;
        const out = applyFields(argument, pendingFieldValues(operations, argument.id));
        const pending = pendingSources(operations, argument.id);
        const listed = pending ? hydrateSources(pending, argument.sources) : argument.sources;
        const sources = withoutDeletedPassages(listed, operations);
        const targets = pendingTargets(operations, argument.id);
        if (sources === argument.sources && !targets) return out;
        const next = out === argument ? Object.assign({}, argument) : out;
        next.sources = sources;
        if (targets) next.targets = hydrateTargets(targets, argument.targets);
        return next;
    }

    /**
     * The Arguments that target one Position or Argument, with this device's
     * unsent creations, target edits and deletions applied. A row the server
     * list does not have carries no name unless its creation is still here.
     */
    function effectiveTargetingRows(rows, operations, type, id) {
        const byId = new Map((Array.isArray(rows) ? rows : []).map(row => [row && row.id, row]));
        const put = function (argumentId, targets, known) {
            const hit = (targets || []).find(target => target.type === type && target.id === id);
            if (!hit) { byId.delete(argumentId); return; }
            const held = byId.get(argumentId);
            byId.set(argumentId, held && held.verdict_id === hit.verdict_id ? held
                : Object.assign({ id: argumentId }, known || held, { verdict_id: hit.verdict_id, verdict_label: '' }));
        };
        pendingCreates(operations).filter(creationAwaitsServer).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (row) put(row.id, row.targets, { name: row.name, kind: row.kind });
        });
        new Set(unsettled(operations, 'SET_ARGUMENT_TARGETS', null).map(op => op.entity_id))
            .forEach(argumentId => put(argumentId, pendingTargets(operations, argumentId)));
        pendingDeletions(operations).forEach(argumentId => byId.delete(argumentId));
        return Array.from(byId.values()).filter(Boolean)
            .map(row => applyFields(row, pendingFieldValues(operations, row.id)));
    }

    /**
     * A pending aggregate carries ids, and the detail renders titles.
     *
     * So each row is rebuilt from whatever the acknowledged detail already knew
     * about that entity. A row nothing is known about still appears -- the user
     * chose it and it is going to the server -- with only what the operation
     * itself carries, because inventing a title would be inventing a fact.
     */
    function hydrateSources(rows, known) {
        const listed = (Array.isArray(known) ? known : []).filter(Boolean);
        const works = new Map(listed.map(row => [row.work_id, row]));
        const quoted = new Map(listed.filter(row => row.passage_id).map(row => [row.passage_id, row.passage]));
        return rows.map(function (row) {
            return Object.assign({}, works.get(row.work_id), {
                work_id: row.work_id,
                pages: row.pages == null ? '' : String(row.pages),
                passage_id: row.passage_id || null,
                passage: quoted.get(row.passage_id) || null,
            });
        });
    }

    /** A citation of a Passage this device deletes keeps its Work and its pages, as on the server. */
    function withoutDeletedPassages(sources, operations) {
        const deleted = new Set((operations || []).filter(op => op && op.operation === 'DELETE_PASSAGE' &&
            deletionAwaitsServer(op)).map(op => op.entity_id));
        return deleted.size && Array.isArray(sources) &&
            sources.some(row => row && deleted.has(row.passage_id))
            ? rowRules.withoutPassages(sources, id => deleted.has(id)) : sources;
    }

    function hydrateTargets(rows, known) {
        const byId = new Map((Array.isArray(known) ? known : [])
            .map(row => [row && row.type + ':' + (row && row.id), row]));
        return rows.map(function (row) {
            const base = byId.get(row.type + ':' + row.id);
            return Object.assign({}, base || {}, {
                type: row.type, id: row.id, verdict_id: row.verdict_id,
            }, base && base.verdict_id !== row.verdict_id ? { verdict_label: '' } : {});
        });
    }

    /* ---- the pending-name map ---- */

    /* Hydrated from the durable queue and then read SYNCHRONOUSLY. A Position
     * renders the name of every Argument answering it, and a response picker
     * renders them all -- both from synchronous code, so a pending rename has
     * to be known before the paint. */
    let pendingNames = new Map();

    function setPendingArgumentNames(operations) {
        const next = new Map();
        pendingCreates(operations).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (row) next.set(row.id, row.name);
        });
        ordered(unsettled(operations, 'SET_ARGUMENT_FIELD', null))
            .forEach(function (op) {
                if (!op.payload || op.payload.field !== 'name') return;
                next.set(op.entity_id, String(op.payload.value || ''));
            });
        pendingNames = next;
        return pendingNames.size;
    }

    async function refreshPendingArgumentNames() {
        if (!root.prksSync || !root.prksSync.store) return [];
        let operations;
        try {
            operations = await root.prksSync.store.listOperations();
        } catch (_e) {
            return [];
        }
        setPendingArgumentNames(operations);
        return operations;
    }

    /** Identifies the waiting changes that decide which Arguments there are and what a row of them says. */
    async function queuedArgumentChanges() {
        let operations = [];
        try {
            operations = await root.prksSync.store.listOperations();
        } catch (_e) { /* Without a readable queue the acknowledged rows still show. */ }
        return operations.filter(op => /ARGUMENT|POSITION/.test(op.operation))
            // A later edit can replace the payload of a queued row in place.
            .map(op => op.op_id + ' ' + op.status + ' ' + JSON.stringify(op.payload)).join('\n');
    }

    /** A pending rename applied to any `{id, name}`-shaped rows. */
    function applyPendingArgumentNames(rows) {
        if (!Array.isArray(rows) || !rows.length || !pendingNames.size) return rows;
        let changed = false;
        const out = rows.map(function (row) {
            const name = pendingNames.get(row && row.id);
            if (name == null || row.name === name) return row;
            changed = true;
            return Object.assign({}, row, { name: name });
        });
        return changed ? out : rows;
    }

    /**
     * The same overlay over an Argument's `targets[]`.
     *
     * Narrowed to `type === 'argument'`, because a target row may also name a
     * POSITION and those ids live in a different space -- the Position overlay
     * owns that half of the same list.
     */
    function applyPendingArgumentNamesToTargets(targets) {
        if (!Array.isArray(targets) || !targets.length || !pendingNames.size) return targets;
        let changed = false;
        const out = targets.map(function (target) {
            if (!target || target.type !== 'argument') return target;
            const name = pendingNames.get(target.id);
            if (name == null || target.name === name) return target;
            changed = true;
            return Object.assign({}, target, { name: name });
        });
        return changed ? out : targets;
    }

    /* ---- bases ---- */

    function isArgumentStateShape(value, argumentId) {
        if (!value || typeof value !== 'object') return false;
        if (argumentId != null && value.argument_id !== argumentId) return false;
        const fields = value.fields;
        if (!fields || typeof fields !== 'object') return false;
        for (let i = 0; i < FIELDS.length; i += 1) {
            const entry = fields[FIELDS[i]];
            if (!entry || typeof entry !== 'object') return false;
            if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) return false;
        }
        for (const key of ['sources', 'targets']) {
            const entry = value[key];
            if (!entry || typeof entry !== 'object') return false;
            if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) return false;
        }
        return true;
    }

    async function readArgumentState(argumentId, options) {
        return root.prksOfflineReadEntity('argument-state', argumentId,
            '/api/arguments/' + encodeURIComponent(argumentId) + '/sync-state',
            Object.assign({}, options || {},
                { validate: v => isArgumentStateShape(v, argumentId) }));
    }

    function newArgumentState(argumentId) {
        const fields = {};
        FIELDS.forEach(function (name) { fields[name] = { revision: 0 }; });
        return {
            argument_id: argumentId, fields: fields,
            sources: { revision: 0 }, targets: { revision: 0 },
        };
    }

    function observedArgumentFields(argument, state) {
        const fields = state && state.fields && typeof state.fields === 'object'
            ? state.fields : {};
        const base = {};
        FIELDS.forEach(function (name) {
            const entry = fields[name];
            const revision = entry && Number.isSafeInteger(entry.revision) && entry.revision >= 0
                ? entry.revision : 0;
            const raw = argument ? argument[name] : null;
            base[name] = { value: raw == null ? '' : String(raw), revision: revision };
        });
        return base;
    }

    /* The rows as the store writer stores them (local-store's row rules),
     * so a list the session showed and the list a row holds compare alike. */
    function canonicalSourceRows(rows) {
        return (Array.isArray(rows) ? rows : []).map(row => rowRules.source(row));
    }

    function canonicalTargetRows(rows) {
        return (Array.isArray(rows) ? rows : []).map(row => rowRules.target(row));
    }

    function sameSourceRows(left, right) {
        const a = canonicalSourceRows(left);
        const b = canonicalSourceRows(right);
        return a.length === b.length && a.every(function (row, index) {
            return row.work_id === b[index].work_id && row.pages === b[index].pages &&
                row.passage_id === b[index].passage_id;
        });
    }

    function sameTargetRows(left, right) {
        const a = canonicalTargetRows(left);
        const b = canonicalTargetRows(right);
        return a.length === b.length && a.every(function (row, index) {
            return row.type === b[index].type && row.id === b[index].id &&
                row.verdict_id === b[index].verdict_id;
        });
    }

    /** Dirty only when draft differs from effective list editor showed. */
    function dirtyArgumentSources(argumentId, draft, base, operations) {
        if (!base || !Array.isArray(draft)) return false;
        const shown = pendingSources(operations, argumentId) || base.sources || [];
        return !sameSourceRows(draft, withoutDeletedPassages(shown, operations));
    }

    /** Position and Argument targets remain one ordered aggregate here. */
    function dirtyArgumentTargets(argumentId, draft, base, operations) {
        if (!base || !Array.isArray(draft)) return false;
        const pending = pendingTargets(operations, argumentId);
        const shown = pending || (base.targets || []);
        return !sameTargetRows(draft, shown);
    }

    /** The acknowledged citation list and its revision. */
    function observedArgumentSources(argument, state) {
        const entry = state && state.sources;
        return {
            sources: canonicalSourceRows(argument && argument.sources),
            revision: entry && Number.isSafeInteger(entry.revision) && entry.revision >= 0
                ? entry.revision : 0,
        };
    }

    /** The acknowledged target list and its revision, both kinds together. */
    function observedArgumentTargets(argument, state) {
        const entry = state && state.targets;
        return {
            targets: canonicalTargetRows(argument && argument.targets),
            revision: entry && Number.isSafeInteger(entry.revision) && entry.revision >= 0
                ? entry.revision : 0,
        };
    }

    /**
     * The ACKNOWLEDGED base an Argument edit is measured against.
     *
     * Returns null when the base is not knowable: guessing revision 0 for an
     * Argument whose revisions this device has never read would silently
     * overwrite whatever another device wrote. An Argument created here and
     * never sent is the exception -- its construction payload IS the base, at
     * revision 0, which is known rather than assumed.
     */
    async function acknowledgedArgumentBase(argumentId, operations) {
        if (typeof argumentId !== 'string' || !argumentId) return null;
        const creating = pendingCreates(operations).find(op => op.entity_id === argumentId);
        if (creating) {
            const row = catalogRowFromOp(creating);
            const state = newArgumentState(argumentId);
            return {
                fields: observedArgumentFields(row, state),
                sources: observedArgumentSources(row, state),
                targets: observedArgumentTargets(row, state),
            };
        }
        const read = await readStateSafely(argumentId, readOptions());
        /* Offline, two cached reads are not one snapshot: a revisions read can
         * reach the server while the record read does not, or refresh without
         * it, and pair newer revisions with older values. The fields offline
         * are the pairs this device last read together. */
        if (read.source !== 'server') return offlineBase(argumentId, read.value);
        if (!read.value) return null;
        const base = await serverPair(argumentId, read.value);
        if (base) await cacheEditBase(argumentId, base);
        return base;
    }

    function readOptions(extra) {
        return Object.assign({ preferCacheWhenOffline: true,
            domain: root.PRKS_OFFLINE_DOMAIN_ARGUMENTS }, extra || {});
    }

    async function readStateSafely(argumentId, options) {
        try {
            const result = await readArgumentState(argumentId, options);
            return { value: (result && result.value) || null, source: result && result.source };
        } catch (_e) {
            return { value: null, source: null };
        }
    }

    /* The detail contract the page checks (`prksIsArgumentShape`), so a
     * malformed body neither replaces the cached detail nor forms a base. */
    function isArgumentDetail(value, argumentId) {
        if (typeof root.prksIsArgumentShape === 'function') return !!root.prksIsArgumentShape(value, argumentId);
        return !!value && typeof value === 'object' && value.id === argumentId;
    }

    async function readRecord(argumentId, options) {
        try {
            const read = await root.prksOfflineReadEntity('argument', argumentId,
                '/api/arguments/' + encodeURIComponent(argumentId),
                Object.assign({}, options, { validate: value => isArgumentDetail(value, argumentId) }));
            return read && read.value && !isArgumentDetail(read.value, argumentId) ? null : read;
        } catch (_e) {
            return null;
        }
    }

    /* `shown` is what the record read shows, so a field with no known pair
     * still tells a draft that leaves it as shown from one that edits it. */
    function wholeBase(argument, state) {
        const shown = {};
        for (const name of FIELDS) shown[name] = argument[name] == null ? '' : String(argument[name]);
        return {
            fields: observedArgumentFields(argument, state),
            sources: observedArgumentSources(argument, state),
            targets: observedArgumentTargets(argument, state),
            shown: shown,
        };
    }

    /* The record and the revisions read from the server as one pair. A record
     * read joined to an older flight would predate the revisions while still
     * answering from the server, so neither read joins one. */
    async function serverPair(argumentId, state) {
        const fresh = readOptions({ requestPolicy: { dedupe: false } });
        const cached = await readRecord(argumentId, fresh);
        /* Values from the cache may be older than the revisions, so they form no base. */
        const argument = cached && cached.source === 'server' ? cached.value : null;
        if (!argument) return null;
        /* Revisions unchanged across the record read prove its values are at them. */
        const after = await readStateSafely(argumentId, fresh);
        if (after.source !== 'server' || !after.value || !after.value.fields) return null;
        const base = wholeBase(argument, state);
        /* A field whose revision moved during the record read has no known pair. */
        for (const name of FIELDS) {
            const a = state.fields[name];
            const b = after.value.fields[name];
            if (!a || !b || a.revision !== b.revision) base.fields[name] = null;
        }
        for (const unit of LIST_UNITS) {
            const a = state[unit.name];
            const b = after.value[unit.name];
            if (!a || !b || a.revision !== b.revision) base[unit.name] = null;
        }
        return base;
    }

    /* Offline, each field is the pair last read together, where the cached
     * detail shows it: the user saw the cached detail, so a pair it does not
     * show would decide the edit on a value nobody here saw. A field with no
     * such pair is null. */
    async function offlineBase(argumentId, state) {
        if (!state) return null;
        const cached = await readRecord(argumentId, readOptions());
        const argument = cached && cached.value;
        if (!argument) return null;
        const base = wholeBase(argument, state);
        const pairs = await cachedEditBase(argumentId);
        for (const name of FIELDS) {
            const pair = pairs && pairs.fields[name];
            base.fields[name] = pair && pair.value === base.shown[name] ? pair : null;
        }
        for (const unit of LIST_UNITS) {
            const pair = pairs && pairs.lists[unit.name];
            const shown = base[unit.name][unit.name];
            base[unit.name] = pair && unit.same(pair.rows, shown)
                ? { [unit.name]: shown, revision: pair.revision } : null;
        }
        return base;
    }

    /* The kind under which an edit base read as one pair is kept for offline Edit. */
    const ARGUMENT_EDIT_BASE = 'argument-edit-base';

    /* A list pair keeps its rows as their JSON text, so the shared edit-base
     * rules, which compare string values, apply to it unchanged. */
    function listEditValue(name, rows) {
        return JSON.stringify(name === 'sources' ? canonicalSourceRows(rows) : canonicalTargetRows(rows));
    }

    function heldPair(entry) {
        if (entry === null || entry === undefined) return null;
        return entry && typeof entry.value === 'string' && reconcileCore.isRevision(entry.revision)
            ? { value: entry.value, revision: entry.revision } : undefined;
    }

    async function cachedEditBase(argumentId) {
        let held = null;
        try {
            held = typeof root.prksOfflinePeekEntity === 'function'
                ? await root.prksOfflinePeekEntity(ARGUMENT_EDIT_BASE, argumentId) : null;
        } catch (_e) { held = null; }
        if (!held || held.argument_id !== argumentId || !held.fields || typeof held.fields !== 'object') return null;
        const base = { fields: {}, lists: {} };
        for (const name of FIELDS) {
            const pair = heldPair(held.fields[name]);
            if (pair === undefined) return null;
            base.fields[name] = pair;
        }
        const lists = held.lists && typeof held.lists === 'object' ? held.lists : {};
        for (const unit of LIST_UNITS) {
            const pair = heldPair(lists[unit.name]);
            if (pair === undefined) return null;
            let rows = null;
            try { rows = pair && JSON.parse(pair.value); } catch (_e) { return null; }
            if (pair && !Array.isArray(rows)) return null;
            base.lists[unit.name] = pair && { rows: rows, revision: pair.revision };
        }
        return base;
    }

    async function cacheEditBase(argumentId, base) {
        if (typeof root.prksOfflineCacheEditBase !== 'function') return;
        const fields = {};
        for (const name of FIELDS) fields[name] = base.fields[name] || null;
        const lists = {};
        for (const unit of LIST_UNITS) {
            const read = base[unit.name];
            lists[unit.name] = read ? { value: listEditValue(unit.name, read[unit.name]), revision: read.revision } : null;
        }
        try {
            await root.prksOfflineCacheEditBase(ARGUMENT_EDIT_BASE, argumentId, { fields: fields, lists: lists });
        } catch (_e) { /* the next online Save writes it again */ }
    }

    /**
     * The fields a draft changes whose acknowledged pair is unknown. They
     * cannot be measured, so the Save refuses them as changed elsewhere.
     */
    function unknownArgumentFields(argumentId, draft, base, operations) {
        if (!draft || !base || !base.fields) return [];
        const pending = pendingFieldValues(operations, argumentId);
        const shown = base.shown || {};
        return FIELDS.filter(function (field) {
            if (!Object.prototype.hasOwnProperty.call(draft, field) || base.fields[field]) return false;
            const showing = pending.has(field) ? pending.get(field) : shown[field];
            return String(draft[field] == null ? '' : draft[field]) !== showing;
        });
    }

    function changedElsewhere() {
        const error = new Error('This Argument changed elsewhere. Open it while connected to PRKS ' +
            'to see the current version, then edit it again.');
        error.prksArgumentUnavailable = true;
        return error;
    }

    /** What this editing session changed, measured against what it was showing. */
    function dirtyArgumentFields(argumentId, draft, base, operations) {
        const changes = {};
        if (!draft || !base) return changes;
        const pending = pendingFieldValues(operations, argumentId);
        FIELDS.forEach(function (field) {
            if (!Object.prototype.hasOwnProperty.call(draft, field)) return;
            const observed = base[field];
            if (!observed || typeof observed.value !== 'string') return;
            const shown = pending.has(field) ? pending.get(field) : observed.value;
            const desired = String(draft[field] == null ? '' : draft[field]);
            if (desired !== shown) changes[field] = desired;
        });
        return changes;
    }

    /* ---- durable writers ---- */

    function sync() {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Argument editing is not available.');
        return runtime;
    }

    /* The write has committed: what follows only refreshes what the page
     * shows, and its failure MUST NOT report the committed write as failed. */
    async function after(op, graphStructureChanged) {
        try {
            await refreshPendingArgumentNames();
            if (graphStructureChanged &&
                typeof root.prksOfflineMarkResearchGraphCoreChanged === 'function') {
                root.prksOfflineMarkResearchGraphCoreChanged();
                if (typeof root.prksOfflineMarkResearchGraphPeopleChanged === 'function') {
                    root.prksOfflineMarkResearchGraphPeopleChanged();
                }
            }
            const runtime = root.prksSync;
            if (runtime && typeof runtime.changed === 'function') runtime.changed();
        } catch (_e) { /* the next change or reload refreshes it */ }
        return op;
    }

    async function createArgumentDurably(fields) {
        return after(await sync().store.createArgument(fields), true);
    }

    async function saveArgumentFieldsDurably(argumentId, changes, base, expected) {
        return after(await sync().store.saveArgumentFields(argumentId, changes, base, expected));
    }

    async function setArgumentSourcesDurably(argumentId, sources, observed, expected) {
        return after(await sync().store.setArgumentSources(argumentId, sources, observed, expected), true);
    }

    async function setArgumentTargetsDurably(argumentId, targets, observed, expected) {
        return after(await sync().store.setArgumentTargets(argumentId, targets, observed, expected), true);
    }

    async function deleteArgumentDurably(argumentId, label) {
        return after(await sync().store.deleteArgument(argumentId, label), true);
    }

    /** A draft as the commit compares it: every scalar field, and the rows that name something. */
    function editorForm(draft) {
        const src = draft && typeof draft === 'object' ? draft : {};
        return {
            fields: {
                name: src.name == null ? '' : String(src.name),
                kind: src.kind === 'stance' ? 'stance' : 'argument',
                main_text: src.main_text == null ? '' : String(src.main_text),
            },
            targets: canonicalTargetRows(src.targets).filter(row => row.id),
            sources: canonicalSourceRows(src.sources).filter(row => row.work_id),
        };
    }

    /**
     * An editor session: the form the editor opened on, and the base read
     * when it opened.
     *
     * The form is what the editor shows, not what a read made now holds: a
     * read during Edit can bring a newer server record than the projection
     * the form was built from, and a field the user left as shown would then
     * be saved as a change over it. `base` is null when it is not knowable;
     * the Save then measures each changed unit from a pair read at Save, and
     * refuses a unit no pair proves. A locally created Argument has its
     * revision-0 base and asks the server for nothing.
     */
    async function prepareArgumentEdit(argumentId, shown) {
        let operations = [];
        try {
            if (root.prksSync && root.prksSync.store) {
                operations = await root.prksSync.store.listOperations();
            }
        } catch (_e) { operations = []; }
        let base = null;
        try { base = await acknowledgedArgumentBase(argumentId, operations); }
        catch (_e) { base = null; }
        return { argument_id: argumentId, shown: editorForm(shown), base: base,
            rows: shownRows(argumentId, operations) };
    }

    /* The unsent row of each unit the form opened on, by op_id, or null.
     * Only that row, or one this session wrote, produced what the form
     * shows: another row holding the same value is a coincidence. */
    function shownRows(argumentId, operations) {
        const rows = {};
        for (const field of FIELDS) {
            const row = newestUnsettled(operations, 'SET_ARGUMENT_FIELD', argumentId,
                op => op.payload && op.payload.field === field);
            rows[field] = row ? row.op_id : null;
        }
        for (const unit of LIST_UNITS) {
            const row = newestUnsettled(operations, unit.operation, argumentId, () => true);
            rows[unit.name] = row ? row.op_id : null;
        }
        return rows;
    }

    /* The units an editor saves: each field, and each list with the store
     * writer and the unsent operation that hold it. */
    const LIST_UNITS = Object.freeze([
        { name: 'targets', operation: 'SET_ARGUMENT_TARGETS', same: (a, b) => sameTargetRows(a, b),
            write: (id, rows, base, expected) => setArgumentTargetsDurably(id, rows, base, expected) },
        { name: 'sources', operation: 'SET_ARGUMENT_SOURCES', same: (a, b) => sameSourceRows(a, b),
            write: (id, rows, base, expected) => setArgumentSourcesDurably(id, rows, base, expected) },
    ]);

    /* The unsent row a unit was measured from, as the store writer checks it
     * in its own transaction: an in-place coalesce keeps the op_id. */
    function rowStamp(row) {
        return row ? { op_id: row.op_id, base_revision: row.base_revision,
            payload: JSON.stringify(row.payload) } : null;
    }

    function newestUnsettled(operations, operation, argumentId, matches) {
        const rows = ordered(unsettled(operations, operation, argumentId)).filter(matches);
        return rows.length ? rows[rows.length - 1] : null;
    }

    /*
     * The base a changed unit is measured from, or null when nothing proves
     * what the editor showed.
     *
     * With an unsent edit of the unit queued now, the editor MUST have shown
     * that edit's value, and the Save is measured from the acknowledged pair
     * at the revision that edit was typed on: a newer acknowledged value under
     * it is one the editor never showed. With none queued, the edit the editor
     * showed has been acknowledged, refused or replaced since it opened, or
     * there was none: the pinned pair or the pair read now MUST hold what the
     * editor showed. A row the form did not open on (`rowShown` false) holds
     * the shown value by coincidence: it proves nothing, and the pair at its
     * base revision MUST itself hold the shown value.
     */
    function provenBase(shown, row, rowValue, candidates, valueOf, same, rowShown) {
        if (row) {
            if (!same(rowValue, shown)) return null;
            return candidates.find(pair => pair && pair.revision === row.base_revision &&
                (rowShown || same(valueOf(pair), shown))) || null;
        }
        return candidates.find(pair => pair && same(valueOf(pair), shown)) || null;
    }

    function rowOpened(session, key, row) {
        return !!session.rows && session.rows[key] === row.op_id;
    }

    /* No base at Edit: every changed unit is measured from a pair read at Save. */
    const NO_BASE = Object.freeze({ fields: Object.freeze({}), sources: null, targets: null });

    async function measuredUnits(argumentId, form, session, operations) {
        const shown = session.shown;
        const base = session.base || NO_BASE;
        let current;
        const now = async function () {
            if (current === undefined) {
                try { current = await acknowledgedArgumentBase(argumentId, operations); }
                catch (_e) { current = null; }
            }
            return current;
        };
        const units = [];
        for (const field of FIELDS) {
            if (form.fields[field] === shown.fields[field]) continue;
            const row = newestUnsettled(operations, 'SET_ARGUMENT_FIELD', argumentId,
                op => op.payload && op.payload.field === field);
            const same = (a, b) => canonicalFieldValue(field, a) === canonicalFieldValue(field, b);
            const pick = candidates => provenBase(shown.fields[field], row, row && row.payload.value,
                candidates, pair => pair.value, same, !!row && rowOpened(session, field, row));
            let measured = pick([base.fields[field]]);
            if (!measured) {
                const read = await now();
                measured = pick([base.fields[field], read && read.fields[field]]);
            }
            units.push({ field, measured, expected: rowStamp(row) });
        }
        for (const unit of LIST_UNITS) {
            // A Passage that this device deletes no longer shows, and proves nothing against a list without it.
            const same = unit.name !== 'sources' ? unit.same : (a, b) => unit.same(
                withoutDeletedPassages(a, operations), withoutDeletedPassages(b, operations));
            if (same(form[unit.name], shown[unit.name])) continue;
            const row = newestUnsettled(operations, unit.operation, argumentId, () => true);
            const pick = candidates => provenBase(shown[unit.name], row, row && row.payload[unit.name],
                candidates, pair => pair[unit.name], same, !!row && rowOpened(session, unit.name, row));
            let measured = pick([base[unit.name]]);
            if (!measured) {
                const read = await now();
                measured = pick([base[unit.name], read && read[unit.name]]);
            }
            units.push({ list: unit, measured, expected: rowStamp(row) });
        }
        return units;
    }

    /**
     * Persist one editor draft through the existing durable writers.
     *
     * `session` is what prksPrepareArgumentEdit returned when the editor
     * opened. Only the units the draft changes from the form it opened on
     * are written, each from a base that proves what the editor showed (see
     * provenBase). A partial failure still attempts every changed unit, then
     * throws the first error. The session records each unit it wrote as
     * shown, so a retry from the same editor sends only the units that failed.
     */
    /* What this session wrote is what the form now shows. */
    function pinRow(session, key, row) {
        if (!session.rows) session.rows = {};
        session.rows[key] = row && row.op_id ? row.op_id : null;
    }

    /** Adds a source after the ones that show now. False when the list already quotes that Passage. */
    async function addArgumentSource(argumentId, source) {
        const operations = await sync().store.listOperations();
        /* Read first: the read of the current base replaces the pair that an unsent list may rest on. */
        const held = await heldSources(argumentId);
        const base = await acknowledgedArgumentBase(argumentId, operations) || held;
        if (!base || !base.sources) {
            throw Object.assign(new Error('The sources of this Argument are not known here.'), { code: 'sources_unknown' });
        }
        const row = newestUnsettled(operations, 'SET_ARGUMENT_SOURCES', argumentId, () => true);
        /* An unsent list stays on the revision it was made from: on a newer one
         * it would replace, without a conflict, sources that nobody saw here. */
        const from = row ? [base.sources, held && held.sources]
            .find(pair => pair && pair.revision === row.base_revision) : base.sources;
        if (!from) throw changedElsewhere();
        const shown = withoutDeletedPassages(row ? row.payload.sources : from.sources, operations);
        if (source.passage_id && shown.some(held => held.passage_id === source.passage_id)) return false;
        await setArgumentSourcesDurably(argumentId, canonicalSourceRows(shown.concat(source)), from, rowStamp(row));
        return true;
    }

    /* The page of an Argument leaves this device when any Argument changes.
     * The list last read with its revision still proves an addition. */
    async function heldSources(argumentId) {
        const pairs = await cachedEditBase(argumentId);
        const pair = pairs && pairs.lists.sources;
        return pair ? { sources: { sources: pair.rows, revision: pair.revision } } : null;
    }

    async function commitArgumentEditorDraft(argumentId, draft, session) {
        const unavailable = function () {
            const error = new Error(
                'This Argument cannot be safely saved because this device does not know its revision. Open it once while connected to PRKS and try again.');
            error.prksArgumentUnavailable = true;
            return error;
        };
        if (!session || session.argument_id !== argumentId || !session.shown) throw unavailable();
        const form = editorForm(draft);
        const operations = root.prksSync && root.prksSync.store
            ? await root.prksSync.store.listOperations() : [];
        form.sources = withoutDeletedPassages(form.sources, operations);
        const units = await measuredUnits(argumentId, form, session, operations);
        /* With no base at Edit, an unproved unit is one this device cannot
         * place, not one known to have changed elsewhere. */
        if (units.some(unit => !unit.measured)) throw session.base ? changedElsewhere() : unavailable();
        const { shown } = session;
        const failures = [];
        for (const unit of units) {
            try {
                if (unit.field) {
                    const written = await saveArgumentFieldsDurably(argumentId,
                        { [unit.field]: form.fields[unit.field] }, { [unit.field]: unit.measured },
                        { [unit.field]: unit.expected });
                    shown.fields[unit.field] = form.fields[unit.field];
                    const row = (written || []).find(op => op && op.payload && op.payload.field === unit.field);
                    pinRow(session, unit.field, row);
                } else {
                    const row = await unit.list.write(argumentId, form[unit.list.name], unit.measured, unit.expected);
                    shown[unit.list.name] = form[unit.list.name];
                    pinRow(session, unit.list.name, row);
                }
            } catch (error) {
                /* The queue moved between the read the unit was measured on
                 * and the write: what the editor showed is not proven. */
                failures.push(error && error.prksBusyForeign ? changedElsewhere() : error);
            }
        }
        if (failures.length) throw failures[0];
        return { id: argumentId };
    }

    /* ---- sync handlers ---- */

    /* Named refusals only. Anything outside this vocabulary is not an answer
     * this family understands, and is treated as a transport failure so the
     * operation stays retryable rather than being silently consumed. */
    const CITATION_REFUSALS = ['WORK_NOT_FOUND', 'ARGUMENT_SOURCE_VERSION_REQUIRED',
                               'ARGUMENT_SOURCE_VERSION_NOT_FOUND', 'ARGUMENT_SOURCE_VERSION_MISMATCH',
                               'ARGUMENT_SOURCE_PASSAGE_NOT_FOUND'];
    const CREATE_REFUSALS = CITATION_REFUSALS.concat(['POSITION_NOT_FOUND', 'TARGET_NOT_FOUND',
                                                      'INVALID_VERDICT', 'ARGUMENT_CYCLE']);
    const SOURCES_REFUSALS = CITATION_REFUSALS.concat(['ENTITY_NOT_FOUND']);
    const TARGETS_REFUSALS = ['POSITION_NOT_FOUND', 'TARGET_NOT_FOUND', 'INVALID_VERDICT',
                              'ARGUMENT_CYCLE', 'ENTITY_NOT_FOUND'];
    const DELETE_REFUSALS = ['ARGUMENT_IN_USE', 'ARGUMENT_TARGETED'];

    const createHandler = {
        isResult: function (data, op) {
            if (!data || data.argument_id !== op.entity_id) return false;
            if (data.code === 'ACKNOWLEDGED') return typeof data.changed === 'boolean';
            return CREATE_REFUSALS.indexOf(data.code) !== -1;
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileCreatedArgument(data, op),
        /* Refused construction cannot satisfy its field/source/target edits.
         * Mark those dependents terminally failed so unrelated Work deletion
         * cannot remain blocked behind an impossible pending source. */
        failDependentsOnConflict: true,
    };

    const fieldHandler = {
        isResult: function (data, op) {
            if (!data || data.argument_id !== op.entity_id) return false;
            if (data.field !== (op.payload && op.payload.field)) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' &&
                        Number.isSafeInteger(data.server_revision) &&
                        data.server_revision >= 0 && data.value_omitted === true;
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision) &&
                        (typeof data.current_value === 'string' ||
                            typeof data.current_preview === 'string');
                case 'ENTITY_NOT_FOUND':
                    return true;
                default: return false;
            }
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (Number.isSafeInteger(data.current_revision)) {
                out.current_revision = data.current_revision;
            }
            if (typeof data.current_value === 'string') out.current_value = data.current_value;
            if (typeof data.current_preview === 'string') {
                out.current_preview = data.current_preview;
                if (Number.isSafeInteger(data.current_bytes)) out.current_bytes = data.current_bytes;
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileArgumentField(data, op),
    };

    function aggregateHandler(refusals, reconcile) {
        return {
            isResult: function (data, op) {
                if (!data || data.argument_id !== op.entity_id) return false;
                switch (data.code) {
                    case 'ACKNOWLEDGED':
                        return typeof data.changed === 'boolean' &&
                            Number.isSafeInteger(data.server_revision) &&
                            data.server_revision >= 0;
                    case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                        return Number.isSafeInteger(data.current_revision);
                    default:
                        return refusals.indexOf(data.code) !== -1;
                }
            },
            /* Counts, never the two lists: a long citation list would not fit
             * the durable result bound, and the resolution UI re-reads the
             * Argument to show what the server has. */
            terminal: function (data) {
                const out = { code: data.code };
                if (Number.isSafeInteger(data.current_revision)) {
                    out.current_revision = data.current_revision;
                }
                return { conflict: out };
            },
            reconcile: reconcile,
        };
    }

    const sourcesHandler = aggregateHandler(SOURCES_REFUSALS,
        (data, op) => root.prksOfflineReconcileArgumentSources(data, op));
    const targetsHandler = aggregateHandler(TARGETS_REFUSALS,
        (data, op) => root.prksOfflineReconcileArgumentTargets(data, op));

    /* Potentially sent edits must settle before deleting their Argument.
     * Their success is not a prerequisite for deletion: a field, source, or
     * target revision conflict must not strand an independent delete. The
     * queue read is a family-owned ordering barrier, never a mutation. */
    function argumentDeleteReadyToSend(deletion, byId) {
        for (const other of byId.values()) {
            if (other.entity_type !== 'argument' ||
                other.entity_id !== deletion.entity_id) continue;
            if (other.operation !== 'SET_ARGUMENT_FIELD' &&
                other.operation !== 'SET_ARGUMENT_SOURCES' &&
                other.operation !== 'SET_ARGUMENT_TARGETS') continue;
            if (other.status === 'pending' || other.status === 'syncing') return false;
        }
        return true;
    }

    const deleteHandler = {
        readyToSend: argumentDeleteReadyToSend,
        isResult: function (data, op) {
            if (!data || data.argument_id !== op.entity_id) return false;
            if (DELETE_REFUSALS.indexOf(data.code) !== -1) return true;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean';
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileDeletedArgument(data, op),
    };

    Object.assign(root, {
        PRKS_ARGUMENT_FIELDS: FIELDS,
        PRKS_ARGUMENT_FIELD_LABELS: LABEL_TEXT,
        prksIsSupportedArgumentField: isSupportedField,
        prksArgumentRowFromOp: catalogRowFromOp,
        prksArgumentDetailFromOp: detailFromOp,
        prksPendingArgumentCreates: pendingCreates,
        prksPendingArgumentDeletions: pendingDeletions,
        prksPendingArgumentSources: pendingSources,
        prksPendingArgumentTargets: pendingTargets,
        prksEffectiveArguments: effectiveArguments,
        prksEffectiveArgumentDetail: effectiveArgumentDetail,
        prksEffectiveTargetingRows: effectiveTargetingRows,
        prksSetPendingArgumentNames: setPendingArgumentNames,
        prksQueuedArgumentChanges: queuedArgumentChanges,
        prksRefreshPendingArgumentNames: refreshPendingArgumentNames,
        prksApplyPendingArgumentNames: applyPendingArgumentNames,
        prksApplyPendingArgumentNamesToTargets: applyPendingArgumentNamesToTargets,
        prksIsArgumentStateShape: isArgumentStateShape,
        prksReadArgumentState: readArgumentState,
        prksNewArgumentState: newArgumentState,
        prksObservedArgumentFields: observedArgumentFields,
        prksObservedArgumentSources: observedArgumentSources,
        prksObservedArgumentTargets: observedArgumentTargets,
        prksAcknowledgedArgumentBase: acknowledgedArgumentBase,
        prksUnknownArgumentFields: unknownArgumentFields,
        prksArgumentChangedElsewhere: changedElsewhere,
        prksCanonicalArgumentFieldValue: canonicalFieldValue,
        prksArgumentListEditValue: listEditValue,
        prksDirtyArgumentFields: dirtyArgumentFields,
        prksSameArgumentSources: sameSourceRows,
        prksSameArgumentTargets: sameTargetRows,
        prksDirtyArgumentSources: dirtyArgumentSources,
        prksDirtyArgumentTargets: dirtyArgumentTargets,
        prksCreateArgumentDurably: createArgumentDurably,
        prksSaveArgumentFieldsDurably: saveArgumentFieldsDurably,
        prksSetArgumentSourcesDurably: setArgumentSourcesDurably,
        prksSetArgumentTargetsDurably: setArgumentTargetsDurably,
        prksDeleteArgumentDurably: deleteArgumentDurably,
        prksPrepareArgumentEdit: prepareArgumentEdit,
        prksCommitArgumentEditorDraft: commitArgumentEditorDraft,
        prksAddArgumentSource: addArgumentSource,
        prksArgumentCreateSyncHandler: createHandler,
        prksArgumentFieldSyncHandler: fieldHandler,
        prksArgumentSourcesSyncHandler: sourcesHandler,
        prksArgumentTargetsSyncHandler: targetsHandler,
        prksArgumentDeleteSyncHandler: deleteHandler,
    });
})(typeof window === 'undefined' ? globalThis : window);
