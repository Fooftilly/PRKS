/**
 * SET_PERSON_METADATA_FIELD: pending profile edits, and their effective state.
 *
 * The conflict unit is one FIELD, matching `backend/domain/people/person_metadata_rules.py`:
 * a biography and a birth date are separate decisions, so a busy scope blocks
 * only its own field and the rest of the form stays editable.
 *
 * Everything here is a projection over the durable operation list. Nothing in
 * this module writes a pending value into the disposable cache -- the cache
 * holds only what the server has acknowledged, and the effective value a user
 * sees is that plus the intent they have not synchronized yet.
 */
(function (root) {
    'use strict';
    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./sync-reconcile.js') : null);

    const FIELDS = root.PRKS_LOCAL_PERSON_FIELDS || Object.freeze([
        'first_name', 'last_name', 'aliases', 'about', 'image_url',
        'link_wikipedia', 'link_stanford_encyclopedia', 'link_iep',
        'links_other', 'birth_date', 'death_date',
    ]);

    /* The user's words for each field, for Diagnostics and for conflict
     * messages. Never a raw column name: "link_stanford_encyclopedia = ..." is
     * the protocol talking, not the product. */
    const LABELS = Object.freeze({
        first_name: 'fieldLabel.person.firstName', last_name: 'fieldLabel.person.lastName',
        aliases: 'fieldLabel.person.aliases', about: 'fieldLabel.person.about',
        image_url: 'fieldLabel.person.imageUrl', link_wikipedia: 'fieldLabel.person.linkWikipedia',
        link_stanford_encyclopedia: 'fieldLabel.person.linkStanfordEncyclopedia',
        link_iep: 'fieldLabel.person.linkIep', links_other: 'fieldLabel.person.linksOther',
        birth_date: 'fieldLabel.person.birthDate', death_date: 'fieldLabel.person.deathDate',
    });
    /* Field names in the reader's language, read when shown. */
    const LABEL_TEXT = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(LABELS).map(
        field => [field, { enumerable: true, get: () => root.prksI18n.t(LABELS[field]) }]))));

    /* Fields whose value is DISPLAYED outside the Person's own record: a Work
     * card's credit line, a Graph label, a cached Argument's source. Changing
     * one of these stales read models this module cannot patch precisely,
     * because the name is embedded in rows keyed by Work rather than by
     * Person. Everything else on the profile -- biography, links, dates,
     * portrait -- is absent from every one of those projections and must not
     * cost the user their cache. The ordinary PATCH boundary draws exactly the
     * same line; this is that rule, in the durable path. */
    const DISPLAY_FIELDS = Object.freeze(['first_name', 'last_name']);

    function isSupportedField(field) {
        return typeof field === 'string' && FIELDS.indexOf(field) !== -1;
    }

    function pendingFieldOps(operations, personId) {
        return (operations || []).filter(op => op &&
            op.operation === 'SET_PERSON_METADATA_FIELD' &&
            op.entity_type === 'person' &&
            (personId == null || op.entity_id === personId) &&
            op.status !== 'acknowledged');
    }

    /**
     * The unsynchronized value of each field, as a map.
     *
     * Later operations win. The store coalesces to at most one unsynchronized
     * row per (Person, field), so in practice there is one -- but a row in
     * conflict is not coalesced against, so two can coexist and the ORDER is
     * what decides. `sequence` is that order; it is the order the user made
     * the changes in.
     */
    function pendingFieldValues(operations, personId) {
        const values = new Map();
        pendingFieldOps(operations, personId)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const field = op.payload && op.payload.field;
                if (!isSupportedField(field)) return;
                values.set(field, String((op.payload && op.payload.value) || ''));
            });
        return values;
    }

    /** A Person with one field changed. Another `image_url` takes the place of the portrait PRKS holds. */
    function withPersonField(person, field, value) {
        const out = Object.assign({}, person, { [field]: value });
        if (field === 'image_url' && value !== String(person.image_url == null ? '' : person.image_url)) out.portrait = null;
        return out;
    }

    /**
     * The value the user should see for one field: the acknowledged value,
     * overlaid with their own unsynchronized intent.
     */
    function effectivePersonFields(person, operations) {
        if (!person || typeof person !== 'object') return person;
        const values = pendingFieldValues(operations, person.id);
        if (!values.size) return person;
        let out = person;
        values.forEach(function (value, field) { out = withPersonField(out, field, value); });
        return out;
    }

    /** The same overlay across a list of catalogue rows. */
    function effectivePersonRows(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const pending = pendingFieldOps(operations, null);
        if (!pending.length) return rows;
        const byPerson = new Map();
        pending.forEach(function (op) {
            if (!byPerson.has(op.entity_id)) byPerson.set(op.entity_id, []);
            byPerson.get(op.entity_id).push(op);
        });
        return rows.map(function (row) {
            if (!row || !byPerson.has(row.id)) return row;
            return effectivePersonFields(row, byPerson.get(row.id));
        });
    }

    /** Every Person id this device holds an unsynchronized profile edit for. */
    function personsWithPendingEdits(operations) {
        return Array.from(new Set(pendingFieldOps(operations, null).map(op => op.entity_id)));
    }

    /** A Person detail's `field_revisions`, every field present, or null. */
    function fieldRevisionsOf(person) {
        const revisions = person && person.field_revisions;
        if (!revisions || typeof revisions !== 'object') return null;
        for (let i = 0; i < FIELDS.length; i += 1) {
            const revision = revisions[FIELDS[i]];
            if (!Number.isSafeInteger(revision) || revision < 0) return null;
        }
        return revisions;
    }

    /** The version of a picture the user uploaded. With an `image_url` the picture is only
     * its copy, which PRKS fetches when a page first asks for it. */
    function uploadedPortrait(imageUrl, portrait) {
        return imageUrl ? '' : portrait || '';
    }

    /**
     * The base an edit is measured against: each field's acknowledged value
     * and its revision, both from ONE Person detail. A value and a revision
     * from two reads can pair an old value with a newer revision, and a save
     * measured against that pair replaces another device's save.
     */
    function observedPersonFields(person) {
        const revisions = fieldRevisionsOf(person);
        if (!revisions) return null;
        const base = {};
        FIELDS.forEach(function (name) {
            const value = person[name] != null ? String(person[name]) : '';
            base[name] = { value: value, revision: revisions[name] };
        });
        base.portrait = uploadedPortrait(person.image_url, person.portrait);
        return base;
    }

    /** Every field at revision 0, for a Person the server has never seen. */
    function newPersonFieldRevisions() {
        const revisions = {};
        FIELDS.forEach(function (name) { revisions[name] = 0; });
        return revisions;
    }

    /**
     * The ACKNOWLEDGED base an edit is measured against.
     *
     * The record the user is looking at is the EFFECTIVE one: acknowledged
     * plus this device's unsynchronized intent. The draft is what is typed.
     * Neither is a base: a pending value taken as the server's would make an
     * edit back to the server value look like a change.
     *
     * A Person who exists only because of an unsynchronized `CREATE_PERSON`
     * has its CONSTRUCTION payload as base, every field at revision 0: known,
     * because the server has never heard of them. The edit stays a separate
     * operation, ordered behind the creation.
     *
     * Null when the base is not knowable. Guessing revision 0 for a Person
     * this device has never read would overwrite another device's edit.
     */
    async function acknowledgedPersonBase(personId, operations) {
        if (typeof personId !== 'string' || !personId) return null;
        const creating = typeof root.prksPendingPersonCreates === 'function'
            ? root.prksPendingPersonCreates(operations)
                .find(op => op && op.entity_id === personId)
            : null;
        if (creating) {
            const constructed = typeof root.prksPersonCatalogRowFromOp === 'function'
                ? root.prksPersonCatalogRowFromOp(creating) : null;
            return constructed
                ? observedPersonFields(Object.assign({}, constructed,
                    { field_revisions: newPersonFieldRevisions() }))
                : null;
        }
        let person = null;
        try {
            /* The acknowledged record, read through the ordinary cache -- NOT
             * the overlaid one a component is holding. */
            const result = await root.prksOfflineReadEntity('person', personId,
                '/api/persons/' + encodeURIComponent(personId), {
                    validate: v => typeof root.prksIsPersonShape !== 'function' ||
                        root.prksIsPersonShape(v, personId) ||
                        (typeof root.prksMergedPersonTarget === 'function' && !!root.prksMergedPersonTarget(personId, v)),
                });
            person = result && result.value;
        } catch (_e) { person = null; }
        return person && person.id === personId ? observedPersonFields(person) : null;
    }

    /* This device's unsent edit per field: the value the form shows and the
     * revision it was measured against. */
    function pendingFieldBases(operations, personId) {
        const out = {};
        pendingFieldOps(operations, personId)
            .slice()
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const field = op.payload && op.payload.field;
                if (!isSupportedField(field)) return;
                out[field] = {
                    value: String((op.payload && op.payload.value) || ''),
                    revision: op.base_revision,
                    pendingOp: op.op_id,
                };
            });
        return out;
    }

    /**
     * The base a profile edit session saves against, pinned when Edit opens
     * (#689). A base read at Save holds whatever another tab or device stored
     * meanwhile, so an older draft measured against it would silently replace
     * that save. `shown` is the stored form of every field the editor opened
     * on. `awaiting` names the unsent edits whose ACK settles a field the read
     * could not pair. Null when the revisions cannot be read here.
     *
     * An uploaded picture shares the revision of `image_url` and leaves that
     * value empty, so only its id tells that the read holds another picture.
     */
    async function pinPersonProfileEditBase(personId, shown, operations, shownPortrait) {
        const read = await acknowledgedPersonBase(personId, operations);
        if (!read) return null;
        const pending = pendingFieldBases(operations, personId);
        const pinned = reconcileCore.pinEditBase(shown, read, pending);
        if (!pending.image_url && read.portrait !== uploadedPortrait(shown.image_url, shownPortrait)) pinned.image_url = null;
        return { pinned: pinned, awaiting: reconcileCore.awaitedEditOps(shown, pinned, pending) };
    }

    /* ---- the pending-name map ---- */

    /* Hydrated from the durable queue and then read SYNCHRONOUSLY, exactly as
     * the relationship overlay's map is. A Work card, a role chip and a Graph
     * label are rendered from synchronous code paths, so an overlay that had
     * to await the store could only correct itself after the first paint --
     * which is the flicker the hydration step exists to prevent. */
    let pendingNames = new Map();

    function setPendingPersonNames(rows) {
        const next = new Map();
        pendingFieldOps(rows, null)
            .filter(op => DISPLAY_FIELDS.indexOf(op.payload && op.payload.field) !== -1)
            .sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
            .forEach(function (op) {
                const patch = next.get(op.entity_id) || {};
                patch[op.payload.field] = String(op.payload.value || '');
                next.set(op.entity_id, patch);
            });
        pendingNames = next;
        return pendingNames.size;
    }

    async function refreshPendingPersonNames() {
        if (!root.prksSync || !root.prksSync.store) return [];
        let rows;
        try {
            rows = await root.prksSync.store.listOperations();
        } catch (_e) {
            return [];
        }
        setPendingPersonNames(rows);
        return rows;
    }

    /**
     * A pending profile edit applied to rows that DISPLAY a Person's name
     * somewhere else -- a Work's `roles[]`, a Graph people layer, a cached
     * Argument's sources.
     *
     * Only the name fields travel here. Those rows are keyed by Work rather
     * than by Person, which is why the reconciler invalidates them on
     * acknowledgement instead of patching them -- but a PENDING edit is in no
     * cache at all, so nothing else would ever make it visible. The overlay
     * does what the reconciler cannot, and stops where the reconciler takes
     * over.
     */
    function applyPendingPersonNames(rows, idOf) {
        if (!Array.isArray(rows) || !rows.length || !pendingNames.size) return rows;
        const identify = typeof idOf === 'function'
            ? idOf : (row => String((row && (row.person_id || row.id)) || ''));
        let changed = false;
        const out = rows.map(function (row) {
            const patch = pendingNames.get(identify(row));
            if (!patch) return row;
            changed = true;
            return Object.assign({}, row, patch);
        });
        return changed ? out : rows;
    }

    async function savePersonFieldsDurably(personId, changes, base, stillOwns) {
        const sync = root.prksSync;
        if (!sync || !sync.store || typeof sync.store.savePersonMetadataFields !== 'function') {
            throw new Error('Profile editing is not available.');
        }
        let written;
        try {
            written = await sync.store.savePersonMetadataFields(
                personId, changes, base, stillOwns);
        } catch (error) {
            /* Rejected means the transaction aborted, so there is no row to
             * publish. A session that ended during the write is not a failure
             * to show. */
            if (typeof stillOwns === 'function' && !stillOwns()) return [];
            throw error;
        }
        /* The promise resolved, so the transaction committed. Ownership can
         * end in that gap. The row is already stored, and the name map and
         * sync notification are what make it visible. */
        /* Refresh the synchronous name map HERE, not only at route hydration.
         * A rename made on the Person page has to be visible the moment the
         * user reaches a Work that credits them, and the surfaces that render
         * a credit read the map synchronously -- so a map refreshed only when
         * a route next hydrates would show the old name until something else
         * happened to read the queue. */
        await refreshPendingPersonNames();
        if (typeof sync.changed === 'function') sync.changed();
        return written;
    }

    function isResult(data, op) {
        if (!data || data.person_id !== op.entity_id) return false;
        if (data.field !== (op.payload && op.payload.field)) return false;
        switch (data.code) {
            case 'ACKNOWLEDGED':
                /* No `value` is echoed back -- see the server handler: no
                 * profile field has a length bound, and a result the client
                 * cannot durably store is retried forever. The authoritative
                 * value is the one in this operation's own immutable payload. */
                return typeof data.changed === 'boolean' &&
                    Number.isSafeInteger(data.server_revision) && data.server_revision >= 0 &&
                    data.value_omitted === true;
            case 'REVISION_CONFLICT': case 'FUTURE_REVISION':
                return Number.isSafeInteger(data.current_revision) &&
                    (typeof data.current_value === 'string' ||
                        typeof data.current_preview === 'string');
            case 'ENTITY_NOT_FOUND':
                return true;
            default: return false;
        }
    }

    /* Every terminal outcome is the user's to resolve: they typed this
     * deliberately, so discarding it silently would lose a real decision. */
    function terminal(data) {
        const out = { code: data.code };
        if (Number.isSafeInteger(data.current_revision)) out.current_revision = data.current_revision;
        if (typeof data.current_value === 'string') out.current_value = data.current_value;
        if (typeof data.current_preview === 'string') {
            out.current_preview = data.current_preview;
            if (Number.isSafeInteger(data.current_bytes)) out.current_bytes = data.current_bytes;
        }
        return { conflict: out };
    }

    const handler = {
        isResult: isResult,
        terminal: terminal,
        reconcile: (data, op) => root.prksOfflineReconcilePersonField(data, op),
    };

    Object.assign(root, {
        PRKS_PERSON_METADATA_FIELDS: FIELDS,
        PRKS_PERSON_FIELD_LABELS: LABEL_TEXT,
        PRKS_PERSON_DISPLAY_FIELDS: DISPLAY_FIELDS,
        prksIsSupportedPersonField: isSupportedField,
        prksPendingPersonFieldOps: pendingFieldOps,
        prksEffectivePersonFields: effectivePersonFields,
        prksWithPersonField: withPersonField,
        prksEffectivePersonRows: effectivePersonRows,
        prksPersonsWithPendingEdits: personsWithPendingEdits,
        prksObservedPersonFields: observedPersonFields,
        prksPendingPersonFieldValues: pendingFieldValues,
        prksAcknowledgedPersonBase: acknowledgedPersonBase,
        prksPinPersonProfileEditBase: pinPersonProfileEditBase,
        prksPersonFieldRevisions: fieldRevisionsOf,
        prksNewPersonFieldRevisions: newPersonFieldRevisions,
        prksApplyPendingPersonNames: applyPendingPersonNames,
        prksSetPendingPersonNames: setPendingPersonNames,
        prksRefreshPendingPersonNames: refreshPendingPersonNames,
        prksSavePersonFieldsDurably: savePersonFieldsDurably,
        prksPersonMetadataSyncHandler: handler,
    });
})(typeof window === 'undefined' ? globalThis : window);
