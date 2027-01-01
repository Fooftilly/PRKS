// Data Fetching

function prksEscapeHtml(s) {
    if (s == null || s === '') return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

window.prksEscapeHtml = prksEscapeHtml;

const PRKS_API_ERROR_SOURCES = {
    works: 'works.fetch',
    folders: 'folders.fetch',
    'folder-details': 'folders.details',
    persons: 'persons.fetch',
    'work-details': 'works.details',
    'person-details': 'persons.details',
    'person-groups': 'person-groups.fetch',
    search: 'search.fetch',
    tags: 'tags.fetch',
    'works-bulk': 'works.bulk',
    concepts: 'concepts.fetch',
    positions: 'positions.fetch',
    arguments: 'arguments.fetch',
    'research-graph': 'research-graph.fetch',
    request: 'api',
};

function prksSafeClientSource(value) {
    const raw = String(value || '').trim();
    if (!raw) return 'client';
    if (raw === 'client' || raw === 'api' || raw === 'external') return raw;
    if (Object.prototype.hasOwnProperty.call(PRKS_API_ERROR_SOURCES, raw)) {
        return PRKS_API_ERROR_SOURCES[raw];
    }
    if (/^[a-z][a-z0-9._-]*$/.test(raw)) return raw;
    let path = raw;
    try {
        const url = new URL(raw, window.location.origin);
        path = url.pathname || '';
    } catch (_e) {
        path = raw.split('?')[0].split('#')[0];
    }
    const firstParty = path.startsWith('/js/') || path.startsWith('/vendor/') || path.startsWith('/css/') || path === '/sw.js';
    const base = path.split('/').pop() || '';
    if (firstParty && /^[A-Za-z0-9._-]+\.(js|css|mjs|map|svg|webmanifest)$/.test(base)) {
        return base;
    }
    if (/^[A-Za-z0-9._-]+\.(js|css|mjs)$/.test(raw)) return raw;
    return 'external';
}

function prksApiErrorSource(context) {
    const key = String(context || '');
    return PRKS_API_ERROR_SOURCES[key] || 'api';
}

const __prksApiErrorsByOwner = new WeakMap();

function prksSetApiError(context, message, requestId = '', owner, status = null, refused = false) {
    if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) return;
    __prksApiErrorsByOwner.set(owner, {
        context: String(context || 'request'),
        message: String(message || 'Request failed'),
        requestId: String(requestId || ''),
        status,
        refused,
        at: Date.now(),
    });
}

function prksReportApiClientError(context, requestId = '') {
    // Offline, a failed request is expected and the report could not be sent.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    prksReportClientError({
        kind: 'api_client_error',
        source: prksApiErrorSource(context),
        request_id: String(requestId || ''),
    });
}

function prksConsumeApiError(owner) {
    if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) return null;
    const payload = __prksApiErrorsByOwner.get(owner) || null;
    __prksApiErrorsByOwner.delete(owner);
    return payload;
}

window.prksConsumeApiError = prksConsumeApiError;

const PRKS_CLIENT_ERROR_DEDUPE_MS = 15000;
const PRKS_CLIENT_ERROR_MAX_QUEUE = 100;
const __prksRecentClientErrors = new Map();

function prksTrimClientErrorText(value, maxLen) {
    if (value == null) return '';
    const text = String(value);
    return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function prksShouldReportClientError(payload) {
    const key = [
        payload.kind || '',
        payload.error_name || '',
        payload.source || '',
        payload.line || '',
        payload.http_status || '',
        payload.request_id || '',
    ].join('|');
    const now = Date.now();
    const prev = __prksRecentClientErrors.get(key) || 0;
    if ((now - prev) < PRKS_CLIENT_ERROR_DEDUPE_MS) {
        return false;
    }
    __prksRecentClientErrors.set(key, now);
    if (__prksRecentClientErrors.size > PRKS_CLIENT_ERROR_MAX_QUEUE) {
        const oldestKey = __prksRecentClientErrors.keys().next().value;
        __prksRecentClientErrors.delete(oldestKey);
    }
    return true;
}

function prksBuildClientErrorPayload(input) {
    const payload = input && typeof input === 'object' ? input : {};
    const out = {
        kind: prksTrimClientErrorText(payload.kind || 'client_error', 64),
        error_name: prksTrimClientErrorText(payload.error_name || 'Error', 64),
        source: prksSafeClientSource(payload.source || 'client'),
        request_id: prksTrimClientErrorText(payload.request_id || '', 64),
    };
    const line = Number(payload.line);
    if (Number.isInteger(line) && line >= 0) {
        out.line = line;
    }
    const column = Number(payload.column);
    if (Number.isInteger(column) && column >= 0) {
        out.column = column;
    }
    const httpStatus = Number(payload.http_status);
    if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
        out.http_status = httpStatus;
    }
    return out;
}

function prksReportClientError(input) {
    const payload = prksBuildClientErrorPayload(input);
    if (!prksShouldReportClientError(payload)) {
        return;
    }
    fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
    }).catch(() => {});
}

window.prksReportClientError = prksReportClientError;

function prksApiSignal(options) {
    return options && options.signal ? options.signal : undefined;
}

function prksApiErrorOwner(options) {
    const owner = options && (options.errorOwner || options.signal);
    return owner && (typeof owner === 'object' || typeof owner === 'function') ? owner : null;
}

function prksCatalogReadPolicy() {
    const ms = typeof PRKS_REQUEST_BURST_FRESH_MS === 'number' ? PRKS_REQUEST_BURST_FRESH_MS : 1500;
    return { freshForMs: ms };
}

function prksAbortFallback(error) {
    return typeof prksIsAbortError === 'function' && prksIsAbortError(error);
}

/** Parse JSON body when response is OK; otherwise return fallback (same shape callers expect). */
async function prksParseJsonResponse(res, fallback, context = 'request', owner, refusal = null) {
    const requestId = (res && res.headers && res.headers.get('X-Request-ID')) || '';
    if (!res.ok) {
        prksSetApiError(context, refusal || `Request failed (${res.status})`, requestId, owner, res.status, !!refusal);
        prksReportClientError({
            kind: 'api_http_error',
            source: prksApiErrorSource(context),
            http_status: res.status,
            request_id: requestId,
        });
        return fallback;
    }
    try {
        return await res.json();
    } catch (e) {
        prksSetApiError(context, 'Received invalid server response.', requestId, owner);
        prksReportClientError({
            kind: 'api_parse_error',
            error_name: e && e.name ? String(e.name) : 'Error',
            source: prksApiErrorSource(context),
            request_id: requestId,
        });
        return fallback;
    }
}

async function fetchWorks(options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/works', { signal: prksApiSignal(options) }, prksCatalogReadPolicy());
        const data = await prksParseJsonResponse(res, [], 'works', errorOwner);
        return Array.isArray(data) ? data : [];
    } catch (e) {
        if (prksAbortFallback(e)) return [];
        prksSetApiError('works', 'Could not load files.', '', errorOwner);
        prksReportApiClientError('works');
        return [];
    }
}
/**
 * The Folder hierarchy every picker and dashboard reads.
 *
 * The EFFECTIVE hierarchy: a folder created on this device is a real folder,
 * and a picker that could not offer it -- or a dashboard that did not list it
 * -- would make offline creation useless the moment it succeeded.
 */
async function fetchFolders(options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    if (typeof prksEffectiveFolderCatalogue !== 'function') {
        if (options.requireAvailable) throw new Error('Folder catalogue is unavailable.');
        return [];
    }
    try {
        const value = await prksEffectiveFolderCatalogue(undefined, options);
        if (options.withSource) {
            if (!value || !Array.isArray(value.rows)) {
                throw new Error('Folder catalogue is unavailable.');
            }
            return value;
        }
        if (!Array.isArray(value) && options.requireAvailable) {
            throw new Error('Folder catalogue is unavailable.');
        }
        window.prksWorkspaceLookRecords?.('#/folders/', value);
        return Array.isArray(value) ? value : [];
    } catch (e) {
        if (options.requireAvailable) throw e;
        if (prksAbortFallback(e)) return [];
        prksSetApiError('folders', 'Could not load folders.', '', errorOwner);
        prksReportApiClientError('folders');
        return [];
    }
}
/** The Folders with a Tag, as the server has them. A failure is Search's: the two reads are one page. */
async function fetchTaggedFolders(tagName, options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/folders?tag=' + encodeURIComponent(tagName), { signal: prksApiSignal(options) });
        const data = await prksParseJsonResponse(res, [], 'search', errorOwner);
        return Array.isArray(data) ? data : [];
    } catch (e) {
        if (prksAbortFallback(e)) return [];
        prksSetApiError('search', 'Search request failed.', '', errorOwner);
        prksReportApiClientError('search');
        return [];
    }
}

async function fetchFolderDetails(id, options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/folders/' + encodeURIComponent(id), { signal: prksApiSignal(options) });
        return await prksParseJsonResponse(res, null, 'folder-details', errorOwner);
    } catch (e) {
        if (prksAbortFallback(e)) return null;
        prksSetApiError('folder-details', 'Could not load folder details.', '', errorOwner);
        prksReportApiClientError('folder-details');
        return null;
    }
}
async function fetchPersons(options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/persons', { signal: prksApiSignal(options) }, prksCatalogReadPolicy());
        const data = await prksParseJsonResponse(res, [], 'persons', errorOwner);
        return Array.isArray(data) ? data : [];
    } catch (e) {
        if (prksAbortFallback(e)) return [];
        prksSetApiError('persons', 'Could not load people.', '', errorOwner);
        prksReportApiClientError('persons');
        return [];
    }
}
/* `options.coherenceToken`: cache the answer as a server read of that Work
 * generation. Its mark is taken before the request, so a write made since
 * still wins over it. */
async function fetchWorkDetails(id, options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    const marks = typeof prksOfflineReadMark === 'function';
    const caches = marks && options.coherenceToken != null && typeof prksOfflineCacheEntityIfCurrent === 'function';
    try {
        /* Every flight carries a mark that names this Work's pending drop: a
         * read that joins it is cached with it, even when this caller does not cache. */
        let mark = null;
        if (marks) {
            const token = caches ? options.coherenceToken : prksOfflineEntityGeneration('work', id);
            mark = await prksOfflineReadMark({ kind: 'work', id, token });
        }
        const init = { signal: prksApiSignal(options) };
        const path = '/api/works/' + encodeURIComponent(id);
        const res = await (marks ? prksRequest(path, init, { startEvidence: mark }) : prksRequest(path, init));
        if (caches && typeof prksResponseIsShared === 'function' && prksResponseIsShared(res)) {
            mark = typeof prksSharedResponseStart === 'function' ? prksSharedResponseStart(res) : null;
        }
        const work = await prksParseJsonResponse(res, null, 'work-details', errorOwner);
        if (caches && work) void prksOfflineCacheEntityIfCurrent('work', id, work, options.coherenceToken, mark);
        return work;
    } catch (e) {
        if (prksAbortFallback(e)) return null;
        prksSetApiError('work-details', 'Could not load file details.', '', errorOwner);
        prksReportApiClientError('work-details');
        return null;
    }
}
/* Record routes a stored workspace may name: the route read that proves the
 * record still exists, and the durable create that makes its 404 no proof. */
const PRKS_WORKSPACE_RECORD_ROUTES = {
    work: {
        param: 'workId', path: '/api/works/', create: 'CREATE_WORK', kind: 'work',
        effective: (rows, ops, id) => (rows.length ? rows : [prksPendingWorkDetail(prksPendingWorkCreates(ops).find(op => op.entity_id === id))])
            .map(work => prksEffectiveWorkMetadata(work, ops)),
        read: id => ({ validate: value => prksIsWorkKeyValue(value, id) }),
    },
    person: {
        param: 'personId', path: '/api/persons/', create: 'CREATE_PERSON', kind: 'person',
        effective: (rows, ops) => prksEffectivePersonRows(prksEffectivePeople(rows, ops), ops),
        read: id => ({ domain: PRKS_PEOPLE_DOMAIN, validate: value => prksIsPersonKeyValue(value, id) }),
    },
    'folder-detail': {
        param: 'folderId', path: '/api/folders/', create: 'CREATE_FOLDER', kind: 'folder',
        effective: (rows, ops) => prksEffectiveFolders(rows, ops),
        read: id => ({ domain: PRKS_FOLDERS_DOMAIN, validate: value => prksIsFolderShape(value, id) }),
    },
    'playlist-detail': {
        param: 'playlistId', path: '/api/playlists/', create: 'CREATE_PLAYLIST', kind: 'playlist',
        effective: (rows, ops) => prksEffectivePlaylists(rows, ops),
        read: id => ({ domain: PRKS_PLAYLISTS_DOMAIN, validate: value => prksIsPlaylistShape(value, id) }),
    },
    'person-group-detail': {
        param: 'groupId', path: '/api/person-groups/', create: 'CREATE_PERSON_GROUP', kind: 'person-group',
        effective: (rows, ops) => prksEffectivePersonGroups(rows, ops),
        read: id => ({ domain: PRKS_PERSON_GROUPS_DOMAIN, validate: value => prksIsPersonGroupShape(value, id) }),
    },
    'concept-detail': {
        param: 'conceptId', path: '/api/concepts/', create: 'CREATE_CONCEPT', kind: 'concept',
        effective: (rows, ops) => prksEffectiveConcepts(rows, ops),
        read: id => ({ domain: PRKS_CONCEPTS_DOMAIN, validate: value => prksIsConceptShape(value, id) }),
    },
    'position-detail': {
        param: 'positionId', path: '/api/positions/', create: 'CREATE_POSITION', kind: 'position',
        effective: (rows, ops) => prksEffectivePositions(rows, ops),
        read: id => ({ domain: PRKS_POSITIONS_DOMAIN, validate: value => prksIsPositionShape(value, id) }),
    },
    'argument-detail': {
        param: 'argumentId', path: '/api/arguments/', create: 'CREATE_ARGUMENT', kind: 'argument',
        effective: (rows, ops) => prksEffectiveArguments(rows, ops),
        read: id => ({ domain: PRKS_ARGUMENTS_DOMAIN, validate: value => prksIsArgumentShape(value, id) }),
    },
    'note-detail': {
        param: 'noteId', path: '/api/notes/', create: 'CREATE_NOTE', kind: 'note',
        effective: (rows, ops, id) => {
            const note = prksNoteIsGone(ops, id) ? null : prksAcknowledgedNote(rows[0] || null, ops, id);
            return note ? [{ id, title: prksNoteName(prksEffectiveNoteFields(note, ops)) }] : [];
        },
        read: id => ({ domain: PRKS_OFFLINE_DOMAIN_NOTES, validate: value => prksIsNoteShape(value, id) }),
    },
};

/* Research Projects are read through their Vue records service. A Project needs a connection to be created, so no queued create can hide one. */
async function prksWorkspaceProjectGone(id) {
    if (!id || typeof prksReadProjectTitle !== 'function') return false;
    try {
        return (await prksReadProjectTitle(id)) === null;
    } catch (_e) {
        return false;
    }
}

/* Only a server 404 proves a record gone. The offline runtime reads it, so the
 * 404 also drops the cached copy; a cached fallback answers 'cache' and proves nothing. */
async function prksWorkspaceRouteRecordGone(hash, unsyncedCreates) {
    const route = typeof prksParseRoute === 'function' ? prksParseRoute(hash) : null;
    if (route && route.name === 'project-detail') return prksWorkspaceProjectGone(route.params && route.params.projectId);
    const spec = route ? PRKS_WORKSPACE_RECORD_ROUTES[route.name] : null;
    const id = spec && route.params ? route.params[spec.param] : '';
    if (!id || unsyncedCreates.has(spec.create + ':' + id)) return false;
    if (route.name === 'work' && typeof prksResolveWorkLifecycle === 'function') {
        try {
            const lifecycle = await prksResolveWorkLifecycle(id);
            if (lifecycle === 'delete') return true;
            if (lifecycle === 'create') return false;
        } catch (_e) {}
    }
    if (typeof prksOfflineReadEntity !== 'function') return false;
    try {
        const read = await prksOfflineReadEntity(spec.kind, id, spec.path + encodeURIComponent(id), spec.read(id));
        return read.source === 'server' && !read.value;
    } catch (_e) {
        return false;
    }
}

/** The title of the record that `hash` shows, with unsent changes, or null. A tab that is only parked renders nothing that could supply it. */
async function prksWorkspaceRecordTitle(hash) {
    const route = prksParseRoute(hash);
    if (route.name === 'project-detail') return prksReadProjectTitle(route.params.projectId);
    if (route.name === 'saved-view-detail') return (await window.prksSavedViewRecords.get(route.params.viewId))?.name || null;
    const spec = PRKS_WORKSPACE_RECORD_ROUTES[route.name];
    const id = spec ? route.params[spec.param] : '';
    if (!id) return null;
    // The queue first: a change that is sent during the read is then in at least one of the two.
    const ops = await prksDurableOperationsOrNone();
    const read = await prksOfflineReadEntity(spec.kind, id, spec.path + encodeURIComponent(id), spec.read(id))
        .catch(() => null);
    const record = spec.effective(read && read.value ? [read.value] : [], ops, id).find(row => row && row.id === id);
    return record ? record.title || record.name || prksPersonCanonicalName(record) || null : null;
}

/** The routes in `hashes` whose record was deleted. An unreachable server proves nothing, so it keeps them. */
async function prksWorkspaceMissingRoutes(hashes) {
    const list = Array.isArray(hashes) ? hashes.map(String) : [];
    const ops = typeof prksReadDurableOperations === 'function' ? await prksReadDurableOperations() : null;
    /* An unsynced create answers 404, so without the queue no 404 proves a deletion. */
    if (!ops) return [];
    const unsyncedCreates = new Set();
    for (const op of ops) {
        if (op && /^CREATE_/.test(op.operation) && op.status !== 'acknowledged') {
            unsyncedCreates.add(op.operation + ':' + op.entity_id);
        }
    }
    const gone = await Promise.all(list.map(function (hash) {
        return prksWorkspaceRouteRecordGone(hash, unsyncedCreates);
    }));
    return list.filter(function (_hash, i) {
        return gone[i];
    });
}


async function fetchPersonDetails(id, options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/persons/' + encodeURIComponent(id), { signal: prksApiSignal(options) });
        return await prksParseJsonResponse(res, null, 'person-details', errorOwner);
    } catch (e) {
        if (prksAbortFallback(e)) return null;
        prksSetApiError('person-details', 'Could not load person details.', '', errorOwner);
        prksReportApiClientError('person-details');
        return null;
    }
}
async function fetchPersonGroups(options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/person-groups', { signal: prksApiSignal(options) }, prksCatalogReadPolicy());
        const data = await prksParseJsonResponse(res, [], 'person-groups', errorOwner);
        return Array.isArray(data) ? data : [];
    } catch (e) {
        if (prksAbortFallback(e)) return [];
        prksSetApiError('person-groups', 'Could not load groups.', '', errorOwner);
        prksReportApiClientError('person-groups');
        return [];
    }
}
/** The message for a search past a server limit, or null for any other answer. */
async function prksSearchRefusal(res) {
    if (res.status !== 400) return null;
    const body = await res.json().catch(() => null);
    switch (body && body.code) {
        case 'QUERY_TOO_LONG': return prksI18n.t('search.tooLong');
        case 'QUERY_TOO_COMPLEX': return prksI18n.t('search.tooComplex');
        default: return null;
    }
}
/** The first `limit` free Notes that a search with bangs finds. */
async function fetchFoundFreeNotes(query, limit, options = {}) {
    const errorOwner = prksApiErrorOwner(options);
    try {
        const res = await prksRequest('/api/search/notes?' + new URLSearchParams({ q: query, kind: 'note', limit: String(limit) }), { signal: prksApiSignal(options) });
        const data = await prksParseJsonResponse(res, null, 'search', errorOwner);
        return Array.isArray(data?.notes) ? data.notes : [];
    } catch (e) {
        if (prksAbortFallback(e)) return [];
        prksSetApiError('search', 'Search request failed.', '', errorOwner);
        prksReportApiClientError('search');
        return [];
    }
}

async function fetchSearch(query, tagName, options = {}) {
    const author = options.author != null ? String(options.author).trim() : '';
    const publisher =
        options.publisher != null ? String(options.publisher).trim() : '';
    const onPaper = options.copy_kind === 'paper';
    const place = onPaper && options.copy_place != null ? String(options.copy_place).trim() : '';
    const any = options.any != null ? String(options.any).trim() : '';
    const signal = prksApiSignal(options);
    const errorOwner = prksApiErrorOwner(options);
    if (tagName) {
        try {
            const params = new URLSearchParams();
            params.set('tag', tagName);
            if (author) params.set('author', author);
            if (publisher) params.set('publisher', publisher);
            if (onPaper) params.set('copy_kind', 'paper');
            if (place) params.set('copy_place', place);
            if (any && (any === '1' || any.toLowerCase() === 'true' || any.toLowerCase() === 'yes')) {
                params.set('any', '1');
            }
            const res = await prksRequest('/api/search?' + params.toString(), { signal: signal });
            const data = await prksParseJsonResponse(res, [], 'search', errorOwner);
            return Array.isArray(data) ? data : [];
        } catch (e) {
            if (prksAbortFallback(e)) return [];
            prksSetApiError('search', 'Search request failed.', '', errorOwner);
            prksReportApiClientError('search');
            return [];
        }
    }
    const q = (query || '').trim();
    if (!q && !author && !publisher && !onPaper) return [];
    try {
        const params = new URLSearchParams();
        if (q) params.set('q', q);
        if (author) params.set('author', author);
        if (publisher) params.set('publisher', publisher);
        if (onPaper) params.set('copy_kind', 'paper');
        if (place) params.set('copy_place', place);
        if (any && (any === '1' || any.toLowerCase() === 'true' || any.toLowerCase() === 'yes')) {
            params.set('any', '1');
        }
        const url = '/api/search?' + params.toString();
        const res = await prksRequest(url, { signal: signal });
        const data = await prksParseJsonResponse(res, [], 'search', errorOwner, await prksSearchRefusal(res));
        return Array.isArray(data) ? data : [];
    } catch (e) {
        if (prksAbortFallback(e)) return [];
        prksSetApiError('search', 'Search request failed.', '', errorOwner);
        prksReportApiClientError('search');
        return [];
    }
}
async function fetchTags(options = {}) {
    if (!options.usage && typeof prksReadTagsIndex === 'function') {
        try {
            const result = await prksReadTagsIndex(options);
            if (options.requireAvailable && (!result || !Array.isArray(result.value))) {
                throw new Error('Tag catalogue is unavailable.');
            }
            const rows = result && Array.isArray(result.value) ? result.value : [];
            return options.withSource ? { rows, source: result && result.source || 'unavailable' } : rows;
        } catch (error) {
            if (options.requireAvailable) throw error;
            return options.withSource ? { rows: [], source: 'unavailable' } : [];
        }
    }
    const errorOwner = prksApiErrorOwner(options);
    const params = new URLSearchParams();
    if (options.usage) params.set('usage', '1');
    const q = params.toString() ? '?' + params.toString() : '';
    try {
        const res = await prksRequest('/api/tags' + q, { signal: prksApiSignal(options) },
            options.fresh ? { dedupe: false } : prksCatalogReadPolicy());
        if (options.requireAvailable) {
            if (!res.ok) throw new Error('Tag catalogue is unavailable.');
            const result = await res.json();
            if (!Array.isArray(result)) throw new Error('Invalid tag catalogue.');
            return options.withSource ? { rows: result, source: 'network' } : result;
        }
        /* A source-aware caller must distinguish valid [] from the parse
         * helper's failure fallback. Keep [] for legacy array callers but
         * use null as the provenance-aware sentinel on malformed HTTP 200. */
        const data = await prksParseJsonResponse(res, options.withSource ? null : [], 'tags', errorOwner);
        const valid = Array.isArray(data);
        const rows = valid ? data : [];
        return options.withSource
            ? { rows, source: res.ok && valid ? 'network' : 'unavailable' }
            : rows;
    } catch (e) {
        if (options.requireAvailable) throw e;
        const fallback = options.withSource ? { rows: [], source: 'unavailable' } : [];
        if (prksAbortFallback(e)) return fallback;
        prksSetApiError('tags', 'Could not load tags.', '', errorOwner);
        prksReportApiClientError('tags');
        return fallback;
    }
}

/**
 * Coherence for a Files for Processing import, called by the Vue Processing
 * records after every import that was sent. Importing commits a brand-new
 * canonical Work in one request: it is always filed into a folder (the
 * requested one, else "Uncategorized") and can carry staged Author/Editor
 * roles, so this boundary owes the same coherence the /api/works create path
 * publishes.
 */
function prksMarkProcessingImportChanged() {
    prksMarkFoldersDomainChanged();
    prksMarkPeopleDomainChanged();
    prksMarkPersonGroupsDomainChanged();
    // A citation import makes Tags of keywords.
    if (typeof prksOfflineMarkTagsChanged === 'function') prksOfflineMarkTagsChanged();
    // A new Work enters the stable catalog and the top of Recently added, but
    // NOT Recent -- its last_opened_at is still NULL.
    prksMarkWorksBrowseChanged();
    prksMarkRecentlyAddedChanged();
}


let __prksAppSettingsPromise = null;

function prksSetAnnotationAuthorCache(v) {
    window.__prksAnnotationAuthor = (v == null ? '' : String(v)).trim();
}

/** BibTeX field inclusion map from GET/PATCH /api/settings; keys omitted default to included. */
function prksSetBibtexExportFieldsCache(obj) {
    window.__prksBibtexExportFields = obj && typeof obj === 'object' ? { ...obj } : {};
}

let __prksCitationStyleClock = 0;
let __prksCitationStyleAt = 0;

/**
 * The Library's default citation style id from GET/PATCH /api/settings (read by the Vue citation formatter).
 * A read passes the clock value it started at: it never replaces a style set since.
 */
function prksSetCitationStyleCache(style, started) {
    const at = started || ++__prksCitationStyleClock;
    if (at < __prksCitationStyleAt) return;
    __prksCitationStyleAt = at;
    const next = typeof style === 'string' ? style : '';
    if (window.__prksCitationStyle === next) return;
    window.__prksCitationStyle = next;
    // Vue citation previews follow the Library style through this event.
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('prks:citation-style-change'));
    }
}

/** Display name for new PDF annotations; empty → "You". Synced on the server for all devices. */
function getPrksAnnotationAuthor() {
    const v = (typeof window.__prksAnnotationAuthor === 'string' ? window.__prksAnnotationAuthor : '').trim();
    return v || 'You'; // i18n-exempt: stored annotation author
}

function prksLoadAppSettings() {
    if (__prksAppSettingsPromise) return __prksAppSettingsPromise;
    __prksAppSettingsPromise = prksRequest('/api/settings')
        .then((r) => {
            if (!r.ok) throw new Error('settings read failed');
            return r.json();
        })
        .then((data) => {
            prksSetAnnotationAuthorCache(
                data && typeof data.annotation_author === 'string' ? data.annotation_author.trim() : '',
            );
            if (data && typeof data.bibtex_export_fields === 'object' && data.bibtex_export_fields !== null) {
                prksSetBibtexExportFieldsCache(data.bibtex_export_fields);
            }
            if (data && typeof data.citation_style === 'string') prksSetCitationStyleCache(data.citation_style);
            // Settings views that started from a failed read take the saved values from here.
            if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('prks:app-settings-read', { detail: data }));
            }
            return data;
        })
        .catch(() => {
            /* A failed read is not kept, so the next caller reads again. */
            __prksAppSettingsPromise = null;
            prksSetAnnotationAuthorCache('');
            return {};
        });
    return __prksAppSettingsPromise;
}

/** Reads the Library's default citation style again. Rejects when the settings cannot be read. */
async function prksRefreshCitationStyle() {
    const started = ++__prksCitationStyleClock;
    const res = await prksRequest('/api/settings');
    if (!res.ok) throw new Error('settings read failed');
    const data = await res.json();
    if (data && typeof data.citation_style === 'string') prksSetCitationStyleCache(data.citation_style, started);
}

async function prksPatchAppSettings(partial) {
    const res = await prksRequest('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not save settings.');
    if (data && typeof data.annotation_author === 'string') {
        prksSetAnnotationAuthorCache(data.annotation_author);
    }
    if (data && typeof data.bibtex_export_fields === 'object' && data.bibtex_export_fields !== null) {
        prksSetBibtexExportFieldsCache(data.bibtex_export_fields);
    }
    if (data && typeof data.citation_style === 'string') prksSetCitationStyleCache(data.citation_style);
    return data;
}

async function prksReindexPdfText() {
    const res = await prksRequest('/api/works/reindex-pdf-text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Could not rebuild PDF text index.'), { status: res.status });
    return data;
}

// The reviewed raw-fetch backup routes are Library mutations: they carry the
// epoch the request coordinator adds to the others (§10.4).
async function prksBackupEpochHeaders(headers) {
    const epoch = await window.prksLibraryEpochHeaders();
    return Object.assign({}, headers, epoch);
}

function prksNoteBackupEpoch(res) {
    window.prksNoteLibraryEpoch(res);
    return res;
}

async function prksStartBackupProgress(signal, withoutRecordings = false) {
    const res = prksNoteBackupEpoch(await fetch('/api/backups/progress', {
        method: 'POST',
        headers: await prksBackupEpochHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ without_recordings: withoutRecordings }),
        signal,
    }));
    if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Backup could not be created.');
    }
    return res.body.getReader();
}

async function prksStageBackup(file) {
    const res = prksNoteBackupEpoch(await fetch('/api/backups/stage', {
        method: 'POST',
        headers: await prksBackupEpochHeaders({ 'Content-Type': 'application/octet-stream' }),
        body: file,
    }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Backup could not be verified. Current PRKS data was not changed.');
    return data;
}

async function prksRestoreBackup(token) {
    const headers = await prksBackupEpochHeaders({ 'Content-Type': 'application/json' });
    let res;
    try {
        res = prksNoteBackupEpoch(await fetch('/api/backups/restore', {
            method: 'POST',
            headers,
            body: JSON.stringify({ token, confirm: 'RESTORE' }),
        }));
    } catch (error) {
        // The answer is lost, not the restore: it may have finished.
        error.unconfirmed = true;
        throw error;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const error = new Error(data.error || 'Restore failed. Current PRKS data was not changed.');
        error.reason = data.reason;
        // A refusal names its reason; without one the server or a proxy gave up on a restore that may have finished.
        error.unconfirmed = res.status >= 500 && !data.reason;
        throw error;
    }
    return data;
}

/**
 * Infer pdf vs video for UI. Any Work may have a source_url as a link, so it tells nothing about the kind.
 */
function prksInferWorkSourceKind(work) {
    if (!work || typeof work !== 'object') return '';
    const sk = String(work.source_kind || '').trim().toLowerCase();
    if (sk === 'video') return 'video';
    if (sk === 'pdf') return 'pdf';
    const fp = String(work.file_path || '').trim();
    if (fp) return 'pdf';
    return sk;
}

/**
 * What Edit metadata edits: the kind of the source, but 'reader' for a source
 * whose player also shows books. Its file has the fields of a publication.
 */
function prksWorkFormKind(work) {
    const kind = prksInferWorkSourceKind(work);
    return kind === 'video' && window.prksVideoSites?.videoKeepsDocType(work.provider) ? 'reader' : kind;
}

/**
 * Marker on errors already surfaced by an offline mutation guard, so call
 * sites can skip a second, duplicate alert.
 */
function prksOfflineWasGuardRefusal(err) {
    return !!(err && err.prksOfflineRefused === true);
}

/**
 * One message per refusal the Folder families can produce.
 * `action` is the message key for any other failure.
 */
function prksFolderSaveMessage(error, action) {
    switch (error && error.prksLocalStoreCode) {
        case 'scope_busy':
            return prksI18n.t('localSave.folder.scopeBusy');
        case 'entity_deleted':
            return prksI18n.t('localSave.folder.deleted');
        case 'dependency_failed':
            return String(error.message || prksI18n.t('localSave.dependencyFailed'));
        case 'invalid_envelope':
        case 'invalid_base':
            return String(error.message || prksI18n.t('localSave.folder.invalid'));
        default:
            return prksI18n.t(action);
    }
}

/**
 * Which folder a Work is in, durably.
 *
 * `addWorkToFolder` and `patchWorkFolder` are the same operation seen from two
 * ends -- a Work is in at most ONE folder, so filing, moving and clearing all
 * set the same scalar. Both names are kept so their callers do not change.
 */
/**
 * `title` names the Folder where the queue shows this change. With
 * `unlessThere`, a file that is in the Folder already stays as it is, and the
 * answer is false.
 */
async function prksFileWorkInFolder(workId, folderIdOrNull, still, title, unlessThere) {
    const observed = await prksAcknowledgedWorkFolder(workId);
    const step = { kind: 'folder', id: workId, after: folderIdOrNull == null ? '' : String(folderIdOrNull) };
    /* The Work-panel handler's session fence. A failed check is a stale
     * no-op, not an unprepared base: the panel may have moved on while this
     * read was in flight. This wrapper owns that check. The durable setter
     * does not. */
    if (typeof still === 'function' && !still()) return;
    if (!observed) {
        /* Unknown is not empty: without the revision this filing was measured
         * against, it would have to guess 0 and could silently overwrite
         * wherever another device had filed it. */
        const err = new Error(
            'This file cannot be moved offline yet. Open it once while connected to PRKS '
            + 'so its synchronization state is prepared.');
        err.prksFolderUnavailable = true;
        throw err;
    }
    /* Asked for before the write and awaited after it: the queue answers in order, and the write does not wait. */
    const before = window.prksValueBeforeChange?.(step, observed.folder_id);
    if (unlessThere && (await before)?.before === step.after) return false;
    try {
        step.revision = observed.revision;
        step.saved = await prksSetWorkFolderDurably(
            workId, step.after, observed, title ? { folder: { title } } : null);
    } catch (error) {
        throw new Error(prksFolderSaveMessage(error, 'localSave.folder.failed.moveFile'));
    }
    if (typeof prksShowPendingWorkPlacement === 'function') prksShowPendingWorkPlacement(workId, 'folder');
    Object.assign(step, await before);
    const key = !step.after ? 'undo.change.folderNone' : (title ? 'undo.change.folder' : 'undo.change.folderUnnamed');
    window.prksShowChange?.({
        text: window.prksI18n.t(key, { count: 1, target: title }), target: title, steps: [step],
    });
}

async function addWorkToFolder(folderId, workId, still, title) {
    return prksFileWorkInFolder(workId, folderId, still, title);
}

async function patchWorkFolder(workId, folderIdOrNull, still, title, unlessThere) {
    return prksFileWorkInFolder(workId, folderIdOrNull, still, title, unlessThere);
}

/**
 * Create a folder durably, under an id this device mints.
 *
 * No connectivity guard: the folder is real the moment it is written, and
 * anything filed into it is ordered behind its creation by the generic
 * dependency mechanism. Title uniqueness within a parent stays canonical --
 * only the server sees the whole hierarchy.
 */
async function createFolder(title, description = '', options = {}) {
    const parentIdRaw = options && Object.prototype.hasOwnProperty.call(options, 'parent_id')
        ? options.parent_id
        : '';
    const parentId = parentIdRaw == null ? '' : String(parentIdRaw).trim();
    try {
        const created = await prksCreateFolderDurably({
            title: (title || '').trim() || 'Untitled Folder', // i18n-exempt: the stored default title
            description: (description || '').trim(),
            parent_id: parentId,
            private_notes: '',
        });
        return created.entity_id;
    } catch (error) {
        throw new Error(prksFolderSaveMessage(error, 'localSave.folder.failed.create'));
    }
}

/**
 * Edit a folder's fields durably, sending only what changed.
 *
 * The three concepts stay apart, exactly as the Person editor keeps them: the
 * `updates` are the draft, the acknowledged base comes from the cache and the
 * revisions projection, and the difference is measured against what the caller
 * was SHOWING. Sending every field would let one syncing field refuse the whole
 * form.
 *
 * `shown` is what the editor opened on. A field that holds another value by now
 * throws `changed_elsewhere` with that value as `current`.
 */
async function patchFolder(folderId, updates, options) {
    const draft = {};
    Object.keys(updates || {}).forEach(function (field) {
        if ((PRKS_FOLDER_FIELDS || []).indexOf(field) === -1) return;
        const value = updates[field];
        draft[field] = value == null || value === false ? '' : String(value);
    });
    if (!Object.keys(draft).length) return;
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    const base = await prksAcknowledgedFolderBase(folderId, ops);
    if (!base) {
        const err = new Error(
            'This folder cannot be edited offline yet. Open it once while connected to PRKS '
            + 'so its synchronization state is prepared.');
        err.prksFolderUnavailable = true;
        throw err;
    }
    const shown = (options && options.shown) || {};
    const pending = prksPendingFolderFieldValues(ops, folderId);
    for (const field of Object.keys(draft)) {
        const current = pending.has(field) ? pending.get(field) : base[field].value;
        if (typeof shown[field] === 'string' && shown[field] !== current && draft[field] !== current) {
            throw Object.assign(new Error(prksI18n.t('folders.edit.changedElsewhere', { current: current })),
                { code: 'changed_elsewhere', field: field, current: current });
        }
    }
    const changes = prksDirtyFolderFields(folderId, draft, base, ops);
    if (!Object.keys(changes).length) return;
    const expected = {};
    Object.keys(changes).filter(field => typeof shown[field] === 'string').forEach(function (field) {
        const own = ops.find(op => op && op.operation === 'SET_FOLDER_FIELD' && op.entity_id === folderId &&
            op.payload.field === field && op.status !== 'acknowledged');
        expected[field] = own ? own.op_id : null;
    });
    try {
        await prksSaveFolderFieldsDurably(folderId, changes, base, expected);
    } catch (error) {
        // Another tab changed the queued edit since `ops` was read: measure again.
        if (error && error.prksBusyForeign) return patchFolder(folderId, updates, options);
        throw new Error(prksFolderSaveMessage(error, 'localSave.folder.failed.save'));
    }
}

async function mergeTags(sourceTagId, targetTagId) {
    if (typeof prksMergeTagDurably !== 'function') {
        throw new Error('Tag merge is not available.');
    }
    try {
        await prksMergeTagDurably(sourceTagId, targetTagId);
    } catch (error) {
        if (typeof prksTagVocabularyMessage === 'function') {
            throw new Error(prksTagVocabularyMessage(error, 'merge'));
        }
        throw error;
    }
    return { status: 'queued' };
}

/** Folder deletion, durably. The empty-only rule stays server-enforced. */
async function deleteFolderCanonical(folderId, label) {
    /* A tombstone, not a destruction: nothing acknowledged is discarded, so a
     * server that refuses -- a folder holding files or subfolders is protected
     * -- restores it by doing nothing. */
    try {
        await prksDeleteFolderDurably(folderId, label);
    } catch (error) {
        throw new Error(prksFolderSaveMessage(error, 'localSave.folder.failed.delete'));
    }
    return { status: 'deleted' };
}

/* Folder-Tag membership is durable: conflict unit (folder, tag), same shape as
 * Work-Tag. The right-panel editor is the ordinary UI path; these wrappers
 * remain for call sites and tests and enqueue through the same store API. */
async function prksEnqueueFolderTag(folderId, tagId, present, knownTag) {
    if (!window.prksSync || !prksSync.store || typeof prksSync.store.coalesceFolderTag !== 'function') {
        throw new Error('Local sync store is not available.');
    }
    if (typeof prksReadFolderTagOptions !== 'function' || typeof prksFolderTagBase !== 'function') {
        throw new Error('Folder Tag sync is not available.');
    }
    const optionsResult = await prksReadFolderTagOptions(folderId);
    if (!optionsResult || !optionsResult.value) {
        const err = new Error(
            'Tag editing not available offline for this Folder yet. Connect once and open the Tags panel to prepare it.'
        );
        err.prksFolderTagUnavailable = true;
        throw err;
    }
    let tag = knownTag || null;
    if (!tag && typeof prksReadTagsIndex === 'function') {
        const catalog = await prksReadTagsIndex();
        const rows = catalog && Array.isArray(catalog.value) ? catalog.value : [];
        tag = rows.find((t) => t && String(t.id) === String(tagId)) || null;
    }
    if (present && !tag) {
        throw new Error('Could not resolve that Tag locally.');
    }
    if (!tag) {
        tag = { id: tagId, name: '', color: null, aliases: [] };
    }
    const base = prksFolderTagBase(optionsResult.value, tagId);
    await prksSync.store.coalesceFolderTag(
        folderId, tagId, present, base.present, base.revision, tag
    );
    if (typeof prksSync.changed === 'function') prksSync.changed();
    return { status: present ? 'added' : 'removed' };
}

async function addTagToFolder(folderId, tagId, knownTag) {
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const entity = focused && focused.getEntity ? focused.getEntity('folder') : null;
    const editor = focused && focused.getResource ? focused.getResource('folderTagEditor') : null;
    if (
        focused &&
        entity &&
        String(entity.id) === String(folderId) &&
        editor &&
        typeof prksFolderTagEdit === 'function'
    ) {
        await prksFolderTagEdit(focused, tagId, true, knownTag);
        return { status: 'added' };
    }
    return prksEnqueueFolderTag(folderId, tagId, true, knownTag);
}

async function removeTagFromFolder(folderId, tagId) {
    const focused = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    const entity = focused && focused.getEntity ? focused.getEntity('folder') : null;
    const editor = focused && focused.getResource ? focused.getResource('folderTagEditor') : null;
    if (
        focused &&
        entity &&
        String(entity.id) === String(folderId) &&
        editor &&
        typeof prksFolderTagEdit === 'function'
    ) {
        await prksFolderTagEdit(focused, tagId, false);
        return { status: 'removed' };
    }
    return prksEnqueueFolderTag(folderId, tagId, false);
}

async function bulkUpdateWorks(payload) {
    const offline = window.prksI18n.t('bulk.offline');
    if (typeof prksOfflineGuardMutation === 'function' && prksOfflineGuardMutation(offline)) {
        const err = new Error(offline);
        err.prksOfflineRefused = true;
        throw err;
    }
    const res = await prksRequest('/api/works/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
    }).catch(() => {
        throw new Error(window.prksI18n.t('bulk.noAnswer'));
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        // A refusal says what is wrong with the choice. A server fault says nothing to the user.
        const refusal = res.status < 500 && data && data.error;
        const err = new Error(refusal || window.prksI18n.t('bulk.updateFailed'));
        err.httpStatus = res.status;
        throw err;
    }
    if (typeof prksOfflineMarkEntityChanged === 'function' && Array.isArray(payload && payload.work_ids)) {
        payload.work_ids.forEach(function (workId) {
            prksOfflineMarkEntityChanged('work', workId);
            if (['add_tags', 'remove_tags'].includes(payload.action)) prksOfflineMarkEntityChanged('work-tag-options', workId);
        });
    }
    // A cached Person's Work cards display status, so a bulk status change
    // stales them. The other bulk actions -- move_folder, add_tags,
    // remove_tags -- are NOT on those cards and deliberately leave the People
    // cache alone.
    if (payload && payload.action === 'set_status') {
        prksMarkPeopleDomainChanged();
        // Folder Work cards render status too.
        prksMarkFoldersDomainChanged();
        prksMarkWorkBrowseDisplayChanged();
    }
    // Moving files changes both Folder details and every folders:index count.
    if (payload && payload.action === 'move_folder') {
        prksMarkFoldersDomainChanged();
        prksMarkRecentlyAddedChanged();
    }
    return data;
}

/**
 * The Concept vocabulary a user should see: what this device holds, with every
 * unsynchronized intent applied. A Concept created here is real, so it is
 * pickable as a parent before any server has heard of it.
 */
async function fetchConcepts() {
    if (typeof prksEffectiveConceptCatalogue !== 'function') return [];
    try { return await prksEffectiveConceptCatalogue() || []; }
    catch (_e) { return []; }
}

/**
 * The same vocabulary right after a Research Note is saved. The server indexes
 * the note later, so this answer can hold old mention counts: it stays out of
 * the offline cache.
 */
async function fetchConceptsAfterNoteSave() {
    try {
        const res = await prksRequest('/api/concepts', {}, { dedupe: false });
        const rows = res && res.ok ? await res.json() : null;
        return Array.isArray(rows) ? await prksEffectiveConceptRows(rows) : [];
    } catch (_e) { return []; }
}

/**
 * Concept read models span many canonical records: renaming one Concept changes
 * its own detail, the Concept index, and every cached relative that displays its
 * name, while a parent change moves subconcept lists and counts on both sides.
 * Per-entity invalidation cannot express that, so a successful Concept mutation
 * invalidates the whole Concepts offline domain at this canonical boundary --
 * independent of the current route, focused pane, ctx generation, or panel
 * ownership. Canonical success alone controls coherence. See AGENTS.md
 * "Offline / PWA".
 */
function prksMarkConceptsDomainChanged() {
    if (typeof prksOfflineMarkConceptsChanged !== 'function') return null;
    return prksOfflineMarkConceptsChanged();
}

/**
 * Coherence hook for EVERY acknowledged canonical Work-title change, wherever
 * the edit surface lives (the metadata editor, the Playlist inline video
 * rename, anything added later). A cached Concept detail lists the titles of
 * the Works that mention it, so a renamed Work stales the Concept read model
 * even though no Concept record changed. Routing every title save through one
 * helper is what stops a new title-edit surface from silently reopening that
 * hole. Returns the Work's coherence token so the caller can still gate a
 * follow-up complete Work GET.
 */
/**
 * Coherence hook for a canonical change to the Arguments read model. That model
 * is the widest in PRKS: an Argument/Stance embeds its targets' Position and
 * Argument names, its source Works' titles AND those Works' Author names and
 * credit names, its incoming responses, and its research-note mentions. So a
 * lot of canonical callers outside `arguments` itself invalidate this domain --
 * each documented in AGENTS.md with the field it can stale. Stances live here
 * too: they are Arguments with `kind: 'stance'`, not a separate domain.
 */
function prksMarkArgumentsDomainChanged() {
    if (typeof prksOfflineMarkArgumentsChanged !== 'function') return null;
    return prksOfflineMarkArgumentsChanged();
}

/** Graph dependencies are separate from the entity-detail coherence domains. */
function prksMarkResearchGraphCoreChanged() {
    // Start both invalidations synchronously; never await the first sweep.
    const core = typeof prksOfflineMarkResearchGraphCoreChanged === 'function'
        ? prksOfflineMarkResearchGraphCoreChanged() : null;
    prksMarkResearchGraphPeopleChanged();
    return core;
}

function prksMarkResearchGraphPeopleChanged() {
    return typeof prksOfflineMarkResearchGraphPeopleChanged === 'function'
        ? prksOfflineMarkResearchGraphPeopleChanged() : null;
}

/**
 * Coherence hook for a canonical change to the People read model. A cached
 * Person carries full Work-card summaries for every Work it is linked to, the
 * role assignments themselves, and its Group memberships -- so Work metadata,
 * Work-role and Group mutations all stale it, not just Person edits. See
 * AGENTS.md for the dependency table and the deliberate exclusions.
 */
function prksMarkPersonGroupsDomainChanged() {
    if (typeof prksOfflineMarkPersonGroupsChanged !== 'function') return null;
    return prksOfflineMarkPersonGroupsChanged();
}

function prksMarkPlaylistsDomainChanged() {
    if (typeof prksOfflineMarkPlaylistsChanged !== 'function') return null;
    return prksOfflineMarkPlaylistsChanged();
}

/* ---------------------------------------------------------------------------
 * Browse-projection coherence.
 *
 * Three independent domains, one semantic helper each. Components must call
 * these rather than touching list keys directly: when offline mutations land,
 * the sync coordinator needs ONE place to change "discard the projection" into
 * "apply the pending operation to it optimistically". A scattered
 * deleteList('works-browse:index') would have to be rewritten everywhere.
 * See docs/agent-rules/offline-browse-protocol.md.
 * ------------------------------------------------------------------------ */

/** The stable Work catalog behind #/progress, #/types and #/types/:type. */
function prksMarkWorksBrowseChanged() {
    if (typeof prksOfflineMarkWorksBrowseChanged !== 'function') return null;
    return prksOfflineMarkWorksBrowseChanged();
}

/** #/recent -- top-N by last_opened_at. Deliberately separate so that merely
 *  OPENING a Work does not cost the other browse caches. */
function prksMarkRecentChanged() {
    if (typeof prksOfflineMarkRecentChanged !== 'function') return null;
    return prksOfflineMarkRecentChanged();
}

/** Home -> Recently added -- top-N by created_at. */
function prksMarkRecentlyAddedChanged() {
    if (typeof prksOfflineMarkRecentlyAddedChanged !== 'function') return null;
    return prksOfflineMarkRecentlyAddedChanged();
}

/**
 * Every browse projection that embeds a Work's rendered card fields. Work
 * cards in all three show title, status, doc type, credit line, year and file
 * size, so a display change stales all three -- but an *open* (Recent only) and
 * a *create* (Recently added + catalog) deliberately do not come through here.
 */
function prksMarkWorkBrowseDisplayChanged() {
    prksMarkWorksBrowseChanged();
    prksMarkRecentChanged();
    prksMarkRecentlyAddedChanged();
}

/**
 * Coherence hook for the Folders read model. Both cached Folder surfaces live
 * in one domain because Folder relationships are never local to a single
 * Folder: moving a Work changes two Folder details AND both `work_count`s in
 * `folders:index`, and reparenting changes the hierarchy for every ancestor.
 * A cached Folder detail also embeds whole Work cards, so Work display changes
 * stale it too -- see docs/agent-rules/offline-folder-tag-coherence.md.
 */
function prksMarkFoldersDomainChanged() {
    if (typeof prksOfflineMarkFoldersChanged !== 'function') return null;
    return prksOfflineMarkFoldersChanged();
}

function prksMarkPeopleDomainChanged() {
    if (typeof prksOfflineMarkPeopleChanged !== 'function') return null;
    return prksOfflineMarkPeopleChanged();
}

/**
 * Every canonical change to a Work's *displayed* metadata. A Work title shows
 * in cached Concept mentions and cached Argument sources/mentions, and a cached
 * Person embeds whole Work cards (title, status, doc type, year, author text,
 * thumbnail metadata, file size). Graph Work nodes also consume title/doc_type,
 * so the same conservative save hook invalidates both projection snapshots.
 */
function prksMarkWorkTitleChanged(workId) {
    const token =
        typeof prksOfflineMarkEntityChanged === 'function'
            ? prksOfflineMarkEntityChanged('work', workId)
            : null;
    prksMarkConceptsDomainChanged();
    prksMarkArgumentsDomainChanged();
    prksMarkPeopleDomainChanged();
    // A cached Playlist detail renders each item's title, author_text and
    // published_date, so a metadata save can stale it. This helper is already
    // deliberately conservative (a date-only edit invalidates Concepts too),
    // and routing Playlists through it is what makes the Playlist inline Work
    // rename inherit the dependency without its own hook.
    prksMarkPlaylistsDomainChanged();
    // A cached Folder detail renders the same Work cards (title, status, doc
    // type, year, credit line, file size), so this conservative hook covers
    // Folders for exactly the same reason it covers Playlists.
    prksMarkFoldersDomainChanged();
    // Every browse projection embeds the same Work card (title, status, doc
    // type, credit line, year, file size), so a display change stales all
    // three. An *open* and a *create* deliberately do not come through here.
    prksMarkWorkBrowseDisplayChanged();
    prksMarkResearchGraphCoreChanged();
    return token;
}

/**
 * Coherence hook for every Work-role surface (link, unlink, credit-name edit).
 *
 * People is staled by EVERY role type: the People index carries
 * `assigned_roles`, a cached Person lists the Work with its role_type/
 * order_index/credit_name, and the server may append a non-empty credit name to
 * `persons.aliases` -- which feeds Person display and People search. Arguments
 * is staled only by Author changes, because a cached Argument source lists just
 * that Work's Authors. Routing every role surface through one helper is what
 * stops a new one from silently reopening either gap.
 */
/** Everything OTHER than the Work record that a role change stales. The
 *  offline runtime owns the rule, so its role ACK reconciler marks its own
 *  domains. */
function prksMarkWorkRoleDependenciesChanged(roleType) {
    if (typeof prksOfflineMarkWorkRoleDependenciesChanged !== 'function') return;
    prksOfflineMarkWorkRoleDependenciesChanged(roleType);
}

function prksMarkWorkRoleChanged(workId, roleType) {
    const token =
        typeof prksOfflineMarkEntityChanged === 'function'
            ? prksOfflineMarkEntityChanged('work', workId)
            : null;
    prksMarkWorkRoleDependenciesChanged(roleType);
    return token;
}

/* --- Durable Concept mutations --------------------------------------------
 * Every production Concept write goes through these, so there is exactly one
 * boundary per operation. None of them guards connectivity: a Concept change
 * is a semantic operation with a revision and a defined conflict, so it is
 * written to the durable queue and is as real offline as online.
 *
 * What a caller can still be told is that the BASE is unknown -- a Concept this
 * device has never read has no revision to measure an edit against, and
 * guessing would silently overwrite whatever another device wrote. That is a
 * different refusal from "no connection", and it is the only one this layer
 * makes. */
function prksConceptSaveMessage(error, action) {
    switch (error && error.prksLocalStoreCode) {
        case 'scope_busy':
            return prksI18n.t('localSave.concept.scopeBusy');
        case 'entity_deleted':
            return prksI18n.t('localSave.concept.deleted');
        case 'dependency_failed':
            return String(error.message || prksI18n.t('localSave.dependencyFailed'));
        case 'invalid_envelope':
        case 'invalid_base':
            return String(error.message || prksI18n.t('localSave.concept.invalid'));
        default:
            return prksI18n.t(action);
    }
}

function prksConceptBaseUnavailable() {
    const err = new Error(
        'This concept cannot be edited offline yet. Open it once while connected to '
        + 'PRKS so its synchronization state is prepared.');
    err.prksConceptUnavailable = true;
    return err;
}

/**
 * Create a Concept durably, under an id this device mints.
 *
 * Unlike a Folder or a Playlist there is no placeholder name: a Concept's name
 * is its identity. Uniqueness over the name-or-alias space stays canonical --
 * only the server sees the whole vocabulary — so a taken name comes back as a
 * named refusal rather than being guessed at here.
 */
async function createConcept(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    let op;
    try {
        op = await prksCreateConceptDurably({
            name: src.name == null ? '' : String(src.name),
            description: src.description == null ? '' : String(src.description),
        });
    } catch (error) {
        throw new Error(prksConceptSaveMessage(error, 'localSave.concept.failed.create'));
    }
    return op ? { id: op.entity_id, name: op.payload.name,
                  description: op.payload.description, aliases: [],
                  parents: [], children: [] } : null;
}

/**
 * Edit a Concept, sending only what changed.
 *
 * `name` and `description` arrive together from the ordinary PATCH shape but
 * belong to two different families: the definition is a scalar FIELD, and the
 * name is half of the identity aggregate, because renaming keeps the old name
 * reachable as an alias.
 *
 * `options.definitionEdit` is the session `prksBeginConceptDefinitionEdit`
 * returned when the Definition editor opened. The definition is then measured
 * against the base that text was typed on, not one read now: another tab's
 * newer save comes back as `changed_elsewhere` instead of being replaced.
 */
async function updateConcept(id, payload, options) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const session = options && options.definitionEdit;
    /* `options.identityEdit` is the session `prksBeginConceptAliasesEdit`
     * returned when the Rename prompt opened, with the name it showed. A
     * base read now could hold a name another device gave that the prompt
     * never showed, and the rename would replace it. Without it nothing is
     * written, not even a definition sent with the name. */
    const identityEdit = options && options.identityEdit;
    if (Object.prototype.hasOwnProperty.call(src, 'name') && !identityEdit) {
        throw new Error('A rename needs the identity its prompt opened on.');
    }
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    if (Object.prototype.hasOwnProperty.call(src, 'description')) {
        const desired = src.description == null ? '' : String(src.description);
        let base;
        let changes;
        if (session) {
            base = await prksConceptDefinitionSaveBase(id, session, ops);
            if (!base) throw prksConceptBaseUnavailable();
            changes = desired === session.value ? {} : { description: desired };
        } else {
            base = await prksAcknowledgedConceptFields(id, ops);
            if (!base) throw prksConceptBaseUnavailable();
            changes = prksDirtyConceptFields(id, { description: desired }, base, ops);
        }
        if (Object.keys(changes).length) {
            try {
                await prksSaveConceptFieldsDurably(id, changes, base,
                    session ? prksConceptSaveExpected(id, session, ops) : undefined);
            } catch (error) {
                /* Another tab's unsettled row holds the definition: replacing
                 * it would drop text this editor never showed. */
                if (session && error && error.prksBusyForeign) throw prksConceptChangedElsewhere();
                throw new Error(prksConceptSaveMessage(error, 'localSave.concept.failed.save'));
            }
        }
    }
    if (Object.prototype.hasOwnProperty.call(src, 'name')) {
        /* The alias set the session showed travels with the name it showed
         * added, as the server adds the old name when the name moves
         * (prksConceptRenameAliases). */
        const observed = await prksConceptAliasesSaveBase(id, identityEdit, ops);
        if (!observed) throw prksConceptBaseUnavailable();
        try {
            await prksSetConceptIdentityDurably(id, String(src.name == null ? '' : src.name),
                prksConceptRenameAliases(identityEdit, src.name),
                observed, prksConceptSaveExpected(id, identityEdit, ops).identity);
        } catch (error) {
            if (error && error.prksBusyForeign) throw prksConceptChangedElsewhere();
            throw new Error(prksConceptSaveMessage(error, 'localSave.concept.failed.rename'));
        }
    }
    return { id: id };
}

/** Delete a Concept durably. A tombstone: nothing acknowledged is destroyed. */
async function deleteConcept(id, label) {
    try {
        await prksDeleteConceptDurably(id, label);
    } catch (error) {
        throw new Error(prksConceptSaveMessage(error, 'localSave.concept.failed.delete'));
    }
    return { status: 'deleted' };
}

/** The whole parent set, as one structural judgement. */
async function putConceptParents(id, parentIds) {
    return prksSaveConceptParents(id, parentIds || []);
}

async function prksSaveConceptParents(id, parents) {
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    const observed = await prksAcknowledgedConceptParents(id, ops);
    if (!observed) throw prksConceptBaseUnavailable();
    try {
        await prksSetConceptParentsDurably(id, parents, observed);
    } catch (error) {
        throw new Error(prksConceptSaveMessage(error, 'localSave.concept.failed.reparent'));
    }
    return { id: id };
}

/**
 * Put a Concept under one more parent, or take it from one. The change applies
 * to the parents it has now, so an edit made elsewhere since the page opened
 * is kept.
 */
async function changeConceptParents(id, change) {
    return prksSaveConceptParents(id, now => now.filter(parentId => parentId !== change.remove)
        .concat(change.add && now.indexOf(change.add) === -1 ? [change.add] : []));
}

/** The Research Notes the server knows that name this Concept, or `null` when it cannot say. */
async function fetchConceptMentionCount(id) {
    try {
        const res = await prksRequest('/api/concepts/' + encodeURIComponent(id));
        return res.ok ? Number((await res.json()).mention_count) || 0 : null;
    } catch (_e) { return null; }
}

/** The Concepts that `id` can go under besides those it is under now. */
async function fetchConceptParentChoices(id) {
    const [rows, ops] = await Promise.all([fetchConcepts(), prksDurableOperationsOrNone()]);
    const own = rows.find(row => row.id === id);
    const now = prksPendingConceptParents(ops).get(id) || ((own && own.parents) || []).map(p => p.id);
    return prksConceptParentChoices(rows, ops, id, now);
}

/**
 * The alias set -- which is half of the identity, not a list of its own.
 *
 * The name travels unchanged, so an alias edit and a rename are the same
 * operation seen from two ends and cannot overwrite each other's half.
 * `options.aliasesEdit` is the session `prksBeginConceptAliasesEdit` returned
 * when the alias editor opened: it carries the name it showed, which may be
 * an unsent rename. Without it the acknowledged name would replace that
 * rename, so an alias save needs one.
 */
async function putConceptAliases(id, aliases, options) {
    const session = options && options.aliasesEdit;
    if (!session) throw new Error('An alias save needs the identity its editor opened on.');
    const desired = aliases || [];
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    /* An unchanged draft does not need a new base or a mutation. But never
     * report a conflicted or in-flight identity as saved merely because its
     * aliases are unchanged: the user must resolve that operation first. */
    if (desired.length === session.value.length &&
        desired.every((value, index) => value === session.value[index])) {
        const ownId = session.expected && session.expected.identity;
        const own = ownId && ops.find(op =>
            op.entity_type === 'concept' && op.entity_id === id &&
            op.operation === 'SET_CONCEPT_IDENTITY' && op.op_id === ownId &&
            op.status !== 'acknowledged');
        if (own && (own.status !== 'pending' || own.attempt_count > 0)) {
            throw new Error('This concept identity is syncing or needs a conflict decision. '
                + 'Resolve the existing identity change before saving aliases.');
        }
        return { id: id };
    }
    const observed = await prksConceptAliasesSaveBase(id, session, ops);
    if (!observed) throw prksConceptBaseUnavailable();
    try {
        /* A session opened on a pending offline rename must keep the name it
         * showed, not the acknowledged name held in its original base. */
        await prksSetConceptIdentityDurably(id, session.name,
            desired, observed, prksConceptSaveExpected(id, session, ops).identity);
    } catch (error) {
        if (error && error.prksBusyForeign) throw prksConceptChangedElsewhere();
        throw new Error(prksConceptSaveMessage(error, 'localSave.concept.failed.aliases'));
    }
    return { id: id };
}

/**
 * The Position list a user should see: what this device holds, with every
 * unsynchronized intent applied. A Position created here is real, so it is
 * pickable as an Argument target before any server has heard of it.
 */
async function fetchPositions() {
    if (typeof prksEffectivePositionCatalogue !== 'function') return [];
    try { return await prksEffectivePositionCatalogue() || []; }
    catch (_e) { return []; }
}

/* --- Durable Position mutations -------------------------------------------
 * Every production Position write goes through these. None guards
 * connectivity: a Position change is a semantic operation with a per-field
 * revision and a defined conflict. What a caller can still be told is that the
 * BASE is unknown -- a Position this device has never read has no revision to
 * measure an edit against. */
function prksPositionSaveMessage(error, action) {
    switch (error && error.prksLocalStoreCode) {
        case 'scope_busy':
            return prksI18n.t('localSave.position.scopeBusy');
        case 'entity_deleted':
            return prksI18n.t('localSave.position.deleted');
        case 'dependency_failed':
            return String(error.message || prksI18n.t('localSave.dependencyFailed'));
        case 'invalid_envelope':
        case 'invalid_base':
            return String(error.message || prksI18n.t('localSave.position.invalid'));
        default:
            return prksI18n.t(action);
    }
}

function prksPositionBaseUnavailable() {
    const err = new Error(
        'This position cannot be edited offline yet. Open it once while connected to '
        + 'PRKS so its synchronization state is prepared.');
    err.prksPositionUnavailable = true;
    return err;
}

function prksPositionChangedElsewhere() {
    const err = new Error(
        'This position changed elsewhere. Open it while connected to PRKS to see the '
        + 'current version, then edit it again.');
    err.prksPositionUnavailable = true;
    return err;
}

/**
 * Create a Position durably, under an id this device mints.
 *
 * Permanent and distributed, so a Position created offline can be the target
 * of an Argument before any server has heard of either.
 */
async function createPosition(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    let op;
    try {
        op = await prksCreatePositionDurably({
            name: src.name == null ? '' : String(src.name),
            description: src.description == null ? '' : String(src.description),
        });
    } catch (error) {
        throw new Error(prksPositionSaveMessage(error, 'localSave.position.failed.create'));
    }
    return op ? { id: op.entity_id, name: op.payload.name,
                  description: op.payload.description } : null;
}

/**
 * Edit a Position, sending only what changed.
 *
 * The two fields are INDEPENDENT, so a description edit here never conflicts
 * with a rename elsewhere -- and each is measured against the acknowledged
 * base rather than against whatever the page happens to be showing.
 *
 * `options.shown` holds the values the editor opened on. A field that holds
 * another value by now throws `changed_elsewhere` with that value as `current`
 * and writes nothing.
 */
async function updatePosition(id, payload, options) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const draft = {};
    (PRKS_POSITION_FIELDS || []).forEach(function (field) {
        if (!Object.prototype.hasOwnProperty.call(src, field)) return;
        const value = src[field];
        draft[field] = value == null || value === false ? '' : String(value);
    });
    if (!Object.keys(draft).length) return { id: id };
    const ops = typeof prksDurableOperationsOrNone === 'function'
        ? await prksDurableOperationsOrNone() : [];
    const base = await prksAcknowledgedPositionBase(id, ops);
    if (!base) throw prksPositionBaseUnavailable();
    /* A field whose acknowledged value and revision were not read together
     * cannot be measured. */
    if (Object.keys(draft).some(field => !base[field])) throw prksPositionChangedElsewhere();
    const shown = (options && options.shown) || {};
    const pending = prksPendingPositionFieldValues(ops, id);
    for (const field of Object.keys(draft)) {
        const current = pending.has(field) ? pending.get(field) : base[field].value;
        if (typeof shown[field] === 'string' && shown[field] !== current && draft[field] !== current) {
            throw Object.assign(prksPositionChangedElsewhere(), { code: 'changed_elsewhere', current: current });
        }
    }
    const changes = prksDirtyPositionFields(id, draft, base, ops);
    if (!Object.keys(changes).length) return { id: id };
    const expected = prksPositionSaveExpected(id, Object.keys(changes).filter(field => typeof shown[field] === 'string'), ops);
    try {
        await prksSavePositionFieldsDurably(id, changes, base, expected);
    } catch (error) {
        // Another tab changed the queued edit since `ops` was read: measure again.
        if (error && error.prksBusyForeign) return updatePosition(id, payload, options);
        throw new Error(prksPositionSaveMessage(error, 'localSave.position.failed.save'));
    }
    return { id: id };
}

/** Delete a Position durably. A tombstone: a refusal brings it back. */
async function deletePosition(id, label) {
    try {
        await prksDeletePositionDurably(id, label);
    } catch (error) {
        throw new Error(prksPositionSaveMessage(error, 'localSave.position.failed.delete'));
    }
    return { status: 'deleted' };
}

async function fetchArguments(kind) {
    if (typeof prksEffectiveArgumentCatalogue !== 'function') return [];
    try {
        const rows = await prksEffectiveArgumentCatalogue();
        return typeof prksFilterArgumentsByKind === 'function'
            ? prksFilterArgumentsByKind(rows || [], kind || '') : (rows || []);
    } catch (_e) { return []; }
}

/**
 * What keeps an Argument from being deleted. Without an answer from the server it is what the page shows,
 * but not the mention in a note with an unsent change: that change can remove it, and the server decides.
 */
async function fetchArgumentUsage(argument) {
    try {
        const res = await prksRequest('/api/arguments/' + encodeURIComponent(argument.id) + '/usage');
        if (res.ok) return await res.json();
    } catch (_e) { /* No connection. */ }
    const operations = await Promise.resolve(prksSync.store.listOperations()).catch(() => []);
    const unsent = new Set(operations.filter(prksIsNoteBodyOperation).map(op => op.entity_id));
    return {
        mentions: argument.mentions.filter(row => !unsent.has(row.id)).length,
        responses: argument.responses.length,
    };
}

/* --- Durable Argument mutations ------------------------------------------
 * Construction is one atomic operation carrying scalar state, sources and
 * targets. Later fields and the two ordered aggregates are independent
 * conflict units. No connectivity guard belongs here: lack of a known
 * acknowledged revision is reported as unknown base, never disguised as an
 * offline policy. */

function prksArgumentSaveMessage(error, action) {
    if (error && error.prksArgumentUnavailable) return String(error.message || '');
    const code = error && (error.prksLocalStoreCode || error.code);
    switch (code) {
        case 'scope_busy':
            return prksI18n.t('localSave.argument.scopeBusy');
        case 'entity_deleted':
            return prksI18n.t('localSave.argument.deleted');
        case 'dependency_failed':
        case 'DEPENDENCY_FAILED':
            return String(error.message || prksI18n.t('localSave.dependencyFailed'));
        case 'invalid_envelope':
        case 'invalid_base':
            return String(error.message || prksI18n.t('localSave.argument.invalid'));
        case 'sources_unknown': return prksI18n.t('localSave.argument.sourcesUnknown');
        case 'source_deleted': return prksI18n.t('localSave.argument.passageDeleted');
        case 'duplicate_source': return prksI18n.t('localSave.argument.duplicateSource');
        case 'WORK_NOT_FOUND': return prksI18n.t('localSave.argument.workNotFound');
        case 'POSITION_NOT_FOUND': return prksI18n.t('localSave.argument.positionNotFound');
        case 'TARGET_NOT_FOUND': return prksI18n.t('localSave.argument.targetNotFound');
        case 'INVALID_VERDICT': return prksI18n.t('localSave.argument.invalidVerdict');
        case 'ARGUMENT_CYCLE': return prksI18n.t('localSave.argument.cycle');
        case 'ARGUMENT_IN_USE': return prksI18n.t('localSave.argument.inUse');
        case 'ARGUMENT_TARGETED': return prksI18n.t('localSave.argument.targeted');
        case 'ENTITY_NOT_FOUND': return prksI18n.t('localSave.argument.notFound');
        case 'REVISION_CONFLICT': return prksI18n.t('localSave.argument.revisionConflict');
        case 'FUTURE_REVISION': return prksI18n.t('localSave.argument.futureRevision');
        default: return prksI18n.t(action);
    }
}

function prksArgumentBaseUnavailable(what) {
    const err = new Error(
        'This Argument\u2019s ' + what + ' cannot be safely saved because this device does not '
        + 'know its revision. Open it once while connected to PRKS and try again.');
    err.prksArgumentUnavailable = true;
    return err;
}

async function createArgument(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    try {
        const op = await prksCreateArgumentDurably({
            name: src.name == null ? '' : String(src.name),
            kind: src.kind === 'stance' ? 'stance' : 'argument',
            main_text: src.main_text == null ? '' : String(src.main_text),
            sources: Array.isArray(src.sources) ? src.sources : [],
            targets: Array.isArray(src.targets) ? src.targets : [],
        });
        return op ? { id: op.entity_id, name: op.payload.name, kind: op.payload.kind,
            main_text: op.payload.main_text, sources: op.payload.sources,
            targets: op.payload.targets } : null;
    } catch (error) {
        throw new Error(prksArgumentSaveMessage(error, 'localSave.argument.failed.create'));
    }
}

async function updateArgument(id, payload, options) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const draft = {};
    (PRKS_ARGUMENT_FIELDS || []).forEach(function (field) {
        if (Object.prototype.hasOwnProperty.call(src, field)) {
            draft[field] = src[field] == null ? '' : String(src[field]);
        }
    });
    if (!Object.keys(draft).length) return { id: id };
    const opts = options || {};
    const ops = Array.isArray(opts.operations) ? opts.operations
        : await prksDurableOperationsOrNone();
    const wholeBase = opts.base || await prksAcknowledgedArgumentBase(id, ops);
    if (!wholeBase) throw prksArgumentBaseUnavailable('fields');
    if (prksUnknownArgumentFields(id, draft, wholeBase, ops).length) throw prksArgumentChangedElsewhere();
    const fieldBase = wholeBase.fields || wholeBase;
    const changes = prksDirtyArgumentFields(id, draft, fieldBase, ops);
    try {
        for (const field of Object.keys(changes)) {
            await prksSaveArgumentFieldsDurably(id,
                { [field]: changes[field] }, { [field]: fieldBase[field] });
        }
    } catch (error) {
        throw new Error(prksArgumentSaveMessage(error, 'localSave.argument.failed.save'));
    }
    return { id: id };
}

async function deleteArgument(id, label) {
    try { await prksDeleteArgumentDurably(id, label); }
    catch (error) { throw new Error(prksArgumentSaveMessage(error, 'localSave.argument.failed.delete')); }
    return { status: 'deleted' };
}

async function putArgumentSources(id, sources, options) {
    const opts = options || {};
    const ops = Array.isArray(opts.operations) ? opts.operations
        : await prksDurableOperationsOrNone();
    const base = opts.base || await prksAcknowledgedArgumentBase(id, ops);
    if (!base || !base.sources) throw prksArgumentBaseUnavailable('sources');
    if (typeof prksDirtyArgumentSources === 'function' &&
        !prksDirtyArgumentSources(id, sources || [], base.sources, ops)) return { id: id };
    try { await prksSetArgumentSourcesDurably(id, sources || [], base.sources); }
    catch (error) { throw new Error(prksArgumentSaveMessage(error, 'localSave.argument.failed.sources')); }
    return { id: id };
}

async function addArgumentSource(id, source) {
    try { return await prksAddArgumentSource(id, source); }
    catch (error) { throw new Error(prksArgumentSaveMessage(error, 'localSave.argument.failed.sources')); }
}

async function putArgumentTargets(id, targets, options) {
    const opts = options || {};
    const ops = Array.isArray(opts.operations) ? opts.operations
        : await prksDurableOperationsOrNone();
    const base = opts.base || await prksAcknowledgedArgumentBase(id, ops);
    if (!base || !base.targets) throw prksArgumentBaseUnavailable('targets');
    if (typeof prksDirtyArgumentTargets === 'function' &&
        !prksDirtyArgumentTargets(id, targets || [], base.targets, ops)) return { id: id };
    try { await prksSetArgumentTargetsDurably(id, targets || [], base.targets); }
    catch (error) { throw new Error(prksArgumentSaveMessage(error, 'localSave.argument.failed.targets')); }
    return { id: id };
}

window.bulkUpdateWorks = bulkUpdateWorks;
async function fetchResearchGraph(opts) {
    const people = !!(opts && opts.people);
    const url = people ? '/api/research-graph?people=1' : '/api/research-graph';
    const errorOwner = prksApiErrorOwner(opts);
    try {
        const res = await prksRequest(url, { signal: prksApiSignal(opts) });
        if (res.status === 413) {
            const data = await res.json().catch(function () {
                return {};
            });
            const err = new Error('Graph is too large to render as a single snapshot.');
            err.httpStatus = 413;
            err.code = (data && data.code) || 'graph_too_large';
            err.node_count = data && data.node_count;
            err.edge_count = data && data.edge_count;
            throw err;
        }
        const data = await prksParseJsonResponse(res, null, 'research-graph.fetch', errorOwner);
        if (!data || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
            throw new Error('Could not load Research Graph.');
        }
        return data;
    } catch (e) {
        if (prksAbortFallback(e)) throw e;
        if (e && e.code === 'graph_too_large') throw e;
        prksSetApiError('research-graph', 'Could not load Research Graph.', '', errorOwner);
        prksReportApiClientError('research-graph.fetch');
        throw e;
    }
}

window.fetchFolders = fetchFolders;
window.fetchTaggedFolders = fetchTaggedFolders;
window.prksWorkspaceMissingRoutes = prksWorkspaceMissingRoutes;
window.prksWorkspaceRecordTitle = prksWorkspaceRecordTitle;
window.fetchTags = fetchTags;
window.prksMarkResearchGraphCoreChanged = prksMarkResearchGraphCoreChanged;
window.prksMarkResearchGraphPeopleChanged = prksMarkResearchGraphPeopleChanged;
window.prksMarkConceptsDomainChanged = prksMarkConceptsDomainChanged;
window.prksMarkWorkTitleChanged = prksMarkWorkTitleChanged;
window.prksMarkProcessingImportChanged = prksMarkProcessingImportChanged;
window.prksMarkArgumentsDomainChanged = prksMarkArgumentsDomainChanged;
window.prksArgumentSaveMessage = prksArgumentSaveMessage;
window.prksMarkPeopleDomainChanged = prksMarkPeopleDomainChanged;
window.prksMarkPersonGroupsDomainChanged = prksMarkPersonGroupsDomainChanged;
window.prksMarkPlaylistsDomainChanged = prksMarkPlaylistsDomainChanged;
window.prksMarkFoldersDomainChanged = prksMarkFoldersDomainChanged;
window.prksMarkWorksBrowseChanged = prksMarkWorksBrowseChanged;
window.prksMarkRecentChanged = prksMarkRecentChanged;
window.prksMarkRecentlyAddedChanged = prksMarkRecentlyAddedChanged;
window.prksMarkWorkBrowseDisplayChanged = prksMarkWorkBrowseDisplayChanged;
window.prksOfflineWasGuardRefusal = prksOfflineWasGuardRefusal;
window.deleteFolderCanonical = deleteFolderCanonical;
window.prksFolderSaveMessage = prksFolderSaveMessage;
window.prksFileWorkInFolder = prksFileWorkInFolder;
window.addTagToFolder = addTagToFolder;
window.removeTagFromFolder = removeTagFromFolder;
window.mergeTags = mergeTags;
window.prksMarkWorkRoleChanged = prksMarkWorkRoleChanged;
window.prksMarkWorkRoleDependenciesChanged = prksMarkWorkRoleDependenciesChanged;
window.fetchConcepts = fetchConcepts;
window.createConcept = createConcept;
window.updateConcept = updateConcept;
window.deleteConcept = deleteConcept;
window.putConceptParents = putConceptParents;
window.changeConceptParents = changeConceptParents;
window.fetchConceptParentChoices = fetchConceptParentChoices;
window.fetchConceptMentionCount = fetchConceptMentionCount;
window.putConceptAliases = putConceptAliases;
window.fetchPositions = fetchPositions;
window.createPosition = createPosition;
window.updatePosition = updatePosition;
window.deletePosition = deletePosition;
window.fetchArguments = fetchArguments;
window.fetchArgumentUsage = fetchArgumentUsage;
window.createArgument = createArgument;
window.updateArgument = updateArgument;
window.deleteArgument = deleteArgument;
window.putArgumentSources = putArgumentSources;
window.addArgumentSource = addArgumentSource;
window.putArgumentTargets = putArgumentTargets;
window.fetchResearchGraph = fetchResearchGraph;

(function prksPrefetchAppSettings() {
    void prksLoadAppSettings();
})();
