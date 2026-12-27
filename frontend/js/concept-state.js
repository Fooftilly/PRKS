/**
 * Concepts: pending overlays, bases, and the five operation shapes.
 *
 * `description` is the only column a Concept has that is not part of its
 * identity, so it is the only FIELD. The NAME and the ALIAS SET are one
 * aggregate, because renaming keeps the old name reachable as an alias --
 * every note that already says `[[concept:Old Name]]` must go on resolving --
 * so a rename writes into the set an alias edit changes. The parent set is the
 * other aggregate: one structural judgement, whose acyclicity only the server
 * can see.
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

    const FIELDS = root.PRKS_LOCAL_CONCEPT_FIELDS || Object.freeze(['description']);

    const LABELS = Object.freeze({
        description: 'fieldLabel.concept.description',
    });
    /* Field names in the reader's language, read when shown. */
    const LABEL_TEXT = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(LABELS).map(
        field => [field, { enumerable: true, get: () => root.prksI18n.t(LABELS[field]) }]))));

    function isSupportedField(field) {
        return typeof field === 'string' && FIELDS.indexOf(field) !== -1;
    }

    function refusedEdit(op) {
        const rule = root.prksRefusedEdit ||
            (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./local-store.js').prksRefusedEdit : null);
        return !!rule && rule(op);
    }

    function unsettled(operations, operation, conceptId) {
        return (operations || []).filter(op => op &&
            op.entity_type === 'concept' && op.operation === operation &&
            (conceptId == null || op.entity_id === conceptId) &&
            op.status !== 'acknowledged' && !refusedEdit(op));
    }

    /* ---- construction ---- */

    function catalogRowFromOp(op) {
        if (!op || op.entity_type !== 'concept' || typeof op.entity_id !== 'string') return null;
        const payload = op.payload && typeof op.payload === 'object' ? op.payload : {};
        return {
            id: op.entity_id,
            name: String(payload.name == null ? '' : payload.name),
            description: String(payload.description == null ? '' : payload.description),
            aliases: [],
            parents: [],
            children: [],
        };
    }

    function pendingCreates(operations) {
        return unsettled(operations, 'CREATE_CONCEPT', null);
    }

    /* A refused deletion stops hiding its entity: see
     * `prksDurableDeletionAwaitsServer` in local-store.js for why. */
    const deletionAwaitsServer = root.prksDurableDeletionAwaitsServer ||
        function (op) {
            return !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
        };
    const creationAwaitsServer = root.prksDurableCreationAwaitsServer || deletionAwaitsServer;

    function pendingDeletions(operations) {
        return new Set(unsettled(operations, 'DELETE_CONCEPT', null)
            .filter(deletionAwaitsServer).map(op => op.entity_id));
    }

    /* ---- the definition ---- */

    function pendingFieldValues(operations, conceptId) {
        const values = new Map();
        unsettled(operations, 'SET_CONCEPT_FIELD', conceptId)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const field = op.payload && op.payload.field;
                if (!isSupportedField(field)) return;
                values.set(field, String((op.payload && op.payload.value) || ''));
            });
        return values;
    }

    /* ---- identity ---- */

    /** `concept id -> {name, aliases}` for every unsynchronized identity edit. */
    function pendingIdentities(operations) {
        const values = new Map();
        unsettled(operations, 'SET_CONCEPT_IDENTITY', null)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const payload = op.payload || {};
                values.set(op.entity_id, {
                    name: String(payload.name == null ? '' : payload.name),
                    aliases: Array.isArray(payload.aliases) ? payload.aliases.slice() : [],
                });
            });
        return values;
    }

    /* ---- hierarchy ---- */

    /** `concept id -> [parent ids]` for every unsynchronized hierarchy edit. */
    function pendingParents(operations) {
        const values = new Map();
        unsettled(operations, 'SET_CONCEPT_PARENTS', null)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const ids = op.payload && op.payload.parent_ids;
                values.set(op.entity_id, Array.isArray(ids) ? ids.slice() : []);
            });
        return values;
    }

    /**
     * The Concepts one can still go under: not itself, not a Concept already
     * chosen, and none below it, because the server refuses a cycle. `rows` is
     * the effective catalogue; unsent parent edits count.
     */
    function conceptParentChoices(rows, operations, conceptId, chosenIds) {
        const pending = pendingParents(operations);
        const parentsOf = row => pending.get(row.id) || (row.parents || []).map(p => p && p.id);
        const below = new Set([conceptId]);
        let size;
        do {
            size = below.size;
            rows.forEach(function (row) {
                if (parentsOf(row).some(id => below.has(id))) below.add(row.id);
            });
        } while (below.size > size);
        const chosen = new Set(chosenIds);
        return rows.filter(row => !below.has(row.id) && !chosen.has(row.id));
    }

    /* ---- effective projections ---- */

    /** One Concept row with every pending intent that names it applied. */
    function applyToRow(row, operations) {
        if (!row || typeof row !== 'object') return row;
        let out = row;
        const identity = pendingIdentities(operations).get(row.id);
        if (identity) {
            out = Object.assign({}, out, {
                name: identity.name || out.name,
                aliases: identity.aliases.slice(),
            });
        }
        const values = pendingFieldValues(operations, row.id);
        if (values.size) {
            out = Object.assign({}, out);
            values.forEach(function (value, field) { out[field] = value; });
        }
        return out;
    }

    /**
     * The Concept catalogue a user should see.
     *
     * A deletion is a TOMBSTONE: the Concept is hidden and nothing
     * acknowledged is destroyed, so a server that refuses restores it by doing
     * nothing.
     */
    function effectiveConcepts(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const byId = new Map(rows.map(row => [row && row.id, row]));
        pendingCreates(operations).filter(creationAwaitsServer).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (row) byId.set(row.id, row);
        });
        const out = [];
        byId.forEach(function (row, id) {
            if (!row) return;
            out.push(applyToRow(row, operations));
        });
        pendingDeletions(operations).forEach(function (conceptId) {
            for (let i = out.length - 1; i >= 0; i -= 1) {
                if (out[i] && out[i].id === conceptId) out.splice(i, 1);
            }
        });
        /* `ORDER BY LOWER(name)` is what the endpoint does, and a pending
         * rename moves a row within it -- so the sort is recomputed here
         * rather than leaving a renamed Concept where its old name put it. */
        return out.sort(function (a, b) {
            const name = compareNames(a.name, b.name);
            return name || String(a.id).localeCompare(String(b.id));
        });
    }

    /**
     * One Concept's detail, with its pending definition, identity AND
     * hierarchy.
     *
     * `catalogue` supplies the NAME of a parent or child, including one created
     * on this device that exists in no cache at all. A parent whose name this
     * device cannot know is not invented -- it is left out, exactly as a folder
     * page leaves out a file it holds no row for.
     */
    function effectiveConceptDetail(concept, operations, catalogue) {
        if (!concept || typeof concept !== 'object') return concept;
        let out = applyToRow(concept, operations);
        const rows = Array.isArray(catalogue) ? catalogue : [];
        const nameOf = function (conceptId) {
            const row = rows.find(entry => entry && entry.id === conceptId);
            return row ? String(row.name || '') : null;
        };
        const parents = pendingParents(operations);
        const deleted = pendingDeletions(operations);

        if (parents.has(concept.id)) {
            const desired = parents.get(concept.id);
            const named = [];
            desired.forEach(function (parentId) {
                if (deleted.has(parentId)) return;
                const existing = (Array.isArray(out.parents) ? out.parents : [])
                    .find(p => p && p.id === parentId);
                const name = existing ? existing.name : nameOf(parentId);
                if (name == null) return;
                named.push({ id: parentId, name: name });
            });
            out = Object.assign({}, out, { parents: named });
        } else if (Array.isArray(out.parents) && deleted.size) {
            const kept = out.parents.filter(p => p && !deleted.has(p.id));
            if (kept.length !== out.parents.length) {
                out = Object.assign({}, out, { parents: kept });
            }
        }

        /* The OTHER end of every edge. A Concept given this one as a parent
         * elsewhere becomes its child here, and one that dropped it stops
         * being one -- the hierarchy is a single table seen from two sides. */
        if (Array.isArray(out.children)) {
            const byId = new Map(out.children.map(c => [String(c && c.id), c]));
            let changed = false;
            parents.forEach(function (parentIds, childId) {
                const wants = parentIds.indexOf(concept.id) !== -1;
                if (wants && !byId.has(childId)) {
                    const name = nameOf(childId);
                    if (name == null) return;
                    byId.set(childId, { id: childId, name: name });
                    changed = true;
                } else if (!wants && byId.has(childId)) {
                    byId.delete(childId);
                    changed = true;
                }
            });
            deleted.forEach(function (conceptId) {
                if (byId.delete(conceptId)) changed = true;
            });
            if (changed) {
                out = Object.assign({}, out, {
                    children: Array.from(byId.values()).sort(function (a, b) {
                        return compareNames(a.name, b.name);
                    }),
                });
            }
        }
        return out;
    }

    /* ---- the pending-name map ---- */

    /* Hydrated from the durable queue and then read SYNCHRONOUSLY. A Concept
     * chip on another page renders from synchronous code, so an overlay that
     * had to await the store could only correct itself after the first paint. */
    let pendingNames = new Map();

    function setPendingConceptNames(operations) {
        const next = new Map();
        pendingCreates(operations).forEach(function (op) {
            const row = catalogRowFromOp(op);
            if (row) next.set(row.id, row.name);
        });
        pendingIdentities(operations).forEach(function (identity, conceptId) {
            if (identity.name) next.set(conceptId, identity.name);
        });
        pendingNames = next;
        return pendingNames.size;
    }

    async function refreshPendingConceptNames() {
        if (!root.prksSync || !root.prksSync.store) return [];
        let operations;
        try {
            operations = await root.prksSync.store.listOperations();
        } catch (_e) {
            return [];
        }
        setPendingConceptNames(operations);
        return operations;
    }

    /** A pending rename applied to any `{id, name}`-shaped rows. */
    function applyPendingConceptNames(rows) {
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

    /* ---- bases ---- */

    function isConceptStateShape(value, conceptId) {
        if (!value || typeof value !== 'object') return false;
        if (conceptId != null && value.concept_id !== conceptId) return false;
        if (!Number.isSafeInteger(value.identity_revision) || value.identity_revision < 0) {
            return false;
        }
        if (!Number.isSafeInteger(value.parents_revision) || value.parents_revision < 0) {
            return false;
        }
        const identity = value.identity;
        if (!identity || typeof identity !== 'object') return false;
        if (typeof identity.name !== 'string' || !Array.isArray(identity.aliases)) return false;
        if (identity.aliases.some(a => typeof a !== 'string')) return false;
        if (!Array.isArray(value.parent_ids) ||
            value.parent_ids.some(p => typeof p !== 'string')) return false;
        const fields = value.fields;
        if (!fields || typeof fields !== 'object') return false;
        for (let i = 0; i < FIELDS.length; i += 1) {
            const entry = fields[FIELDS[i]];
            if (!entry || typeof entry !== 'object') return false;
            if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) return false;
            if (entry.value !== undefined && typeof entry.value !== 'string') return false;
        }
        return true;
    }

    async function readConceptState(conceptId, options) {
        return root.prksOfflineReadEntity('concept-state', conceptId,
            '/api/concepts/' + encodeURIComponent(conceptId) + '/sync-state',
            Object.assign({}, options || {},
                { validate: v => isConceptStateShape(v, conceptId) }));
    }

    /** The state a Concept created here has, before any server has seen it. */
    function newConceptState(conceptId, row) {
        const fields = {};
        FIELDS.forEach(function (name) {
            const raw = row && row[name];
            fields[name] = { value: raw == null ? '' : String(raw), revision: 0 };
        });
        return {
            concept_id: conceptId,
            fields: fields,
            identity: { name: String((row && row.name) || ''), aliases: [] },
            identity_revision: 0,
            parent_ids: [],
            parents_revision: 0,
        };
    }

    /**
     * The ACKNOWLEDGED base a Concept edit is measured against.
     *
     * Returns null when the base is not knowable: guessing revision 0 for a
     * Concept whose revisions this device has never read would silently
     * overwrite whatever another device wrote. A Concept created here and never
     * sent is the exception -- its construction payload IS the base, at
     * revision 0, which is known rather than assumed, because nothing else can
     * have written to an id no other device has seen.
     */
    async function acknowledgedConceptBase(conceptId, operations) {
        if (typeof conceptId !== 'string' || !conceptId) return null;
        const creating = pendingCreates(operations).find(op => op.entity_id === conceptId);
        if (creating) return newConceptState(conceptId, catalogRowFromOp(creating));
        try {
            const result = await readConceptState(conceptId);
            return (result && result.value) || null;
        } catch (_e) { return null; }
    }

    /** `{value, revision}` for a field, or null when unknowable. */
    function observedConceptField(state, field) {
        if (!state || !state.fields) return null;
        const entry = state.fields[field];
        if (!entry || typeof entry.value !== 'string') return null;
        return { value: entry.value, revision: entry.revision };
    }

    /**
     * The field base: each value with the revision it was read with.
     *
     * Both come from the one sync-state entry, never the text from the
     * Concept detail and the revision from the state: those are two reads,
     * and either can be live while the other falls back to the cache. Older
     * text paired with a newer revision is a base that silently overwrites
     * the edit that revision stands for (#568). A state cached before it
     * carried the text has no knowable base.
     */
    async function acknowledgedConceptFields(conceptId, operations) {
        const state = await acknowledgedConceptBase(conceptId, operations);
        if (!state) return null;
        const base = {};
        FIELDS.forEach(function (field) {
            const observed = observedConceptField(state, field);
            if (observed) base[field] = observed;
        });
        return Object.keys(base).length ? base : null;
    }

    /** `{name, aliases, revision}` the identity edit is measured against. */
    async function acknowledgedConceptIdentity(conceptId, operations) {
        const state = await acknowledgedConceptBase(conceptId, operations);
        if (!state) return null;
        return {
            name: state.identity.name,
            aliases: state.identity.aliases.slice(),
            revision: state.identity_revision,
        };
    }

    /** `{parent_ids, revision}` the hierarchy edit is measured against. */
    async function acknowledgedConceptParents(conceptId, operations) {
        const state = await acknowledgedConceptBase(conceptId, operations);
        if (!state) return null;
        return { parent_ids: state.parent_ids.slice(), revision: state.parents_revision };
    }

    /** What this editing session changed, measured against what it was showing. */
    function dirtyConceptFields(conceptId, draft, base, operations) {
        const changes = {};
        if (!draft || !base) return changes;
        const pending = pendingFieldValues(operations, conceptId);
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

    /* ---- the definition editor's base (#568) ---- */

    /**
     * What a Definition editor opens on, and the base its text is typed on.
     *
     * Read when the editor OPENS, never when it saves: a base read at Save
     * time is whatever another tab or device stored meanwhile, and measuring
     * an older draft against it is exactly how that newer text gets silently
     * overwritten. `value` is the text the editor shows (the pending overlay
     * over the acknowledged value). `expected` names the unsettled row that
     * text came from, so a save replaces only that row and never a row another
     * tab queued meanwhile. A pending row keeps the revision it was queued on:
     * its text was typed on that revision, not on whatever has been
     * acknowledged since. Null when the base is not knowable.
     */
    async function beginConceptDefinitionEdit(conceptId, operations) {
        let ops = operations;
        if (!Array.isArray(ops)) {
            /* An unreadable queue is not an empty one: the editor would open
             * on the wrong text and claim no row as its own. */
            try {
                ops = await sync().store.listOperations();
            } catch (_e) { return null; }
        }
        const fields = await acknowledgedConceptFields(conceptId, ops);
        const observed = fields && fields.description;
        if (!observed) return null;
        const row = unsettled(ops, 'SET_CONCEPT_FIELD', conceptId)
            .filter(op => op.payload && op.payload.field === 'description')
            .sort((a, b) => (b.sequence || 0) - (a.sequence || 0))[0] || null;
        const revision = row && Number.isSafeInteger(row.base_revision) &&
            row.base_revision >= 0 ? row.base_revision : observed.revision;
        return {
            concept_id: conceptId,
            value: row ? String((row.payload && row.payload.value) || '') : observed.value,
            base: { description: { value: observed.value, revision: revision } },
            expected: { description: row ? row.op_id : null },
        };
    }

    /**
     * The base a Definition editor's Save is measured against, or a
     * `changed_elsewhere` error when what it opened on is no longer current.
     *
     * When the acknowledged revision has moved past the one the editor opened
     * on, the save keeps going only if PRKS now holds exactly the text the
     * editor showed: then nobody's change is hidden from this user, and the
     * edit is measured against the new revision. Anything else changed
     * elsewhere, and saving would replace text this user never saw, unless
     * the editor's text is its own unsettled row (see below). A base
     * that cannot be read now keeps the one the editor opened on, and the
     * server's revision check decides.
     */
    async function conceptDefinitionSaveBase(conceptId, session, operations) {
        const pinned = session && session.base && session.base.description;
        if (!pinned) return null;
        let current = null;
        try {
            const fields = await acknowledgedConceptFields(conceptId, operations);
            current = fields && fields.description;
        } catch (_e) { current = null; }
        /* One revision, two texts: the editor opened on a base that never
         * existed on the server, so it cannot say what this save replaces. */
        if (current && current.revision === pinned.revision &&
            current.value !== pinned.value) throw changedElsewhere();
        const own = session.expected && session.expected.description;
        /* The row the editor showed has settled: acknowledged, PRKS holds its
         * text; discarded after a refusal, it holds text this editor never
         * showed. With no readable base nothing proves which. */
        if ((!current || current.value !== session.value) &&
            ownRowSettled(operations, 'SET_CONCEPT_FIELD', conceptId, own)) throw changedElsewhere();
        if (!current || current.revision <= pinned.revision) return session.base;
        if (current.value === session.value) return { description: current };
        /* The editor's text is its own still-unsettled row: a newer
         * acknowledgement under it is that row's conflict, not a change made
         * elsewhere. The store refuses a row that needs a decision, and the
         * server's revision check catches one still pending. */
        if (own && unsettled(operations, 'SET_CONCEPT_FIELD', conceptId)
            .some(op => op.op_id === own)) return session.base;
        throw changedElsewhere();
    }

    /* The alias prompt owns a snapshot of the entire name/aliases aggregate,
     * including a possibly pending identity row and its original revision.
     * Rename adds the old name as an alias: a stale prompt must not drop it. */
    async function beginConceptAliasesEdit(conceptId, operations) {
        let ops = operations;
        if (!Array.isArray(ops)) {
            try { ops = await sync().store.listOperations(); }
            catch (_e) { return null; }
        }
        const observed = await acknowledgedConceptIdentity(conceptId, ops);
        if (!observed) return null;
        const row = unsettled(ops, 'SET_CONCEPT_IDENTITY', conceptId)
            .sort((a, b) => (b.sequence || 0) - (a.sequence || 0))[0] || null;
        const revision = row && Number.isSafeInteger(row.base_revision) &&
            row.base_revision >= 0 ? row.base_revision : observed.revision;
        const identity = row && row.payload ? row.payload : observed;
        return {
            concept_id: conceptId, name: identity.name,
            value: identity.aliases.slice(),
            base: { identity: { name: observed.name, aliases: observed.aliases.slice(),
                revision: revision } },
            expected: { identity: row ? row.op_id : null },
        };
    }

    /* The store writer's identity rule (local-store `prksConceptIdentityRow`):
     * an unsent row and its acknowledgement compare alike. */
    function identityRow(name, aliases) {
        const rule = root.prksConceptIdentityRow ||
            (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./local-store.js').prksConceptIdentityRow : null);
        return rule(name, aliases);
    }

    function sameIdentity(name, aliases, otherName, otherAliases) {
        const a = identityRow(name, aliases);
        const b = identityRow(otherName, otherAliases);
        return !!a && !!b && a.name === b.name && a.aliases.length === b.aliases.length &&
            a.aliases.every((value, i) => value === b.aliases[i]);
    }

    /* The unsent row an editor opened on, when it has left the queue since:
     * acknowledged, or discarded after a refusal. */
    function ownRowSettled(operations, operation, conceptId, ownId) {
        return !!ownId && !unsettled(operations, operation, conceptId).some(op => op.op_id === ownId);
    }

    /* The row a Save replaces, as the store checks it in its own
     * transaction: the session's row while it is still unsent in the queue
     * the Save was measured on, otherwise none. A row that appears or leaves
     * between that read and the write is refused, never replaced. */
    function conceptSaveExpected(conceptId, session, operations) {
        const expected = (session && session.expected) || {};
        const live = (operation, ownId) => (ownId &&
            unsettled(operations, operation, conceptId).some(op => op.op_id === ownId) ? ownId : null);
        const out = {};
        if (Object.prototype.hasOwnProperty.call(expected, 'description')) {
            out.description = live('SET_CONCEPT_FIELD', expected.description);
        }
        if (Object.prototype.hasOwnProperty.call(expected, 'identity')) {
            out.identity = live('SET_CONCEPT_IDENTITY', expected.identity);
        }
        return out;
    }

    /* A Rename keeps the name its prompt showed as an alias, as the server
     * does when it applies a rename. Queued with the row, so two unsent
     * renames (A to B, then B to C) keep what the first one kept. */
    function conceptRenameAliases(session, name) {
        const store = root.prksConceptNameKey ? root
            : (typeof module !== 'undefined' && module.exports && typeof require === 'function'
                ? require('./local-store.js') : null);
        const key = store.prksConceptNameKey;
        const aliases = session.value.slice();
        if (key(name) === key(session.name)) return aliases;
        /* The acknowledged name the server adds itself: at the envelope
         * limit it is left to the server rather than refused here. A name
         * the server never held has to travel. */
        const max = root.PRKS_LOCAL_CONCEPT_MAX_ALIASES || store.PRKS_LOCAL_CONCEPT_MAX_ALIASES;
        const acknowledged = session.base && session.base.identity &&
            key(session.base.identity.name) === key(session.name);
        if (acknowledged && store.prksConceptIdentityRow(name, aliases.concat([session.name])).aliases.length > max) {
            return aliases;
        }
        aliases.push(session.name);
        return aliases;
    }

    /** Fail closed when someone else changed the identity after this editor
     * opened, or queued a foreign edit that was not in the shown draft. */
    async function conceptAliasesSaveBase(conceptId, session, operations) {
        const pinned = session && session.base && session.base.identity;
        if (!pinned || session.concept_id !== conceptId) return null;
        const current = await acknowledgedConceptIdentity(conceptId, operations);
        const ownId = session.expected && session.expected.identity;
        const pending = unsettled(operations, 'SET_CONCEPT_IDENTITY', conceptId)
            .sort((a, b) => (b.sequence || 0) - (a.sequence || 0))[0] || null;
        if (pending && pending.op_id !== ownId) throw changedElsewhere();
        if (pending && (pending.status !== 'pending' || pending.attempt_count > 0)) {
            /* A failed or in-flight row is not committed just because the
             * user clicked Save without altering its displayed aliases. */
            throw new Error('This concept identity is syncing or needs a conflict decision. '
                + 'Resolve the existing identity change before saving aliases.');
        }
        if (current && current.revision === pinned.revision &&
            !sameIdentity(current.name, current.aliases, pinned.name, pinned.aliases)) {
            throw changedElsewhere();
        }
        const shown = current && sameIdentity(current.name, current.aliases, session.name, session.value);
        /* The row the prompt showed has settled: PRKS MUST now hold what it
         * showed. A refused row that was discarded, or an acknowledgement the
         * server extended (a rename keeps the old name as an alias), was not
         * what this prompt showed. */
        if (!shown && ownRowSettled(operations, 'SET_CONCEPT_IDENTITY', conceptId, ownId)) {
            throw changedElsewhere();
        }
        if (!current || current.revision <= pinned.revision) return pinned;
        if (shown) return current;
        if (ownId && pending && pending.op_id === ownId) return pinned;
        throw changedElsewhere();
    }

    /** Carries code: changed_elsewhere; the caller retains the user's draft. */
    function changedElsewhere() {
        const err = new Error('The definition changed in another tab or on another '
            + 'device after you started editing.');
        err.code = 'changed_elsewhere';
        return err;
    }

    /* ---- durable writers ---- */

    function sync() {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Concept editing is not available.');
        return runtime;
    }

    async function createConceptDurably(fields) {
        const runtime = sync();
        const op = await runtime.store.createConcept(fields);
        await refreshPendingConceptNames();
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    async function saveConceptFieldsDurably(conceptId, changes, base, expected) {
        const runtime = sync();
        const written = await runtime.store.saveConceptFields(conceptId, changes, base, expected);
        if (typeof runtime.changed === 'function') runtime.changed();
        return written;
    }

    async function setConceptIdentityDurably(conceptId, name, aliases, observed, expectedOpId) {
        const runtime = sync();
        const op = await runtime.store.setConceptIdentity(
            conceptId, name, aliases, observed, expectedOpId);
        /* Refresh the synchronous map HERE: a renamed Concept has to read
         * correctly on every surface that names one, the moment the user
         * reaches it. */
        await refreshPendingConceptNames();
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    async function setConceptParentsDurably(conceptId, parents, observed) {
        const runtime = sync();
        const op = await runtime.store.setConceptParents(conceptId, parents, observed);
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    async function deleteConceptDurably(conceptId, label) {
        const runtime = sync();
        const op = await runtime.store.deleteConcept(conceptId, label);
        await refreshPendingConceptNames();
        if (typeof runtime.changed === 'function') runtime.changed();
        return op;
    }

    /* ---- sync handlers ---- */

    const CREATE_REFUSALS = ['CONCEPT_EXISTS', 'AMBIGUOUS_CONCEPT'];

    const createHandler = {
        isResult: function (data, op) {
            if (!data || data.concept_id !== op.entity_id) return false;
            if (CREATE_REFUSALS.indexOf(data.code) !== -1) return true;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean' &&
                !!data.concept && data.concept.id === data.concept_id;
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileCreatedConcept(data, op),
    };

    const fieldHandler = {
        isResult: function (data, op) {
            if (!data || data.concept_id !== op.entity_id) return false;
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
        reconcile: (data, op) => root.prksOfflineReconcileConceptField(data, op),
    };

    const IDENTITY_REFUSALS = ['CONCEPT_EXISTS', 'AMBIGUOUS_CONCEPT', 'ALIAS_CONFLICT',
                               'ENTITY_NOT_FOUND'];

    const identityHandler = {
        isResult: function (data, op) {
            if (!data || data.concept_id !== op.entity_id) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' &&
                        Number.isSafeInteger(data.server_revision) &&
                        typeof data.name === 'string' && Array.isArray(data.aliases);
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision) &&
                        typeof data.current_value === 'string';
                default:
                    return IDENTITY_REFUSALS.indexOf(data.code) !== -1;
            }
        },
        terminal: function (data) {
            const out = { code: data.code };
            if (Number.isSafeInteger(data.current_revision)) {
                out.current_revision = data.current_revision;
            }
            if (typeof data.current_value === 'string') out.current_value = data.current_value;
            if (typeof data.requested_value === 'string') {
                out.requested_value = data.requested_value;
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileConceptIdentity(data, op),
    };

    const PARENTS_REFUSALS = ['PARENT_NOT_FOUND', 'CONCEPT_CYCLE', 'ENTITY_NOT_FOUND'];

    const parentsHandler = {
        isResult: function (data, op) {
            if (!data || data.concept_id !== op.entity_id) return false;
            switch (data.code) {
                case 'ACKNOWLEDGED':
                    return typeof data.changed === 'boolean' &&
                        Number.isSafeInteger(data.server_revision) &&
                        Array.isArray(data.parent_ids);
                case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                    return Number.isSafeInteger(data.current_revision);
                default:
                    return PARENTS_REFUSALS.indexOf(data.code) !== -1;
            }
        },
        terminal: function (data) {
            /* Counts, never the two sets: a deep hierarchy's ids would not fit
             * the durable result bound, and the resolution UI re-reads the
             * Concept to show what the server has. */
            const out = { code: data.code };
            if (Number.isSafeInteger(data.current_revision)) {
                out.current_revision = data.current_revision;
            }
            return { conflict: out };
        },
        reconcile: (data, op) => root.prksOfflineReconcileConceptParents(data, op),
    };

    /* Another Concept's parent set that names this one is applied first, so a
     * refused deletion keeps the edges it chose. Its success is not a
     * prerequisite: a set that is conflicted, discarded, or stuck behind a
     * refused prerequisite must not strand the delete. */
    function conceptDeleteReadyToSend(deletion, byId) {
        for (const other of byId.values()) {
            if (other.operation !== 'SET_CONCEPT_PARENTS' || !other.payload ||
                !Array.isArray(other.payload.parent_ids) ||
                other.payload.parent_ids.indexOf(deletion.entity_id) === -1) continue;
            if (reconcileCore.canStillSend(other, byId)) return false;
        }
        return true;
    }

    const deleteHandler = {
        readyToSend: conceptDeleteReadyToSend,
        isResult: function (data, op) {
            if (!data || data.concept_id !== op.entity_id) return false;
            if (data.code === 'CONCEPT_IN_USE') return true;
            return data.code === 'ACKNOWLEDGED' && typeof data.changed === 'boolean';
        },
        terminal: data => ({ conflict: { code: data.code } }),
        reconcile: (data, op) => root.prksOfflineReconcileDeletedConcept(data, op),
    };

    Object.assign(root, {
        PRKS_CONCEPT_FIELDS: FIELDS,
        PRKS_CONCEPT_FIELD_LABELS: LABEL_TEXT,
        prksIsSupportedConceptField: isSupportedField,
        prksConceptRowFromOp: catalogRowFromOp,
        prksPendingConceptCreates: pendingCreates,
        prksPendingConceptDeletions: pendingDeletions,
        prksPendingConceptIdentities: pendingIdentities,
        prksPendingConceptParents: pendingParents,
        prksConceptParentChoices: conceptParentChoices,
        prksEffectiveConcepts: effectiveConcepts,
        prksEffectiveConceptDetail: effectiveConceptDetail,
        prksSetPendingConceptNames: setPendingConceptNames,
        prksRefreshPendingConceptNames: refreshPendingConceptNames,
        prksApplyPendingConceptNames: applyPendingConceptNames,
        prksIsConceptStateShape: isConceptStateShape,
        prksReadConceptState: readConceptState,
        prksNewConceptState: newConceptState,
        prksAcknowledgedConceptBase: acknowledgedConceptBase,
        prksAcknowledgedConceptFields: acknowledgedConceptFields,
        prksAcknowledgedConceptIdentity: acknowledgedConceptIdentity,
        prksAcknowledgedConceptParents: acknowledgedConceptParents,
        prksDirtyConceptFields: dirtyConceptFields,
        prksBeginConceptDefinitionEdit: beginConceptDefinitionEdit,
        prksConceptDefinitionSaveBase: conceptDefinitionSaveBase,
        prksBeginConceptAliasesEdit: beginConceptAliasesEdit,
        prksConceptAliasesSaveBase: conceptAliasesSaveBase,
        prksConceptSaveExpected: conceptSaveExpected,
        prksConceptRenameAliases: conceptRenameAliases,
        prksConceptChangedElsewhere: changedElsewhere,
        prksCreateConceptDurably: createConceptDurably,
        prksSaveConceptFieldsDurably: saveConceptFieldsDurably,
        prksSetConceptIdentityDurably: setConceptIdentityDurably,
        prksSetConceptParentsDurably: setConceptParentsDurably,
        prksDeleteConceptDurably: deleteConceptDurably,
        prksConceptCreateSyncHandler: createHandler,
        prksConceptFieldSyncHandler: fieldHandler,
        prksConceptIdentitySyncHandler: identityHandler,
        prksConceptParentsSyncHandler: parentsHandler,
        prksConceptDeleteSyncHandler: deleteHandler,
    });
})(typeof window === 'undefined' ? globalThis : window);
