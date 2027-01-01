/* Work metadata fields: the synchronization projection, the optimistic
 * overlay, and what a server answer means for this family.
 *
 * The conflict unit is a FIELD. Two devices editing `doi` and `isbn` on the
 * same Work have not disagreed about anything, so they must not be told they
 * have -- which is why every field carries its own revision and its own
 * resolution, and why one conflicting field leaves the rest editable.
 *
 * FIELDS is the authoritative client registry, pinned against the server's by
 * `tests/test_frontend_work_metadata_sync.py`. Most of those fields reach no
 * cached read model but the Work detail; FIELD_PROJECTIONS and
 * PROJECTION_COLUMNS below name the ones that do, and how: `publisher` is
 * COPIED into works-browse and recently-added for local searches in
 * pending folder filings and Recently Added. `abstract` is DERIVED into
 * `works-browse:index.abstract_excerpt`, which Progress renders; `year`,
 * `published_date`, `status` and `author_text` are COPIED into all three
 * browse catalogs and carried by every embedded Work summary. A field being
 * invisible on a card is not the same as it being unused, and no pending
 * value is ever written into an acknowledged snapshot.
 *
 * `status` and `author_text` are the two that do more than change text.
 * `status` decides which GROUP a card occupies on Progress. `author_text` is
 * not necessarily displayed at all: a linked Author outranks it and a linked
 * Editor stands in when it is empty, so this module produces the effective
 * FIELD and the existing credit helper decides what the user sees.
 *
 * `abstract` and `author_text` are byte-limited: their bounds are in UTF-8 bytes,
 * the metadata-state projection carries its revision alone, and its
 * acknowledgement omits the value rather than echoing a megabyte back.
 */
(function (root) {
    'use strict';
    const FIELDS = Object.freeze(['title', 'status', 'doc_type', 'thumb_page',
        'author_text', 'year', 'published_date', 'abstract', 'publisher', 'location',
        'edition', 'journal', 'volume', 'issue', 'pages', 'isbn', 'doi', 'source_url',
        'citation_style', 'language', 'my_summary', 'copy_kind', 'copy_place', 'borrowed_until',
        'quote_permission', 'archive_name', 'archive_collection', 'archive_box', 'archive_folder']);
    const FIELD_SET = new Set(FIELDS);
    /* Mirrors `backend/domain/works/citation_styles.CITATION_STYLES`: the
     * styles PRKS ships. A Work's `citation_style` is one of them, '' for
     * the Library's default, or an imported style's id (`custom-` and 32 hex
     * digits), checked by shape only like the server's
     * `WORK_CITATION_STYLE_VALUES`. */
    const CITATION_STYLE_IDS = Object.freeze(['apa', 'chicago-author-date',
        'chicago-notes-bibliography', 'modern-language-association',
        'harvard-cite-them-right', 'ieee', 'nlm-citation-sequence']);
    const IMPORTED_STYLE_ID = /^custom-[0-9a-f]{32}$/;
    /* Mirrors `backend/domain/works/languages.LANGUAGES`. */
    const WORK_LANGUAGES = Object.freeze([
        'ar', 'bg', 'bs', 'ca', 'cs', 'cu', 'da', 'de', 'el', 'en', 'es', 'et', 'fa', 'fi',
        'fr', 'grc', 'he', 'hi', 'hr', 'hu', 'it', 'ja', 'ko', 'la', 'lt', 'lv', 'mk', 'nl',
        'no', 'pl', 'pt', 'ro', 'ru', 'sa', 'sk', 'sl', 'sq', 'sr', 'sv', 'tr', 'uk', 'zh']);
    /* Mirrors `metadata_rules.WORK_STATUSES`. Status is the first
     * synchronized field validated by an ALLOWLIST rather than a length: a
     * value outside it is not "too long", it is not a status at all. */
    const WORK_STATUSES = Object.freeze(
        ['Not Started', 'Planned', 'In Progress', 'Completed', 'Paused']);
    /* The canonical doc-type list lives in `doc-types.js`, which also owns the
     * labels and colours the control shows. A second copy here would drift
     * from what the user can actually pick, so it is read from there --
     * LAZILY, by bare identifier: a classic script's top-level `const` is a
     * script-scope binding, not a property of `window`, and resolving it at
     * load time would depend on script order. Memoized after the first
     * successful read. */
    let docTypeSet = null;
    function allowedDocTypes() {
        if (docTypeSet) return docTypeSet;
        const source = Array.isArray(root.PRKS_DOC_TYPES) ? root.PRKS_DOC_TYPES
            : (typeof PRKS_DOC_TYPES !== 'undefined' && Array.isArray(PRKS_DOC_TYPES)
                ? PRKS_DOC_TYPES : null);
        const list = source ? source.map(d => d && d.value).filter(Boolean) : [];
        if (!list.length) return null;   // not loaded yet; do not memoize an empty answer
        docTypeSet = new Set(list);
        return docTypeSet;
    }
    /* Mirrors `backend/domain/works/paper.py`. */
    const COPY_KINDS = Object.freeze(['', 'paper']);
    const FIELD_ALLOWLISTS = Object.freeze({
        copy_kind: { has: value => COPY_KINDS.includes(value) },
        status: { has: value => new Set(WORK_STATUSES).has(value) },
        doc_type: { has: value => {
            const allowed = allowedDocTypes();
            return allowed ? allowed.has(value) : false;
        } },
        citation_style: { has: value => value === '' || CITATION_STYLE_IDS.includes(value)
            || (typeof value === 'string' && IMPORTED_STYLE_ID.test(value)) },
        language: { has: value => value === '' || WORK_LANGUAGES.includes(value) },
    });
    const LABELS = Object.freeze({
        title: 'fieldLabel.work.title', status: 'fieldLabel.work.status', doc_type: 'fieldLabel.work.docType',
        thumb_page: 'fieldLabel.work.thumbPage', author_text: 'fieldLabel.work.authorText',
        year: 'fieldLabel.work.year', published_date: 'fieldLabel.work.publishedDate',
        abstract: 'fieldLabel.work.abstract', publisher: 'fieldLabel.work.publisher',
        location: 'fieldLabel.work.location', edition: 'fieldLabel.work.edition',
        journal: 'fieldLabel.work.journal', volume: 'fieldLabel.work.volume', issue: 'fieldLabel.work.issue',
        pages: 'fieldLabel.work.pages', isbn: 'fieldLabel.work.isbn', doi: 'fieldLabel.work.doi',
        my_summary: 'fieldLabel.work.mySummary',
        source_url: 'fieldLabel.work.sourceUrl', citation_style: 'fieldLabel.work.citationStyle',
        language: 'fieldLabel.work.language',
        copy_kind: 'fieldLabel.work.copyKind', copy_place: 'fieldLabel.work.copyPlace',
        borrowed_until: 'fieldLabel.work.borrowedUntil', quote_permission: 'fieldLabel.work.quotePermission',
        archive_name: 'fieldLabel.work.archiveName', archive_collection: 'fieldLabel.work.archiveCollection',
        archive_box: 'fieldLabel.work.archiveBox', archive_folder: 'fieldLabel.work.archiveFolder',
    });
    /* Field names in the reader's language, read when shown. */
    const LABEL_TEXT = Object.freeze(Object.defineProperties({}, Object.fromEntries(Object.keys(LABELS).map(
        field => [field, { enumerable: true, get: () => root.prksI18n.t(LABELS[field]) }]))));
    /* Cached projections other than the Work that carry a synchronized field.
     * Mirrors `metadata_rules.FIELD_PROJECTIONS`; the parity is pinned by
     * `tests/test_frontend_work_metadata_sync.py`. */
    const BROWSE_LISTS = Object.freeze(['works-browse', 'recent', 'recently-added']);
    const FIELD_PROJECTIONS = Object.freeze({
        publisher: ['works-browse', 'recently-added'],
        abstract: ['works-browse'],
        year: BROWSE_LISTS,
        published_date: BROWSE_LISTS,
        /* Status is not only rendered as a badge on every card: it decides
         * which GROUP a Work belongs to on Progress, which reads
         * `works-browse:index`. So a pending Status has to reach these rows
         * before the route filters them, or the Work stays in the group the
         * server last knew about. */
        status: BROWSE_LISTS,
        /* Every Work card's CREDIT line can come from `author_text`. What the
         * user actually sees is decided afterwards, by the ordinary credit
         * helper, from linked role data this module knows nothing about -- a
         * linked Author outranks this field, and a linked Editor stands in
         * when it is empty. The overlay produces the FIELD; composition stays
         * where it already lives. */
        author_text: BROWSE_LISTS,
        /* Every Work card builds its thumbnail URL from this, so a pending
         * page has to reach the cached rows the cards are rendered from. */
        thumb_page: BROWSE_LISTS,
        /* Every Work card shows a doc-type badge, and Types groups on it --
         * the same membership shape `status` has for Progress. */
        doc_type: BROWSE_LISTS,
        // The widest field of all: every Work card shows a Title.
        title: BROWSE_LISTS,
        source_url: BROWSE_LISTS,
        copy_kind: BROWSE_LISTS,
    });

    /* Fields that cached ENTITY snapshots embed verbatim as part of a Work
     * summary -- `folder.works[]`, `person.works[]`, `playlist.items[]`. Those
     * rows are rendered as Work cards and searched locally, so a pending value
     * has to reach them. `abstract` is deliberately absent: summaries carry it,
     * but nothing there renders or searches it. */
    const SUMMARY_FIELDS = Object.freeze(['title', 'status', 'doc_type', 'thumb_page',
        'author_text', 'year', 'published_date', 'publisher', 'source_url', 'copy_kind']);

    /* Mirrors `backend/domain/works/metadata_rules.BYTE_LIMITS`: fields whose bound is a
     * storage limit rather than a display one, measured in UTF-8 BYTES because
     * that is the unit storage and transport actually use.
     *
     * Membership here is what makes a field byte-limited, and everything
     * downstream follows from it -- the metadata-state projection omits the
     * value (the Work record already has it, and echoing it into a second
     * cache would double what every read costs), acknowledgements come back
     * compact, and conflicts report bounded previews instead of two values the
     * durable result could not hold. A third large field is an entry here, not
     * another special case threaded through five files. */
    const BYTE_LIMITS = Object.freeze({
        abstract: 1024 * 1024,
        author_text: 64 * 1024,
        title: 64 * 1024,
        source_url: 64 * 1024,
        my_summary: 64 * 1024,
    });
    const BYTE_LIMITED_FIELDS = new Set(Object.keys(BYTE_LIMITS));
    const MAX_ABSTRACT_UTF8_BYTES = BYTE_LIMITS.abstract;

    /* How a pending field value reaches a cached projection.
     *
     * `publisher` COPIES a scalar into a column of the same name.
     * `abstract` DERIVES a different column from it. Consumers ask for
     * effective rows and never interpret durable operations themselves, so
     * adding a third field here is a table entry rather than an `if` inside
     * whichever component happens to render it.
     */
    /* A "copy" is still a CONVERSION: the pending value is a wire string and
     * the projection row carries the entity representation. For every field
     * but `thumb_page` those are the same string, which is why this looked
     * like a copy for four milestones. */
    const copy = field => ({ field, column: field, derive: value => toEntityValue(field, value) });
    const PROJECTION_COLUMNS = Object.freeze({
        'recently-added': [copy('title'), copy('status'), copy('doc_type'),
            copy('thumb_page'), copy('author_text'), copy('publisher'),
            copy('year'), copy('published_date'), copy('source_url'), copy('copy_kind')],
        'works-browse': [
            { field: 'abstract', column: 'abstract_excerpt', derive: text => abstractExcerpt(text) },
            copy('title'), copy('status'), copy('doc_type'), copy('thumb_page'),
            copy('author_text'), copy('publisher'), copy('year'), copy('published_date'), copy('source_url'),
            copy('copy_kind'),
        ],
        'recent': [copy('title'), copy('status'), copy('doc_type'), copy('thumb_page'),
            copy('author_text'), copy('year'), copy('published_date'), copy('source_url'), copy('copy_kind')],
    });

    /* The excerpt Progress shows under each Work card.
     *
     * PRKS's rule is the FIRST 100 UNICODE CODE POINTS, because that is what
     * the server's `SUBSTR(COALESCE(abstract, ''), 1, 100)` produces -- SQLite
     * counts characters, not UTF-16 code units and not grapheme clusters. The
     * client must reproduce the server exactly, not improve on it: a pending
     * excerpt that disagreed with the one the server will send back would
     * flicker at acknowledgement. `Array.from()` iterates code points, so a
     * surrogate pair is never split and a 4-byte character counts once. */
    const EXCERPT_CODE_POINTS = 100;

    function abstractExcerpt(text) {
        if (text == null) return '';
        const value = String(text);
        if (value.length <= EXCERPT_CODE_POINTS) return value;
        /* A code point is at most two UTF-16 units, so the first 100 code
         * points always lie within the first 200 units. Bounding the slice
         * BEFORE expanding keeps a megabyte-scale Abstract from being turned
         * into a million-entry array on every Progress render. The prefix
         * yields between 100 and 200 code points, so taking 100 can never
         * reach a surrogate the slice happened to split. */
        const points = Array.from(value.slice(0, EXCERPT_CODE_POINTS * 2));
        return points.length <= EXCERPT_CODE_POINTS
            ? points.join('')
            : points.slice(0, EXCERPT_CODE_POINTS).join('');
    }

    /* ---- field codecs: four representations, named ----
     *
     * A synchronized field can be spelled differently at each boundary it
     * crosses, and the codec owns every conversion so no consumer has to know
     * which spelling it is holding:
     *
     *   toDisplay   entity value -> what the editor's control shows
     *   toCanonical editor draft -> the WIRE value, or null to refuse it
     *   toEntity    wire value   -> what a Work / browse row / summary carries
     *
     * Published Date was the first field whose editor spelling differed from
     * its canonical one (`dd/mm/yyyy` in the form, `yyyy-mm-dd` on the wire
     * and in the column). `thumb_page` is the first whose ENTITY spelling
     * differs too: the wire carries "3", the column is INTEGER NULL, and every
     * read model is validated as `integer | null`. A wire string reaching one
     * of those rows does not merely look odd -- it makes the row fail its own
     * shape validator and be discarded as corrupt.
     *
     * `toEntity` therefore runs wherever a pending or acknowledged value is
     * written into a Work-like object: the effective-Work overlay, the three
     * projection overlays, the embedded summaries and acknowledgement
     * reconciliation. A field without a codec is the same string everywhere,
     * which is what `identityEntity` below says.
     *
     * Comparing spellings directly would make an untouched field look dirty on
     * every save, so a draft is canonicalized to the wire form before any
     * comparison.
     */
    // The column is a PostgreSQL integer (`metadata_rules.MAX_THUMB_PAGE`).
    const MAX_THUMB_PAGE = 2147483647;
    const isPage = page => Number.isInteger(page) && page >= 1 && page <= MAX_THUMB_PAGE;
    const TRIMMED = { toDisplay: value => canonical(value), toCanonical: draft => canonical(draft).trim() };
    const CODECS = {
        copy_place: TRIMMED,
        quote_permission: TRIMMED,
        archive_name: TRIMMED,
        archive_collection: TRIMMED,
        archive_box: TRIMMED,
        archive_folder: TRIMMED,
        /* The editor has always trimmed this before sending it to the ordinary
         * PATCH, so the durable path must trim identically -- otherwise moving
         * the field to local-first would silently start storing the leading
         * and trailing whitespace the same keystrokes used to discard. No
         * other normalization is added: the server stores what it is given,
         * and synchronization is not a licence to start reshaping a value
         * PRKS never reshaped. Its SIZE is bounded -- see BYTE_LIMITS -- but
         * that is a storage contract, not a change of shape. */
        author_text: {
            toDisplay: value => canonical(value),
            toCanonical: draft => canonical(draft).trim(),
        },
        /* A 1-based page number, or nothing. Mirrors
         * `backend/domain/works/metadata_rules._ThumbPageCodec`, including its refusal
         * to accept "+3", fullwidth digits or "1_0": a page number nobody
         * typed on purpose is not a page number, and two devices holding
         * different spellings of the same page would disagree about having
         * converged. */
        thumb_page: {
            /* Is this what the server would have STORED? `metadata-state` holds
             * already-canonical wire values, so "003" is as wrong there as
             * "abc": neither is something the server emits, and a projection
             * carrying one has been corrupted rather than merely spelled
             * oddly. Validation asks whether the stored representation is
             * valid -- never whether it could be repaired. */
            isCanonicalWire: value => typeof value === 'string' &&
                (value === '' || (/^[1-9][0-9]*$/.test(value) && isPage(Number(value)))),
            toDisplay: value => (value == null ? '' : String(value)),
            toCanonical: draft => {
                const text = canonical(draft).trim();
                if (!text) return '';
                // Digits only, and at least one page. Anything else is
                // REFUSED -- never quietly read as "clear the field", which is
                // the bug an uninterpretable Published Date used to have.
                if (!/^[0-9]+$/.test(text)) return null;
                const page = Number(text);
                return isPage(page) ? String(page) : null;
            },
            // "3" -> 3 and "" -> null, so a read model never holds a string.
            toEntity: wire => {
                const text = canonical(wire).trim();
                if (!/^[0-9]+$/.test(text)) return null;
                const page = Number(text);
                return isPage(page) ? page : null;
            },
        },
        published_date: {
            toDisplay: value => (typeof root.prksIsoToDdMmYyyy === 'function'
                ? root.prksIsoToDdMmYyyy(value) || '' : canonical(value)),
            toCanonical: draft => {
                const raw = canonical(draft).trim();
                if (!raw) return '';
                if (typeof root.prksParsePublishedDateInput !== 'function') return raw;
                /* The parser answers '' for anything it cannot read. The empty
                 * DRAFT was already handled above, so at this point an empty
                 * answer can only mean "that is not a date" -- and the two must
                 * not share a spelling, or refusing to guess would be
                 * indistinguishable from being told to clear the field, and
                 * `31/02/2026` would silently DELETE the user's date. */
                const parsed = root.prksParsePublishedDateInput(raw);
                return parsed ? String(parsed) : null;
            },
        },
    };
    CODECS.borrowed_until = {
        ...CODECS.published_date,
        isCanonicalWire: value => typeof value === 'string' && (value === '' || /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)),
    };

    function toDisplayValue(field, value) {
        const codec = CODECS[field];
        return codec ? codec.toDisplay(value) : canonical(value);
    }

    /**
     * Is this a value the SERVER would have stored in `metadata-state`?
     *
     * That projection holds canonical WIRE values, so the question is not
     * "could this be understood" but "is this what canonicalization
     * produces". A field whose codec has no opinion is any string, which is
     * what every field except `thumb_page` has always been. Delegating keeps
     * the rule with the field rather than growing a list of special cases
     * inside the shape validator.
     */
    function isCanonicalWireValue(field, value) {
        const codec = CODECS[field];
        if (codec && codec.isCanonicalWire) return codec.isCanonicalWire(value);
        return typeof value === 'string';
    }

    /**
     * Wire value -> the representation a Work, a browse row or an embedded
     * summary carries. Identity for every field but `thumb_page`.
     */
    function toEntityValue(field, wire) {
        const codec = CODECS[field];
        return codec && codec.toEntity ? codec.toEntity(wire) : canonical(wire);
    }

    /** The canonical value for a draft, or null when it is not interpretable. */
    function toCanonicalValue(field, draft) {
        /* An allowlisted field has no "nearly right" value: anything off the
         * list is refused here, before it can become an operation the server
         * would reject on arrival. The editor offers a fixed set of choices,
         * so this is unreachable through the UI -- which is exactly why it
         * belongs at the boundary rather than in the control. */
        const allowed = FIELD_ALLOWLISTS[field];
        if (allowed) {
            const text = canonical(draft).trim();
            return allowed.has(text) ? text : null;
        }
        const codec = CODECS[field];
        return codec ? codec.toCanonical(draft) : canonical(draft);
    }

    /** SQLite NULL and "" are one logical value; whitespace is never stripped. */
    function canonical(value) {
        return value == null ? '' : String(value);
    }

    const revision = v => Number.isSafeInteger(v) && v >= 0;

    /* The projection carries every field but the byte-limited ones; the Work
     * detail carries those, each value with its revision. */
    const STATE_FIELDS = FIELDS.filter(field => !BYTE_LIMITED_FIELDS.has(field));

    function stateShape(value, workId) {
        if (!value || typeof value !== 'object' || typeof value.work_id !== 'string' ||
            (workId && value.work_id !== workId)) return false;
        const fields = value.fields;
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return false;
        const names = Object.keys(fields);
        if (names.length !== STATE_FIELDS.length || !STATE_FIELDS.every(name => names.includes(name))) {
            return false;
        }
        return names.every(name => {
            const entry = fields[name];
            return !!entry && typeof entry === 'object' && revision(entry.revision) &&
                isCanonicalWireValue(name, entry.value);
        });
    }

    /** The revision a Work detail holds for a byte-limited field, or null. */
    function detailRevision(work, field) {
        const revisions = work && work.field_revisions;
        const value = revisions && typeof revisions === 'object' ? revisions[field] : undefined;
        return BYTE_LIMITED_FIELDS.has(field) && revision(value) ? value : null;
    }

    /**
     * A Work detail with one field's acknowledged value. A byte-limited field
     * takes its revision in the same write, so the pair never splits.
     */
    function workFieldPatch(work, field, entityValue, revision_) {
        const next = Object.assign({}, work, { [field]: entityValue });
        if (BYTE_LIMITED_FIELDS.has(field)) {
            const held = work && work.field_revisions && typeof work.field_revisions === 'object'
                ? work.field_revisions : {};
            next.field_revisions = Object.assign({}, held, { [field]: revision_ });
        }
        return next;
    }

    /**
     * The acknowledged base a save is measured against. Small fields come
     * from the projection; a byte-limited field comes from the Work detail,
     * value and revision from the same read. A detail without the revision
     * gives a null one, which the durable store refuses as a base.
     */
    /* An editor's base: the metadata state plus each byte-limited pair the
     * Work held when editing opened. Pinned so a later Work read cannot
     * rebase a draft the form never adopted. */
    function pinDetailBase(state, work) {
        if (!state || !state.fields) return state;
        const fields = Object.assign({}, state.fields);
        BYTE_LIMITED_FIELDS.forEach(field => {
            fields[field] = { revision: detailRevision(work, field), value: canonical(work && work[field]) };
        });
        return Object.assign({}, state, { fields });
    }

    function observedFields(state, work) {
        const out = {};
        if (!state || !state.fields) return out;
        FIELDS.forEach(field => {
            const entry = state.fields[field];
            if (entry) {
                out[field] = { revision: entry.revision, value: entry.value };
            } else if (BYTE_LIMITED_FIELDS.has(field)) {
                out[field] = { revision: detailRevision(work, field), value: canonical(work && work[field]) };
            }
        });
        return out;
    }

    /** Exact UTF-8 byte length, the unit every wire and storage limit uses. */
    function utf8Bytes(text) {
        const value = canonical(text);
        if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value).length;
        return Buffer.byteLength(value, 'utf8');
    }

    /** null when the value fits, otherwise a message naming the field and limit. */
    function fieldLimitError(field, value, label) {
        const limit = BYTE_LIMITS[field];
        if (limit === undefined) return null;
        const bytes = utf8Bytes(value);
        if (bytes <= limit) return null;
        /* Name the field the way the FORM does. "Abstract" and "Author" come
         * from the label registry, but a video's control says "Channel name",
         * and a refusal that names a control the user cannot see is a refusal
         * they cannot act on. */
        const name = label || LABEL_TEXT[field] || field;
        const message = root.prksI18n.t('sync.metadataEditor.tooLong', {
            field: name,
            size: Math.ceil(bytes / 1024),
            limit: limit / 1024,
        });
        return field === 'abstract' ? message + ' ' + root.prksI18n.t('sync.metadataEditor.tooLongAbstract') : message;
    }

    async function readState(workId, options = {}) {
        return root.prksOfflineReadEntity('work-metadata-state', workId,
            '/api/works/' + encodeURIComponent(workId) + '/metadata-state', {
                ...options, validate: v => stateShape(v, workId),
            });
    }

    function fieldOperations(operations, workId) {
        return (operations || []).filter(op => op && op.operation === 'SET_WORK_METADATA_FIELD' &&
            op.entity_type === 'work' && op.entity_id === workId && op.status !== 'acknowledged');
    }

    /**
     * Acknowledged Work + durable pending/conflicted field edits. Pending
     * intent is never written into the cached Work record; the overlay is
     * recomputed from `prks-local-v1`, so it survives a reload.
     */
    function effectiveWork(work, operations) {
        if (!work || typeof work.id !== 'string') return work;
        const pending = fieldOperations(operations, work.id);
        if (!pending.length) return work;
        /* The same generic overlay every other surface uses, given this
         * caller's own operations instead of the shared map. Later operations
         * win, exactly as they do when the map is built. */
        const values = {};
        pending.forEach(op => {
            if (FIELD_SET.has(op.payload.field)) values[op.payload.field] = op.payload.value;
        });
        const byWork = new Map([[work.id, values]]);
        return applyPendingFrom([work], entityTransforms(FIELDS), byWork)[0];
    }

    /**
     * What the user actually changed, measured against what the form was
     * SHOWING -- the pending value if there is one, otherwise the server's.
     *
     * Measuring against the server base instead would be subtly wrong in both
     * directions: editing a field back to its server value would look like "no
     * change" and quietly leave the pending operation in place, and a field
     * still displaying an untouched pending value would look dirty on every
     * save.
     */
    function dirtyFields(draft, observed, operations) {
        const changes = {};
        if (!draft || !observed || !observed.fields) return changes;
        const state = observed;
        const pending = new Map();
        (operations || []).forEach(op => {
            if (op && op.operation === 'SET_WORK_METADATA_FIELD' && op.status !== 'acknowledged' &&
                FIELD_SET.has(op.payload.field)) pending.set(op.payload.field, op.payload.value);
        });
        FIELDS.forEach(field => {
            if (!Object.prototype.hasOwnProperty.call(draft, field)) return;
            const shown = pending.has(field) ? pending.get(field) : canonical(state.fields[field].value);
            // Canonical on both sides: `12/09/2026` and `2026-09-12` are the
            // same value, and comparing the spellings would make an untouched
            // Published Date dirty on every save.
            const desired = toCanonicalValue(field, draft[field]);
            if (desired === null) return;  // uninterpretable; the caller refuses
            if (desired !== shown) changes[field] = desired;
        });
        return changes;
    }

    /** The metadata-state entry an acknowledgement of a small field produces. */
    function metadataStateAckPatch(field, revision_, value) {
        return { value: canonical(value), revision: revision_ };
    }

    /**
     * The acknowledgement as the client should act on it.
     *
     * A byte-limited field's ACK deliberately omits the value so the server's
     * ledger never becomes a permanent second copy of the text. The immutable
     * operation payload is the authoritative record of what was requested, and
     * the server has just said it applied exactly that -- so the effective
     * value is reconstructed locally rather than fetched again.
     */
    function effectiveAck(data, op) {
        if (!data || data.code !== 'ACKNOWLEDGED' || data.value_omitted !== true) return data;
        return Object.assign({}, data, { value: op.payload.value });
    }

    /** The acknowledged value of one field and its revision, or null when this device cannot tell. */
    async function observedWorkField(workId, field) {
        if (!FIELD_SET.has(field)) return null;
        try {
            const state = await readState(workId);
            const work = await root.prksOfflineReadEntity(
                'work', workId, '/api/works/' + encodeURIComponent(workId), {});
            if (!state || !state.value || !work || work.source === 'unavailable') return null;
            const base = observedFields(state.value, work.value)[field];
            return base && revision(base.revision) ? base : null;
        } catch (_) {
            return null;
        }
    }

    /**
     * Save ONE Work field durably, from outside the metadata editor.
     *
     * The Playlist detail renames a Work inline, which is a Work Title change
     * and not Playlist state -- so it takes this, the same durable path the
     * editor uses, rather than a PATCH. Keeping it here means the component
     * never touches the operation store or learns what an observed base is:
     * it asks for a save and is told what happened.
     *
     * Resolves to one of:
     *   'saved'        an operation was enqueued
     *   'unchanged'    the value already matched what was observed
     *   'unavailable'  the acknowledged base could not be established -- a
     *                  REFUSAL, never an empty base, because saving against a
     *                  base this session could not read would overwrite an
     *                  edit it never saw
     *   'too-long'     refused by the field's own limit; `error` says so
     *   'failed'       durable storage refused the write
     */
    async function saveWorkField(workId, field, draftValue, options) {
        const label = (options && options.label) || LABEL_TEXT[field] || field;
        const base = root.prksSync ? await observedWorkField(workId, field) : null;
        if (!base) return { code: 'unavailable' };
        const observed = { fields: { [field]: base } };
        const changes = dirtyFields({ [field]: draftValue }, observed);
        if (!Object.prototype.hasOwnProperty.call(changes, field)) return { code: 'unchanged' };
        const tooLong = fieldLimitError(field, changes[field], label);
        if (tooLong) return { code: 'too-long', error: tooLong };
        try {
            await root.prksSync.store.saveWorkMetadataFields(workId, changes, observed.fields);
        } catch (_) {
            return { code: 'failed' };
        }
        root.prksSync.changed();
        return { code: 'saved' };
    }

    /* ---- sync handler ---- */
    function isResult(data, op) {
        if (!data || data.work_id !== op.entity_id || data.field !== op.payload.field) return false;
        switch (data.code) {
            case 'ACKNOWLEDGED':
                if (typeof data.changed !== 'boolean' || !revision(data.server_revision)) return false;
                /* An omitted value must be DECLARED, never merely absent: a
                 * missing key would otherwise be indistinguishable from a
                 * malformed response, and the client would reconstruct a value
                 * the server never confirmed. */
                if (BYTE_LIMITED_FIELDS.has(data.field)) {
                    return data.value_omitted === true &&
                        !Object.prototype.hasOwnProperty.call(data, 'value');
                }
                return data.value_omitted === undefined &&
                    typeof data.value === 'string' && data.value === op.payload.value;
            case 'REVISION_CONFLICT': case 'FUTURE_REVISION': {
                if (!revision(data.current_revision)) return false;
                const has = key => Object.prototype.hasOwnProperty.call(data, key);
                /* Exactly ONE of the two shapes, never a mixture. A result
                 * carrying members of both would leave which one to trust
                 * undecided -- and "whichever the reader checks first" is not a
                 * contract. Each shape names the members the other owns and
                 * refuses them outright. */
                const bounded = typeof data.current_preview === 'string' &&
                    Number.isSafeInteger(data.current_bytes) &&
                    Number.isSafeInteger(data.requested_bytes) &&
                    !has('current_value') && !has('requested_value');
                // A byte-limited field is ALWAYS bounded -- accepting the full
                // shape would admit a megabyte into the durable row.
                if (BYTE_LIMITED_FIELDS.has(data.field)) return bounded;
                /* A small scalar normally reports both values. It may still
                 * arrive bounded: the server degrades to previews when the
                 * full shape would not fit the durable result limit, which a
                 * 500-code-point value made of control characters does -- each
                 * one occupies six bytes as `\u0001`. Rejecting that here
                 * would turn a storable conflict into a protocol error and
                 * strand the operation in retry. */
                return bounded || (typeof data.current_value === 'string' &&
                    data.requested_value === op.payload.value &&
                    !has('current_preview') && !has('current_bytes') &&
                    !has('requested_bytes'));
            }
            case 'ENTITY_NOT_FOUND': return true;
            /* The server refused this FIELD on this Work because the value is
             * not a field-scoped one there -- a video's source URL is one
             * spelling of an identity spanning several columns. Terminal and
             * well-formed: retrying would refuse identically forever. */
            case 'WRONG_OPERATION_FOR_SOURCE': return true;
            default: return false;
        }
    }

    /* Every terminal outcome here is the user's to resolve: they typed this
     * value deliberately, so discarding it silently would lose real work. The
     * conflict is recorded against the FIELD, so the rest stay usable. */
    function terminal(data) {
        const out = { code: data.code };
        for (const key of ['current_revision', 'current_value', 'requested_value',
            'current_preview', 'current_bytes', 'requested_bytes']) {
            if (Object.prototype.hasOwnProperty.call(data, key)) out[key] = data[key];
        }
        return { conflict: out };
    }

    const handler = {
        isResult, terminal,
        reconcile: (data, op) => root.prksOfflineReconcileWorkField(effectiveAck(data, op), op),
    };

    /* ---- synchronous pending-value snapshot ----
     *
     * Recently Added filters and renders synchronously over up to 50 rows. One
     * IndexedDB read per row would be a query storm for a list that redraws on
     * every keystroke, so the durable queue is read ONCE into a map and
     * refreshed whenever the coordinator reports a change.
     *
     * The map is derived state, never a second interpretation of operation
     * semantics: it is built from the same `fieldOperations()` filter the Work
     * overlay uses.
     */
    let pendingByWork = new Map();
    let pendingGeneration = 0;
    /* Hydration state, four-valued on purpose.
     *
     * An empty map cannot carry this: "not read yet", "read and genuinely
     * empty" and "the read FAILED" are three different facts, and only the
     * middle one licenses a synchronous caller to say "there is no pending
     * value for this field". A failed IndexedDB read proves nothing about what
     * is stored -- operations persisted by an earlier session may still be
     * sitting there -- so it must never be collapsed into "nothing pending".
     */
    const UNREAD = 'unread';
    const LOADING = 'loading';
    const READY = 'ready';
    const UNAVAILABLE = 'unavailable';
    let hydration = UNREAD;
    let hydrationPromise = null;
    let hydrationResolve = null;

    function settle(state) {
        hydration = state;
        if (hydrationResolve) { hydrationResolve(state); hydrationResolve = null; }
        hydrationPromise = null;
    }

    /* The durable queue could not be read. Waiters are released -- nothing is
     * served by hanging the UI on a read that already failed -- but the map is
     * left exactly as it was. Whatever was last known to be pending is still
     * the best information available, and an empty map stays untrusted. */
    function failHydration() {
        settle(UNAVAILABLE);
    }

    /** Rebuild the map from rows a caller has already read. */
    function setPending(rows) {
        const next = new Map();
        (rows || []).filter(op => op && op.operation === 'SET_WORK_METADATA_FIELD' &&
            op.entity_type === 'work' && op.status !== 'acknowledged' &&
            FIELD_SET.has(op.payload.field)).forEach(op => {
                if (!next.has(op.entity_id)) next.set(op.entity_id, {});
                next.get(op.entity_id)[op.payload.field] = op.payload.value;
            });
        pendingByWork = next;
        pendingGeneration += 1;
        settle(READY);
        return pendingGeneration;
    }

    /**
     * Read the durable queue once and republish the map. Returns the rows, so
     * a caller that needs them too -- the metadata editor's paint -- shares
     * this read instead of issuing its own.
     */
    async function refreshPending() {
        if (!root.prksSync) { failHydration(); return []; }
        if (hydration === UNREAD || hydration === UNAVAILABLE) hydration = LOADING;
        let rows;
        try {
            rows = await root.prksSync.store.listOperations();
        } catch (_) {
            failHydration();
            return [];
        }
        setPending(rows);
        return rows;
    }

    /**
     * The ONE shared hydration. A caller that must not act on a
     * not-yet-read map awaits this; it never starts a second read for the
     * same event, because a read already in flight resolves this same promise
     * when it lands.
     */
    function ensurePending() {
        if (hydration === READY || hydration === UNAVAILABLE) return Promise.resolve(hydration);
        if (!hydrationPromise) {
            hydrationPromise = new Promise(resolve => { hydrationResolve = resolve; });
        }
        if (hydration === UNREAD) void refreshPending();
        return hydrationPromise;
    }

    /**
     * The effective view of ONE Work, synchronously. Callers that must decide
     * something without awaiting -- a leave guard, a form's initial values --
     * need the pending values without a round trip to IndexedDB.
     */
    function effectiveWorkSync(work) {
        if (!work || typeof work.id !== 'string') return work;
        return effectiveRows([work], FIELDS)[0];
    }

    /* ---- Work values embedded by REFERENCE in other entity families ----
     *
     * A Work summary is a Work-shaped row, and `SUMMARY_FIELDS` covers those.
     * These are different: a cached Research Graph node, a Concept backlink
     * and an Argument source each hold a FEW Work values under their own key
     * names, inside an entity that is not a Work at all. The Work is
     * identified by a foreign key rather than by `id`, and the column name
     * usually differs from the field name -- a Graph node's Title is `label`.
     *
     * One registry, so a component never learns what a durable operation is
     * and the next field is an entry rather than another traversal.
     *
     *   rows(entity)  -> the array of Work-reference rows it holds
     *   key           -> the property naming the Work
     *   columns       -> field -> property on that row
     */
    const GRAPH_NODES = Object.freeze({
        path: 'nodes',
        key: 'record_id',
        // A Graph node is only a Work when it says so; a Person node can share
        // a record id with nothing in common.
        accepts: row => row && row.type === 'work',
        columns: Object.freeze({ doc_type: 'doc_type', title: 'label' }),
    });

    const WORK_REFERENCE_SHAPES = Object.freeze({
        'research-graph-core': [GRAPH_NODES],
        'research-graph-people': [GRAPH_NODES],
        // A Concept's backlinks name the Work's Title plainly...
        concept: [{ path: 'mentions', key: 'work_id',
            columns: Object.freeze({ title: 'title' }) }],
        // ...while an Argument holds two collections that disagree about the
        // column name. That disagreement is exactly why this is a registry.
        argument: [
            { path: 'sources', key: 'work_id', columns: Object.freeze({ title: 'work_title' }) },
            { path: 'mentions', key: 'work_id', columns: Object.freeze({ title: 'title' }) },
        ],
        // What the citation of a highlight says.
        highlights: [{ path: 'works', key: 'id', columns: Object.freeze({
            title: 'title', author_text: 'author_text', year: 'year', published_date: 'published_date' }) }],
    });

    /**
     * Acknowledged entity + pending Work metadata = what the user should see.
     *
     * Never mutates: a row an edit touches is copied, and so is the array and
     * the entity around it, so the caller's acknowledged snapshot -- in memory
     * or in IndexedDB -- stays exactly what the server said.
     */
    function effectiveWorkReferences(kind, value) {
        const shapes = WORK_REFERENCE_SHAPES[kind];
        if (!shapes || !value || !pendingByWork.size) return value;
        let out = value;
        shapes.forEach(shape => {
            const rows = out[shape.path];
            if (!Array.isArray(rows)) return;
            let touched = false;
            const next = rows.map(row => {
                if (!row || (shape.accepts && !shape.accepts(row))) return row;
                const pending = pendingByWork.get(row[shape.key]);
                if (!pending) return row;
                let copy = row;
                Object.keys(shape.columns).forEach(field => {
                    if (!Object.prototype.hasOwnProperty.call(pending, field)) return;
                    if (copy === row) copy = Object.assign({}, row);
                    copy[shape.columns[field]] = toEntityValue(field, pending[field]);
                });
                if (copy !== row) touched = true;
                return copy;
            });
            if (!touched) return;
            if (out === value) out = Object.assign({}, value);
            out[shape.path] = next;
        });
        return out;
    }

    /**
     * The acknowledged counterpart: every place in one entity kind that names
     * this field, so a reconciler can patch without knowing any shapes.
     */
    function workReferencePatches(kind, field, wireValue) {
        const shapes = WORK_REFERENCE_SHAPES[kind] || [];
        return shapes.filter(shape => shape.columns[field]).map(shape => ({
            path: shape.path,
            key: shape.key,
            accepts: shape.accepts || null,
            column: shape.columns[field],
            value: toEntityValue(field, wireValue),
        }));
    }

    /**
     * The same overlay for a LIST of full Work records -- server-backed search
     * and Saved View results, which are fetched fresh and therefore still
     * carry acknowledged values while a local edit is pending. One helper for
     * every synchronized field, so a surface does not become consistent for
     * Status and stale for Year.
     */
    function effectiveWorksSync(works) {
        return Array.isArray(works) ? effectiveRows(works, FIELDS) : works;
    }

    /**
     * Acknowledged projection rows + pending field values = what the user
     * should see and search. The rows are NEVER mutated: a new object is
     * returned for any row an edit touches, so the caller's acknowledged
     * snapshot -- in memory or in IndexedDB -- stays exactly what the server
     * said.
     */
    /* Pending values are WIRE values -- that is what an operation carries --
     * and these rows are Work-like objects, so each is converted to its entity
     * representation on the way in. Without this a pending `thumb_page` of "3"
     * would put the string "3" where every consumer, and every shape
     * validator, expects the integer 3. */
    function entityTransforms(fields) {
        return (fields || FIELDS).filter(field => FIELD_SET.has(field)).map(
            field => ({ field, column: field, derive: value => toEntityValue(field, value) }));
    }

    function effectiveRows(rows, fields) {
        return applyPending(rows, entityTransforms(fields));
    }

    /**
     * Acknowledged projection rows + pending values, through that projection's
     * own transforms. Rows are never mutated: only a row an edit touches is
     * copied, so the caller's acknowledged snapshot stays what the server said.
     */
    function effectiveProjectionRows(rows, projection) {
        return applyPending(rows, PROJECTION_COLUMNS[projection] || []);
    }

    function applyPending(rows, transforms) {
        return applyPendingFrom(rows, transforms, pendingByWork);
    }

    /**
     * THE one rule for turning pending values into a Work-like object.
     *
     * Callers differ only in where their pending values come from: most read
     * the shared map hydrated from the durable queue, while the metadata
     * editor holds an explicit operation list for the Work it is editing. They
     * must not differ in what a value BECOMES -- a second loop that copied
     * wire values straight into an entity is exactly how `thumb_page` came out
     * as the string "3" from one helper and the integer 3 from every other.
     */
    function applyPendingFrom(rows, transforms, byWork) {
        if (!Array.isArray(rows) || !byWork.size || !transforms.length) return rows;
        return rows.map(row => {
            const pending = row && byWork.get(row.id);
            if (!pending) return row;
            let out = row;
            transforms.forEach(({ field, column, derive }) => {
                if (!Object.prototype.hasOwnProperty.call(pending, field)) return;
                if (out === row) out = Object.assign({}, row);
                out[column] = derive(pending[field]);
            });
            return out;
        });
    }

    /* Durable writes finish after a focus switch without gaining permission
     * to touch the new panel. These pure session checks live with the shared
     * metadata state so their behavior can be tested without DOM eval. */
    function durableSaveSessionStill(ctx, workId, session) {
        if (!ctx || ctx.destroyed || !ctx.ui || ctx.ui.workDetailsMode !== 'metadata') return false;
        if (ctx.ui.workMetaEditSession !== session ||
            String(ctx.ui.workMetaDraftWorkId || '') !== String(workId)) return false;
        const route = ctx.lastResolvedRoute || ctx.route;
        if (!route || route.name !== 'work' || !route.params ||
            String(route.params.workId || '') !== String(workId)) return false;
        const work = ctx.getEntity ? ctx.getEntity('work') : null;
        if (work && String(work.id) !== String(workId)) return false;
        return true;
    }

    function commitDurableWorkMetaBaseline(ctx, workId, session, snapshot, fields) {
        if (!durableSaveSessionStill(ctx, workId, session)) return;
        const draft = ctx.ui && ctx.ui.workMetaDraft;
        const baseline = ctx.ui && ctx.ui.workMetaBaseline;
        if (!draft || !baseline || !snapshot) return;
        /* The baseline is what the queue now holds. A draft typed past it stays dirty. */
        (fields || []).forEach((field) => {
            baseline[field] = snapshot[field] == null ? '' : String(snapshot[field]);
        });
    }

    Object.assign(root, {
        prksDurableWorkMetaSaveSessionStill: durableSaveSessionStill,
        prksCommitDurableWorkMetaBaseline: commitDurableWorkMetaBaseline,
        PRKS_SYNCED_WORK_FIELDS: FIELDS,
        PRKS_CITATION_STYLE_IDS: CITATION_STYLE_IDS,
        PRKS_WORK_LANGUAGES: WORK_LANGUAGES,
        PRKS_ABSTRACT_EXCERPT_CODE_POINTS: EXCERPT_CODE_POINTS,
        prksAbstractExcerpt: abstractExcerpt,
        PRKS_SYNCED_WORK_FIELD_PROJECTIONS: FIELD_PROJECTIONS,
        PRKS_BYTE_LIMITED_WORK_FIELDS: BYTE_LIMITED_FIELDS,
        PRKS_MAX_ABSTRACT_UTF8_BYTES: MAX_ABSTRACT_UTF8_BYTES,
        PRKS_WORK_FIELD_BYTE_LIMITS: BYTE_LIMITS,
        prksWorkFieldUtf8Bytes: utf8Bytes,
        prksWorkFieldLimitError: fieldLimitError,
        prksObservedWorkFields: observedFields,
        prksPinWorkDetailBase: pinDetailBase,
        prksWorkDetailFieldRevision: detailRevision,
        prksWorkFieldPatch: workFieldPatch,
        prksMetadataStateAckPatch: metadataStateAckPatch,
        prksEffectiveMetadataAck: effectiveAck,
        PRKS_WORK_SUMMARY_FIELDS: SUMMARY_FIELDS,
        PRKS_WORK_STATUSES: WORK_STATUSES,
        prksWorkFieldToDisplay: toDisplayValue,
        prksWorkFieldToCanonical: toCanonicalValue,
        prksWorkFieldToEntity: toEntityValue,
        prksIsCanonicalWorkFieldWire: isCanonicalWireValue,
        prksEffectiveProjectionRows: effectiveProjectionRows,
        /* Cached Folder/Person/Playlist details embed Work summaries. One
         * helper serves all three so no component learns to read the durable
         * queue itself. */
        prksEffectiveWorkSummaries: rows => effectiveRows(rows, SUMMARY_FIELDS),
        /* The acknowledged counterpart of the overlay: the same transform,
         * applied once the server has spoken. One definition, so a row cannot
         * visibly change at acknowledgement. */
        prksProjectionFieldPatch: (projection, field, value) => {
            const transform = (PROJECTION_COLUMNS[projection] || []).find(t => t.field === field);
            return transform ? { [transform.column]: transform.derive(value) } : null;
        },
        prksRefreshPendingWorkMetadata: refreshPending,
        prksEnsurePendingWorkMetadata: ensurePending,
        prksPendingWorkMetadataState: () => hydration,
        /* Settled, either way. A caller that only needs to know whether to
         * WAIT asks this; a caller deciding whether to TRUST an absent value
         * must ask for the state and require `ready`. */
        prksPendingWorkMetadataSettled: () => hydration === READY || hydration === UNAVAILABLE,
        prksSetPendingWorkMetadata: setPending,
        prksEffectiveWorkSync: effectiveWorkSync,
        prksEffectiveWorksSync: effectiveWorksSync,
        PRKS_WORK_REFERENCE_KINDS: Object.freeze(Object.keys(WORK_REFERENCE_SHAPES)),
        prksEffectiveWorkReferences: effectiveWorkReferences,
        prksWorkReferencePatches: workReferencePatches,
        prksPendingWorkMetadataGeneration: () => pendingGeneration,
        prksEffectiveWorkMetadataRows: effectiveRows,
        PRKS_SYNCED_WORK_FIELD_LABELS: LABEL_TEXT,
        prksCanonicalWorkField: canonical,
        prksIsWorkMetadataStateShape: stateShape,
        prksReadWorkMetadataState: readState,
        prksSaveWorkFieldDurably: saveWorkField,
        prksObservedWorkField: observedWorkField,
        prksEffectiveWorkMetadata: effectiveWork,
        prksWorkMetadataFieldOperations: fieldOperations,
        prksDirtyWorkMetadataFields: dirtyFields,
        prksWorkMetadataSyncHandler: handler,
    });
})(typeof window === 'undefined' ? globalThis : window);
