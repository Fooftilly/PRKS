/**
 * Managed PDF writes: the identity of a managed PDF key, the bytes a write
 * stored there, the page's PDF cache, the materialization gate, and the export
 * coordinator that turns an acknowledged annotation set into the Work's PDF.
 */

import { prksPdfCacheInstallOutcome, prksPostPdfCacheInstall } from '/js/pdf-cache-install.js';

const PRKS_MANAGED_PDF_URL = /^\/api\/assets\/AS-[0-9A-Za-z-]+\/content(?:\?v=[0-9a-f]{1,64})?$/;

/** A managed PDF's identity: its Asset content URL, content version included (#1427). */
export function prksManagedPdfApiPath(filePath) {
    const raw = String(filePath || '').split('#')[0].trim();
    return PRKS_MANAGED_PDF_URL.test(raw) ? raw : '';
}

/**
 * True when the mounted viewer is bound to the given managed PDF path.
 * Distinct from "a viewer exists" — after a failed COW remount the old
 * shared-URL viewer is intentionally kept while runtime.filePath already
 * points at the exclusive path.
 */
export function prksViewerBoundToManagedPath(runtime, path) {
    if (!runtime || !runtime.viewer) return false;
    const want = prksManagedPdfApiPath(path);
    if (!want) return false;
    const bound = prksManagedPdfApiPath(runtime.viewerFilePath);
    if (bound && want === bound) return true;
    // The same document under a new storage key: the server stored this
    // viewer's own export there and confirmed its bytes (see
    // prksStoredExportMatches). The loaded path stays as it was; this records
    // what else the open document is known to be, for this viewer only.
    const stored = runtime.viewerStoredExport;
    return !!(stored && stored.viewer === runtime.viewer &&
        prksManagedPdfApiPath(stored.path) === want);
}

/** The document an annotation snapshot belongs to. Two files of one Work can hold the same bytes. */
export function prksSnapshotDocument(snapshot) {
    const path = prksManagedPdfApiPath(snapshot && snapshot.file_path);
    const source = snapshot && snapshot.source_sha256;
    return path && source ? { asset_id: path.split('/')[3], source_sha256: source } : null;
}

/**
 * The document the mounted viewer shows; null while no snapshot has proved
 * it. A stored export keeps the document, a replacement of the Work's PDF or
 * another main file does not.
 */
export function prksViewerDocument(runtime) {
    const proven = runtime && runtime.viewerDocument;
    return proven && proven.viewer && proven.viewer === runtime.viewer ? proven.document : null;
}

/**
 * Whether the mounted viewer shows the document that an annotation snapshot
 * belongs to. A viewer that loaded the very file the snapshot names proves it.
 */
export function prksViewerShowsSnapshotDocument(runtime, snapshot) {
    const document = prksSnapshotDocument(snapshot);
    if (!document || !runtime) return false;
    if (prksViewerBoundToManagedPath(runtime, snapshot.file_path)) {
        runtime.viewerDocument = { viewer: runtime.viewer, document };
        return true;
    }
    const shown = prksViewerDocument(runtime);
    return !!shown && shown.asset_id === document.asset_id && shown.source_sha256 === document.source_sha256;
}

const PRKS_SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * SHA-256 of `buffer` in plain JavaScript (FIPS 180-4), for origins without
 * Web Crypto (`crypto.subtle` exists only in secure contexts, so not on a
 * plain-HTTP LAN origin). Returns lowercase hex.
 */
export function prksSha256HexSync(buffer) {
    const bytes = new Uint8Array(buffer);
    const length = bytes.length;
    const blocks = Math.ceil((length + 9) / 64);
    const tail = new Uint8Array(blocks * 64 - Math.floor(length / 64) * 64);
    const tailStart = Math.floor(length / 64) * 64;
    tail.set(bytes.subarray(tailStart));
    tail[length - tailStart] = 0x80;
    const tailView = new DataView(tail.buffer);
    const bits = length * 8;
    tailView.setUint32(tail.length - 8, Math.floor(bits / 0x100000000));
    tailView.setUint32(tail.length - 4, bits >>> 0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);
    for (let block = 0; block < blocks; block += 1) {
        const offset = block * 64;
        const fromTail = offset >= tailStart;
        const source = fromTail ? tailView : view;
        const base = fromTail ? offset - tailStart : offset;
        for (let i = 0; i < 16; i += 1) w[i] = source.getUint32(base + i * 4);
        for (let i = 16; i < 64; i += 1) {
            const a = w[i - 15];
            const b = w[i - 2];
            const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
            const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
        for (let i = 0; i < 64; i += 1) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (k + S1 + ch + PRKS_SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            k = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
        h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + k) >>> 0;
    }
    let hex = '';
    for (let i = 0; i < 8; i += 1) hex += h[i].toString(16).padStart(8, '0');
    return hex;
}

export async function prksSha256Hex(buffer) {
    const subtle = typeof crypto !== 'undefined' && crypto && crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
        const digest = new Uint8Array(await subtle.digest('SHA-256', buffer));
        let hex = '';
        for (let i = 0; i < digest.length; i += 1) hex += digest[i].toString(16).padStart(2, '0');
        return hex;
    }
    return prksSha256HexSync(buffer);
}

/**
 * Whether a successful PDF write stored `buffer`, the bytes this viewer
 * exported. The server names the upload as `export_sha256`: linearization
 * may rewrite the stored working file (`content_sha256`), which is still
 * this document. A response without the export hash is compared on
 * `content_sha256`. The decision is always the SHA-256 of `buffer`, from
 * Web Crypto or, where it is unavailable (plain-HTTP LAN origins), from
 * `prksSha256HexSync`; a size is never proof of the same bytes. Without a
 * hash to compare, or if hashing fails, the answer is false and the caller
 * remounts.
 */
export async function prksStoredExportMatches(body, buffer, bufferSha) {
    if (!body || !buffer || typeof buffer.byteLength !== 'number') return false;
    const named = typeof body.export_sha256 === 'string' ? body.export_sha256 : body.content_sha256;
    const want = typeof named === 'string' ? named.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(want)) return false;
    try {
        const have = typeof bufferSha === 'string' && bufferSha ? bufferSha : await prksSha256Hex(buffer);
        return have === want;
    } catch (_eDigest) {
        return false;
    }
}

/**
 * The bytes a successful PDF write stored under `path`, to seed the
 * whole-file cache with. An immutable key must only ever be served with its
 * own bytes, so when the response names the stored working file
 * (`content_sha256`) and it is not `buffer` (linearization rewrote it, or the
 * stored document is another one), the stored bytes are read from the
 * network and must hash to `content_sha256`. Anything else throws, which
 * keeps the materialization claim for a retry. The read goes through
 * `prksRequest` (`fetchImpl` replaces it in tests). A response that names no
 * stored hash (the SQLite adapter writes in place) seeds `buffer`, as before.
 * `bufferSha` is the caller's hash of `buffer`, when it has one.
 */
export async function prksStoredPdfBytes(body, path, buffer, bufferSha, fetchImpl) {
    const raw = body && typeof body.content_sha256 === 'string' ? body.content_sha256 : '';
    if (!raw) return buffer;
    const want = raw.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('PDF cache update failed');
    const have = typeof bufferSha === 'string' && bufferSha ? bufferSha : await prksSha256Hex(buffer);
    if (have === want) return buffer;
    // A first-party read: through the request coordinator (bounded reads,
    // safe GET retry on network errors and 502/503/504), never cached.
    const doFetch = fetchImpl || (typeof prksRequest === 'function'
        ? (url, init) => prksRequest(url, init, { dedupe: false, freshForMs: 0 })
        : null);
    if (!doFetch || !path) throw new Error('PDF cache update failed');
    let stored = null;
    try {
        const res = await doFetch(path, { credentials: 'same-origin', cache: 'no-store' });
        if (res && res.status === 200) stored = await res.arrayBuffer();
    } catch (_eFetch) {
        stored = null;
    }
    if (!stored || !stored.byteLength || (await prksSha256Hex(stored)) !== want) {
        throw new Error('PDF cache update failed');
    }
    return stored;
}

/** The stored bytes of a managed PDF key; throws when they cannot be read or are not the ones it names. */
export async function prksReadManagedPdfBytes(path) {
    const res = await prksRequest(path, { credentials: 'same-origin', cache: 'no-store' }, { dedupe: false, freshForMs: 0 });
    const bytes = res && res.status === 200 ? await res.arrayBuffer() : null;
    const version = (/[?&]v=([0-9a-f]+)$/.exec(path) || ['', ''])[1];
    if (!bytes || !bytes.byteLength || (version && !(await prksSha256Hex(bytes)).startsWith(version))) {
        throw new Error('PDF read failed');
    }
    return bytes;
}

/** Begin a materialization/projection critical section. Idempotent if already held. */
export function prksBeginAnnotationMaterializationGate(runtime) {
    if (!runtime || runtime._annotationMaterializing) return false;
    runtime._annotationMaterializing = true;
    let resolveGate = null;
    runtime._annotationMaterializationGate = new Promise(function (resolve) {
        resolveGate = resolve;
    });
    runtime._endAnnotationMaterializationGate = function () {
        runtime._annotationMaterializing = false;
        const resolve = resolveGate;
        resolveGate = null;
        runtime._annotationMaterializationGate = null;
        runtime._endAnnotationMaterializationGate = null;
        if (typeof resolve === 'function') resolve();
    };
    return true;
}

export function prksEndAnnotationMaterializationGate(runtime) {
    if (!runtime) return;
    if (typeof runtime._endAnnotationMaterializationGate === 'function') {
        runtime._endAnnotationMaterializationGate();
    } else {
        runtime._annotationMaterializing = false;
        runtime._annotationMaterializationGate = null;
    }
}

export function prksBeginMaterializationHandoff(runtime) {
    if (!runtime) return;
    // Blocks user mutation across catch-up gate release → materialization
    // gate acquire. Cleared only in materialization's final sync cleanup.
    runtime._annotationMaterializationHandoff = true;
    runtime.annotationMutationAllowed = false;
}

export function prksClearMaterializationHandoff(runtime) {
    if (!runtime) return;
    runtime._annotationMaterializationHandoff = false;
}

/**
 * User-originated sidebar/editor mutations must not use the programmatic
 * escape hatch (that is reconcile-only). Wait out the materialization gate
 * and catch-up→materialize handoff under one deadline/lifecycle loop — never
 * an unbounded `await gate` (destroy/pause does not resolve the gate Promise).
 */
export async function prksWaitOutAnnotationMaterialization(pdf, opts) {
    if (!pdf) return;
    // The handoff marks a claimed materialization that has not yet taken its
    // gate. Its pass drains the durable write chain before taking the gate,
    // so a write on that chain must not wait for the handoff to clear: the
    // pass would wait on the write and the write on the pass.
    const waitForHandoff = !(opts && opts.handoff === false);
    const deadline = opts && Number.isFinite(opts.deadline)
        ? opts.deadline
        : prksAnnotationMutationWaitDeadline();

    while (prksAnnotationMaterializationBusy(pdf, waitForHandoff)) {
        if (prksAnnotationMaterializationWaitOver(pdf, deadline)) return;
        const gate = pdf._annotationMaterializationGate;
        const slice = Math.min(25, Math.max(0, deadline - Date.now()));
        const timeout = new Promise(function (resolve) { setTimeout(resolve, slice); });
        // Handoff can be true with no gate between catch-up end and materialization
        // acquire — never race Promise.resolve() (microtask spin / timer starvation).
        if (gate && typeof gate.then === 'function') {
            await Promise.race([
                Promise.resolve(gate).then(function () {}, function () {}),
                timeout,
            ]);
        } else {
            await timeout;
        }
    }
}

export function prksAnnotationMutationWaitDeadline() {
    return Date.now() + 30000;
}

export function prksAnnotationMaterializationBusy(pdf, waitForHandoff) {
    if (!pdf) return false;
    if (pdf._annotationMaterializing) return true;
    if (waitForHandoff && pdf._annotationMaterializationHandoff) return true;
    const gate = pdf._annotationMaterializationGate;
    return !!(gate && typeof gate.then === 'function');
}

/** Destroyed, paused, or past the deadline: stop waiting; the caller's checks decide. */
export function prksAnnotationMaterializationWaitOver(pdf, deadline) {
    const persistence = pdf.annotationPersistence;
    const lifecycleEscape = !!(pdf._destroyed ||
        (persistence && (persistence.destroyed || persistence.paused)));
    return lifecycleEscape || Date.now() >= deadline;
}

/**
 * A user annotation edit resumes a few microtasks after its wait ends. The
 * next materialization (an earlier save's acknowledgement) can take the gate
 * in between, which is a reason to wait again rather than refuse the edit.
 * Callers loop on this, then run their capability checks synchronously.
 */
export function prksAnnotationMaterializationReclaimed(pdf, deadline) {
    if (!prksAnnotationMaterializationBusy(pdf, true)) return false;
    return !prksAnnotationMaterializationWaitOver(pdf, deadline);
}

function pdfCacheController() {
    try {
        const sw = navigator.serviceWorker;
        return sw && sw.controller && typeof sw.controller.postMessage === 'function'
            ? sw.controller
            : null;
    } catch (_e) {
        return null;
    }
}

// Whole-file puts go through the controlling worker so they share its
// per-path generation with an in-flight prime GET. No controller means
// that GET is not being cached by sw.js, so a direct put cannot race it.
// `body` is an ArrayBuffer this page already copied; it is transferred.
function installPdfBytesThroughController(pathname, body, cacheName) {
    const controller = pdfCacheController();
    if (!controller || typeof MessageChannel === 'undefined') return null;
    if (!(body instanceof ArrayBuffer)) return null;
    return prksPostPdfCacheInstall(controller, pathname, body, { cacheName }).then(prksPdfCacheInstallOutcome);
}

function pdfCacheInstallBody(buffer) {
    if (!buffer || typeof buffer.byteLength !== 'number' || buffer.byteLength < 1) return null;
    if (buffer instanceof ArrayBuffer) return buffer.slice(0);
    if (buffer.buffer instanceof ArrayBuffer && typeof buffer.byteOffset === 'number') {
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    }
    return null;
}

/**
 * Puts the bytes a managed PDF key names into this page's PDF cache. False when they
 * could not be stored; the caller keeps its claim and retries.
 */
export async function prksCacheManagedPdfBytes(filePath, buffer) {
    const path = prksManagedPdfApiPath(filePath);
    if (!path || !buffer || !buffer.byteLength) return false;
    const body = pdfCacheInstallBody(buffer);
    if (!body) return false;
    const cacheName = typeof window.prksOfflinePdfCacheName === 'function'
        ? await window.prksOfflinePdfCacheName()
        : null;
    // No signed-in scope: this page has no PDF cache, so no earlier
    // whole-file entry can be served to it.
    if (!cacheName) return true;
    const viaController = installPdfBytesThroughController(path, body, cacheName);
    if (viaController) return viaController;
    if (typeof caches === 'undefined' || !caches || typeof caches.open !== 'function') {
        // Nothing can be serving a previous whole-file entry.
        return true;
    }
    // No worker to check the session, so the page does it: the save ran
    // under whichever session the browser holds now, and another
    // account's bytes must never enter this page's cache.
    const scope = window.prksBrowserScope;
    let sessionState = '';
    try {
        sessionState = scope && typeof scope.verify === 'function' ? await scope.verify() : '';
    } catch (_eVerify) {
        sessionState = '';
    }
    if (sessionState !== 'same') return false;
    try {
        const cache = await caches.open(cacheName);
        const response = new Response(body, {
            status: 200,
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Length': String(body.byteLength || 0),
            },
        });
        await cache.put(path, response);
        return true;
    } catch (_eCache) {
        return false;
    }
}

const SCAN_DETECTED = 'MALWARE_DETECTED';
const SCAN_INCOMPLETE = 'MALWARE_SCAN_INCOMPLETE';
const SCAN_RETRY_DELAYS_MS = [30000, 120000, 600000];

/**
 * The one export coordinator of a PDF runtime. It owns the flush queue and the
 * persistence pass: it waits for an export claim (pdf-annotation-state.js),
 * projects the acknowledged set into the viewer, writes the viewer's copy as
 * the Work's managed PDF, and settles or drops the claim. The canonical state,
 * the durable queue and the viewer stay with their owners; `deps` reaches them.
 */
export function createPdfExportCoordinator(deps) {
    const runtime = deps.runtime;
    const workId = deps.workId;
    const syncState = deps.syncState;
    const stillLive = deps.stillLive;
    const liveAnnotationViewer = deps.liveViewer;
    const renderSyncIndicator = deps.renderSyncIndicator;
    const maybeCatchUpMaterialization = deps.catchUp;
    const restoreEffectiveViewerAnnotations = deps.restoreEffective;
    const viewerHoldsUnsavedAnnotation = deps.holdsUnsavedAnnotation;
    const isManaged = deps.isManaged;
    const readPassageSource = deps.readPassageSource;
    const rebindViewerToStoredExport = deps.rebindToStoredExport;
    const applyCowPdfRetarget = deps.replaceViewer;
    const lockViewerPendingCowRemount = deps.lockPendingRemount;
    const scheduleCowViewerRemount = deps.scheduleRemount;
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    let worker = null;

    function staleClaim(claimed) {
        return Object.assign(new Error('ANNOTATION_MATERIALIZATION_STALE'), { claimed: claimed });
    }

    function scanRefused(code, claimed) {
        return Object.assign(new Error(code), { scanRefused: code, claimed: claimed });
    }

    /** `{ missing }` once the bytes are stored: the annotations of the set the server found absent from them. */
    async function exportAndPersistPdfCopy(materializeRevision) {
        if (!stillLive()) return;
        const activeViewer = liveAnnotationViewer();
        if (!activeViewer || typeof activeViewer.saveCopy !== 'function') return;
        const shown = prksViewerDocument(runtime);
        if (!shown) throw staleClaim(materializeRevision);
        const buffer = await activeViewer.saveCopy();
        if (!stillLive()) return;
        if (!buffer || !buffer.byteLength) return;
        let url = `/api/works/${workId}/pdf`;
        if (Number.isSafeInteger(materializeRevision) && materializeRevision >= 0) {
            // The server takes only the current revision. An ACK or snapshot
            // that arrived during saveCopy can already prove the claim stale.
            if (window.prksPdfAnnotationClaimSuperseded(runtime, materializeRevision)) {
                throw staleClaim(materializeRevision);
            }
            url += `?materialized_annotation_set_revision=${materializeRevision}&asset_id=${shown.asset_id}&source_sha256=${shown.source_sha256}`;
        }
        const pdfRes = await prksRequest(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/pdf' },
            body: buffer,
        }, {
            dedupe: false,
            retry: false,
            freshForMs: 0,
        });
        if (!pdfRes.ok) {
            let code = '';
            let errBody = null;
            try {
                errBody = await pdfRes.json();
                code = errBody && errBody.code ? String(errBody.code) : '';
            } catch (_e) {}
            // Post-write failures (e.g. ANNOTATION_MATERIALIZATION_STALE after
            // COW) may still carry the committed exclusive file_path — apply it
            // before throwing so the client leaves the shared URL.
            const errRetarget = errBody && typeof errBody.file_path === 'string'
                ? prksManagedPdfApiPath(errBody.file_path)
                : '';
            if (errRetarget) {
                try {
                    await applyCowPdfRetarget(errRetarget, buffer);
                } catch (_eErrCow) {
                    // Path/cache applied; remount may have failed — still throw.
                }
            }
            if (code === 'ANNOTATION_MATERIALIZATION_STALE' || code === 'ANNOTATION_DOCUMENT_REPLACED') {
                throw staleClaim(materializeRevision);
            }
            if (code === SCAN_DETECTED || code === SCAN_INCOMPLETE) {
                throw scanRefused(code, materializeRevision);
            }
            throw new Error(`PDF save failed (${pdfRes.status})`);
        }
        // The server stored these bytes, so they passed any scan. A failure
        // below (the local cache) retries without the old refusal.
        forgetScanRefusal();
        // Every successful replacement names the canonical managed path.
        // Retarget when it differs from this tab (another tab may already
        // have moved the Work off a shared key). Refresh the scoped PDF cache in
        // place only when it matches — never under a stale runtime.filePath.
        // Range loads do not replace that whole-file entry. A failed cache
        // write throws before the export claim is settled.
        let cowRemountFailed = null;
        let missing = [];
        try {
            const okBody = await pdfRes.json();
            if (okBody && Array.isArray(okBody.pdf_missing_annotation_ids)) {
                missing = okBody.pdf_missing_annotation_ids.map(String);
            }
            const canonical = okBody && typeof okBody.file_path === 'string'
                ? prksManagedPdfApiPath(okBody.file_path)
                : '';
            const current = prksManagedPdfApiPath(runtime && runtime.filePath);
            if (!canonical) {
                throw new Error('PDF save missing file path');
            }
            const pendingCow = runtime && prksManagedPdfApiPath(runtime._cowRemountPendingPath);
            const needsRetarget = canonical !== current
                || (pendingCow === canonical && !prksViewerBoundToManagedPath(runtime, canonical));
            // Hash the export once; both checks below compare against it.
            let bufferSha = '';
            try {
                bufferSha = await prksSha256Hex(buffer);
            } catch (_eDigest) {
                bufferSha = '';
            }
            // The key's own bytes, which linearization may have rewritten:
            // never the export under a key that names other bytes.
            const stored = await prksStoredPdfBytes(okBody, canonical, buffer, bufferSha);
            if (needsRetarget) {
                // Same document, new key: keep the viewer. Anything else (the
                // bytes there are not this export, or cannot be confirmed to
                // be) is a replacement and remounts.
                const sameDocument = await prksStoredExportMatches(okBody, buffer, bufferSha)
                    && await rebindViewerToStoredExport(canonical, stored, activeViewer);
                if (!sameDocument) await applyCowPdfRetarget(canonical, stored);
            } else {
                const cached = await prksCacheManagedPdfBytes(canonical, stored);
                if (!cached) throw new Error('PDF cache update failed');
            }
        } catch (eCow) {
            if (eCow && String(eCow.message || '') === 'PDF_COW_REMOUNT_FAILED') {
                cowRemountFailed = eCow;
            } else {
                throw eCow;
            }
        }
        if (cowRemountFailed) {
            throw cowRemountFailed;
        }
        // The export changed the bytes a Go to page compares; this read also
        // caches them for an offline reload. A viewer that still shows its own
        // export keeps its source until the read answers. A remount read its own.
        if (stillLive() && liveAnnotationViewer() === activeViewer) {
            readPassageSource();
        }
        if (typeof prksOfflineMarkEntityChanged === 'function') {
            prksOfflineMarkEntityChanged('work', workId, { refill: true });
        }
        if (typeof prksOfflineMarkPeopleChanged === 'function') {
            // Two independent effects on cached People: a Person's Work cards
            // show file_size_bytes, derived from the managed PDF on disk, and
            // the PDF-save backend can add 'Mentioned' roles from annotation
            // markup. Invalidate on success rather than trying to detect which.
            prksOfflineMarkPeopleChanged();
        }
        if (typeof prksOfflineMarkPersonGroupsChanged === 'function') prksOfflineMarkPersonGroupsChanged();
        if (typeof prksMarkWorkBrowseDisplayChanged === 'function') {
            // Browse Work cards render file_size_bytes from the same managed
            // PDF, so this boundary stales all three projections.
            prksMarkWorkBrowseDisplayChanged();
        }
        if (typeof prksMarkFoldersDomainChanged === 'function') {
            // A cached Folder detail's Work cards render file_size_bytes from
            // the same managed PDF, so this boundary stales Folders too. The
            // separate annotations-JSON save below does not touch the file and
            // deliberately stays out of it.
            prksMarkFoldersDomainChanged();
        }
        return { missing: missing };
    }

    // A durable pass that kept its claim because no PDF bytes were written.
    const PDF_PASS_NOT_WRITTEN = 'not-written';
    // A malware scan refusal keeps the claim and the old file. Sending the
    // same export again gets the same answer, so it waits for a new claim,
    // another file or a reload; an incomplete scan retries with a backoff.
    let scanRefusal = null;

    /**
     * True while the export of `claimed` waits after a scan refusal. Every
     * automatic trigger asks; a backoff wait keeps one retry timer for its
     * due time.
     */
    function exportDeferred(claimed) {
        if (!scanRefusal || scanRefusal.claimed !== claimed || scanRefusal.filePath !== runtime.filePath) {
            return false;
        }
        const wait = scanRefusal.dueAt - now();
        if (wait <= 0) return false;
        if (Number.isFinite(wait) && worker && typeof worker.scheduleRetry === 'function') {
            worker.scheduleRetry(wait);
        }
        return true;
    }

    /**
     * The stored PDF holds the set: no refusal stands. A refused claim that
     * another page's export made current is never sent again, so a backoff
     * timer still due sends nothing.
     */
    function exportCurrent() {
        if (!scanRefusal && !syncState.pdfScanRefused) return;
        scanRefusal = scanRefusal && {
            claimed: scanRefusal.claimed,
            filePath: scanRefusal.filePath,
            attempts: 0,
            dueAt: Infinity,
        };
        syncState.pdfScanRefused = '';
        renderSyncIndicator();
    }

    function forgetScanRefusal() {
        scanRefusal = null;
        syncState.pdfScanRefused = '';
    }

    function noteScanRefusal(err) {
        const same = scanRefusal && scanRefusal.claimed === err.claimed &&
            scanRefusal.filePath === runtime.filePath;
        const attempts = (same ? scanRefusal.attempts : 0) + 1;
        const retry = err.scanRefused === SCAN_INCOMPLETE && attempts <= SCAN_RETRY_DELAYS_MS.length;
        const delay = retry ? SCAN_RETRY_DELAYS_MS[attempts - 1] : Infinity;
        scanRefusal = {
            claimed: err.claimed,
            filePath: runtime.filePath,
            attempts: attempts,
            dueAt: now() + delay,
        };
        syncState.pdfScanRefused = err.scanRefused;
        return retry ? delay : 0;
    }
    // A claim kept back while the viewer holds an annotation that failed to
    // save: exporting would write it into the PDF with no canonical row.
    let materializationHeldForUnsaved = false;

    function releaseHeldMaterialization() {
        if (!materializationHeldForUnsaved || viewerHoldsUnsavedAnnotation()) return;
        materializationHeldForUnsaved = false;
        if (window.prksPdfAnnotationExportClaim(runtime) !== null) {
            void requestFlush('materialize');
        }
    }

    async function runWorkAnnotationAndPdfPersistencePass() {
        if (!stillLive()) return;
        // Slice F: PDF bytes are a materialized artifact of an *acknowledged*
        // annotation-set generation. Durable path only exports when a claimed
        // generation is queued on the runtime after semantic ACK, and only when
        // this Work has no unresolved PDF annotation ops (never saveCopy a
        // viewer that still mixes pending local intent into ACK bytes).
        if (runtime.annotationMutationDurable) {
            const claimed = window.prksPdfAnnotationExportClaim(runtime);
            if (claimed === null) return;
            // Fail-closed + serialized with annotation mutation: drain in-flight
            // durable writes first, then raise the per-runtime materialization
            // gate, recheck queue, ACK-only reconcile (must succeed), recheck
            // clean, then saveCopy/upload. Gate AFTER draining so deferred
            // annotation-event writes that wait on `_annotationMaterializing`
            // cannot deadlock with this await.
            //
            // User-input-only lock: setMutationEnabled(false) blocks markup tools
            // / user create-update-delete. Programmatic reconcile still runs via
            // beginProgrammaticAnnotationMutation (viewer handle). Do not rely
            // solely on delaying onAnnotationEvent — EmbedPDF would still mutate.
            if (runtime._annotationDurableWriteChain) {
                try {
                    await runtime._annotationDurableWriteChain;
                } catch (_eWrite) { /* prior write failure already handled */ }
            }
            if (!stillLive()) return;
            // Raise gate before locking user input. Require acquisition — do
            // not proceed when another critical section still holds the gate.
            // Release only at the very end of finally — after effective restore
            // AND input unlock — so prksWaitOutAnnotationMaterialization does
            // not release sidebar Delete/comment early.
            if (!prksBeginAnnotationMaterializationGate(runtime)) {
                // Handoff from catch-up may still be blocking; retry flush so
                // we do not strand mutation disabled forever.
                if (runtime._annotationMaterializationHandoff) {
                    setTimeout(function () {
                        if (stillLive()) void requestFlush('materialize');
                    }, 40);
                }
                return;
            }
            let userInputLocked = false;
            try {
                const lockViewer = liveAnnotationViewer();
                if (lockViewer && typeof lockViewer.setMutationEnabled === 'function') {
                    lockViewer.setMutationEnabled(false);
                    userInputLocked = true;
                }
                // Inside the gate: the finally below ends a catch-up handoff
                // and restores editing when nothing is sent.
                if (exportDeferred(claimed)) return;
                // Materialization owns the user lock (including any catch-up
                // handoff) through ACK-only reconcile + saveCopy.
                if (typeof window.prksRefreshPendingPdfAnnotations === 'function') {
                    try {
                        await window.prksRefreshPendingPdfAnnotations();
                    } catch (_ePend) { /* best-effort refresh */ }
                }
                if (!stillLive()) return;
                if (typeof window.prksWorkHasUnresolvedPdfAnnotationOps === 'function') {
                    const dirty = await window.prksWorkHasUnresolvedPdfAnnotationOps(String(workId));
                    if (!stillLive()) return;
                    if (dirty) {
                        // Keep the claim; a later ACK / startup catch-up retries.
                        return;
                    }
                }
                if (viewerHoldsUnsavedAnnotation()) {
                    // Keep the claim; settling that failure releases it.
                    materializationHeldForUnsaved = true;
                    return;
                }
                // Project ACKNOWLEDGED-only state — require success (fail closed).
                const ackOnly = function () {
                    return Array.isArray(runtime.annotationCache && runtime.annotationCache.items)
                        ? runtime.annotationCache.items
                        : [];
                };
                const matLive = liveAnnotationViewer();
                if (typeof window.prksReconcileViewerAnnotations === 'function' && matLive) {
                    await window.prksReconcileViewerAnnotations(matLive, ackOnly, {
                        isManaged,
                        knownAbsent: () => window.prksKnownAbsentPdfAnnotations(runtime),
                    });
                }
                if (!stillLive()) return;
                if (typeof window.prksWorkHasUnresolvedPdfAnnotationOps === 'function') {
                    const dirtyAfter = await window.prksWorkHasUnresolvedPdfAnnotationOps(
                        String(workId)
                    );
                    if (!stillLive()) return;
                    if (dirtyAfter) {
                        return;
                    }
                }
                const persisted = await exportAndPersistPdfCopy(claimed);
                if (!stillLive()) return;
                if (!persisted) {
                    // No bytes were written (viewer detached / empty copy):
                    // keep the claim and retry it; nothing else may come
                    // along to (no later ACK, reconnect or reload). The flush
                    // stays pending, so a resume after going offline (which
                    // cancels the retry timer) requests it again.
                    if (worker && typeof worker.scheduleRetry === 'function') {
                        worker.scheduleRetry();
                    }
                    return PDF_PASS_NOT_WRITTEN;
                }
                window.prksSettlePdfAnnotationExport(runtime, claimed, persisted.missing);
                // Do not paint ACK-only items into the sidebar here — finally
                // restores effective ack+pending (and skips identical DOM).
                return true;
            } finally {
                // ACK-only reconcile may have removed pending local intent from
                // the live viewer — restore effective ack+pending before unlock.
                // Prefer runtime.viewer after a COW remount rebind.
                const matViewer = liveAnnotationViewer();
                try {
                    await restoreEffectiveViewerAnnotations({ paintList: false });
                } catch (_eRestore) { /* best-effort */ }
                // Resolve desired capability while the controller stays locked
                // (handoff + materializing). Never await after enabling user
                // mutation before the gate ends.
                let unlockToWork = false;
                if (userInputLocked && stillLive()) {
                    if (typeof window.prksResolvePdfAnnotationMutationCapability === 'function') {
                        try {
                            const cap = await window.prksResolvePdfAnnotationMutationCapability(
                                { id: workId, file_path: runtime.filePath },
                                runtime
                            );
                            unlockToWork = !!(cap && cap.mode === 'work');
                            runtime.annotationMutationDurable = !!(cap && cap.durable);
                            runtime.annotationMutationReason = (cap && cap.reason) || '';
                        } catch (_eCap) {
                            unlockToWork = runtime.mode === 'work';
                        }
                    } else {
                        unlockToWork = runtime.mode === 'work';
                    }
                    if (matViewer && typeof matViewer.setMutationEnabled === 'function') {
                        matViewer.setMutationEnabled(false);
                    }
                }
                // Synchronous critical-section exit: clear handoff, enable, end gate.
                // Never unlock a viewer that is still bound to the pre-COW shared
                // path while runtime.filePath already points at the exclusive file.
                prksClearMaterializationHandoff(runtime);
                const unlockViewer = liveAnnotationViewer();
                const viewerBoundExclusive = prksViewerBoundToManagedPath(runtime, runtime.filePath);
                if (userInputLocked && stillLive() && unlockViewer &&
                    typeof unlockViewer.setMutationEnabled === 'function') {
                    const allowUnlock = !!(unlockToWork && viewerBoundExclusive &&
                        !runtime._annotationCatchUpBlocksMutation);
                    runtime.annotationMutationAllowed = allowUnlock;
                    unlockViewer.setMutationEnabled(allowUnlock);
                    // A viewer remounted under this lock recorded preview.
                    if (allowUnlock) runtime.mode = 'work';
                    if (!viewerBoundExclusive && prksManagedPdfApiPath(runtime.filePath)) {
                        lockViewerPendingCowRemount(runtime.filePath);
                        scheduleCowViewerRemount(runtime.filePath);
                    }
                }
                prksEndAnnotationMaterializationGate(runtime);
            }
        }
    }

    let queueRequested = false;
    let saveCount = 0;
    let queueRunning = false;
    let queueDrainPromise = Promise.resolve();

    // A flush never settles a failed local annotation edit: a flush only
    // materializes PDF bytes. The edit stays unsaved
    // in the popup until its own write is recorded (onAnnotationEvent) or the
    // popup is closed, so keep 'local_save_failed', and with it the
    // hasPendingSync() leave guard, across flush passes (#401).
    function keepsLocalSaveFailure() {
        return syncState.lastError === 'local_save_failed';
    }

    function clearFlushError() {
        if (!keepsLocalSaveFailure()) syncState.lastError = '';
    }

    function setFlushError(msg) {
        if (!keepsLocalSaveFailure()) syncState.lastError = msg;
    }

    async function drainFlushQueue() {
        while (queueRequested) {
            if (worker && worker.destroyed) {
                queueRequested = false;
                break;
            }
            if (worker && worker.paused) {
                // PRKS is offline/reconnecting: leave pendingChanges/
                // queueRequested representing the unsynced state and stop --
                // worker.resume() requests exactly one flush once reachable
                // again. Never poll/retry against an unreachable server.
                break;
            }
            if (!stillLive()) {
                queueRequested = false;
                break;
            }
            queueRequested = false;
            syncState.inFlight = true;
            clearFlushError();
            renderSyncIndicator();
            saveCount += 1;
            const saveToken = String(saveCount);
            syncState.activeToken = saveToken;
            try {
                // `true` only when PDF bytes were persisted. A durable pass with
                // no claimed generation exports nothing and must not refresh
                // the "Saved · PDF updated <time>" stamp (#401).
                const persisted = await runWorkAnnotationAndPdfPersistencePass();
                if (!stillLive()) break;
                // The PDF POST answers 200 only after its commit (#1331); the
                // annotation metadata already lives in the sync family.
                if (persisted === true) {
                    syncState.lastConfirmedToken = saveToken;
                    syncState.lastSuccessAt = Date.now();
                }
                syncState.pendingChanges = queueRequested || persisted === PDF_PASS_NOT_WRITTEN;
                clearFlushError();
            } catch (err) {
                if (stillLive() && !(worker && worker.destroyed)) {
                    const msg = err && err.message ? String(err.message) : 'Save failed';
                    if (msg === 'ANNOTATION_MATERIALIZATION_STALE') {
                        // Obsolete claim: the set advanced between prep and the
                        // PDF POST. Do not retry the same export: drop the claim,
                        // refresh a coherent snapshot and rerun catch-up.
                        window.prksDropPdfAnnotationExportClaim(runtime, err.claimed);
                        syncState.pendingChanges = false;
                        setFlushError(msg);
                        renderSyncIndicator();
                        void maybeCatchUpMaterialization();
                    } else if (err && err.scanRefused) {
                        // The annotations are saved; only the PDF file is
                        // behind. Nothing is unsaved, so leaving is safe.
                        const retryInMs = noteScanRefusal(err);
                        syncState.pendingChanges = queueRequested;
                        clearFlushError();
                        if (retryInMs && worker && typeof worker.scheduleRetry === 'function') {
                            worker.scheduleRetry(retryInMs);
                        }
                    } else {
                        // Proves nothing about the scan: a refusal keeps its
                        // attempts and due time for this export.
                        syncState.pendingChanges = true;
                        setFlushError(msg);
                        if (worker && typeof worker.scheduleRetry === 'function') {
                            worker.scheduleRetry();
                        }
                    }
                }
            } finally {
                syncState.inFlight = false;
                renderSyncIndicator();
            }
        }
    }

    function requestFlush(_reason = 'manual') {
        if (worker && worker.destroyed) return undefined;
        if (!stillLive()) return undefined;
        syncState.pendingChanges = true;
        queueRequested = true;
        renderSyncIndicator();
        if (queueRunning) return queueDrainPromise;
        queueRunning = true;
        queueDrainPromise = drainFlushQueue().finally(() => {
            queueRunning = false;
            renderSyncIndicator();
        });
        return queueDrainPromise;
    }

    return {
        requestFlush,
        releaseHeldMaterialization,
        exportCurrent,
        attachWorker(next) {
            worker = next;
        },
    };
}
