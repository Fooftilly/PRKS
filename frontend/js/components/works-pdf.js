/**
 * PDF viewer and annotation integration — loaded on demand when opening a work with a PDF.
 */

import { prksPdfCacheInstallOutcome, prksPostPdfCacheInstall } from '/js/pdf-cache-install.js';
import { createPrksPdfViewer } from '/js/pdf-viewer-runtime.js';

const PRKS_MANAGED_PDF_URL = /^\/api\/assets\/AS-[0-9A-Za-z-]+\/content(?:\?v=[0-9a-f]{1,64})?$/;

/** A managed PDF's identity: its Asset content URL, content version included (#1427). */
function prksManagedPdfApiPath(filePath) {
    const raw = String(filePath || '').split('#')[0].trim();
    return PRKS_MANAGED_PDF_URL.test(raw) ? raw : '';
}

/** Fetches the one coherent annotation snapshot. `mark` is taken before the
 * request and goes to prksPublishAcknowledgedPdfAnnotations with the answer:
 * the cache never takes a snapshot read before an ACK patched it. */
async function prksRequestAnnotationSnapshot(workId) {
    const mark = typeof window.prksOfflineReadMark === 'function'
        ? await window.prksOfflineReadMark().catch(function () { return null; })
        : null;
    const response = await prksRequest(
        `/api/works/${workId}/annotations-snapshot`,
        { cache: 'no-store' },
        { dedupe: false, retry: false, freshForMs: 0 }
    );
    return { response, mark };
}

/**
 * True when the mounted viewer is bound to the given managed PDF path.
 * Distinct from "a viewer exists" — after a failed COW remount the old
 * shared-URL viewer is intentionally kept while runtime.filePath already
 * points at the exclusive path.
 */
function prksViewerBoundToManagedPath(runtime, path) {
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
function prksSha256HexSync(buffer) {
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

async function prksSha256Hex(buffer) {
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
async function prksStoredExportMatches(body, buffer, bufferSha) {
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
async function prksStoredPdfBytes(body, path, buffer, bufferSha, fetchImpl) {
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

function prksResolvePdfCtx(element) {
    if (typeof prksOwnerTabContext === 'function' && element) {
        const fromEl = prksOwnerTabContext(element);
        if (fromEl) return fromEl;
    }
    return typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
}

function prksPdfRuntime(ctx) {
    const owner = ctx || prksResolvePdfCtx();
    return owner && typeof owner.getResource === 'function' ? owner.getResource('pdf') : null;
}

function prksPdfViewer(ctx) {
    const rt = prksPdfRuntime(ctx);
    return rt && rt.viewer ? rt.viewer : null;
}

function prksPdfOwnerOrFocused(ctx) {
    if (ctx && typeof ctx.getResource === 'function') return ctx;
    return typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
}

function prksAnnotationTypeStr(obj) {
    if (!obj || typeof obj !== 'object') return '';
    return String(obj.type || obj.subtype || obj.annotationType || '').toLowerCase();
}

/** PDF / EmbedPDF link annotations (URI, internal GoTo, etc.) — sidebar list only when filtered. */
function prksIsPdfLinkAnnotation(item) {
    if (!item || typeof item !== 'object') return false;
    // Numeric types follow EmbedPDF's PdfAnnotationSubtype: TEXT = 1 (sticky note), LINK = 2.
    const rawType = item.type ?? item.annotationType ?? item.subtype ?? item.Subtype;
    const t = prksAnnotationTypeStr(item);
    if (t.includes('link')) return true;
    const sub = String(item.subtype || item.Subtype || '').toLowerCase();
    if (sub.includes('link')) return true;
    const uriLike = (v) =>
        typeof v === 'string' && v.trim() && (/^https?:\/\//i.test(v) || v.includes('://'));
    if (uriLike(item.uri) || uriLike(item.url) || uriLike(item.URL)) return true;
    const action = item.action;
    if (action && typeof action === 'object') {
        const at = String(action.type || action.S || action.s || '').toLowerCase();
        if (['uri', 'goto', 'gotor', 'launch', 'named'].some((x) => at.includes(x))) return true;
        const dest = action.uri || action.URL || action.url;
        if (uriLike(dest)) return true;
    }
    if (item.dest != null || item.destination != null) return true;
    // pdf.js Link = 2; EmbedPDF often omits URI on flattened state clones — treat 2 as link unless it looks like text markup.
    if (rawType === 2 || rawType === '2') {
        return !prksEmbedType2IsUserTextMarkup(item);
    }
    return false;
}

/** True when numeric type 2 is editor text markup (highlight/ink), not a PDF link. */
function prksEmbedType2IsUserTextMarkup(item) {
    if (!item || typeof item !== 'object') return false;
    if (Array.isArray(item.inkList) && item.inkList.length > 0) return true;
    if (Array.isArray(item.segmentRects) && item.segmentRects.length > 0) return true;
    const blob = [item.subtype, item.subType, item.annotationType, item.type, item.name]
        .filter((x) => x != null && x !== '')
        .map((x) => String(x).toLowerCase())
        .join(' ');
    if (/highlight|underline|strike|squiggly|ink|freetext|textmarkup/.test(blob)) return true;
    if (item.custom && typeof item.custom === 'object' && Object.keys(item.custom).length > 0) return true;
    return false;
}

/** pdf.js AnnotationType numbers (Link = 2 handled via prksIsPdfLinkAnnotation + prksEmbedType2IsUserTextMarkup). */
const PRKS_PDF_ANN_TYPE_USER_NUM = new Set([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
const PRKS_PDF_ANN_TYPE_DENY_NUM = new Set([2, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);

function prksPdfAnnotationPrimaryTypeNumber(item) {
    if (!item || typeof item !== 'object') return NaN;
    const raw = item.type ?? item.annotationType ?? item.subtype ?? item.Subtype;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return parseInt(raw.trim(), 10);
    return NaN;
}

/** A comment reply (`/IRT`). PRKS keeps no reply threads, so replies stay in the PDF unmanaged. */
function prksIsPdfAnnotationReply(item) {
    if (!item || typeof item !== 'object') return false;
    return [item.inReplyToId, item.inReplyTo, item.irt, item.IRT].some((v) => v != null && v !== '');
}

/**
 * Sidebar list + API persistence: only annotations users create in the editor (highlights, ink, …).
 * Excludes embedded PDF artifacts (links, watermarks, widgets, …) and replies.
 */
function prksIsUserMarkupAnnotation(item) {
    if (!item || typeof item !== 'object') return false;
    if (prksIsPdfAnnotationReply(item)) return false;
    if (prksIsPdfLinkAnnotation(item)) return false;

    const id = item.id || item.uuid || item.annotationId || item._id || item.annotation_id || item.ID;
    if (!id) return false;

    const geometryBacked = isLikelyAnnotationObject(item);
    const typLo = String(item.type || item.annotationType || item.subtype || '').toLowerCase();
    const pageOk =
        item.pageIndex != null ||
        item.page != null ||
        item.pageNumber != null ||
        item.page_index != null;
    const persistedTextNote =
        !geometryBacked &&
        pageOk &&
        (typLo === 'note' || typLo === 'comment' || typLo === 'freetext' || typLo === 'text') &&
        !!(item.contents || item.content || item.comment || item.text);

    if (!geometryBacked && !persistedTextNote) return false;

    // EmbedPDF text markup: strong geometry + record hints (type fields often numeric only).
    if (geometryBacked) {
        if (Array.isArray(item.segmentRects) && item.segmentRects.length > 0) return true;
        if (Array.isArray(item.inkList) && item.inkList.length > 0) return true;
        const rec = item.recordType || item.schemaType || item.annotationKind || item.variant || item.name;
        if (
            typeof rec === 'string' &&
            /highlight|underline|strike|squiggly|ink|freetext|textmarkup|caret|line|polygon|polyline|square|circle|stamp/i.test(
                rec
            )
        ) {
            return true;
        }
    }

    const typeNum = prksPdfAnnotationPrimaryTypeNumber(item);
    if (Number.isFinite(typeNum)) {
        if (typeNum === 2 && prksEmbedType2IsUserTextMarkup(item)) return true;
        if (PRKS_PDF_ANN_TYPE_DENY_NUM.has(typeNum)) return false;
        if (PRKS_PDF_ANN_TYPE_USER_NUM.has(typeNum)) return true;
    }

    const parts = [item.type, item.annotationType, item.subtype, item.subType, item.Subtype]
        .filter((v) => v != null && v !== '')
        .map((v) => (typeof v === 'string' ? v : String(v)).toLowerCase());
    const blob = parts.join(' ');

    const denySubstr = [
        'watermark',
        'widget',
        'popup',
        'fileattachment',
        'movie',
        'sound',
        'screen',
        'printermark',
        'trapnet',
        'redact',
    ];
    if (denySubstr.some((d) => blob.includes(d))) return false;

    const tokens = blob.split(/[^a-z0-9]+/).filter(Boolean);
    const denyTokens = new Set([
        'watermark',
        'widget',
        'popup',
        'movie',
        'sound',
        'screen',
        'trapnet',
        'redact',
        'attachment',
    ]);
    if (tokens.some((t) => denyTokens.has(t))) return false;

    const allowTokens = new Set([
        'highlight',
        'underline',
        'strikeout',
        'strikethrough',
        'strike',
        'squiggly',
        'ink',
        'freetext',
        'caret',
        'stamp',
        'square',
        'circle',
        'line',
        'polygon',
        'polyline',
        'text',
        'note',
        'comment',
    ]);
    if (tokens.some((t) => allowTokens.has(t))) return true;

    const allowNeedle = [
        'highlight',
        'underline',
        'strikeout',
        'strikethrough',
        'squiggly',
        'freetext',
        'textmarkup',
    ];
    if (allowNeedle.some((n) => blob.includes(n))) return true;

    const custom = item.custom && typeof item.custom === 'object' ? item.custom : null;
    if (custom && typeof custom.prksComment === 'string' && custom.prksComment.trim()) return true;

    return false;
}

function isLikelyAnnotationObject(value) {
    if (!value || typeof value !== 'object' || value.deleted === true) return false;
    const id = value.id || value.uuid || value.annotationId || value._id || value.annotation_id || value.ID;
    if (!id) return false;
    
    // Relaxed check: if it has geometry and an ID, it's likely an annotation
    const hasGeometry = !!(
        value.rect ||
        value.rects ||
        value.quadPoints ||
        value.points ||
        value.position ||
        value.location ||
        value.box ||
        value.Rect ||
        value.QuadPoints ||
        (Array.isArray(value.segmentRects) && value.segmentRects.length > 0) ||
        (Array.isArray(value.inkList) && value.inkList.length > 0) ||
        (Array.isArray(value.vertices) && value.vertices.length > 0)
    );
    if (!hasGeometry) return false;
    
    const typeRaw = value.type || value.annotationType || value.subtype || value.subType || value.Subtype || '';
    const type = (typeof typeRaw === 'string' ? typeRaw : String(typeRaw)).toLowerCase();
    const hasType = ['high', 'mark', 'text', 'comment', 'strike', 'under', 'stamp', 'note', 'ink', 'shape', 'freetext', 'square', 'circle', 'line', 'poly', 'squiggly'].some((t) => type.includes(t));
    const hasContent = !!(value.contents || value.content || value.comment || value.text || value.body);
    
    return hasType || hasContent || !!value.rect || !!value.rects || !!value.quadPoints || (Array.isArray(value.segmentRects) && value.segmentRects.length > 0);
}

function prksViewerAnnotationObjects(viewer) {
    if (!viewer || typeof viewer.getAnnotations !== 'function') return [];
    const out = [];
    for (const a of viewer.getAnnotations() || []) {
        const obj = a && a.raw && typeof a.raw === 'object' ? a.raw : a;
        if (obj && typeof obj === 'object') out.push(obj);
    }
    return out;
}

function prksFindViewerAnnotation(viewer, annId) {
    const sid = String(annId);
    for (const obj of prksViewerAnnotationObjects(viewer)) {
        const id = obj.id || obj.uuid || obj.annotationId || obj._id;
        if (id != null && String(id) === sid) return obj;
    }
    return null;
}

function annotationListPageIndex(item) {
    if (!item || typeof item !== 'object') return Number.POSITIVE_INFINITY;
    const p = item.pageIndex ?? item.page ?? item.pageNumber ?? item.page_index;
    if (p === undefined || p === null) return Number.POSITIVE_INFINITY;
    const n = Number(p);
    return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

function annotationListVerticalKey(item) {
    if (!item || typeof item !== 'object') return 0;
    const r = item.rect;
    if (r && r.origin && Number.isFinite(Number(r.origin.y))) return Number(r.origin.y);
    const segs = item.segmentRects;
    if (Array.isArray(segs)) {
        let minY = Infinity;
        for (const s of segs) {
            if (s && s.origin && Number.isFinite(Number(s.origin.y))) {
                minY = Math.min(minY, Number(s.origin.y));
            }
        }
        if (Number.isFinite(minY)) return minY;
    }
    return 0;
}

/** Sidebar + persisted list: page order (0-based index), then top-to-bottom on page, then id. */
function sortAnnotationsByPage(items) {
    if (!Array.isArray(items) || items.length === 0) return Array.isArray(items) ? items.slice() : [];
    if (items.length === 1) return items.slice();
    return items.slice().sort((a, b) => {
        const pa = annotationListPageIndex(a);
        const pb = annotationListPageIndex(b);
        if (pa !== pb) return pa - pb;
        const ya = annotationListVerticalKey(a);
        const yb = annotationListVerticalKey(b);
        if (ya !== yb) return ya - yb;
        const ida = String(a.id || a.uuid || a.annotationId || '');
        const idb = String(b.id || b.uuid || b.annotationId || '');
        return ida.localeCompare(idb);
    });
}

function annotationToText(item) {
    if (!item || typeof item !== 'object') return '';
    // Prefer PRKS comment as the human label (matches EmbedPDF behavior of renaming when commented).
    if (
        item.custom &&
        typeof item.custom === 'object' &&
        typeof item.custom.prksComment === 'string' &&
        item.custom.prksComment.trim()
    ) {
        return item.custom.prksComment.trim();
    }
    // Omit author in the sidebar — single-user app; author is fixed in viewer config, not listed here.
    const fields = [item.contents, item.content, item.comment, item.text, item.subject, item.title, item.body];
    let joined = fields.filter(Boolean).join(' ').trim();
    if (/^(Guest|Anonymous|nikola|you)$/i.test(joined)) joined = '';
    const annAuthor = getPrksAnnotationAuthor();
    if (joined && annAuthor && joined.toLowerCase() === annAuthor.toLowerCase()) joined = '';
    if (joined) return joined;
    
    // Fallback for highlights with no user-added text
    const typeRaw = item.type || item.annotationType || item.subtype || '';
    const type = (typeof typeRaw === 'string' ? typeRaw : String(typeRaw)).toLowerCase();
    if (type.includes('highlight')) return prksI18n.t('work.annotations.type.highlight');
    if (type.includes('underline')) return prksI18n.t('work.annotations.type.underline');
    if (type.includes('strike')) return prksI18n.t('work.annotations.type.strike');
    if (type.includes('squiggly')) return prksI18n.t('work.annotations.type.squiggly');
    if (type.includes('text') || type.includes('comment') || type.includes('note')) return prksI18n.t('work.annotations.type.comment');
    if (type.includes('ink')) return prksI18n.t('work.annotations.type.ink');
    return '';
}

function prksEscapePdfAnnLabelForWiki(label) {
    // Keep label safe for `[[pdf:id|label]]` (no `]]`, no newlines, no `|`).
    return String(label || '')
        .replace(/\r?\n/g, ' ')
        .replace(/\]\]/g, '] ]')
        .replace(/\|/g, '/')
        .trim();
}

function prksBuildPdfAnnWikiLink(annId, label) {
    const id = annId == null ? '' : String(annId);
    if (!id) return '';
    const lab = label != null ? prksEscapePdfAnnLabelForWiki(label) : '';
    return lab ? `[[pdf:${id}|${lab}]]` : `[[pdf:${id}]]`;
}

function escapeHtml(s) {
    if (typeof window.prksEscapeHtml === 'function') return window.prksEscapeHtml(s);
    if (s == null) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function prksAnnotationCommentText(annObj) {
    if (!annObj || typeof annObj !== 'object') return '';
    const custom = annObj.custom && typeof annObj.custom === 'object' ? annObj.custom : null;
    // PRKS comment field (kept separate from EmbedPDF's own `custom.text`, which may contain extracted text).
    if (custom && typeof custom.prksComment === 'string') return custom.prksComment;
    // Fallback to standard PDF annotation contents (for comments authored outside PRKS / EmbedPDF defaults).
    if (typeof annObj.contents === 'string' && annObj.contents.trim()) return annObj.contents.trim();
    return '';
}

function prksSyncAnnotationPopup(ctx) {
    if (typeof window.prksVueSyncWorkPdfAnnotationPopup === 'function') {
        window.prksVueSyncWorkPdfAnnotationPopup(ctx);
    }
    prksSyncAnnotationDrawer(ctx);
}

/**
 * Optional display strings already attached for #61. This drawer does not
 * write them and does not define categories, tags, or their meaning.
 */
function prksAnnotationDrawerMetadataLabels(item) {
    const custom = item && item.custom && typeof item.custom === 'object' ? item.custom : null;
    const raw = custom && custom.metadataLabels;
    if (!Array.isArray(raw)) return [];
    const labels = [];
    for (const entry of raw) {
        if (typeof entry !== 'string') continue;
        const text = entry.trim();
        if (text) labels.push(text);
    }
    return labels;
}

/** The label PRKS holds for a 1-based PDF position, or ''. */
function prksPdfPageLabelText(labels, pageNumber) {
    const label = Array.isArray(labels) ? labels[pageNumber - 1] : '';
    return typeof label === 'string' ? label.trim() : '';
}

function prksPdfPageReference(labels, pageNumber) {
    const bridge = window.prksPageLabels;
    if (bridge && typeof bridge.reference === 'function') {
        return bridge.reference(Array.isArray(labels) ? labels : null, pageNumber);
    }
    return prksI18n.t('pageLabels.refPage', { page: pageNumber });
}

function prksProjectPdfAnnotationDrawerItem(item, index, labels) {
    const id = item && (item.id || item.uuid || item.annotationId || item._id);
    if (id == null || id === '') return null;
    const text = annotationToText(item) || ('Annotation ' + (Number(index) + 1));
    const commentRaw = prksAnnotationCommentText(item).trim();
    const pageIndex = prksPageIndexFromAnnotationObject(item);
    const pageLabel = Number.isFinite(pageIndex) ? prksPdfPageReference(labels, pageIndex + 1) : 'Unknown page';
    const pageDisp = Number.isFinite(pageIndex)
        ? prksPdfPageLabelText(labels, pageIndex + 1) || pageIndex + 1
        : null;
    const alreadyHasPage = typeof text === 'string' && /\s-\s*p\.\s*\d+/i.test(text);
    const label = pageDisp != null && !alreadyHasPage ? (text + ' - p. ' + pageDisp) : text;
    return {
        id: String(id),
        index: Number(index),
        text: text,
        comment: commentRaw && commentRaw !== text ? commentRaw : '',
        pageLabel: pageLabel,
        pageIndex: Number.isFinite(pageIndex) ? pageIndex : null,
        wikiLink: prksBuildPdfAnnWikiLink(id, label),
        metadataLabels: prksAnnotationDrawerMetadataLabels(item),
    };
}
window.prksProjectPdfAnnotationDrawerItem = prksProjectPdfAnnotationDrawerItem;

function prksSyncAnnotationDrawer(ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    if (!owner) return;
    const pdf = prksPdfRuntime(owner);
    if (
        pdf &&
        pdf.viewer &&
        pdf.annotationDrawer &&
        typeof pdf.viewer.setAnnotationDrawerOpen === 'function'
    ) {
        try {
            pdf.viewer.setAnnotationDrawerOpen(!!pdf.annotationDrawer.open);
        } catch (_e) {}
    }
    if (typeof window.prksVueSyncWorkPdfAnnotationDrawer === 'function') {
        window.prksVueSyncWorkPdfAnnotationDrawer(owner);
    }
}

function prksAnnotationDrawerStorage() {
    try {
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (_e) {}
    return null;
}

function prksAnnotationDrawerMetrics(pane) {
    let paneWidth = 0;
    if (pane && typeof pane.getBoundingClientRect === 'function') {
        const rect = pane.getBoundingClientRect();
        paneWidth = rect && Number(rect.width) > 0 ? Number(rect.width) : 0;
    }
    let mobile = false;
    try {
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root && root.classList && root.classList.contains('prks-force-mobile')) mobile = true;
        else if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 900px)').matches) {
            mobile = true;
        }
    } catch (_e) {}
    return { paneWidth: paneWidth, mobile: mobile };
}

/**
 * Pinned layout changes the viewer box and asks that viewer to resize.
 * Fit Width and Fit Page then recompute from the new viewport. An explicit
 * percentage is left alone. Pin, unpin, and width changes do not create a
 * viewer or change viewerSetupToken.
 */
function prksLayoutAnnotationDrawer(ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || typeof pdf.readAnnotationDrawer !== 'function') return false;
    const pane = owner && typeof owner.query === 'function' ? owner.query('.work-pdf-pane') : null;
    if (pane && typeof pdf.noteAnnotationDrawerFrame === 'function') {
        pdf.noteAnnotationDrawerFrame(prksAnnotationDrawerMetrics(pane));
    }
    const effect = typeof pdf.annotationDrawerLayoutEffect === 'function'
        ? pdf.annotationDrawerLayoutEffect()
        : { read: pdf.readAnnotationDrawer(), resized: false };
    if (pane && typeof window.prksApplyPdfAnnotationDrawerChrome === 'function') {
        window.prksApplyPdfAnnotationDrawerChrome(pane, effect.read);
    }
    if (effect.resized) {
        const viewer = pdf.viewer;
        const token = pdf.viewerSetupToken;
        const zoomLayout = viewer && typeof viewer.getZoomLayout === 'function' ? viewer.getZoomLayout() : null;
        const zoomAction = typeof window.prksPdfAnnotationDrawerZoomAction === 'function'
            ? window.prksPdfAnnotationDrawerZoomAction(zoomLayout)
            : 'follow-container';
        // preserve: keep the explicit percentage. recompute / follow-container:
        // the smaller or larger viewer box is the recompute. EmbedPDF refits
        // Fit Width and Fit Page from that box and does not change a number.
        if (zoomAction === 'preserve' || zoomAction === 'recompute' || zoomAction === 'follow-container') {
            if (typeof pdf.resize === 'function') pdf.resize();
        }
        if (pdf.viewer !== viewer || pdf.viewerSetupToken !== token) return false;
    }
    prksSyncAnnotationDrawer(owner);
    return true;
}
window.prksLayoutAnnotationDrawer = prksLayoutAnnotationDrawer;

function prksWatchAnnotationDrawerPane(ctx, runtime, generation) {
    if (!runtime || runtime._drawerPaneObserver) return;
    const pane = ctx && typeof ctx.query === 'function' ? ctx.query('.work-pdf-pane') : null;
    if (!pane || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(function () {
        if (!runtime || runtime._destroyed) return;
        if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation)) return;
        prksLayoutAnnotationDrawer(ctx);
    });
    try {
        observer.observe(pane);
    } catch (_e) {
        return;
    }
    runtime._drawerPaneObserver = observer;
}

function prksOpenAnnotationDrawer(ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || typeof pdf.openAnnotationDrawer !== 'function') return false;
    const viewer = pdf.viewer;
    const token = pdf.viewerSetupToken;
    pdf.openAnnotationDrawer();
    if (pdf.viewer !== viewer || pdf.viewerSetupToken !== token) return false;
    prksLayoutAnnotationDrawer(owner);
    return true;
}
window.prksOpenAnnotationDrawer = prksOpenAnnotationDrawer;

function prksCloseAnnotationDrawer(ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || typeof pdf.closeAnnotationDrawer !== 'function') return false;
    const viewer = pdf.viewer;
    const token = pdf.viewerSetupToken;
    const closed = pdf.closeAnnotationDrawer();
    if (!closed) return false;
    if (pdf.viewer !== viewer || pdf.viewerSetupToken !== token) return false;
    prksLayoutAnnotationDrawer(owner);
    return true;
}
window.prksCloseAnnotationDrawer = prksCloseAnnotationDrawer;

function prksToggleAnnotationDrawer(ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || typeof pdf.toggleAnnotationDrawer !== 'function') return false;
    const viewer = pdf.viewer;
    const token = pdf.viewerSetupToken;
    const toggled = pdf.toggleAnnotationDrawer();
    if (pdf.viewer !== viewer || pdf.viewerSetupToken !== token) return false;
    prksLayoutAnnotationDrawer(owner);
    return !!toggled;
}


/**
 * Drag preview. Sets the painted width and, when pinned, resizes the viewer.
 * Does not write the runtime preference and does not republish the list.
 * The gesture commits that preference once, on pointerup.
 */
function prksPreviewAnnotationDrawerWidth(ctx, width) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || !Number.isFinite(Number(width))) return false;
    const pane = owner && typeof owner.query === 'function' ? owner.query('.work-pdf-pane') : null;
    const painted = typeof pdf.annotationDrawerLayoutWidth === 'function'
        ? pdf.annotationDrawerLayoutWidth(width)
        : width;
    if (pane && pane.style && typeof pane.style.setProperty === 'function') {
        pane.style.setProperty('--pdf-annotation-drawer-width', Math.round(painted) + 'px');
    }
    const read = typeof pdf.readAnnotationDrawer === 'function' ? pdf.readAnnotationDrawer() : null;
    if (read && read.placement === 'pinned' && typeof pdf.resize === 'function') pdf.resize();
    return true;
}
window.prksPreviewAnnotationDrawerWidth = prksPreviewAnnotationDrawerWidth;

/** Cancelled drag. Restores the runtime's painted width without persisting. */
function prksRestoreAnnotationDrawerWidth(ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || typeof pdf.readAnnotationDrawer !== 'function') return false;
    const pane = owner && typeof owner.query === 'function' ? owner.query('.work-pdf-pane') : null;
    const read = pdf.readAnnotationDrawer();
    if (pane && typeof window.prksApplyPdfAnnotationDrawerChrome === 'function') {
        window.prksApplyPdfAnnotationDrawerChrome(pane, read);
    }
    if (read && read.placement === 'pinned' && typeof pdf.resize === 'function') pdf.resize();
    return true;
}
window.prksRestoreAnnotationDrawerWidth = prksRestoreAnnotationDrawerWidth;

function prksDrawerAnnotationItem(pdf, annId) {
    const items = pdf && pdf.annotationList && Array.isArray(pdf.annotationList.items)
        ? pdf.annotationList.items
        : [];
    const id = annId == null ? '' : String(annId);
    if (!id) return null;
    for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const itemId = item && (item.id || item.uuid || item.annotationId || item._id);
        if (itemId != null && String(itemId) === id) return { item: item, index: index };
    }
    return null;
}

window.jumpToPdfAnnotationFromDrawer = async function (ctx, annId) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    const found = prksDrawerAnnotationItem(pdf, annId);
    if (!found) return false;
    const st = pdf && pdf.annotationEditorState;
    if (st && String(st.annId) !== String(annId) && typeof window.closePdfAnnotationEditor === 'function') {
        window.closePdfAnnotationEditor(owner, { annId: st.annId, reason: 'selection' });
    }
    const pageIndex = prksPageIndexFromAnnotationObject(found.item);
    await window.jumpToPdfAnnotation(
        annId,
        Number.isFinite(pageIndex) ? pageIndex : undefined,
        found.item,
        owner
    );
    return true;
};

window.openPdfAnnotationEditorFromDrawer = function (ctx, annId) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    const found = prksDrawerAnnotationItem(pdf, annId);
    if (!found) return false;
    void window.openPdfAnnotationEditorByIndex(found.index, owner);
    return true;
};

window.copyPdfAnnotationWikiLink = async function (ctx, annId) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    const found = prksDrawerAnnotationItem(pdf, annId);
    if (!found) return false;
    const projected = prksProjectPdfAnnotationDrawerItem(found.item, found.index, pdf.pageLabels);
    const wikiLink = projected && projected.wikiLink;
    if (!wikiLink) return false;
    try {
        await window.prksCopyTextToClipboard(wikiLink);
        return true;
    } catch (_e) {
        return false;
    }
};

// User path: plain delete after materialization lock. Not reconcile's programmatic delete.
window.deletePdfAnnotationFromList = async function (ctx, annId) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || annId == null || annId === '') return false;
    const ticket =
        typeof pdf.captureAnnotationPopupTicket === 'function'
            ? pdf.captureAnnotationPopupTicket({
                  directId: annId,
                  generation: owner && typeof owner.generation === 'number' ? owner.generation : null,
              })
            : null;
    if (!ticket || ticket.deletable !== true) return false;
    const confirmed =
        typeof prksConfirmDeletePdfAnnotation === 'function'
            ? await prksConfirmDeletePdfAnnotation()
            : window.confirm(prksI18n.t('dialogs.deleteAnnotation.fallback'));
    if (!confirmed) return false;
    if (owner && owner.destroyed) return false;
    const until = prksAnnotationMutationWaitDeadline();
    do {
        await prksWaitOutAnnotationMaterialization(pdf, { deadline: until });
    } while (prksAnnotationMaterializationReclaimed(pdf, until));
    if (owner && owner.destroyed) return false;
    if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return false;
    if (typeof pdf.annotationPopupWriteStill === 'function' && !pdf.annotationPopupWriteStill(ticket)) {
        return false;
    }
    if (!prksPdfUserMutationStillAllowed(pdf)) {
        prksRefusePdfUserMutation(pdf);
        return false;
    }
    if (pdf.annotationMutationDurable !== true &&
        typeof prksOfflineGuardMutation === 'function' && prksOfflineGuardMutation()) return false;
    const viewer = ticket.viewer;
    if (viewer && pdf.viewer === viewer && typeof viewer.deleteAnnotation === 'function') {
        try {
            await viewer.deleteAnnotation(String(annId));
            if (typeof window.closePdfAnnotationEditor === 'function') {
                const st = pdf && pdf.annotationEditorState;
                if (st && String(st.annId) === String(annId)) {
                    window.closePdfAnnotationEditor(owner, { annId: annId, reason: 'delete' });
                }
            }
            return true;
        } catch (_e) {}
    }
    return false;
};

function prksAnnotationPopupGenerationCurrent(owner, ticket) {
    if (!ticket || typeof ticket.generation !== 'number') return true;
    if (!owner || typeof owner.isCurrent !== 'function') return true;
    return owner.isCurrent(ticket.generation);
}

function prksOpenAnnotationPopupSession(owner, annId, item, opts) {
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || typeof pdf.openAnnotationPopup !== 'function') return false;
    if (pdf.mode !== 'work') return false;
    const id = annId == null ? '' : String(annId);
    if (!id) return false;
    const viewer = prksPdfViewer(owner);
    let source = item || null;
    try {
        const live = viewer ? prksFindViewerAnnotation(viewer, id) : null;
        if (live) source = live;
    } catch (_e) {}
    if (!source) return false;
    const comment = prksAnnotationCommentText(source);
    const pageIndex = prksPageIndexFromAnnotationObject(source);
    const pageFromItem = source.pageIndex ?? source.page ?? source.pageNumber ?? source.page_index;
    const resolvedPage = Number.isFinite(pageIndex)
        ? pageIndex
        : pageFromItem != null && pageFromItem !== '' && Number.isFinite(Number(pageFromItem))
          ? Number(pageFromItem)
          : null;
    const type =
        (typeof annotationTypeLabel === 'function' ? annotationTypeLabel(source) : '') || 'Annotation';
    // List opens must land on the annotation's page before the session starts.
    // The scroller virtualizes pages, so selecting an offscreen id does not
    // mount its anchor. Viewer-originated requests are already on that page.
    if (!(opts && opts.reason === 'viewer') && viewer) {
        if (
            Number.isFinite(Number(resolvedPage)) &&
            Number(resolvedPage) >= 0 &&
            typeof viewer.goToPage === 'function'
        ) {
            try {
                viewer.goToPage(Number(resolvedPage) + 1);
            } catch (_eNav) {}
        }
        if (typeof viewer.selectAnnotation === 'function') {
            try {
                viewer.selectAnnotation(id);
            } catch (_eSel) {}
        }
    }
    const opened = pdf.openAnnotationPopup({
        annId: id,
        pageIndex: resolvedPage,
        comment: comment,
        meta: (resolvedPage != null ? prksPdfPageReference(pdf.pageLabels, Number(resolvedPage) + 1) : 'Page ?') + ' · ' + type,
        custom: source.custom && typeof source.custom === 'object' ? source.custom : {},
        docId: viewer && typeof viewer.getDocumentId === 'function' ? viewer.getDocumentId() : null,
        generation: owner && typeof owner.generation === 'number' ? owner.generation : null,
        deletable: opts && typeof opts.deletable === 'boolean' ? opts.deletable : undefined,
        quotable: typeof window.prksPassageQuotableAnnotation === 'function' &&
            window.prksPassageQuotableAnnotation(source.raw && typeof source.raw === 'object' ? source.raw : source),
    });
    if (!opened) return false;
    prksSyncAnnotationPopup(owner);
    return true;
}

window.closePdfAnnotationEditor = function (ctx, opts) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || typeof pdf.closeAnnotationPopup !== 'function') return;
    const options = opts && typeof opts === 'object' ? opts : null;
    if (
        options &&
        typeof options.generation === 'number' &&
        owner &&
        typeof owner.isCurrent === 'function' &&
        !owner.isCurrent(options.generation)
    ) {
        return;
    }
    const annId = options && options.annId != null ? options.annId : undefined;
    const closed = pdf.closeAnnotationPopup(annId);
    if (!closed) return;
    if (!options || options.reason !== 'viewer') {
        const viewer = pdf.viewer;
        if (viewer && typeof viewer.deselectAnnotation === 'function') {
            try {
                viewer.deselectAnnotation();
            } catch (_e) {}
        }
    }
    prksSyncAnnotationPopup(owner);
};

window.openPdfAnnotationEditorByIndex = async function (idx, ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    if (!owner) return;
    const pdf = prksPdfRuntime(owner);
    const c = pdf && pdf.annotationList;
    if (!c || !Array.isArray(c.items) || c.items[idx] == null) return;
    const item = c.items[idx];
    const annId = item.id || item.uuid || item.annotationId || item._id;
    if (!annId) return;
    prksOpenAnnotationPopupSession(owner, annId, item, null);
};

window.openPdfAnnotationEditorById = async function (ctxOrId, maybeId, opts) {
    let owner = null;
    let annId = ctxOrId;
    let options = opts;
    if (ctxOrId && typeof ctxOrId.getResource === 'function') {
        owner = ctxOrId;
        annId = maybeId;
    } else {
        owner = prksPdfOwnerOrFocused();
        options = maybeId && typeof maybeId === 'object' ? maybeId : opts;
    }
    if (!owner || annId == null || annId === '') return;
    const id = String(annId);
    const pdf = prksPdfRuntime(owner);
    const c = pdf && pdf.annotationList;
    const items = c && Array.isArray(c.items) ? c.items : [];
    const item = items.find((entry) => {
        const itemId = entry && (entry.id || entry.uuid || entry.annotationId || entry._id);
        return itemId != null && String(itemId) === id;
    });
    prksOpenAnnotationPopupSession(owner, id, item || null, options || null);
};

function prksViewerProgrammaticDelete(viewer, annId) {
    if (!viewer || typeof viewer.deleteAnnotation !== 'function') {
        return Promise.resolve();
    }
    const useProg = typeof viewer.beginProgrammaticAnnotationMutation === 'function' &&
        typeof viewer.endProgrammaticAnnotationMutation === 'function';
    // The viewer reads the bracket when called; holding it across the wait would mark user writes as PRKS's.
    if (useProg) viewer.beginProgrammaticAnnotationMutation();
    try {
        return Promise.resolve(viewer.deleteAnnotation(String(annId)));
    } finally {
        if (useProg) viewer.endProgrammaticAnnotationMutation();
    }
}

function prksViewerProgrammaticUpdate(viewer, annId, patch) {
    if (!viewer || typeof viewer.updateAnnotation !== 'function') return;
    const useProg = typeof viewer.beginProgrammaticAnnotationMutation === 'function' &&
        typeof viewer.endProgrammaticAnnotationMutation === 'function';
    if (useProg) viewer.beginProgrammaticAnnotationMutation();
    try {
        viewer.updateAnnotation(String(annId), patch);
    } finally {
        if (useProg) viewer.endProgrammaticAnnotationMutation();
    }
}

/** Begin a materialization/projection critical section. Idempotent if already held. */
function prksBeginAnnotationMaterializationGate(runtime) {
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

function prksEndAnnotationMaterializationGate(runtime) {
    if (!runtime) return;
    if (typeof runtime._endAnnotationMaterializationGate === 'function') {
        runtime._endAnnotationMaterializationGate();
    } else {
        runtime._annotationMaterializing = false;
        runtime._annotationMaterializationGate = null;
    }
}

function prksBeginMaterializationHandoff(runtime) {
    if (!runtime) return;
    // Blocks user mutation across catch-up gate release → materialization
    // gate acquire. Cleared only in materialization's final sync cleanup.
    runtime._annotationMaterializationHandoff = true;
    runtime.annotationMutationAllowed = false;
}

function prksClearMaterializationHandoff(runtime) {
    if (!runtime) return;
    runtime._annotationMaterializationHandoff = false;
}

/** Tombstone ids from acknowledged state — seed reconciler managed set. */
function prksKnownAbsentAnnotationSeed(runtime) {
    const state = runtime && runtime.annotationState;
    const known = state && state.known_absent;
    if (!known || typeof known !== 'object' || Array.isArray(known)) return null;
    return known;
}

/**
 * User-originated sidebar/editor mutations must not use the programmatic
 * escape hatch (that is reconcile-only). Wait out the materialization gate
 * and catch-up→materialize handoff under one deadline/lifecycle loop — never
 * an unbounded `await gate` (destroy/pause does not resolve the gate Promise).
 */
async function prksWaitOutAnnotationMaterialization(pdf, opts) {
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

function prksAnnotationMutationWaitDeadline() {
    return Date.now() + 30000;
}

function prksAnnotationMaterializationBusy(pdf, waitForHandoff) {
    if (!pdf) return false;
    if (pdf._annotationMaterializing) return true;
    if (waitForHandoff && pdf._annotationMaterializationHandoff) return true;
    const gate = pdf._annotationMaterializationGate;
    return !!(gate && typeof gate.then === 'function');
}

/** Destroyed, paused, or past the deadline: stop waiting; the caller's checks decide. */
function prksAnnotationMaterializationWaitOver(pdf, deadline) {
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
function prksAnnotationMaterializationReclaimed(pdf, deadline) {
    if (!prksAnnotationMaterializationBusy(pdf, true)) return false;
    return !prksAnnotationMaterializationWaitOver(pdf, deadline);
}

function prksPdfUserMutationStillAllowed(pdf) {
    if (!pdf) return false;
    if (pdf.annotationMutationAllowed === false) return false;
    if (pdf._annotationCatchUpBlocksMutation) return false;
    if (pdf._annotationMaterializationHandoff) return false;
    if (pdf._annotationMaterializing) return false;
    return true;
}

function prksRefusePdfUserMutation(pdf) {
    if (typeof prksOfflineGuardMutation === 'function') {
        prksOfflineGuardMutation(
            'PDF annotation edits need a local PDF, a synchronized base, and durable storage.'
        );
    }
}

window.deletePdfAnnotationFromEditor = async function (ctx, captured) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || typeof pdf.captureAnnotationPopupTicket !== 'function') return;
    const ticket = pdf.captureAnnotationPopupTicket(captured);
    if (!ticket || !ticket.annId) return;
    if (ticket.deletable !== true) return;
    // Confirm first — do not hold the dialog behind materialization/handoff.
    // Capability is re-checked after the gate before the viewer mutation.
    const confirmed =
        typeof prksConfirmDeletePdfAnnotation === 'function'
            ? await prksConfirmDeletePdfAnnotation()
            : window.confirm(prksI18n.t('dialogs.deleteAnnotation.fallback'));
    if (!confirmed) return;
    if (owner && owner.destroyed) return;
    try {
        const until = prksAnnotationMutationWaitDeadline();
        do {
            await prksWaitOutAnnotationMaterialization(pdf, { deadline: until });
        } while (prksAnnotationMaterializationReclaimed(pdf, until));
        if (owner && owner.destroyed) return;
        if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return;
        if (typeof pdf.annotationPopupWriteStill === 'function' && !pdf.annotationPopupWriteStill(ticket)) {
            return;
        }
        // Capability may have changed while the gate was held — do not close
        // the editor / assume a no-op viewer mutation succeeded.
        if (!prksPdfUserMutationStillAllowed(pdf)) {
            prksRefusePdfUserMutation(pdf);
            return;
        }
        if (pdf.annotationMutationDurable !== true &&
            typeof prksOfflineGuardMutation === 'function' && prksOfflineGuardMutation()) {
            return;
        }
        const viewer = ticket.viewer;
        if (!viewer || pdf.viewer !== viewer || typeof viewer.deleteAnnotation !== 'function') return;
        // User path: plain delete after lock releases — never beginProgrammatic.
        await viewer.deleteAnnotation(ticket.annId);
        if (typeof window.closePdfAnnotationEditor === 'function') {
            window.closePdfAnnotationEditor(owner, { annId: ticket.annId, reason: 'delete' });
        }
    } catch (_e) {}
};

window.savePdfAnnotationComment = async function (ctx, text, captured) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || typeof pdf.captureAnnotationPopupTicket !== 'function') return;
    const ticket = pdf.captureAnnotationPopupTicket(captured);
    if (!ticket || !ticket.annId || ticket.direct) return;
    const val = (text == null ? '' : String(text)).trim();
    const until = prksAnnotationMutationWaitDeadline();
    do {
        await prksWaitOutAnnotationMaterialization(pdf, { deadline: until });
    } while (prksAnnotationMaterializationReclaimed(pdf, until));
    if (owner && owner.destroyed) return;
    if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return;
    if (typeof pdf.annotationPopupWriteStill === 'function' && !pdf.annotationPopupWriteStill(ticket)) {
        return;
    }
    if (!prksPdfUserMutationStillAllowed(pdf)) {
        prksRefusePdfUserMutation(pdf);
        return;
    }
    if (pdf.annotationMutationDurable !== true &&
        typeof prksOfflineGuardMutation === 'function' && prksOfflineGuardMutation()) {
        return;
    }
    try {
        const untilGate = prksAnnotationMutationWaitDeadline();
        do {
            await prksWaitOutAnnotationMaterialization(pdf, { deadline: untilGate });
        } while (prksAnnotationMaterializationReclaimed(pdf, untilGate));
        if (owner && owner.destroyed) return;
        if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return;
        if (typeof pdf.annotationPopupWriteStill === 'function' && !pdf.annotationPopupWriteStill(ticket)) {
            return;
        }
        // Re-check after the gate: connectivity/capability may have flipped.
        // Do not patch a newer popup as though this update belonged to it.
        if (!prksPdfUserMutationStillAllowed(pdf)) {
            prksRefusePdfUserMutation(pdf);
            return;
        }
        if (pdf.annotationMutationDurable !== true &&
            typeof prksOfflineGuardMutation === 'function' && prksOfflineGuardMutation()) {
            return;
        }
        const viewer = ticket.viewer;
        if (!viewer || pdf.viewer !== viewer || typeof viewer.updateAnnotation !== 'function') {
            prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, val);
            return;
        }
        const liveAnn = prksFindViewerAnnotation(viewer, ticket.annId);
        let pageIdx = ticket.pageIndex;
        if (!Number.isFinite(Number(pageIdx)) || Number(pageIdx) < 0) {
            if (liveAnn) {
                const resolved = prksPageIndexFromAnnotationObject(liveAnn);
                if (Number.isFinite(resolved) && resolved >= 0) pageIdx = resolved;
            }
        }
        if (!Number.isFinite(Number(pageIdx)) || Number(pageIdx) < 0) {
            prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, val);
            return;
        }
        const baseCustom =
            liveAnn && liveAnn.custom && typeof liveAnn.custom === 'object'
                ? liveAnn.custom
                : ticket.custom && typeof ticket.custom === 'object'
                  ? ticket.custom
                  : {};
        const patch = {
            custom: Object.assign({}, baseCustom, { prksComment: val }),
            contents: val,
        };
        // User path: plain update after lock — never beginProgrammatic.
        // The viewer's committed update event is what records the durable
        // SET intent (or, legacy, the full-set POST); this function never
        // writes the acknowledged annotation cache — that cache is the
        // `observed` base the intent is measured against (#401).
        if (typeof pdf.noteAnnotationEditAttempt === 'function') {
            pdf.noteAnnotationEditAttempt(ticket.annId, val);
        }
        await viewer.updateAnnotation(ticket.annId, patch);
        if (owner && owner.destroyed) return;
        if (pdf.viewer !== viewer) {
            prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, val);
            return;
        }
        // The viewer gate can refuse the update without throwing. Keep the
        // popup draft and say so rather than showing the text as saved.
        const applied = prksFindViewerAnnotation(viewer, ticket.annId);
        if (!applied || prksAnnotationCommentText(applied) !== val) {
            prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, val);
            return;
        }
        if (typeof pdf.annotationPopupStill === 'function' && pdf.annotationPopupStill(ticket)) {
            if (typeof pdf.noteAnnotationPopupComment === 'function' &&
                pdf.noteAnnotationPopupComment(ticket, val)) {
                prksSyncAnnotationPopup(owner);
            }
        }
        // Durable: PDF bytes materialize only after the intent's ACK, so a
        // flush here has nothing to export. Legacy still posts the full set.
        if (pdf.annotationMutationDurable !== true && typeof pdf.flushAnnotations === 'function') {
            void pdf.flushAnnotations();
        }
    } catch (_e) {
        prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, val);
    }
};

/**
 * A comment edit that did not reach the viewer must not leave the status on
 * "Saved". The persistence worker owns the indicator; without one there is
 * nothing to report into.
 */
function prksReportPdfAnnotationEditNotSaved(pdf, annId, comment) {
    if (pdf && typeof pdf.reportAnnotationEditNotSaved === 'function') {
        try { pdf.reportAnnotationEditNotSaved(annId, comment); } catch (_e) { /* indicator is best-effort */ }
    }
}

function prksPageIndexFromAnnotationObject(obj) {
    if (!obj || typeof obj !== 'object') return NaN;
    let p = obj.pageIndex ?? obj.page;
    if (p === undefined && typeof obj.pageNumber === 'number') {
        p = obj.pageNumber - 1;
    }
    if (p === undefined || p === null) return NaN;
    const n = Number(p);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
}

window.jumpToPdfAnnotationByIndex = async (idx, ctx) => {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    const c = pdf && pdf.annotationList;
    if (!c || !Array.isArray(c.items) || c.items[idx] == null) return;
    const item = c.items[idx];
    const id = item.id || item.uuid || item.annotationId || item._id;
    const pageIndex = item.pageIndex ?? item.page ?? item.pageNumber ?? item.page_index;
    await window.jumpToPdfAnnotation(id, pageIndex, item, owner);
};

/**
 * Rows for CodeMirror hints: { id, displayText } from the current annotation list cache.
 */
/**
 * Mount the PRKS PDF viewer read-only ('preview' mode: no annotation
 * mutation, nothing persisted) for a PDF that is not a Work yet, such as a
 * Processing queue item. Resolves the viewer; the caller destroys it.
 */
window.prksMountPdfPreview = function (target, src, title) {
    return createPrksPdfViewer({
        target: target,
        src: src,
        mode: 'preview',
        documentTitle: title || 'Document',
        onError: (err) => console.error('PDF preview failed', err),
    });
};

window.prksGetPdfAnnotationHintList = function (ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (pdf && typeof pdf.getAnnotationHints === 'function') return pdf.getAnnotationHints();
    return [];
};

/**
 * Jump from markdown preview / notes link to a PDF annotation by id (cache first, then viewer lookup).
 */
window.prksJumpToPdfAnnotationFromNotes = async function (annId, ctx) {
    if (annId == null || annId === '') return;
    const id = String(annId);
    const owner = prksPdfOwnerOrFocused(ctx);
    if (!prksPdfViewer(owner)) return;
    const pdf = prksPdfRuntime(owner);
    const c = pdf && pdf.annotationList;
    const searchPools = [];
    if (c && Array.isArray(c.allItems)) searchPools.push(c.allItems);
    if (c && Array.isArray(c.items)) searchPools.push(c.items);
    for (const pool of searchPools) {
        for (const item of pool) {
            const iid = item && (item.id || item.uuid || item.annotationId || item._id);
            if (iid != null && String(iid) === id) {
                const pageIndex = prksPageIndexFromAnnotationObject(item);
                if (Number.isFinite(pageIndex)) {
                    await window.jumpToPdfAnnotation(id, pageIndex, item, owner);
                    return;
                }
            }
        }
    }
    try {
        const annObj = prksFindViewerAnnotation(prksPdfViewer(owner), id);
        if (annObj) {
            const pi = prksPageIndexFromAnnotationObject(annObj);
            if (Number.isFinite(pi)) {
                await window.jumpToPdfAnnotation(id, pi, annObj, owner);
            }
        }
    } catch (_e) {}
};

/**
 * EmbedPDF: plugin id is `annotation` (not annotation-engine). Selection is
 * `provides().forDocument(docId).selectAnnotation(pageIndex, id)`; scroll via
 * `scroll.forDocument(docId).scrollToPage({ pageNumber })` (pageNumber is 1-based).
 * Optional `annItem` supplies `pageCoordinates` + keeps the target in the upper part of the PDF pane (above the notes split) via low `alignY`.
 */
window.jumpToPdfAnnotation = async (id, pageIndex, _annItem, ctx) => {
    const owner = prksPdfOwnerOrFocused(ctx);
    if (!prksPdfViewer(owner) || id == null || id === '') return;
    const annId = String(id);
    try {
        const viewer = prksPdfViewer(owner);
        const pi = pageIndex !== undefined && pageIndex !== null ? Number(pageIndex) : NaN;
        if (typeof viewer.jumpToAnnotation === 'function') {
            viewer.jumpToAnnotation(annId, Number.isFinite(pi) ? pi : undefined);
        }
    } catch (err) {
        console.error('Jump to annotation failed', err);
    }
};

function renderAnnotationFallbackList(items, docId = null, workId = null, ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    const resolvedWorkId =
        workId != null && workId !== ''
            ? String(workId)
            : pdf && pdf.workId
              ? String(pdf.workId)
              : owner && owner.getEntity
                ? (function () {
                      const w = owner.getEntity('work');
                      return w && w.id != null ? String(w.id) : null;
                  })()
                : null;
    const sorted = sortAnnotationsByPage(Array.isArray(items) ? items : []);
    if (pdf) {
        pdf.annotationList = {
            allItems: sorted,
            items: sorted.filter(prksIsUserMarkupAnnotation),
            docId: docId != null && docId !== '' ? docId : null,
            workId: resolvedWorkId,
            published: true,
        };
    }
    prksSyncAnnotationDrawer(owner);
}

function prksFormatSyncClock(tsMs) {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
    try {
        return new Date(tsMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (_e) {
        return '';
    }
}

function prksEnsureAnnotationBeforeUnloadGuard() {
    if (window.__prksAnnotationBeforeUnloadBound) return;
    window.__prksAnnotationBeforeUnloadBound = true;
    window.addEventListener('beforeunload', (e) => {
        try {
            if (typeof window.prksHasPendingWorkAnnotationSync !== 'function') return;
            if (!window.prksHasPendingWorkAnnotationSync()) return;
            e.preventDefault();
            e.returnValue = '';
        } catch (_err) {}
    });
}

async function setupAnnotationPersistence(ctx, runtime, workId, viewer, setupToken) {
    const generation = ctx && typeof ctx.generation === 'number' ? ctx.generation : undefined;
    if (!viewer || typeof viewer.saveCopy !== 'function' || typeof viewer.getAnnotations !== 'function') {
        if (runtime) runtime._persistenceSetupStarted = false;
        return;
    }
    if (ctx && typeof ctx.clearTimer === 'function') ctx.clearTimer('annotationSyncInterval');

    // Pinned to the exact viewer instance + setup generation this call was
    // started for (AGENTS.md "Make annotation persistence viewer-identity-
    // safe"): an async setup must never install/keep running for a runtime
    // that has since moved on to a different viewer.
    function stillLive() {
        return typeof prksPdfPersistenceStillLive === 'function'
            ? prksPdfPersistenceStillLive(ctx, generation, runtime, viewer, setupToken)
            : !!(runtime && !runtime._destroyed);
    }

    // Setup-time eligibility: stricter than stillLive() above. An async
    // setup begun while the runtime was 'work'/online must re-check, after
    // every await boundary and immediately before installing the worker,
    // that it is still 'work'/online -- a reconcile may have flipped the
    // live viewer into preview mode (or PRKS may have gone offline) while
    // this GET/JSON-parse was in flight. This is *not* the same predicate an
    // already-installed worker keeps using once paused (AGENTS.md
    // "persistence setup cannot install an active worker after an offline
    // transition"; "an already-installed worker should remain live while
    // paused offline").
    function setupEligible() {
        return typeof prksPdfPersistenceSetupEligible === 'function'
            ? prksPdfPersistenceSetupEligible(ctx, generation, runtime, viewer, setupToken)
            : stillLive();
    }

    // Abandon this setup attempt without installing a worker and without
    // destroying the viewer -- reset the started-flag so a later online
    // reconcile can call prksEnsureAnnotationPersistence() again.
    function abandonSetup() {
        runtime._persistenceSetupStarted = false;
    }

    const syncState = runtime.syncState || {
        workId: String(workId),
        pendingChanges: false,
        inFlight: false,
        lastError: '',
        lastSuccessAt: 0,
        lastConfirmedToken: '',
        activeToken: '',
        localMutationSeen: false,
    };
    runtime.syncState = syncState;
    prksEnsureAnnotationBeforeUnloadGuard();

    // Durable writes enqueued and not yet finished, the running one
    // included: annotation id -> count.
    const queuedWriteIds = new Map();
    // Comment edits the viewer took whose committed event (which enqueues
    // their durable write) has not arrived yet: id -> { comment, timer }.
    const uncommittedEdits = new Map();

    // An edit the viewer shows that is not yet in the durable queue.
    function localEditUnrecorded() {
        return uncommittedEdits.size > 0 || queuedWriteIds.size > 0;
    }

    let syncUiPaintVersion = 0;
    let stopSyncSubscribe = null;
    let stopOfflineSubscribe = null;

    function annotationOpTypes() {
        return Array.isArray(window.PRKS_PDF_ANNOTATION_OPERATION_TYPES)
            ? window.PRKS_PDF_ANNOTATION_OPERATION_TYPES
            : ['CREATE_PDF_ANNOTATION', 'SET_PDF_ANNOTATION', 'DELETE_PDF_ANNOTATION'];
    }

    function isOnlineRuntime() {
        return typeof window.prksOfflineRuntimeState !== 'function' ||
            window.prksOfflineRuntimeState() === 'online';
    }

    async function listWorkPdfAnnotationOps() {
        if (!window.prksSync || !window.prksSync.store ||
            typeof window.prksSync.store.listOperations !== 'function') {
            return [];
        }
        try {
            const rows = await window.prksSync.store.listOperations();
            const types = annotationOpTypes();
            return (Array.isArray(rows) ? rows : []).filter(function (op) {
                return op &&
                    op.entity_type === 'work' &&
                    String(op.entity_id) === String(workId) &&
                    types.indexOf(op.operation) !== -1 &&
                    op.status !== 'acknowledged';
            });
        } catch (_err) {
            // Durable store may be unavailable (IndexedDB disabled); status UI
            // must degrade, never throw into the page.
            return [];
        }
    }

    function renderSyncIndicator() {
        void refreshAnnotationSyncUi();
    }

    const SYNC_TONES = ['hidden', 'saving', 'saved', 'error', 'conflict', 'local', 'materializing', 'offline'];

    function paintSyncLabel(el, tone, label) {
        SYNC_TONES.forEach(function (t) { el.classList.remove('work-annotation-sync-status--' + t); });
        el.replaceChildren();
        el.classList.add('work-annotation-sync-status--' + (SYNC_TONES.indexOf(tone) === -1 ? 'saved' : tone));
        const labelEl = document.createElement('span');
        labelEl.className = 'work-annotation-sync-status__label';
        labelEl.textContent = label;
        el.appendChild(labelEl);
    }

    async function refreshAnnotationSyncUi() {
        const paintVersion = ++syncUiPaintVersion;
        try {
            if (!stillLive()) return;
            const el = ctx && ctx.query ? ctx.query('[data-prks-role="annotation-sync-status"]') : null;
            if (!el) return;
            // The queue read below is asynchronous; until it answers, a
            // "Saved" label would describe the state before this edit.
            if (localEditUnrecorded() && el.classList.contains('work-annotation-sync-status--saved')) {
                paintSyncLabel(el, 'saving', 'Saving…');
            }
            let ops = [];
            try {
                ops = await listWorkPdfAnnotationOps();
            } catch (_err) {
                ops = [];
            }
            if (paintVersion !== syncUiPaintVersion || !stillLive()) return;

            const online = isOnlineRuntime();
            const durable = !!runtime.annotationMutationDurable;
            const conflicts = ops.filter(function (op) { return op.status === 'conflict'; });
            const pendingOps = ops.filter(function (op) {
                return op.status === 'pending' || op.status === 'syncing' || op.status === 'retrying';
            });
            const materializing = durable && !!(syncState.inFlight || syncState.pendingChanges);
            const localSaveFailed = syncState.lastError === 'local_save_failed';
            const materializeFailed = durable && !!syncState.lastError && !localSaveFailed;

            let tone = 'saved';
            let label = 'Saved';
            if (conflicts.length) {
                tone = 'conflict';
                label = 'Conflict';
            } else if (localSaveFailed) {
                tone = 'error';
                label = 'Could not save locally';
            } else if (materializeFailed) {
                tone = 'error';
                label = 'Materialization failed';
            } else if (localEditUnrecorded()) {
                tone = 'saving';
                label = 'Saving…';
            } else if (!durable && (syncState.inFlight || syncState.pendingChanges)) {
                tone = 'saving';
                label = syncState.lastError ? 'Sync retry pending…' : 'Syncing';
            } else if (!durable && syncState.lastError) {
                tone = 'error';
                label = 'PDF annotations sync failed';
            } else if (pendingOps.length && online) {
                tone = 'saving';
                label = 'Syncing';
            } else if (pendingOps.length && !online) {
                tone = 'local';
                label = 'Saved locally';
            } else if (materializing) {
                tone = 'materializing';
                label = 'Materialization pending';
            } else if (!online) {
                tone = 'offline';
                label = runtime.annotationMutationAllowed === true
                    ? 'Offline · editable'
                    : 'Offline · read-only';
            } else if (durable) {
                tone = 'saved';
                const t = prksFormatSyncClock(syncState.lastSuccessAt);
                label = t ? ('Saved · PDF updated ' + t) : 'Saved';
            } else {
                tone = 'saved';
                const t = prksFormatSyncClock(syncState.lastSuccessAt);
                label = t ? ('PDF annotations saved at ' + t) : 'PDF annotations saved';
            }

            paintSyncLabel(el, tone, label);

            for (let i = 0; i < conflicts.length; i += 1) {
                paintAnnotationConflictRow(el, conflicts[i]);
            }
        } finally {
            if (ctx && ctx.tabId && typeof window.prksWorkspaceRefreshTabStatus === 'function') {
                window.prksWorkspaceRefreshTabStatus(ctx.tabId);
            }
        }
    }

    function paintAnnotationConflictRow(host, op) {
        const result = op.server_result || {};
        const annId = op.payload && op.payload.annotation_id
            ? String(op.payload.annotation_id)
            : '';
        const row = document.createElement('div');
        row.className = 'work-annotation-sync-status__conflict';
        row.setAttribute('data-prks-annotation-conflict', annId);
        const msg = document.createElement('span');
        msg.textContent = annId
            ? prksI18n.t('work.annotations.conflictOne', { id: annId.slice(0, 8) })
            : prksI18n.t('work.annotations.conflictAny');
        row.appendChild(msg);

        function action(label, apply) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            button.textContent = label;
            button.onclick = async function () {
                button.disabled = true;
                try {
                    if (!apply &&
                        (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
                        let serverAnn = null;
                        if (typeof result.current_value === 'string' && result.current_value) {
                            try {
                                const parsed = JSON.parse(result.current_value);
                                if (parsed && typeof parsed === 'object') serverAnn = parsed;
                            } catch (_eParse) { /* bounded preview only */ }
                        }
                        let present = typeof result.current_state === 'boolean'
                            ? result.current_state
                            : !!serverAnn;
                        if (present && !serverAnn) {
                            const ackItems =
                                (runtime.annotationCache && runtime.annotationCache.items) || [];
                            for (let ai = 0; ai < ackItems.length; ai += 1) {
                                const item = ackItems[ai];
                                if (!item || typeof item !== 'object') continue;
                                const itemId = item.id || item.uuid || item.annotationId ||
                                    item.annotation_id;
                                if (itemId != null && String(itemId) === annId) {
                                    serverAnn = item;
                                    break;
                                }
                            }
                        }
                        const ack = {
                            work_id: String(workId),
                            annotation_id: annId,
                            present: present,
                            annotation: serverAnn,
                            server_revision: result.current_revision,
                            code: 'ACKNOWLEDGED',
                            changed: true,
                        };
                        if (typeof window.prksOfflineReconcilePdfAnnotation === 'function') {
                            if (!await window.prksOfflineReconcilePdfAnnotation(ack)) {
                                throw new Error('reconcile failed');
                            }
                        }
                        const ackList =
                            (runtime.annotationCache && runtime.annotationCache.items) || [];
                        let nextList = ackList.filter(function (item) {
                            if (!item || typeof item !== 'object') return true;
                            const itemId = item.id || item.uuid || item.annotationId || item.annotation_id;
                            return String(itemId) !== annId;
                        });
                        if (ack.present && ack.annotation) nextList = nextList.concat([ack.annotation]);
                        const publishedDocId = runtime.annotationCache && runtime.annotationCache.docId;
                        runtime.annotationCache = {
                            items: nextList,
                            docId: publishedDocId,
                            workId: String(workId),
                        };
                        if (runtime.annotationState && typeof runtime.annotationState === 'object') {
                            const annotations = Array.isArray(runtime.annotationState.annotations)
                                ? runtime.annotationState.annotations.filter(function (r) {
                                    return !(r && String(r.annotation_id) === annId);
                                })
                                : [];
                            const knownAbsent = Object.assign(
                                {},
                                runtime.annotationState.known_absent || {}
                            );
                            if (ack.present) {
                                annotations.push({
                                    annotation_id: annId,
                                    revision: ack.server_revision,
                                });
                                delete knownAbsent[annId];
                            } else if (Number.isSafeInteger(ack.server_revision)) {
                                knownAbsent[annId] = ack.server_revision;
                            }
                            runtime.annotationState = Object.assign({}, runtime.annotationState, {
                                annotations: annotations,
                                known_absent: knownAbsent,
                            });
                        }
                    }
                    await window.prksSync.store.resolveConflict(op.op_id, apply);
                    if (window.prksSync && typeof window.prksSync.changed === 'function') {
                        window.prksSync.changed();
                    }
                    // Project only after the resolved operation leaves the
                    // pending set, so other pending changes stay displayed.
                    try {
                        if (typeof window.prksRefreshPendingPdfAnnotations === 'function') {
                            await window.prksRefreshPendingPdfAnnotations();
                        }
                        if (!await restoreEffectiveViewerAnnotations() && stillLive()) {
                            const ackItems =
                                (runtime.annotationCache && runtime.annotationCache.items) || [];
                            renderAnnotationFallbackList(
                                typeof window.prksEffectiveWorkAnnotations === 'function'
                                    ? window.prksEffectiveWorkAnnotations(ackItems, String(workId))
                                    : ackItems,
                                runtime.annotationCache && runtime.annotationCache.docId,
                                workId,
                                ctx
                            );
                        }
                    } catch (_eProject) { /* the decision is recorded; projection is best-effort */ }
                    // Keep-server / discard may leave server materialization lagging
                    // the live canonical set — refresh gens from the server, never
                    // trust cached runtime integers alone.
                    void maybeCatchUpMaterialization();
                } catch (_err) {
                    button.disabled = false;
                    button.textContent = prksI18n.t('common.action.retry');
                    return;
                }
                await refreshAnnotationSyncUi();
            };
            row.appendChild(button);
        }

        if (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION') {
            action(prksI18n.t('work.annotations.keepServer'), false);
            action(prksI18n.t('work.annotations.applyMine'), true);
        } else {
            action(prksI18n.t('sync.discardLocal'), false);
        }
        host.appendChild(row);
    }

    try {
        // One coherent snapshot from one server transaction — never pair a
        // separate /annotations list with a later /annotations-state revision.
        const { response: snapRes, mark: snapMark } = await prksRequestAnnotationSnapshot(workId);
        if (!setupEligible()) {
            abandonSetup();
            return;
        }
        const snapBody = snapRes.ok ? await snapRes.json() : null;
        if (!setupEligible()) {
            abandonSetup();
            return;
        }
        const snapOk = typeof window.prksIsPdfAnnotationsSnapshotShape === 'function'
            ? window.prksIsPdfAnnotationsSnapshotShape(snapBody)
            : !!(snapBody && Array.isArray(snapBody.items) && Array.isArray(snapBody.annotations));
        if (snapOk) {
            // A snapshot this runtime refuses as stale (#1212) is neither the
            // page's base nor a base to publish for a later reopen: retry.
            if (applyAnnotationSnapshotToRuntime(snapBody, 'DB')) {
                if (typeof window.prksPublishAcknowledgedPdfAnnotations === 'function') {
                    await window.prksPublishAcknowledgedPdfAnnotations(String(workId), snapBody, null, snapMark);
                }
            } else if (!runtime.annotationBaseReady) {
                runtime._annotationBaseHydrationNeedsRetry = true;
            }
        } else if (snapRes && !snapRes.ok) {
            // Transient non-OK must not strand online_awaiting_base forever.
            runtime._annotationBaseHydrationNeedsRetry = true;
        }
    } catch (_e) {
        // Offline reopen: try disposable coherent snapshot as acknowledged base.
        if (typeof window.prksLoadAcknowledgedPdfAnnotationSnapshot === 'function') {
            try {
                const snapBody = await window.prksLoadAcknowledgedPdfAnnotationSnapshot(String(workId));
                const snapOk = typeof window.prksIsPdfAnnotationsSnapshotShape === 'function'
                    ? window.prksIsPdfAnnotationsSnapshotShape(snapBody)
                    : !!(snapBody && Array.isArray(snapBody.items) && Array.isArray(snapBody.annotations));
                if (snapOk) {
                    applyAnnotationSnapshotToRuntime(snapBody, 'CACHE');
                }
            } catch (_e2) {}
        }
        if (!runtime.annotationBaseReady) {
            runtime._annotationBaseHydrationNeedsRetry = true;
        }
    }
    if (!setupEligible()) {
        abandonSetup();
        return;
    }

    function applyAnnotationSnapshotToRuntime(snapBody, docId) {
        if (!snapBody) return false;
        const snapOk = typeof window.prksIsPdfAnnotationsSnapshotShape === 'function'
            ? window.prksIsPdfAnnotationsSnapshotShape(snapBody)
            : !!(snapBody && Array.isArray(snapBody.items) && Array.isArray(snapBody.annotations));
        if (!snapOk) return false;
        // Never apply a snapshot read before state this runtime already
        // holds (an ACK applied while it was in flight): see
        // prksPdfAnnotationSnapshotPredatesRuntime (#1212).
        if (typeof window.prksPdfAnnotationSnapshotPredatesRuntime === 'function' &&
            window.prksPdfAnnotationSnapshotPredatesRuntime(
                runtime, snapBody.canonical_annotation_set_revision)) {
            return false;
        }
        const saved = snapBody.items;
        runtime.annotationCache = {
            items: saved,
            docId: docId || 'DB',
            workId: String(workId),
        };
        runtime.annotationState = typeof window.prksPdfAnnotationSnapshotToState === 'function'
            ? window.prksPdfAnnotationSnapshotToState(snapBody)
            : {
                work_id: snapBody.work_id,
                annotations: snapBody.annotations,
                known_absent: snapBody.known_absent || {},
            };
        runtime.annotationBaseReady = true;
        runtime._annotationBaseHydrationNeedsRetry = false;
        window.prksNotePdfAnnotationSnapshot(runtime, snapBody);
        // The snapshot lacks this page's pending changes. Painting it alone
        // would show a pending delete's row again, or drop a pending create.
        const effective = typeof window.prksEffectiveWorkAnnotations === 'function'
            ? window.prksEffectiveWorkAnnotations(saved, String(workId))
            : saved;
        renderAnnotationFallbackList(effective, docId || 'DB', workId, ctx);
        return true;
    }

    async function hydrateAnnotationBaseFromServer() {
        if (!stillLive() || !isOnlineRuntime()) return false;
        if (runtime.annotationBaseReady) return true;
        try {
            const { response: snapRes, mark: snapMark } = await prksRequestAnnotationSnapshot(workId);
            if (!stillLive()) return false;
            if (!snapRes || !snapRes.ok) return false;
            const snapBody = await snapRes.json();
            if (!stillLive()) return false;
            if (!applyAnnotationSnapshotToRuntime(snapBody, 'DB')) return false;
            if (typeof window.prksPublishAcknowledgedPdfAnnotations === 'function') {
                await window.prksPublishAcknowledgedPdfAnnotations(String(workId), snapBody, null, snapMark);
            }
            return true;
        } catch (_eHydrate) {
            return false;
        }
    }

    /**
     * Transient 500/503 (or aborted) snapshot must not leave permanent
     * online_awaiting_base with an installed bridge that never restarts.
     * Retry until coherent base lands, then re-resolve capability in place.
     */
    function scheduleAnnotationBaseHydrationRetry() {
        if (runtime._annotationBaseHydrationRetryScheduled) return;
        if (runtime.annotationBaseReady) return;
        if (!runtime._annotationBaseHydrationNeedsRetry) return;
        runtime._annotationBaseHydrationRetryScheduled = true;
        void (async function retryHydrationLoop() {
            let delay = 350;
            try {
                for (let attempt = 0; attempt < 16; attempt++) {
                    if (!stillLive()) return;
                    if (runtime.annotationBaseReady) return;
                    if (!isOnlineRuntime()) {
                        // Reconnect path calls ensure / offline subscribe catch-up.
                        runtime._annotationBaseHydrationNeedsRetry = true;
                        return;
                    }
                    await new Promise(function (resolve) { setTimeout(resolve, delay); });
                    if (!stillLive()) return;
                    const ok = await hydrateAnnotationBaseFromServer();
                    if (!stillLive()) return;
                    if (ok) {
                        if (typeof window.prksRefreshPendingPdfAnnotations === 'function') {
                            try {
                                await window.prksRefreshPendingPdfAnnotations();
                            } catch (_ePend) { /* best-effort */ }
                        }
                        if (typeof prksApplyPdfAnnotationCapability === 'function') {
                            await prksApplyPdfAnnotationCapability(ctx, runtime, {
                                id: workId,
                                file_path: runtime.filePath,
                            });
                        }
                        void maybeCatchUpMaterialization();
                        return;
                    }
                    delay = Math.min(Math.floor(delay * 1.55), 4000);
                }
            } finally {
                runtime._annotationBaseHydrationRetryScheduled = false;
                // If still missing a base while the viewer lives online, allow
                // another ensure/retry cycle rather than permanent stranding.
                if (stillLive() && !runtime.annotationBaseReady && isOnlineRuntime()) {
                    runtime._annotationBaseHydrationNeedsRetry = true;
                    // Soft-reset so reconnect/reconcile can call ensure again if
                    // the worker never installed; if it did, re-arm this loop.
                    if (!runtime.annotationPersistence) {
                        abandonSetup();
                    } else {
                        scheduleAnnotationBaseHydrationRetry();
                    }
                }
            }
        })();
    }

    // If first snapshot failed while online, keep retrying without reopening Work.
    if (!runtime.annotationBaseReady && isOnlineRuntime() &&
        runtime._annotationBaseHydrationNeedsRetry) {
        scheduleAnnotationBaseHydrationRetry();
    }

    // Hydrate pending durable ops before first effective-state / viewer reconcile.
    if (typeof window.prksRefreshPendingPdfAnnotations === 'function') {
        try {
            await window.prksRefreshPendingPdfAnnotations();
        } catch (_ePend) { /* best-effort */ }
    }
    if (!setupEligible()) {
        abandonSetup();
        return;
    }

    // Do NOT enable mutation yet — capability re-resolve after bridge install.

    runtime.annotationCache = runtime.annotationCache || {
        items: [],
        docId: viewer.getDocumentId ? viewer.getDocumentId() : null,
        workId: String(workId),
    };

    // Slice G: adopt byte-only user markup from PDF bytes into canonical
    // metadata before projecting. Never deletes metadata-only rows; Links /
    // widgets stay out of the annotations table. Offline skips (server needed).
    // Never adopt from known-stale PDF bytes, and never while unresolved PDF
    // annotation ops exist (pending local intent is not adoption authority).
    if (isOnlineRuntime() && typeof viewer.getAnnotations === 'function') {
        try {
            // A viewer can be ready before it lists the PDF's own annotations: adopting then sends none.
            if (typeof viewer.whenAnnotationsLoaded === 'function') await viewer.whenAnnotationsLoaded();
            let adoptBlocked = window.prksPdfAnnotationBytesBehind(runtime);
            if (!adoptBlocked &&
                typeof window.prksWorkHasUnresolvedPdfAnnotationOps === 'function') {
                try {
                    adoptBlocked = await window.prksWorkHasUnresolvedPdfAnnotationOps(
                        String(workId)
                    );
                } catch (_eDirtyAdopt) {
                    adoptBlocked = true;
                }
            }
            if (!setupEligible()) {
                abandonSetup();
                return;
            }
            // The unresolved-op read above yields to IndexedDB: connectivity
            // can change while it is pending. Never send a byte-adoption write
            // after transitioning offline/reconnecting, even when this viewer
            // was initially opened online and its setup identity remains live.
            if (!adoptBlocked && isOnlineRuntime()) {
                // The request coordinator serializes mutations, and the Library
                // epoch adapter may await /api/session before transport. A
                // synchronous online check alone cannot protect that later
                // dispatch. Abort this *non-durable* adoption if reachability
                // changes while either queue is waiting.
                const controller = new AbortController();
                const unsubscribe = typeof window.prksOfflineRuntimeSubscribe === 'function'
                    ? window.prksOfflineRuntimeSubscribe(function () {
                        if (!isOnlineRuntime()) controller.abort();
                    }) : null;
                try {
                    if (!isOnlineRuntime()) controller.abort();
                    if (!controller.signal.aborted) {
                        const viewerItems = prksViewerAnnotationObjects(viewer).filter(isLikelyAnnotationObject);
                        const adoptRes = await prksRequest(
                    `/api/works/${workId}/annotations/adopt`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ viewer_annotations: viewerItems }),
                        signal: controller.signal,
                    },
                    { dedupe: false, retry: false, freshForMs: 0, cancellableMutation: true }
                );
                if (!controller.signal.aborted && setupEligible() && adoptRes && adoptRes.ok) {
                    const adoptBody = await adoptRes.json().catch(function () { return null; });
                    if (
                        adoptBody &&
                        Number(adoptBody.adopted_count) > 0 &&
                        setupEligible()
                    ) {
                        const { response: refreshed, mark: snapMark } =
                            await prksRequestAnnotationSnapshot(workId);
                        if (setupEligible() && refreshed && refreshed.ok) {
                            const snapBody = await refreshed.json();
                            if (applyAnnotationSnapshotToRuntime(snapBody, 'DB')) {
                                if (typeof window.prksPublishAcknowledgedPdfAnnotations === 'function') {
                                    await window.prksPublishAcknowledgedPdfAnnotations(
                                        String(workId), snapBody, null, snapMark
                                    );
                                }
                            }
                        }
                    }
                }
                    }
                } finally {
                    if (typeof unsubscribe === 'function') unsubscribe();
                }
            }
        } catch (_eAdopt) {
            // Adoption failure must not block viewing; byte-only markup remains
            // in the viewer and reconciler preserves unknown legacy IDs.
        }
        if (!setupEligible()) {
            abandonSetup();
            return;
        }
    }

    // Project acknowledged (+ pending durable) annotations into the
    // viewer. PDF bytes may lag; the reconciler is the authority for
    // PRKS-managed user markup and never touches Links / widgets.
    if (typeof window.prksReconcileViewerAnnotations === 'function') {
        const ackItems = Array.isArray(runtime.annotationCache.items)
            ? runtime.annotationCache.items
            : [];
        const effective =
            typeof window.prksEffectiveWorkAnnotations === 'function'
                ? window.prksEffectiveWorkAnnotations(ackItems, String(workId))
                : ackItems;
        try {
            await window.prksReconcileViewerAnnotations(viewer, effective, {
                isManaged: prksIsUserMarkupAnnotation,
                knownAbsent: prksKnownAbsentAnnotationSeed(runtime),
            });
        } catch (_e) {
            // Projection failure must not block viewing; mutations stay on
            // the existing persistence path until Slice E/F harden this.
        }
        if (!setupEligible()) {
            abandonSetup();
            return;
        }
    }
    renderSyncIndicator();

    function liveAnnotationViewer() {
        // Prefer runtime.viewer after a COW remount rebinds it without
        // bumping viewerSetupToken (persistence stillLive stays true).
        return (runtime && runtime.viewer) || viewer;
    }

    function managedPdfApiPath(filePath) {
        return prksManagedPdfApiPath(filePath);
    }

    function viewerBoundToManagedPath(path) {
        return prksViewerBoundToManagedPath(runtime, path);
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

    async function cacheManagedPdfBytes(filePath, buffer) {
        const path = managedPdfApiPath(filePath);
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

    function detachAnnotationViewer(oldViewer) {
        if (!oldViewer) return;
        try {
            if (typeof oldViewer.offAnnotationEvent === 'function') {
                oldViewer.offAnnotationEvent(onAnnotationEvent);
            }
        } catch (_eOff) { /* best-effort */ }
        try {
            if (typeof oldViewer.destroy === 'function') {
                oldViewer.destroy();
            }
        } catch (_eDestroy) { /* best-effort */ }
        if (runtime && runtime.viewer === oldViewer) {
            runtime.viewer = null;
            runtime.viewerFilePath = '';
            runtime.viewerStoredExport = null;
        }
        if (viewer === oldViewer) viewer = null;
    }

    function lockViewerPendingCowRemount(path) {
        const pending = managedPdfApiPath(path);
        if (runtime && pending) {
            runtime._cowRemountPendingPath = pending;
        }
        const live = liveAnnotationViewer();
        if (live && typeof live.setMutationEnabled === 'function') {
            try { live.setMutationEnabled(false); } catch (_eLock) { /* best-effort */ }
        }
        if (runtime) {
            runtime.annotationMutationAllowed = false;
            if (!runtime.annotationMutationReason ||
                String(runtime.annotationMutationReason).indexOf('cow_') !== 0) {
                runtime.annotationMutationReason = 'cow_remount_pending';
            }
        }
    }

    function scheduleCowViewerRemount(path) {
        if (!runtime || runtime._destroyed) return;
        const want = managedPdfApiPath(path);
        if (!want) return;
        lockViewerPendingCowRemount(want);
        if (runtime._cowRemountRetryScheduled) return;
        runtime._cowRemountRetryScheduled = true;
        const attempt = Number(runtime._cowRemountRetryAttempt) || 0;
        if (attempt >= 5) {
            runtime._cowRemountRetryScheduled = false;
            return;
        }
        runtime._cowRemountRetryAttempt = attempt + 1;
        const delay = Math.min(400 * Math.max(1, attempt + 1), 4000);
        setTimeout(function () {
            runtime._cowRemountRetryScheduled = false;
            if (!runtime || runtime._destroyed) return;
            // Do NOT bail merely because a viewer exists — staging-first failure
            // keeps the old shared-URL viewer. Retry until the live viewer is
            // bound to the exclusive path.
            if (viewerBoundToManagedPath(want)) {
                runtime._cowRemountRetryAttempt = 0;
                runtime._cowRemountPendingPath = '';
                return;
            }
            void (async function () {
                const ok = await remountPdfViewerAfterCowRetarget(want);
                if (ok) {
                    runtime._cowRemountRetryAttempt = 0;
                    runtime._cowRemountPendingPath = '';
                    try {
                        await restoreEffectiveViewerAnnotations({ paintList: true });
                    } catch (_eRestore) { /* best-effort */ }
                    if (typeof prksApplyPdfAnnotationCapability === 'function') {
                        try {
                            await prksApplyPdfAnnotationCapability(ctx, runtime, {
                                id: workId,
                                file_path: runtime.filePath,
                            });
                        } catch (_eCap) { /* best-effort */ }
                    }
                    return;
                }
                lockViewerPendingCowRemount(want);
                scheduleCowViewerRemount(want);
            })();
        }, delay);
    }

    /**
     * After shared-PDF COW, the canonical Work path is exclusive. Rebind the
     * live viewer to that path without restarting annotation persistence
     * (do not bump viewerSetupToken). Create into a staging host first so a
     * failed remount keeps the previous viewer (mutation-disabled) instead of
     * leaving the runtime permanently viewer-less.
     */
    async function remountPdfViewerAfterCowRetarget(newPath) {
        const oldViewer = liveAnnotationViewer();
        const targetNode = ctx && typeof ctx.query === 'function'
            ? ctx.query('[data-prks-role="pdf-viewer"]')
            : null;
        const pageSession = runtime && runtime.pageSession;
        const initialPage = pageSession && Number.isFinite(Number(pageSession.pageNumber))
            ? Math.max(1, Math.floor(Number(pageSession.pageNumber)))
            : 1;
        const work = (runtime && runtime.work) || { id: workId, file_path: newPath };
        const src =
            String(newPath) +
            (String(newPath).includes('?') ? '&' : '?') +
            'prksv=' +
            Date.now();
        const author = typeof getPrksAnnotationAuthor === 'function' ? getPrksAnnotationAuthor() : 'You';
        const typeMeta = typeof prksDocTypeMeta === 'function' ? prksDocTypeMeta(work.doc_type) : null;
        const keepLocked = !!(runtime && runtime._annotationMaterializing);
        const desiredMode = typeof prksPdfDesiredMode === 'function'
            ? prksPdfDesiredMode(runtime)
            : (runtime && runtime.mode) || 'work';

        function keepOldViewerMutationDisabled() {
            if (oldViewer && typeof oldViewer.setMutationEnabled === 'function') {
                try { oldViewer.setMutationEnabled(false); } catch (_eLock) { /* best-effort */ }
            }
        }

        if (!targetNode || !targetNode.parentNode) {
            keepOldViewerMutationDisabled();
            lockViewerPendingCowRemount(newPath);
            return false;
        }

        const staging = document.createElement('div');
        staging.setAttribute('data-prks-role', 'pdf-viewer-cow-staging');
        staging.hidden = true;
        if (targetNode.className) staging.className = targetNode.className;
        targetNode.parentNode.insertBefore(staging, targetNode.nextSibling);
        if (runtime && typeof runtime.closeAnnotationPopup === 'function') {
            runtime.closeAnnotationPopup();
            prksSyncAnnotationPopup(ctx);
        }

        let newViewer = null;
        const popupViewer = { current: null };
        const popupCallbacks = prksPdfAnnotationPopupCallbacks(ctx, runtime, ctx && typeof ctx.generation === 'number' ? ctx.generation : 0, popupViewer);
        try {
            newViewer = await createPrksPdfViewer({
                target: staging,
                src,
                mode: desiredMode,
                annotationAuthor: author,
                ownerTabId: ctx && ctx.tabId != null ? String(ctx.tabId) : '',
                ownerGeneration: ctx && typeof ctx.generation === 'number' ? ctx.generation : '',
                documentTitle: work.title || 'Document',
                documentTypeLabel: typeMeta && typeMeta.label ? typeMeta.label : '',
                documentTypeColor: typeMeta && typeMeta.color ? typeMeta.color : undefined,
                documentTypeBorder: typeMeta && typeMeta.border ? typeMeta.border : undefined,
                initialPage: initialPage,
                onPageChange: (info) => runtime.lastPage && runtime.lastPage.onPageChange(info),
                onAnnotationCommentRequest: popupCallbacks.onAnnotationCommentRequest,
                onAnnotationCommentDismiss: popupCallbacks.onAnnotationCommentDismiss,
                onAnnotationDeleteRequest: popupCallbacks.onAnnotationDeleteRequest,
                onPageLabelsRequest: prksPdfPageLabelsRequest(work, runtime),
                onPassageCaptureRequest: prksPdfPassageCaptureRequest(ctx, work, runtime, ctx.generation),
                passageCaptureLabel: prksI18n.t('passages.capture.action'),
                passageCaptureBusyLabel: prksI18n.t('passages.capture.busy'),
                onPassageProjectRequest: prksPdfPassageProjectRequest(ctx, work, runtime, ctx.generation),
                passageProjectLabel: prksI18n.t('passages.capture.toProject'),
                onError: (err) => console.error('PDF viewer failed', err),
            });
            popupViewer.current = newViewer;
        } catch (_eRemount) {
            newViewer = null;
        }
        if (runtime && runtime._destroyed) {
            if (newViewer && typeof newViewer.destroy === 'function') {
                try { newViewer.destroy(); } catch (_e) {}
            }
            try { staging.remove(); } catch (_eSt) {}
            return false;
        }
        if (!newViewer) {
            try { staging.remove(); } catch (_eSt2) {}
            keepOldViewerMutationDisabled();
            lockViewerPendingCowRemount(newPath);
            return false;
        }

        // Staging mount succeeded — only now detach the shared-URL viewer and
        // promote staging into the pdf-viewer slot (replaceWith keeps the
        // viewer rooted on the node it was created against).
        detachAnnotationViewer(oldViewer);
        staging.hidden = false;
        staging.setAttribute('data-prks-role', 'pdf-viewer');
        try {
            targetNode.replaceWith(staging);
        } catch (_eReplace) {
            try { staging.remove(); } catch (_eSt3) {}
            if (newViewer && typeof newViewer.destroy === 'function') {
                try { newViewer.destroy(); } catch (_eDestroyNew) {}
            }
            keepOldViewerMutationDisabled();
            lockViewerPendingCowRemount(newPath);
            return false;
        }

        // Rebind closed-over viewer + runtime.viewer; leave viewerSetupToken
        // unchanged so stillLive() / the installed persistence worker stay valid.
        // viewerFilePath marks this viewer as bound to the exclusive path —
        // distinct from "a viewer exists" (old shared viewer may still be live
        // until this point).
        viewer = newViewer;
        runtime.viewer = newViewer;
        prksShowPdfPageLabels(runtime);
        if (typeof window.prksPassageSourceChanged === 'function') {
            window.prksPassageSourceChanged(String(work.id), prksPdfAssetId(newPath));
        }
        prksReadPdfPassageSource(newPath, runtime);
        prksWatchPdfPassageMarkers(runtime, newPath);
        runtime.viewerFilePath = managedPdfApiPath(newPath) || String(newPath || '');
        runtime.viewerStoredExport = null;
        runtime._cowRemountPendingPath = '';
        const searchGeneration = ctx && typeof ctx.generation === 'number' ? ctx.generation : runtime._searchGeneration;
        if (typeof bindPdfSurfaceSearch === 'function') {
            bindPdfSurfaceSearch(ctx, runtime, staging, searchGeneration);
        }
        prksAttachPdfSearch(ctx, runtime, newViewer, searchGeneration);
        if (typeof newViewer.setMutationEnabled === 'function') {
            if (keepLocked) {
                newViewer.setMutationEnabled(false);
            } else {
                newViewer.setMutationEnabled(desiredMode === 'work');
            }
        }
        if (typeof newViewer.onAnnotationEvent === 'function') {
            newViewer.onAnnotationEvent(onAnnotationEvent);
        }
        runtime._annotationEventHandler = onAnnotationEvent;
        return true;
    }

    /**
     * The Work's bytes moved to a new storage key holding this viewer's own
     * export (PostgreSQL stores every write under a fresh immutable key). The
     * open document is unchanged, so the viewer stays mounted with its page,
     * zoom, scroll, search, selection and editor state: the canonical path
     * and the scoped cache move to the new key, and the viewer is recorded as
     * showing that key's document. The cache gets `storedBytes`, the key's
     * own bytes (prksStoredPdfBytes), which may be a linearized copy of the
     * export. A document actually replaced elsewhere does not come through
     * here (its bytes are not this export) and remounts.
     */
    async function rebindViewerToStoredExport(newPath, storedBytes, exportViewer) {
        const path = managedPdfApiPath(newPath);
        if (!path || !exportViewer || liveAnnotationViewer() !== exportViewer) return false;
        // Seed the cache first; a failed put stays retryable (the claim is
        // kept) and leaves the runtime on the previous key.
        const seeded = await cacheManagedPdfBytes(path, storedBytes);
        if (!seeded) throw new Error('PDF cache update failed');
        if (!stillLive() || liveAnnotationViewer() !== exportViewer) return false;
        runtime.filePath = path;
        if (runtime.work && typeof runtime.work === 'object') {
            runtime.work.file_path = path;
        }
        runtime.viewerStoredExport = { viewer: exportViewer, path: path };
        runtime._cowRemountPendingPath = '';
        runtime._cowRemountRetryAttempt = 0;
        return true;
    }

    async function applyCowPdfRetarget(newPath, buffer) {
        const path = managedPdfApiPath(newPath);
        if (!path) return false;
        const prev = managedPdfApiPath(runtime && runtime.filePath);
        if (path === prev) {
            // Path already applied (e.g. error-path then success-path). Bail
            // only when the live viewer is already bound to that exclusive
            // path — a surviving shared-URL viewer must still remount.
            if (viewerBoundToManagedPath(path)) return false;
        } else {
            runtime.filePath = path;
            if (runtime.work && typeof runtime.work === 'object') {
                runtime.work.file_path = path;
            }
        }
        // Seed Cache Storage under the canonical key before offline capability
        // may re-resolve. A failed put must stay retryable: do not remount
        // over a cache that still holds the previous generation.
        lockViewerPendingCowRemount(path);
        const seeded = await cacheManagedPdfBytes(path, buffer);
        if (!seeded) throw new Error('PDF cache update failed');
        const remounted = await remountPdfViewerAfterCowRetarget(path);
        if (!remounted) {
            scheduleCowViewerRemount(path);
            throw new Error('PDF_COW_REMOUNT_FAILED');
        }
        runtime._cowRemountRetryAttempt = 0;
        runtime._cowRemountPendingPath = '';
        return true;
    }

    function staleClaim(claimed) {
        return Object.assign(new Error('ANNOTATION_MATERIALIZATION_STALE'), { claimed: claimed });
    }

    async function exportAndPersistPdfCopy(materializeRevision) {
        if (!stillLive()) return;
        const activeViewer = liveAnnotationViewer();
        if (!activeViewer || typeof activeViewer.saveCopy !== 'function') return;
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
            url += `?materialized_annotation_set_revision=${materializeRevision}`;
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
                ? managedPdfApiPath(errBody.file_path)
                : '';
            if (errRetarget) {
                try {
                    await applyCowPdfRetarget(errRetarget, buffer);
                } catch (_eErrCow) {
                    // Path/cache applied; remount may have failed — still throw.
                }
            }
            if (code === 'ANNOTATION_MATERIALIZATION_STALE') {
                throw staleClaim(materializeRevision);
            }
            throw new Error(`PDF save failed (${pdfRes.status})`);
        }
        // Every successful replacement names the canonical managed path.
        // Retarget when it differs from this tab (another tab may already
        // have moved the Work off a shared key). Refresh the scoped PDF cache in
        // place only when it matches — never under a stale runtime.filePath.
        // Range loads do not replace that whole-file entry. A failed cache
        // write throws before the export claim is settled.
        let cowRemountFailed = null;
        try {
            const okBody = await pdfRes.json();
            const canonical = okBody && typeof okBody.file_path === 'string'
                ? managedPdfApiPath(okBody.file_path)
                : '';
            const current = managedPdfApiPath(runtime && runtime.filePath);
            if (!canonical) {
                throw new Error('PDF save missing file path');
            }
            const pendingCow = runtime && managedPdfApiPath(runtime._cowRemountPendingPath);
            const needsRetarget = canonical !== current
                || (pendingCow === canonical && !viewerBoundToManagedPath(canonical));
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
                const cached = await cacheManagedPdfBytes(canonical, stored);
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
            prksReadPdfPassageSource(runtime.filePath, runtime, true);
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
        return true;
    }

    async function restoreEffectiveViewerAnnotations(opts) {
        const required = !!(opts && opts.required);
        const activeViewer = liveAnnotationViewer();
        if (!stillLive() || !activeViewer) {
            if (required) throw new Error('ANNOTATION_PROJECTION_UNAVAILABLE');
            return false;
        }
        const paintList = !opts || opts.paintList !== false;
        const ackOnly = Array.isArray(runtime.annotationCache && runtime.annotationCache.items)
            ? runtime.annotationCache.items
            : [];
        const effective =
            typeof window.prksEffectiveWorkAnnotations === 'function'
                ? window.prksEffectiveWorkAnnotations(ackOnly, String(workId))
                : ackOnly;
        // Annotations with a newer edit still to be recorded keep what the
        // viewer shows: that write reads the viewer when it runs (#401).
        // Only the viewer projection holds them; the list stays on stored
        // state.
        let projected = effective;
        const holdIds = (opts && opts.holdIds) || newerEditIds();
        if (holdIds.size > 0) {
            projected = effective.filter(function (row) {
                const id = typeof window.prksPdfAnnotationCanonicalId === 'function'
                    ? window.prksPdfAnnotationCanonicalId(row)
                    : row && row.id;
                return !(id != null && holdIds.has(String(id)));
            });
            holdIds.forEach(function (id) {
                const live = prksFindViewerAnnotation(activeViewer, id);
                if (live) projected.push(live);
            });
        }
        if (typeof window.prksReconcileViewerAnnotations === 'function') {
            await window.prksReconcileViewerAnnotations(activeViewer, projected, {
                isManaged: prksIsUserMarkupAnnotation,
                knownAbsent: prksKnownAbsentAnnotationSeed(runtime),
            });
        } else if (required) {
            throw new Error('ANNOTATION_PROJECTION_UNAVAILABLE');
        }
        // A projection into a viewer that was replaced meanwhile shows nothing.
        if (!stillLive() || liveAnnotationViewer() !== activeViewer) {
            if (required) throw new Error('ANNOTATION_PROJECTION_UNAVAILABLE');
            return false;
        }
        // Materialization finally restores the viewer only: repainting the
        // sidebar would detach a live delete-confirm opener under load.
        if (!paintList) return true;
        renderAnnotationFallbackList(
            effective,
            activeViewer.getDocumentId ? activeViewer.getDocumentId() : (
                runtime.annotationCache && runtime.annotationCache.docId
            ),
            workId,
            ctx
        );
        return true;
    }

    // A durable pass that kept its claim because no PDF bytes were written.
    const PDF_PASS_NOT_WRITTEN = 'not-written';
    // Local-save failures by annotation id (see noteLocalSaveFailure).
    const localSaveFailures = new Map();
    // A claim kept back while the viewer holds an annotation that failed to
    // save: exporting would write it into the PDF with no canonical row.
    let materializationHeldForUnsaved = false;

    function viewerHoldsUnsavedAnnotation() {
        for (const failure of localSaveFailures.values()) {
            if (failure.created) return true;
        }
        return false;
    }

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
                const ackOnly = Array.isArray(runtime.annotationCache && runtime.annotationCache.items)
                    ? runtime.annotationCache.items
                    : [];
                const matLive = liveAnnotationViewer();
                if (typeof window.prksReconcileViewerAnnotations === 'function' && matLive) {
                    await window.prksReconcileViewerAnnotations(matLive, ackOnly, {
                        isManaged: prksIsUserMarkupAnnotation,
                        knownAbsent: prksKnownAbsentAnnotationSeed(runtime),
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
                if (persisted !== true) {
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
                window.prksSettlePdfAnnotationExport(runtime, claimed);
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
                const viewerBoundExclusive = viewerBoundToManagedPath(runtime.filePath);
                if (userInputLocked && stillLive() && unlockViewer &&
                    typeof unlockViewer.setMutationEnabled === 'function') {
                    const allowUnlock = !!(unlockToWork && viewerBoundExclusive);
                    runtime.annotationMutationAllowed = allowUnlock;
                    unlockViewer.setMutationEnabled(allowUnlock);
                    if (!viewerBoundExclusive && managedPdfApiPath(runtime.filePath)) {
                        lockViewerPendingCowRemount(runtime.filePath);
                        scheduleCowViewerRemount(runtime.filePath);
                    }
                }
                prksEndAnnotationMaterializationGate(runtime);
            }
        }
        // Legacy (online_legacy): annotations metadata first, then PDF bytes
        // claiming that exact replace generation. If PDF fails, canonical >
        // materialized is correct. Never PDF-first: the claimed generation is
        // the proof of which metadata the bytes embed.
        const legacyViewer = liveAnnotationViewer();
        const itemsFound = prksViewerAnnotationObjects(legacyViewer).filter(isLikelyAnnotationObject);
        renderAnnotationFallbackList(
            itemsFound,
            legacyViewer && legacyViewer.getDocumentId ? legacyViewer.getDocumentId() : null,
            workId,
            ctx
        );
        const userItems = sortAnnotationsByPage(itemsFound.filter(prksIsUserMarkupAnnotation));
        const serialized = JSON.stringify(userItems);
        if (!stillLive()) return;
        const baseSetRev = (runtime.annotationRevisions && runtime.annotationRevisions.coherent) || 0;
        const annRes = await prksRequest(`/api/works/${workId}/annotations`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                annotations_json: serialized,
                canonical_annotation_set_revision: baseSetRev,
            }),
        }, {
            dedupe: false,
            retry: false,
            freshForMs: 0,
        });
        if (!annRes.ok) {
            let staleCode = '';
            try {
                const errBody = await annRes.json();
                staleCode = (errBody && errBody.code) || '';
            } catch (_eErr) { /* ignore */ }
            if (staleCode === 'ANNOTATION_SET_STALE') {
                throw new Error('ANNOTATION_SET_STALE');
            }
            throw new Error(`Annotation save failed (${annRes.status})`);
        }
        let replaceGen = null;
        try {
            const annBody = await annRes.json();
            if (annBody && Number.isSafeInteger(annBody.canonical_annotation_set_revision)) {
                replaceGen = annBody.canonical_annotation_set_revision;
            }
        } catch (_eAnnBody) {
            replaceGen = null;
        }
        if (!Number.isSafeInteger(replaceGen) || replaceGen < 0) {
            throw new Error('Annotation save missing generation');
        }
        window.prksNotePdfAnnotationSetReplaced(runtime, replaceGen);
        if (typeof prksOfflineMarkEntityChanged === 'function') {
            prksOfflineMarkEntityChanged('work', workId, { refill: true });
        }
        if (!stillLive()) return;
        const persisted = await exportAndPersistPdfCopy(replaceGen);
        return persisted === true;
    }

    let queueRequested = false;
    let queueRunning = false;
    let queueDrainPromise = Promise.resolve();
    let worker = null;

    // A flush never settles a failed local annotation edit: durable flushes
    // only materialize PDF bytes, and a legacy full-set POST carries the
    // viewer state, which never took the refused edit. The edit stays unsaved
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
            const saveToken = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            syncState.activeToken = saveToken;
            try {
                // `true` only when PDF bytes were persisted. A durable pass with
                // no claimed generation exports nothing and must not refresh
                // the "Saved · PDF updated <time>" stamp (#401).
                const persisted = await runWorkAnnotationAndPdfPersistencePass();
                if (!stillLive()) break;
                // Each POST answers 200 only after its commit, so the answers
                // are the confirmation (#1331). Durable path: the PDF POST alone
                // materializes; metadata already lives in the sync family. A
                // legacy pass is saved only once both its POSTs succeeded.
                if (!runtime.annotationMutationDurable && persisted !== true) {
                    throw new Error('PDF save not written');
                }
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
                    } else {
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

    // Catch-ups still to come: a sync notice that can start one, or one that
    // waits for the gate. Each locks the markup tools when it starts, so
    // settle checks read this count. It stays above zero up to the gate.
    function noteCatchUpWaiting(delta) {
        runtime._annotationCatchUpsWaiting = (Number(runtime._annotationCatchUpsWaiting) || 0) + delta;
    }

    /**
     * Materialization catch-up that survives closed tabs/reloads.
     *
     * Always fetches/applies coherent `/annotations-snapshot` (bodies + gens).
     * After every successful apply: refresh pending ops, reconcile the mounted
     * viewer to fresh ack+pending effective state, and update the sidebar
     * (including empty). Only then allow subsequent user mutation or claim a
     * generation for PDF materialization. Even when canonical <= materialized
     * (no saveCopy needed), the live viewer must show the snapshot bodies
     * before editing resumes — otherwise a reconnect can leave stale B4 on
     * screen while base_revision is already gen 5.
     *
     * Gate ownership: catch-up holds `_annotationMaterializationGate` only for
     * snapshot+projection. It never hands that gate into async materialization.
     * When a PDF export is needed it sets `shouldMaterialize`, keeps a handoff
     * user-mutation block (does **not** re-enable editing), releases the
     * catch-up gate, then starts `requestFlush('materialize')` so materialization
     * acquires its own independent gate and owns the user lock through
     * saveCopy + final capability restore.
     */
    async function maybeCatchUpMaterialization() {
        if (!stillLive() || !runtime.annotationMutationDurable) return;
        const online =
            typeof window.prksOfflineRuntimeState !== 'function' ||
            window.prksOfflineRuntimeState() === 'online';
        if (!online) return;
        // Wait out any in-flight materialization/projection gate first.
        let startedGate = false;
        noteCatchUpWaiting(1);
        try {
            await prksWaitOutAnnotationMaterialization(runtime);
            if (!stillLive()) return;
            startedGate = prksBeginAnnotationMaterializationGate(runtime);
        } finally {
            noteCatchUpWaiting(-1);
        }
        if (!startedGate) return;
        let userInputLocked = false;
        let acceptedSnapshot = false;
        let projectionReady = false;
        let shouldMaterialize = false;
        let staleSnapshot = false;
        try {
            const catchUpLock = liveAnnotationViewer();
            if (catchUpLock && typeof catchUpLock.setMutationEnabled === 'function') {
                catchUpLock.setMutationEnabled(false);
                userInputLocked = true;
            }
            let snapBody = null;
            let snapMark = null;
            try {
                const snapshot = await prksRequestAnnotationSnapshot(workId);
                const snapRes = snapshot.response;
                snapMark = snapshot.mark;
                if (!stillLive()) return;
                if (!snapRes || !snapRes.ok) return;
                snapBody = await snapRes.json();
            } catch (_eSnap) {
                return;
            }
            if (!stillLive()) return;
            if (snapBody && typeof window.prksPdfAnnotationSnapshotPredatesRuntime === 'function' &&
                window.prksPdfAnnotationSnapshotPredatesRuntime(
                    runtime, snapBody.canonical_annotation_set_revision)) {
                // Read before an ACK this page already applied: read again.
                staleSnapshot = true;
                return;
            }
            if (!applyAnnotationSnapshotToRuntime(snapBody, 'DB')) return;
            runtime._annotationStaleSnapshotRetries = 0;
            // Snapshot/revision state is now accepted. Pending hydration and
            // viewer projection are fail-closed from here: do not unlock user
            // mutation until effective ack+pending is successfully visible.
            acceptedSnapshot = true;
            runtime._annotationCatchUpBlocksMutation = true;
            if (typeof window.prksPublishAcknowledgedPdfAnnotations === 'function') {
                try {
                    await window.prksPublishAcknowledgedPdfAnnotations(String(workId), snapBody, null, snapMark);
                } catch (_ePub) { /* best-effort cache publish */ }
            }
            if (!stillLive()) return;
            if (typeof window.prksRefreshPendingPdfAnnotations !== 'function') {
                throw new Error('ANNOTATION_PENDING_HYDRATION_UNAVAILABLE');
            }
            await window.prksRefreshPendingPdfAnnotations();
            if (!stillLive()) return;
            // Project fresh ack+pending into the live viewer + sidebar before
            // unlocking user mutation (even when no PDF export is needed).
            await restoreEffectiveViewerAnnotations({ paintList: true, required: true });
            if (!stillLive()) return;
            runtime._annotationCatchUpBlocksMutation = false;
            projectionReady = true;
            runtime._annotationCatchUpRetryAttempt = 0;
            if (!window.prksPdfAnnotationBytesBehind(runtime)) return;
            if (typeof window.prksWorkHasUnresolvedPdfAnnotationOps === 'function') {
                if (await window.prksWorkHasUnresolvedPdfAnnotationOps(String(workId))) return;
            }
            if (!stillLive()) return;
            if (!window.prksClaimPdfAnnotationExport(runtime)) return;
            shouldMaterialize = true;
            if (worker && worker.paused && typeof worker.resume === 'function') {
                worker.resume();
            }
            // Do NOT requestFlush here — release this catch-up gate first.
        } catch (_eCatchUp) {
            // Fail-closed only when projection has not yet succeeded. A later
            // dirty-check/materialize-decision error must not re-lock editing
            // after the viewer already shows effective ack+pending.
            if (!projectionReady && acceptedSnapshot) {
                runtime._annotationCatchUpBlocksMutation = true;
            }
        } finally {
            if (shouldMaterialize && stillLive()) {
                // Materialization required: do NOT re-enable user mutation here.
                // Retain a handoff block across catch-up gate release until the
                // materialization pass acquires its own gate and finishes.
                prksBeginMaterializationHandoff(runtime);
                const handoffViewer = liveAnnotationViewer();
                if (handoffViewer && typeof handoffViewer.setMutationEnabled === 'function') {
                    handoffViewer.setMutationEnabled(false);
                }
            } else if (projectionReady && userInputLocked && stillLive()) {
                const catchUpViewer = liveAnnotationViewer();
                const catchUpBound = viewerBoundToManagedPath(runtime.filePath);
                if (catchUpViewer && typeof catchUpViewer.setMutationEnabled === 'function') {
                    catchUpViewer.setMutationEnabled(catchUpBound && runtime.mode === 'work');
                }
                if (catchUpBound && typeof prksApplyPdfAnnotationCapability === 'function') {
                    try {
                        await prksApplyPdfAnnotationCapability(ctx, runtime, {
                            id: workId,
                            file_path: runtime.filePath,
                        });
                    } catch (_eCap) { /* unlock above already applied */ }
                } else if (!catchUpBound && managedPdfApiPath(runtime.filePath)) {
                    lockViewerPendingCowRemount(runtime.filePath);
                }
            } else if (acceptedSnapshot && !projectionReady && userInputLocked && stillLive()) {
                // Remain preview/read-only until a later catch-up projects successfully.
                const blockedViewer = liveAnnotationViewer();
                if (blockedViewer && typeof blockedViewer.setMutationEnabled === 'function') {
                    blockedViewer.setMutationEnabled(false);
                }
                runtime.annotationMutationAllowed = false;
                runtime._annotationCatchUpBlocksMutation = true;
                scheduleCatchUpProjectionRetry();
            } else if (userInputLocked && stillLive()) {
                // Snapshot never accepted (fetch/apply failed): restore capability.
                const restoreViewer = liveAnnotationViewer();
                const restoreBound = viewerBoundToManagedPath(runtime.filePath);
                if (restoreViewer && typeof restoreViewer.setMutationEnabled === 'function') {
                    restoreViewer.setMutationEnabled(restoreBound && runtime.mode === 'work');
                }
                if (restoreBound && typeof prksApplyPdfAnnotationCapability === 'function') {
                    try {
                        await prksApplyPdfAnnotationCapability(ctx, runtime, {
                            id: workId,
                            file_path: runtime.filePath,
                        });
                    } catch (_eCap) { /* unlock above already applied */ }
                } else if (!restoreBound && managedPdfApiPath(runtime.filePath)) {
                    lockViewerPendingCowRemount(runtime.filePath);
                }
            }
            // Always end the catch-up gate here — never hand it to materialization.
            prksEndAnnotationMaterializationGate(runtime);
            // Here, not after the try: the stale branch returns from it.
            if (staleSnapshot && stillLive()) scheduleStaleSnapshotCatchUp();
        }
        // Independent materialization gate: only after catch-up gate is gone.
        // Handoff block (if shouldMaterialize) keeps mutation disabled until
        // materialization's final sync cleanup.
        if (shouldMaterialize && stillLive()) {
            void requestFlush('materialize');
        }
    }

    // The server already committed the ACK the stale snapshot predates, so a
    // fresh read catches up; the bound only stops a misbehaving server.
    // Single-flight like the projection retry: one scheduled catch-up reads
    // a fresh snapshot for every caller, and its flag stays observable (a
    // catch-up is still to come) until that one retry is dispatched.
    function scheduleStaleSnapshotCatchUp() {
        if (runtime._annotationStaleSnapshotRetryScheduled) return;
        const attempt = Number(runtime._annotationStaleSnapshotRetries) || 0;
        if (attempt >= 5) return;
        runtime._annotationStaleSnapshotRetries = attempt + 1;
        runtime._annotationStaleSnapshotRetryScheduled = true;
        setTimeout(function () {
            runtime._annotationStaleSnapshotRetryScheduled = false;
            if (stillLive()) void maybeCatchUpMaterialization();
        }, 50 * (attempt + 1));
    }

    function scheduleCatchUpProjectionRetry() {
        if (!stillLive() || runtime._annotationCatchUpRetryScheduled) return;
        if (!runtime._annotationCatchUpBlocksMutation) return;
        runtime._annotationCatchUpRetryScheduled = true;
        const attempt = Number(runtime._annotationCatchUpRetryAttempt) || 0;
        runtime._annotationCatchUpRetryAttempt = attempt + 1;
        const delay = Math.min(350 * Math.max(1, attempt + 1), 4000);
        setTimeout(function () {
            runtime._annotationCatchUpRetryScheduled = false;
            if (!stillLive()) return;
            if (!runtime._annotationCatchUpBlocksMutation) return;
            void maybeCatchUpMaterialization();
        }, delay);
    }

    // A commit follows within milliseconds. The viewer emits none when its
    // engine write fails, so an edit still uncommitted after this long is
    // reported as not saved instead of holding projection for the session.
    const UNCOMMITTED_EDIT_TIMEOUT_MS = 10000;

    function noteUncommittedEdit(id, comment) {
        forgetUncommittedEdit(id);
        const entry = { comment: comment, timer: null };
        entry.timer = setTimeout(function () {
            if (uncommittedEdits.get(id) !== entry) return;
            uncommittedEdits.delete(id);
            if (!stillLive()) return;
            runtime.reportAnnotationEditNotSaved(id, comment);
        }, UNCOMMITTED_EDIT_TIMEOUT_MS);
        uncommittedEdits.set(id, entry);
        renderSyncIndicator();
    }

    function forgetUncommittedEdit(id) {
        const entry = uncommittedEdits.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        uncommittedEdits.delete(id);
    }

    function countQueuedWrite(id, delta) {
        const n = (queuedWriteIds.get(id) || 0) + delta;
        if (n > 0) queuedWriteIds.set(id, n);
        else queuedWriteIds.delete(id);
    }

    // Annotations with an edit still to be recorded after the write for
    // `runningId` (if any): queued writes and edits the viewer has not
    // committed yet. That write records what the viewer holds when it runs,
    // so projecting stored state over these would lose the edit (#401).
    function newerEditIds(runningId) {
        const ids = new Set(uncommittedEdits.keys());
        queuedWriteIds.forEach(function (n, id) {
            if (n > (id === runningId ? 1 : 0)) ids.add(id);
        });
        return ids;
    }

    /**
     * Real execution serializer: enqueue the write function; do not start it
     * before the prior chain link settles.
     */
    function enqueueDurableAnnotationWrite(writeFn, annId) {
        const prior = runtime._annotationDurableWriteChain || Promise.resolve();
        const id = String(annId || '');
        countQueuedWrite(id, 1);
        renderSyncIndicator();
        function run() {
            return Promise.resolve()
                .then(writeFn)
                .finally(function () {
                    countQueuedWrite(id, -1);
                    if (stillLive()) renderSyncIndicator();
                });
        }
        const ran = prior.then(run, run);
        // Keep the chain pointer settled so a rejected write does not kill
        // later enqueues, while callers can still await `ran` for this write.
        runtime._annotationDurableWriteChain = ran.then(
            function () {},
            function () {}
        );
        return ran;
    }

    function acknowledgedPdfAnnotationBase(ackList, state, id) {
        if (typeof window.prksAcknowledgedPdfAnnotationBase === 'function') {
            return window.prksAcknowledgedPdfAnnotationBase(ackList, state, id);
        }
        return { annotation_id: id, present: false, revision: 0, annotation: null };
    }

    function rawViewerAnnotation(evt, id) {
        let raw = evt.annotation;
        if (!raw || typeof raw !== 'object') {
            return prksFindViewerAnnotation(liveAnnotationViewer(), id);
        }
        if (raw.raw && typeof raw.raw === 'object') return raw.raw;
        return raw;
    }

    function durableAnnotationWriteIntent(evt) {
        const annId = evt.annotationId || (evt.annotation && (
            evt.annotation.id || evt.annotation.uuid || evt.annotation.annotationId
        ));
        if (!annId && evt.kind !== 'delete') return null;
        const id = String(annId || '');
        function currentBase() {
            const ackList = (runtime.annotationCache && runtime.annotationCache.items) || [];
            const state = runtime.annotationState || null;
            const base = acknowledgedPdfAnnotationBase(ackList, state, id);
            if (evt.kind === 'delete') base.annotation_id = id;
            return base;
        }
        const captured = currentBase();
        // The store calls this again inside its write, after it has read the
        // outbox. An earlier save of this annotation can be acknowledged in
        // between (sync reconciles the runtime before it marks the row
        // acknowledged), and the base captured here would then send a stale
        // revision the server refuses with a 409 conflict. The newer base is
        // taken only when this device's own ACKs explain it: a catch-up
        // snapshot with another device's edit keeps the captured base, so
        // the server reports that conflict instead of losing the edit.
        function observe() {
            if (typeof window.prksPdfAnnotationBaseForWrite !== 'function') return captured;
            return window.prksPdfAnnotationBaseForWrite(runtime, id, captured, currentBase());
        }
        const observed = observe();
        if (evt.kind === 'delete') {
            return { id: id, desired: null, observed: observed, observe: observe };
        }
        const raw = rawViewerAnnotation(evt, id);
        if (!raw) return null;
        return {
            id: id,
            desired: { annotation_id: id, annotation: raw },
            observed: observed,
            observe: observe,
        };
    }

    function adoptDurableAnnotationCache() {
        // A local write leaves acknowledged state as it is, so keep the
        // acknowledged items the runtime holds now. Never put back the list
        // this write read before it was recorded: the sync engine can send
        // the operation and apply its ACK (or a catch-up snapshot) while the
        // write is still settling, and the older list would drop that
        // acknowledged annotation. The next projection would then take it
        // off the page, and a materialization would export bytes without it
        // under the newer claim (#1212).
        const current = runtime.annotationCache || {};
        const ackOnly = Array.isArray(current.items) ? current.items : [];
        const cacheViewer = liveAnnotationViewer();
        runtime.annotationCache = {
            items: ackOnly,
            docId: cacheViewer && cacheViewer.getDocumentId
                ? cacheViewer.getDocumentId()
                : null,
            workId: String(workId),
        };
    }

    // Annotations whose edit failed to save locally: the comment the user
    // tried to save (null when the failure was not a comment edit), and
    // whether the annotation itself was never saved (a failed create). A
    // failure with no open popup draft is kept under '*'.
    // 'local_save_failed' (and the hasPendingSync() leave guard) clears only
    // once each of them has a recorded durable write carrying that comment:
    // another annotation's save, or a rollback's echo of the stored comment,
    // does not save this one's popup draft (#401). An unknown id is settled
    // by any recorded write. The map itself is declared with the
    // materialization pass, which reads it.

    function annotationPopupOpenFor(id) {
        const popup = runtime.annotationPopup;
        return !!(popup && popup.open && String(popup.annId) === id);
    }

    function noteLocalSaveFailure(annId, expectedComment, created) {
        let id = annId ? String(annId) : '*';
        // The popup closed before the write failed (or a delete closed it):
        // no draft is left for this id to wait on, and the rollback restored
        // the viewer. Still say the edit was not saved, until the next
        // recorded write, as for an unknown id.
        if (id !== '*' && !created && !annotationPopupOpenFor(id)) id = '*';
        const prior = localSaveFailures.get(id);
        localSaveFailures.set(id, {
            comment: typeof expectedComment === 'string' ? expectedComment : null,
            created: !!(created || (prior && prior.created)),
        });
        syncState.lastError = 'local_save_failed';
    }

    // The user saves this annotation's comment again: that text is now the
    // draft a recorded write has to carry.
    function noteLocalSaveAttempt(annId, comment) {
        const failure = localSaveFailures.get(String(annId || ''));
        if (failure && typeof comment === 'string') failure.comment = comment;
    }

    function forgetLocalSaveFailureId(id) {
        if (!localSaveFailures.delete(id)) return false;
        if (localSaveFailures.size === 0 && syncState.lastError === 'local_save_failed') {
            syncState.lastError = '';
        }
        releaseHeldMaterialization();
        return true;
    }

    // The failed annotation's popup closed: its unsaved draft is gone. A
    // failed create is still unsaved on the page, so it stays.
    function forgetLocalSaveFailure(annId) {
        if (!annId) return false;
        const failure = localSaveFailures.get(String(annId));
        if (!failure || failure.created) return false;
        return forgetLocalSaveFailureId(String(annId));
    }

    // A failed annotation no longer in the viewer (a removed unsaved
    // highlight, a delete) has nothing left to protect (#401).
    function pruneLocalSaveFailuresGoneFromViewer() {
        const viewer = liveAnnotationViewer();
        if (!viewer || !localSaveFailures.size) return;
        const present = new Set();
        prksViewerAnnotationObjects(viewer).forEach(function (a) {
            const id = a && (a.id || a.uuid || a.annotationId || a._id);
            if (id != null) present.add(String(id));
        });
        Array.from(localSaveFailures.keys()).forEach(function (id) {
            if (id !== '*' && !present.has(id)) forgetLocalSaveFailureId(id);
        });
    }

    function settleLocalSaveFailure(annId, savedComment) {
        if (syncState.lastError !== 'local_save_failed') {
            localSaveFailures.clear();
            syncState.lastError = '';
            releaseHeldMaterialization();
            return;
        }
        const id = String(annId || '');
        const failure = localSaveFailures.get(id);
        if (failure && (failure.comment === null || failure.comment === savedComment)) {
            localSaveFailures.delete(id);
        }
        localSaveFailures.delete('*');
        if (localSaveFailures.size === 0) syncState.lastError = '';
        releaseHeldMaterialization();
    }

    // Whether acknowledged + pending state holds a row for this annotation.
    function hasEffectiveAnnotationRow(id) {
        const ackOnly = Array.isArray(runtime.annotationCache && runtime.annotationCache.items)
            ? runtime.annotationCache.items
            : [];
        const effective = typeof window.prksEffectiveWorkAnnotations === 'function'
            ? window.prksEffectiveWorkAnnotations(ackOnly, String(workId))
            : ackOnly;
        return (effective || []).some(function (row) {
            const rowId = row && (row.id || row.uuid || row.annotationId);
            return rowId != null && String(rowId) === String(id);
        });
    }

    // Comment text a durable write carries, or null for a delete.
    function durableIntentComment(intent) {
        const ann = intent && intent.desired && intent.desired.annotation;
        return ann ? prksAnnotationCommentText(ann) : null;
    }

    async function rollbackFailedDurableAnnotation(annId, expectedComment, created, runningId) {
        if (!stillLive()) return;
        // A later edit of this annotation is queued or not yet committed
        // (e.g. a second Save while this one was writing). The rollback
        // leaves it in the viewer: its write records it, which settles this
        // failure (#401). Other annotations roll back as usual.
        const id = String(annId || '');
        const holdIds = newerEditIds(runningId);
        if (holdIds.has(id) && !created) {
            const live = prksFindViewerAnnotation(liveAnnotationViewer(), annId);
            if (uncommittedEdits.has(id)) expectedComment = uncommittedEdits.get(id).comment;
            else if (live) expectedComment = prksAnnotationCommentText(live);
        }
        noteLocalSaveFailure(annId, expectedComment, created);
        renderSyncIndicator();
        try {
            await restoreEffectiveViewerAnnotations({ holdIds: holdIds });
        } catch (_e2) {}
        if (!stillLive()) return;
        pruneLocalSaveFailuresGoneFromViewer();
        renderSyncIndicator();
    }

    function onAnnotationEvent(evt) {
        if (worker && worker.destroyed) return;
        if (!stillLive()) return;
        if (evt && evt.committed === true && evt.annotationId != null) {
            forgetUncommittedEdit(String(evt.annotationId));
        }
        if (!evt || evt.committed !== true) return;
        if (evt.kind !== 'create' && evt.kind !== 'update' && evt.kind !== 'delete') return;

        // Durable-first path (Slice E): commit local intent, then accept.
        // Viewer mutation is provisional until IDB succeeds; on failure, roll
        // the projection back to effective acknowledged+pending state.
        if (runtime.annotationMutationDurable &&
            typeof window.prksSavePdfAnnotationDurably === 'function') {
            void enqueueDurableAnnotationWrite(async function () {
                // Wait out materialization/projection gate if a race slipped
                // past the user-input lock; then commit durably. Not the
                // handoff: the pass it hands to drains this chain first.
                await prksWaitOutAnnotationMaterialization(runtime, { handoff: false });
                if (!stillLive()) return;
                const intent = durableAnnotationWriteIntent(evt);
                if (!intent) return;
                try {
                    const recorded = await window.prksSavePdfAnnotationDurably(
                        String(workId),
                        intent.desired,
                        intent.observe
                    );
                    if (!stillLive()) return;
                    adoptDurableAnnotationCache();
                    // Annotations with a later edit still to be recorded (e.g.
                    // a second Save while this one was writing) keep the
                    // viewer's newer value for that write to read (#401).
                    await restoreEffectiveViewerAnnotations({
                        holdIds: newerEditIds(intent.id),
                    });
                    syncState.localMutationSeen = true;
                    // A write that recorded nothing only shows the viewer
                    // already matches stored state — e.g. the commit echo of a
                    // rollback, which EmbedPDF emits after reconcile ended. It
                    // is not proof that the failed edit was saved (#401).
                    pruneLocalSaveFailuresGoneFromViewer();
                    if (recorded) {
                        settleLocalSaveFailure(intent.id, durableIntentComment(intent));
                    } else if (syncState.lastError !== 'local_save_failed') {
                        syncState.lastError = '';
                    }
                    renderSyncIndicator();
                    // Do NOT materialize PDF bytes here. Materialization runs
                    // only after semantic ACK of an acknowledged generation.
                } catch (_err) {
                    // A failed create has no stored row: any recorded write
                    // for it saves the highlight, whatever its comment. An
                    // edit of an annotation only the imported PDF holds is a
                    // create too, and no rollback can take it off the page.
                    // One with a pending (unacknowledged) row is an edit: the
                    // rollback restores that row.
                    const created = evt.kind === 'create' || !!(
                        intent.desired && !(intent.observed && intent.observed.present) &&
                        !hasEffectiveAnnotationRow(intent.id)
                    );
                    await rollbackFailedDurableAnnotation(
                        intent.id,
                        created ? null : durableIntentComment(intent),
                        created,
                        intent.id
                    );
                }
            }, evt.annotationId || (evt.annotation && (
                evt.annotation.id || evt.annotation.uuid || evt.annotation.annotationId
            )));
            return;
        }

        // Legacy: the viewer took this edit and the flush below posts it.
        if (evt.kind !== 'create' && syncState.lastError === 'local_save_failed') {
            const legacyAnnId = evt.annotationId || (evt.annotation && (
                evt.annotation.id || evt.annotation.uuid || evt.annotation.annotationId
            ));
            // The committed viewer row carries the saved comment; the event
            // may carry only the id.
            const legacyAnn = legacyAnnId
                ? prksFindViewerAnnotation(liveAnnotationViewer(), legacyAnnId) ||
                  rawViewerAnnotation(evt, String(legacyAnnId))
                : null;
            settleLocalSaveFailure(legacyAnnId, legacyAnn ? prksAnnotationCommentText(legacyAnn) : null);
        }
        syncState.localMutationSeen = true;
        void requestFlush('annotation-event');
    }

    // Final eligibility gate, immediately before the worker is actually
    // installed: viewer identity, 'work' mode, and online connectivity must
    // all still hold. Do not destroy the viewer either way -- only decide
    // whether to install.
    if (!setupEligible()) {
        abandonSetup();
        return;
    }

    const installed = typeof prksInstallPdfAnnotationPersistenceIfCurrent === 'function'
        ? prksInstallPdfAnnotationPersistenceIfCurrent(ctx, generation, runtime, viewer, setupToken, function () {
            worker =
                typeof createPdfAnnotationPersistenceWorker === 'function'
                    ? createPdfAnnotationPersistenceWorker({
                          runtime: runtime,
                          setTimer: function (timerId) {
                              if (ctx && typeof ctx.setTimer === 'function') {
                                  ctx.setTimer('annotationPersistenceRetry', timerId);
                              }
                          },
                          clearTimer: function () {
                              if (ctx && typeof ctx.clearTimer === 'function') {
                                  ctx.clearTimer('annotationPersistenceRetry');
                              }
                          },
                          onFlush: function (reason) {
                              return requestFlush(reason);
                          },
                          hasPendingChanges: function () {
                              return !!(syncState && syncState.pendingChanges);
                          },
                          onDestroy: function () {
                              if (typeof stopSyncSubscribe === 'function') {
                                  try { stopSyncSubscribe(); } catch (_e) {}
                                  stopSyncSubscribe = null;
                              }
                              if (typeof stopOfflineSubscribe === 'function') {
                                  try { stopOfflineSubscribe(); } catch (_e) {}
                                  stopOfflineSubscribe = null;
                              }
                              const live = liveAnnotationViewer();
                              if (live && typeof live.offAnnotationEvent === 'function') {
                                  try {
                                      live.offAnnotationEvent(onAnnotationEvent);
                                  } catch (_e) {}
                              }
                          },
                      })
                    : {
                          destroyed: false,
                          paused: false,
                          requestFlush: requestFlush,
                          scheduleRetry: function () {},
                          pause: function () {
                              this.paused = true;
                          },
                          resume: function () {
                              this.paused = false;
                          },
                          flush: function () {
                              return requestFlush('manual');
                          },
                          destroy: function () {
                              this.destroyed = true;
                              if (typeof stopSyncSubscribe === 'function') {
                                  try { stopSyncSubscribe(); } catch (_e) {}
                                  stopSyncSubscribe = null;
                              }
                              if (typeof stopOfflineSubscribe === 'function') {
                                  try { stopOfflineSubscribe(); } catch (_e) {}
                                  stopOfflineSubscribe = null;
                              }
                          },
                      };
            runtime.annotationPersistence = worker;
            runtime._flushAnnotationsImpl = async function () {
                if (!stillLive() || (worker && worker.destroyed)) return;
                try {
                    syncState.localMutationSeen = true;
                    // Durable: PDF-only materialization. Legacy: full handshake.
                    await requestFlush(runtime.annotationMutationDurable ? 'materialize' : 'manual');
                } catch (_e) {}
            };
            runtime._annotationEventHandler = onAnnotationEvent;
            runtime.reportAnnotationEditNotSaved = function (annId, comment) {
                forgetUncommittedEdit(String(annId || ''));
                if (runtime.annotationMutationDurable) {
                    // Same outcome as a failed durable write: error status and
                    // the viewer back on acknowledged + pending state.
                    void rollbackFailedDurableAnnotation(annId, comment);
                    return;
                }
                if (!stillLive()) return;
                noteLocalSaveFailure(annId, comment);
                renderSyncIndicator();
            };
            // A failed create has no stored row: no Passage can name it yet.
            runtime.annotationUnsaved = function (annId) {
                const failure = localSaveFailures.get(String(annId || ''));
                return !!(failure && failure.created);
            };
            runtime.noteAnnotationEditAttempt = function (annId, comment) {
                noteLocalSaveAttempt(annId, comment);
                // An update to the comment it already has commits nothing.
                const live = prksFindViewerAnnotation(liveAnnotationViewer(), annId);
                if (annId && (!live || prksAnnotationCommentText(live) !== comment)) {
                    noteUncommittedEdit(String(annId), comment);
                }
            };
            runtime._onAnnotationPopupClosed = function (annId) {
                if (!stillLive()) return;
                if (forgetLocalSaveFailure(annId)) renderSyncIndicator();
            };
            const bridgeViewer = liveAnnotationViewer();
            if (bridgeViewer && typeof bridgeViewer.onAnnotationEvent === 'function') {
                bridgeViewer.onAnnotationEvent(onAnnotationEvent);
            }
            // Durable event bridge is installed — mutations may now be enabled
            // once capability sees base + bridge ready.
            runtime.annotationDurableBridgeReady = true;
            if (typeof prksApplyPdfAnnotationCapability === 'function') {
                void prksApplyPdfAnnotationCapability(ctx, runtime, {
                    id: workId,
                    file_path: runtime.filePath,
                }).then(function () {
                    if (!stillLive()) return;
                    void maybeCatchUpMaterialization();
                });
            } else {
                void maybeCatchUpMaterialization();
            }
            async function refreshPendingPdfAnnotationsBestEffort() {
                if (typeof window.prksRefreshPendingPdfAnnotations !== 'function') return;
                try {
                    await window.prksRefreshPendingPdfAnnotations();
                } catch (_e) { /* best-effort */ }
            }

            function pdfAnnotationAckForWork(event) {
                const ack = event && event.acknowledged;
                const op = event && event.op;
                const isPdfAck = ack && op && (
                    op.operation === 'CREATE_PDF_ANNOTATION' ||
                    op.operation === 'SET_PDF_ANNOTATION' ||
                    op.operation === 'DELETE_PDF_ANNOTATION'
                ) && String(op.entity_id) === String(workId);
                return isPdfAck ? ack : null;
            }

            function applyLivePdfAnnotationAck(ack, op) {
                if (typeof window.prksApplyPdfAnnotationAckToLiveRuntimes !== 'function') return;
                window.prksApplyPdfAnnotationAckToLiveRuntimes(ack, op);
            }

            async function unresolvedPdfAnnotationOps() {
                if (typeof window.prksWorkHasUnresolvedPdfAnnotationOps !== 'function') return false;
                try {
                    return await window.prksWorkHasUnresolvedPdfAnnotationOps(String(workId));
                } catch (_eDirty) {
                    return true;
                }
            }

            function renderEffectiveAnnotationFallback() {
                const ackItems =
                    (runtime.annotationCache && runtime.annotationCache.items) || [];
                const effective =
                    typeof window.prksEffectiveWorkAnnotations === 'function'
                        ? window.prksEffectiveWorkAnnotations(ackItems, String(workId))
                        : ackItems;
                renderAnnotationFallbackList(
                    effective,
                    runtime.annotationCache && runtime.annotationCache.docId,
                    workId,
                    ctx
                );
            }

            if (window.prksSync && typeof window.prksSync.subscribe === 'function') {
                stopSyncSubscribe = window.prksSync.subscribe(function (event) {
                    if (!stillLive()) return;
                    noteCatchUpWaiting(1);
                    void (async function () {
                        try {
                            await refreshPendingPdfAnnotationsBestEffort();
                            if (!stillLive()) return;
                            const ack = pdfAnnotationAckForWork(event);
                            if (ack) {
                                applyLivePdfAnnotationAck(ack, event.op);
                                const dirty = await unresolvedPdfAnnotationOps();
                                if (!stillLive()) return;
                                // Every materialization — including the normal
                                // ACK-drained path — goes through a fresh coherent
                                // /annotations-snapshot. Never claim
                                // an export from an
                                // incremental ACK alone (cache may only have
                                // patched one annotation while the set gen jumped).
                                if (!dirty) {
                                    void maybeCatchUpMaterialization();
                                }
                                renderEffectiveAnnotationFallback();
                            } else {
                                // Non-PDF ACK may have cleared a dependency; retry catch-up.
                                void maybeCatchUpMaterialization();
                            }
                            renderSyncIndicator();
                        } finally {
                            noteCatchUpWaiting(-1);
                        }
                    })();
                });
            }
            if (typeof window.prksOfflineRuntimeSubscribe === 'function') {
                stopOfflineSubscribe = window.prksOfflineRuntimeSubscribe(function () {
                    if (!stillLive()) return;
                    renderSyncIndicator();
                    if (!runtime.annotationBaseReady && isOnlineRuntime()) {
                        runtime._annotationBaseHydrationNeedsRetry = true;
                        scheduleAnnotationBaseHydrationRetry();
                    }
                    // Reconnect catch-up: stale PDF materialization must not
                    // depend solely on a live ACK that already fired. Always
                    // fetch/apply a coherent annotations-snapshot (see
                    // maybeCatchUpMaterialization).
                    void maybeCatchUpMaterialization();
                });
            }
            renderSyncIndicator();
            // Do not permanently pause when durable — offline pause/resume still
            // comes from connectivity. Durable flush is PDF materialization only.
        })
        : false;
    if (!installed) {
        if (typeof stopSyncSubscribe === 'function') {
            try { stopSyncSubscribe(); } catch (_e) {}
            stopSyncSubscribe = null;
        }
        if (typeof stopOfflineSubscribe === 'function') {
            try { stopOfflineSubscribe(); } catch (_e) {}
            stopOfflineSubscribe = null;
        }
        abandonSetup();
        return;
    }
}

function prksPdfLastPageLocalKey(workId) {
    return 'prks.pdf.lastPage.' + workId; // i18n-exempt: storage key
}

const PRKS_PDF_LAST_PAGE_DEBOUNCE_MS = 900;

function createPdfLastPageController(work, runtime) {
    const workId = work && work.id;
    let debounceTimer = null;
    let alive = true;
    let persistOk = false;
    const openedAt = Date.now();

    function debounceClear() {
        if (debounceTimer != null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
    }

    function persistPayload(s) {
        if (!s || s.workId !== workId) return;
        const p = s.pageNumber;
        const n = s.totalPages;
        if (!Number.isFinite(p) || p < 1) return;
        try {
            localStorage.setItem(
                prksPdfLastPageLocalKey(workId),
                JSON.stringify({
                    p: Math.floor(p),
                    n: Number.isFinite(n) ? Math.floor(n) : undefined,
                })
            );
        } catch (_e) {}
    }

    function persistNow() {
        if (!persistOk) return;
        const enabled =
            typeof window.prksGetPdfRememberLastPageEnabled === 'function' &&
            window.prksGetPdfRememberLastPageEnabled();
        if (!enabled) return;
        persistPayload(runtime && runtime.pageSession);
    }

    function persistDebounced() {
        if (!persistOk || !alive) return;
        const enabled =
            typeof window.prksGetPdfRememberLastPageEnabled === 'function' &&
            window.prksGetPdfRememberLastPageEnabled();
        if (!enabled) return;
        const sess = runtime && runtime.pageSession;
        if (!sess || sess.workId !== workId) return;
        debounceClear();
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            if (!persistOk || !alive) return;
            persistNow();
        }, PRKS_PDF_LAST_PAGE_DEBOUNCE_MS);
    }

    function parseStored() {
        try {
            const raw = localStorage.getItem(prksPdfLastPageLocalKey(workId));
            if (!raw) return null;
            const o = JSON.parse(raw);
            const p = o && o.p != null ? Number(o.p) : NaN;
            const n = o && o.n != null ? Number(o.n) : null;
            if (!Number.isFinite(p) || p < 1) return null;
            return { p: Math.floor(p), n: Number.isFinite(n) ? Math.floor(n) : null };
        } catch (_e) {
            return null;
        }
    }

    const stored = parseStored();
    const rememberOn =
        typeof window.prksGetPdfRememberLastPageEnabled !== 'function' ||
        window.prksGetPdfRememberLastPageEnabled();
    const initialPage = rememberOn && stored && stored.p > 1 ? stored.p : 1;
    if (initialPage <= 1) persistOk = true;
    if (runtime) {
        runtime.pageSession = {
            workId,
            pageNumber: initialPage,
            totalPages: stored && stored.n != null ? stored.n : undefined,
        };
    }

    const detach = () => {
        alive = false;
        debounceClear();
        persistNow();
    };

    return {
        initialPage,
        setViewer() {},
        persistNow,
        debounceClear,
        onPageChange(info) {
            if (!alive) return;
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            const pn = info && info.pageNumber != null ? Number(info.pageNumber) : NaN;
            const tn = info && info.pageCount != null ? Number(info.pageCount) : NaN;
            if (!Number.isFinite(pn) || pn < 1) return;
            const target =
                Number.isFinite(tn) && tn > 0 ? Math.min(initialPage, tn) : initialPage;
            if (!persistOk) {
                if (target <= 1 || pn === target || pn > 1) persistOk = true;
                else return;
            }
            if (pn === 1 && target > 1 && Date.now() - openedAt < 8000) return;
            if (runtime) {
                runtime.pageSession = {
                    workId,
                    pageNumber: pn,
                    totalPages: Number.isFinite(tn) ? tn : undefined,
                };
            }
            persistDebounced();
        },
        detach,
    };
}

/**
 * Desired EmbedPDF interaction mode for this Work PDF runtime.
 *
 * Slice E: connectivity alone must not force preview. Prefer a resolved
 * capability on the runtime (`annotationMutationAllowed`). Until that
 * resolves, stay conservative: online → work, offline → preview.
 *
 * A stale online_legacy capability must not keep work mode after disconnect.
 * online_durable with an acknowledged base and installed durable bridge may
 * remain work while async re-resolve confirms cached PDF bytes (offline durable).
 * online_awaiting_base / awaiting_bridge must stay preview until ready.
 */
function prksPdfDesiredMode(runtime) {
    if (runtime && runtime.annotationMutationAllowed === false) return 'preview';
    if (runtime && runtime.annotationMutationAllowed === true) {
        const offline =
            typeof prksOfflineRuntimeState === 'function' &&
            prksOfflineRuntimeState() !== 'online';
        if (offline && runtime.annotationMutationReason &&
            String(runtime.annotationMutationReason).indexOf('online_') === 0) {
            if (runtime.annotationMutationReason === 'online_durable' &&
                runtime.annotationBaseReady === true &&
                runtime.annotationDurableBridgeReady === true) {
                return 'work';
            }
            return 'preview';
        }
        return 'work';
    }
    return typeof prksOfflineRuntimeState === 'function' && prksOfflineRuntimeState() !== 'online'
        ? 'preview'
        : 'work';
}

/**
 * Resolve offline/online annotation mutation capability onto `runtime` and
 * apply setMutationEnabled without recreating the viewer.
 */
async function prksApplyPdfAnnotationCapability(ctx, runtime, work) {
    if (!runtime || runtime._destroyed) return null;
    const target = work || { id: runtime.workId, file_path: runtime.filePath };
    let cap = { mode: 'preview', durable: false, reason: 'unresolved' };
    if (typeof window.prksResolvePdfAnnotationMutationCapability === 'function') {
        try {
            cap = await window.prksResolvePdfAnnotationMutationCapability(target, runtime);
        } catch (_e) {
            cap = { mode: 'preview', durable: false, reason: 'capability_error' };
        }
    } else {
        cap = {
            mode: prksPdfDesiredMode(null),
            durable: false,
            reason: 'capability_helper_missing',
        };
    }
    if (runtime._destroyed) return cap;
    runtime.annotationMutationAllowed = cap.mode === 'work';
    runtime.annotationMutationDurable = !!cap.durable;
    runtime.annotationMutationReason = cap.reason || '';
    runtime.filePath = runtime.filePath || (target && target.file_path) || '';
    // Coherent catch-up accepted a fresh snapshot but has not yet projected
    // effective ack+pending into the viewer — stay read-only until it does.
    // Also block during catch-up→materialization handoff (mutation must stay
    // off across the independent gate transition).
    if (runtime._annotationCatchUpBlocksMutation || runtime._annotationMaterializationHandoff) {
        runtime.annotationMutationAllowed = false;
        runtime.annotationMutationReason = runtime._annotationMaterializationHandoff
            ? 'materialization_handoff'
            : 'catch_up_projection_pending';
        if (runtime.viewer && typeof runtime.viewer.setMutationEnabled === 'function') {
            runtime.viewer.setMutationEnabled(false);
        } else if (runtime.viewer) {
            prksReconcilePdfMutationMode(ctx, runtime);
        }
        return {
            mode: 'preview',
            durable: !!cap.durable,
            reason: runtime.annotationMutationReason,
        };
    }
    // After shared-PDF COW, runtime.filePath may already be exclusive while the
    // live viewer is still the old shared-URL instance. Never enable mutation
    // on that survivor — wait until remount binds viewerFilePath to filePath.
    const exclusivePath = prksManagedPdfApiPath(runtime.filePath);
    if (exclusivePath && runtime.viewer && !prksViewerBoundToManagedPath(runtime, exclusivePath)) {
        runtime.annotationMutationAllowed = false;
        runtime.annotationMutationReason = 'cow_remount_pending';
        if (typeof runtime.viewer.setMutationEnabled === 'function') {
            runtime.viewer.setMutationEnabled(false);
        }
        return {
            mode: 'preview',
            durable: !!cap.durable,
            reason: 'cow_remount_pending',
        };
    }
    if (runtime.viewer) {
        prksReconcilePdfMutationMode(ctx, runtime);
    }
    return cap;
}

function prksCurrentPdfPageNumber(runtime) {
    const sess = runtime && runtime.pageSession;
    const p = sess && sess.pageNumber != null ? Number(sess.pageNumber) : NaN;
    return Number.isFinite(p) && p >= 1 ? p : 1;
}

/**
 * Starts annotation-sync persistence for `runtime` at most once per viewer
 * instance. Guards against a reconcile calling this a second time while an
 * earlier async setup (its initial GET of previously-saved annotations) is
 * still in flight -- e.g. rapid offline->online->offline toggles.
 */
function prksEnsureAnnotationPersistence(ctx, runtime, workId, viewer, setupToken) {
    if (!runtime || runtime.annotationPersistence || runtime._persistenceSetupStarted) return;
    runtime._persistenceSetupStarted = true;
    void setupAnnotationPersistence(ctx, runtime, workId, viewer, setupToken);
}

/**
 * Connects an already-mounted viewer to this runtime's search session.
 * Does not create or replace the viewer.
 */
function prksAttachPdfSearch(ctx, runtime, viewer, generation) {
    if (!runtime || !viewer || runtime.viewer !== viewer) return;
    if (typeof viewer.setSearchDriver === 'function' && typeof prksPdfSearchStill === 'function') {
        const boundViewer = viewer;
        viewer.setSearchDriver({
            onOpen: function () {
                if (!prksPdfSearchStill(ctx, generation, runtime) || runtime.viewer !== boundViewer) return;
                runtime.openSearch();
            },
            onQuery: function (query) {
                if (!prksPdfSearchStill(ctx, generation, runtime) || runtime.viewer !== boundViewer) return;
                runtime.setSearchQuery(query);
            },
            onNext: function () {
                if (!prksPdfSearchStill(ctx, generation, runtime) || runtime.viewer !== boundViewer) return;
                runtime.searchNext();
            },
            onPrevious: function () {
                if (!prksPdfSearchStill(ctx, generation, runtime) || runtime.viewer !== boundViewer) return;
                runtime.searchPrevious();
            },
            onClose: function () {
                if (!prksPdfSearchStill(ctx, generation, runtime) || runtime.viewer !== boundViewer) return;
                runtime.closeSearch();
            },
            onSettled: function (result) {
                if (!result || runtime.viewer !== boundViewer || typeof runtime.applySearchResult !== 'function') return;
                runtime.applySearchResult({
                    epoch: result.epoch,
                    total: result.total,
                    activeIndex: result.activeIndex,
                    viewer: boundViewer,
                    ownerGeneration: generation,
                    ctx: ctx,
                });
            },
        });
    }
    if (typeof runtime.attachSearchViewer === 'function') {
        runtime.attachSearchViewer(viewer);
    }
}

/**
 * Selection and comment requests stay on this viewer instance. The popup
 * session lives on the runtime; these callbacks do not create a viewer.
 */
function prksPdfAnnotationPopupCallbacks(ctx, runtime, generation, viewerRef) {
    function liveViewer() {
        return viewerRef && viewerRef.current ? viewerRef.current : null;
    }
    function stillThisViewer() {
        const viewer = liveViewer();
        if (!viewer || !runtime || runtime._destroyed) return false;
        if (runtime.viewer !== viewer) return false;
        if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation)) return false;
        return true;
    }
    return {
        onAnnotationCommentRequest: function (info) {
            if (!stillThisViewer() || runtime.mode !== 'work' || !info || !info.annotationId) return;
            if (typeof window.openPdfAnnotationEditorById === 'function') {
                void window.openPdfAnnotationEditorById(ctx, info.annotationId, {
                    reason: 'viewer',
                    deletable: info.deletable === true,
                });
            }
        },
        onAnnotationCommentDismiss: function (info) {
            if (!info || !info.annotationId) return;
            const viewer = liveViewer();
            if (runtime && runtime.viewer && viewer && runtime.viewer !== viewer) return;
            if (typeof window.closePdfAnnotationEditor === 'function') {
                window.closePdfAnnotationEditor(ctx, { annId: info.annotationId, reason: 'viewer' });
            }
        },
        onAnnotationDeleteRequest: function (info) {
            if (!stillThisViewer() || !info || !info.annotationId) return;
            if (typeof window.deletePdfAnnotationFromEditor === 'function') {
                void window.deletePdfAnnotationFromEditor(ctx, {
                    directId: info.annotationId,
                    pageIndex: info.pageIndex,
                    generation: generation,
                });
            }
        },
    };
}

function prksShowPdfPageLabels(runtime) {
    const viewer = runtime && runtime.viewer;
    if (!viewer || typeof viewer.setPageLabels !== 'function') return;
    try {
        viewer.setPageLabels(runtime.pageLabels || null);
    } catch (_e) {}
}

/** The reader shows the labels PRKS holds for the Work, now and after each change. */
function prksWatchPdfPageLabels(ctx, work, runtime) {
    const bridge = window.prksPageLabels;
    if (!runtime || !bridge || typeof bridge.watch !== 'function') return;
    // A new watch reads the labels again: the document may have been replaced.
    if (typeof runtime._stopPageLabels === 'function') runtime._stopPageLabels();
    runtime._stopPageLabels = bridge.watch(String(work.id), function (labels) {
        if (runtime._destroyed) return;
        runtime.pageLabels = Array.isArray(labels) ? labels : null;
        prksShowPdfPageLabels(runtime);
        prksSyncAnnotationDrawer(ctx);
    });
}

function prksPdfAssetId(filePath) {
    const found = /^\/api\/assets\/(AS-[0-9A-Za-z-]+)\/content/.exec(prksManagedPdfApiPath(filePath));
    return found ? found[1] : '';
}

/**
 * Marks the Work's Passages on the file that the viewer shows. The marks
 * need the document of the viewer: a read of it that failed is tried again
 * when the connection returns.
 */
function prksWatchPdfPassageMarkers(runtime, filePath) {
    if (typeof runtime._stopPassageMarkers === 'function') runtime._stopPassageMarkers();
    runtime._stopPassageMarkers = null;
    const viewer = runtime.viewer;
    const assetId = prksPdfAssetId(filePath);
    if (!assetId || !viewer || typeof viewer.setPassageMarkers !== 'function') return;
    if (typeof window.prksWatchPassageMarkers !== 'function') return;
    const marks = window.prksWatchPassageMarkers(String(runtime.workId), assetId, function (shown) {
        if (!runtime._destroyed && runtime.viewer === viewer) viewer.setPassageMarkers(shown);
    }, function () { return runtime.passageSource || null; });
    const online = function (state) { return state === undefined || state === 'online'; };
    let connected = online(typeof window.prksOfflineRuntimeState === 'function' ? window.prksOfflineRuntimeState() : undefined);
    const unlisten = typeof window.prksOfflineRuntimeSubscribe === 'function'
        ? window.prksOfflineRuntimeSubscribe(function (state) {
            const was = connected;
            connected = online(state);
            if (was || !connected || runtime._destroyed || runtime.viewer !== viewer) return;
            if (!runtime.passageSource && !runtime._passageSourceReading) prksReadPdfPassageSource(filePath, runtime);
        })
        : null;
    const stop = function () {
        if (typeof marks === 'function') marks();
        if (typeof unlisten === 'function') unlisten();
    };
    stop.repaint = function () {
        if (marks && typeof marks.repaint === 'function') marks.repaint();
    };
    runtime._stopPassageMarkers = stop;
}

function prksRepaintPdfPassageMarkers(runtime) {
    const stop = runtime._stopPassageMarkers;
    if (typeof stop === 'function' && typeof stop.repaint === 'function') stop.repaint();
}

/**
 * Reads the document the viewer shows. A capture names that document, not a
 * later upload. `sameBytes` keeps what the viewer already proved: the server
 * stored this viewer's own export, so only the cached answer is out of date.
 */
function prksReadPdfPassageSource(filePath, runtime, sameBytes) {
    const viewer = runtime.viewer;
    const assetId = prksPdfAssetId(filePath);
    const proven = sameBytes === true ? runtime.passageSource || null : null;
    // An export keeps the viewer and moves its key: only the latest read may set the source.
    const read = (runtime._passageSourceRead || 0) + 1;
    runtime._passageSourceRead = read;
    runtime.passageSource = proven;
    if (!assetId || typeof window.prksReadAssetPages !== 'function') return;
    runtime._passageSourceReading = true;
    void Promise.resolve(window.prksReadAssetPages(assetId)).then(function (result) {
        if (runtime._destroyed || runtime.viewer !== viewer || runtime._passageSourceRead !== read) return;
        const pages = result && result.value ? result.value : null;
        // The answer describes the bytes the server holds now. Another upload
        // can land after the viewer loaded its own bytes.
        runtime.passageSource = pages && prksViewerBoundToManagedPath(runtime, pages.content_url) ? pages : proven;
        prksRepaintPdfPassageMarkers(runtime);
        if (typeof runtime.takePassageJump === 'function') runtime.takePassageJump();
    }).catch(function () {}).then(function () {
        if (runtime._passageSourceRead === read) runtime._passageSourceReading = false;
    });
}

/**
 * Saves text of the file the viewer shows as a Passage. `selection` holds the
 * text and its rectangles. `annotationId` names the annotation that marks it.
 * `correction` is the correction the reader held when the user started this
 * capture: it applies only while the reader still holds it. `options.method`
 * names a capture method other than the text of the PDF; `options.refused`
 * hears a refusal in place of the alert; `options.save` writes the capture
 * in place of the durable create and answers whether it was saved.
 */
function prksSavePdfPassage(workId, runtime, selection, annotationId, stillShown, correction, options) {
    const method = options && options.method;
    const refuse = function (message) {
        // A refusal must not open its alert over the route or tab that replaced the pane.
        if (runtime._destroyed || (typeof stillShown === 'function' && !stillShown())) return;
        if (options && typeof options.refused === 'function') options.refused(message);
        else void prksAlertDialog({ title: prksI18n.t('passages.capture.failed'), message: message });
    };
    const held = runtime.passageSource;
    const source = held && Array.isArray(runtime.pageLabels)
        ? Object.assign({}, held, { page_labels: runtime.pageLabels }) : held;
    const capture = window.prksPassageCaptureFromSelection(String(workId), source, selection, annotationId);
    if (!capture) {
        refuse(prksI18n.t(held ? 'passages.capture.nothing' : 'passages.capture.noDocument'));
        if (!held) prksReadPdfPassageSource(runtime.filePath, runtime);
        return false;
    }
    if (method) capture.capture_method = method;
    const target = correction && correction.assetId === capture.asset_id &&
        runtime.passageCorrection === correction ? correction : null;
    let turn = 0;
    if (target) {
        capture.corrects_passage_id = target.passageId;
        // The queue tells the Work panel about the capture before the write settles.
        turn = prksHoldPdfPassageCorrection(runtime, null);
    }
    const save = options && typeof options.save === 'function' ? options.save : null;
    const write = save ? Promise.resolve().then(function () { return save(capture); })
        : window.prksCreatePassageDurably(capture);
    return write.then(function (saved) { return !save || saved === true; }, function (err) {
        if (target) prksKeepRefusedPdfPassageCorrection(runtime, target, turn, err);
        refuse(prksI18n.t(window.prksPassageRefusalKey(err, 'passages.capture.refused')));
        return false;
    });
}

/**
 * Sets the correction the reader holds. The answer counts every change, so a
 * refused capture can tell whether the reader changed it since.
 */
function prksHoldPdfPassageCorrection(runtime, correction) {
    runtime.passageCorrection = correction;
    runtime._passageCorrectionTurn = (runtime._passageCorrectionTurn || 0) + 1;
    return runtime._passageCorrectionTurn;
}

/**
 * The device refused the capture, so the correction was not used: the reader
 * holds it again unless the reader changed its correction since `turn` or the
 * Passage is being deleted. The panel reads the reader's correction again on
 * a queue change.
 */
function prksKeepRefusedPdfPassageCorrection(runtime, target, turn, err) {
    const gone = !!err && err.prksLocalStoreCode === 'entity_deleted';
    if (!runtime._destroyed && runtime._passageCorrectionTurn === turn && !gone) {
        prksHoldPdfPassageCorrection(runtime, target);
    }
    if (window.prksSync && typeof window.prksSync.changed === 'function') window.prksSync.changed();
}

/** Whether the pane of the generation is on screen: a warm-parked tab keeps its runtime but is not. */
function prksPdfPaneShown(ctx, generation) {
    if (!ctx || ctx.destroyed || ctx.suspended) return false;
    return typeof ctx.isCurrent !== 'function' || ctx.isCurrent(generation);
}

/**
 * Starts a capture of the reader's text selection when the user activates
 * Save as Passage. The answer saves the selection once the viewer has read
 * it, with the correction the reader held at activation.
 */
function prksPdfPassageCaptureRequest(ctx, work, runtime, generation) {
    return function () {
        const correction = runtime ? runtime.passageCorrection : null;
        return function (selection) {
            if (!runtime || runtime._destroyed || runtime.mode !== 'work') return false;
            if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation)) return false;
            return prksSavePdfPassage(work.id, runtime, selection, undefined, function () {
                return prksPdfPaneShown(ctx, generation);
            }, correction);
        };
    };
}

/**
 * "Add to Project": the capture waits for the choice of Project, and a link to
 * it waits for the capture. It never takes the correction that Capture again
 * started. The answer is true once both wait to be sent.
 */
function prksPdfPassageProjectRequest(ctx, work, runtime, generation) {
    return function () {
        return function (selection) {
            if (!runtime || runtime._destroyed || runtime.mode !== 'work') return false;
            if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation)) return false;
            if (typeof window.prksAddPassageToProject !== 'function') return false;
            const shown = function () { return !runtime._destroyed && prksPdfPaneShown(ctx, generation); };
            return prksSavePdfPassage(work.id, runtime, selection, undefined, shown, null, { save: function (capture) {
                return window.prksAddPassageToProject(capture, String(work.title || ''), shown).then(function (answer) {
                    if ((answer === 'none' || answer === 'unavailable') && shown()) {
                        void prksAlertDialog({ title: prksI18n.t('passages.capture.toProject'),
                            message: prksI18n.t(answer === 'none' ? 'passages.capture.noProject'
                                : 'passages.capture.projectsUnavailable') });
                    }
                    return answer === 'linked';
                });
            } });
        };
    };
}

/**
 * Saves the text under the annotation of the comment popup as a Passage that
 * names the annotation. True once the Passage waits to be sent. A second
 * activation for the same annotation while one runs answers false.
 */
window.savePdfAnnotationAsPassage = async function (ctx, captured) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || pdf._destroyed || pdf.mode !== 'work' || typeof pdf.captureAnnotationPopupTicket !== 'function') return false;
    const ticket = pdf.captureAnnotationPopupTicket(captured);
    const viewer = pdf.viewer;
    if (!ticket || !ticket.annId || !viewer || typeof viewer.readTextUnder !== 'function') return false;
    const quoting = pdf._passageQuotes || (pdf._passageQuotes = new Set());
    const annId = String(ticket.annId);
    if (quoting.has(annId)) return false;
    quoting.add(annId);
    try {
        return await prksQuotePdfAnnotation(owner, pdf, viewer, ticket, pdf.passageCorrection);
    } finally {
        quoting.delete(annId);
    }
};

async function prksQuotePdfAnnotation(owner, pdf, viewer, ticket, correction) {
    const marked = function () {
        return (viewer.getAnnotations() || []).find(function (item) {
            return item && String(item.id) === String(ticket.annId);
        }) || null;
    };
    const found = marked();
    if (!found || !window.prksPassageQuotableAnnotation(found.raw)) return false;
    const rects = window.prksPassageRectsOfAnnotation(found.raw);
    const pageIndex = Number(found.pageIndex);
    let text = [];
    if (rects.length && Number.isSafeInteger(pageIndex)) {
        try {
            text = await viewer.readTextUnder(pageIndex, rects);
        } catch (_e) {
            text = [];
        }
    }
    // The Passage operation waits only for annotation operations the store
    // already holds: a highlight whose write is still queued here must be stored first.
    let queued;
    do {
        queued = pdf._annotationDurableWriteChain;
        await pdf._annotationDurableWriteChain;
    } while (queued !== pdf._annotationDurableWriteChain);
    if ((owner && owner.destroyed) || pdf._destroyed || pdf.viewer !== viewer) return false;
    if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return false;
    const shown = function () {
        return !pdf._destroyed && prksPdfPaneShown(owner, ticket.generation);
    };
    // A failed create leaves no annotation for the server to find: the
    // rollback took it off the page, or it stays on the page unsaved.
    if (!marked() || (typeof pdf.annotationUnsaved === 'function' && pdf.annotationUnsaved(ticket.annId))) {
        if (shown()) {
            void prksAlertDialog({
                title: prksI18n.t('passages.capture.failed'),
                message: prksI18n.t('passages.capture.annotationUnsaved'),
            });
        }
        return false;
    }
    return prksSavePdfPassage(pdf.workId, pdf, { text: text, pages: [{ pageIndex: pageIndex, rects: rects }] }, ticket.annId,
        shown, correction);
}

/** The live reader of the pane, when it shows `assetId` of `workId`. */
function prksPdfRuntimeShowing(tabId, generation, workId, assetId) {
    const ctx = typeof prksGetTabContext === 'function' ? prksGetTabContext(tabId) : null;
    if (!ctx || (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation))) return null;
    const runtime = typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
    if (!runtime || runtime._destroyed || !runtime.viewer || String(runtime.workId) !== String(workId)) return null;
    if (assetId != null && (!assetId || prksPdfAssetId(runtime.viewerFilePath) !== String(assetId))) return null;
    return runtime;
}

/**
 * The next capture in the pane's reader corrects `passageId`. An empty id
 * ends that. False when the reader does not show the file.
 */
window.prksSetPdfPassageCorrection = function (tabId, generation, workId, assetId, passageId) {
    const runtime = prksPdfRuntimeShowing(tabId, generation, workId, assetId || '');
    if (!runtime) return false;
    prksHoldPdfPassageCorrection(runtime, passageId ? { passageId: String(passageId), assetId: String(assetId) } : null);
    return true;
};

/**
 * Saves a region of the file in the pane's reader as a Passage with typed
 * text: the user drags the rectangle, then types what it shows. `picked`
 * hears that the rectangle is chosen. Resolves 'saved', 'cancelled', or
 * 'unavailable' when the reader does not show the file.
 */
window.prksBeginPdfPassageRegion = async function (tabId, generation, workId, assetId, picked) {
    const runtime = prksPdfRuntimeShowing(tabId, generation, workId, assetId || '');
    const viewer = runtime && runtime.viewer;
    if (!viewer || typeof viewer.pickPassageRegion !== 'function') return 'unavailable';
    const correction = runtime.passageCorrection;
    const region = await viewer.pickPassageRegion();
    if (!region) return 'cancelled';
    if (typeof picked === 'function') picked();
    const shown = function () {
        const ctx = typeof prksGetTabContext === 'function' ? prksGetTabContext(tabId) : null;
        return prksPdfPaneShown(ctx, generation) &&
            prksPdfRuntimeShowing(tabId, generation, workId, assetId || '') === runtime && runtime.viewer === viewer;
    };
    if (!shown()) return 'unavailable';
    let text = '';
    let message = prksI18n.t('passages.region.hint');
    let okLabel = prksI18n.t('passages.capture.action');
    for (;;) {
        const typed = await prksPromptTextDialog({
            title: prksI18n.t('passages.region.title'),
            message: message,
            defaultValue: text,
            multiline: true,
            okLabel: okLabel,
        });
        if (typed === null || !String(typed).trim()) return 'cancelled';
        if (!shown()) return 'unavailable';
        let refusal = null;
        const saved = await prksSavePdfPassage(runtime.workId, runtime,
            { text: [String(typed)], pages: [{ pageIndex: region.pageIndex, rects: [region.rect] }] }, null, shown,
            correction, { method: 'transcription', refused: function (why) { refusal = why; } });
        if (saved) return 'saved';
        // The text is not queued anywhere yet: ask again with it, so the user can fix it.
        if (refusal === null || !shown()) return 'unavailable';
        text = String(typed);
        message = refusal;
        // The retry cannot correct a Passage the reader no longer holds: the user confirms a new Passage.
        if (correction && runtime.passageCorrection !== correction) okLabel = prksI18n.t('passages.region.saveNew');
    }
};

/** Ends the region pick of the pane's reader. False when the reader does not show the file. */
window.prksCancelPdfPassageRegion = function (tabId, generation, workId, assetId) {
    const runtime = prksPdfRuntimeShowing(tabId, generation, workId, assetId || '');
    if (!runtime || typeof runtime.viewer.cancelPassageRegion !== 'function') return false;
    runtime.viewer.cancelPassageRegion();
    return true;
};

/** The Passage that the next capture in the pane's reader corrects, or ''. */
window.prksPdfPassageCorrection = function (tabId, generation, workId) {
    const runtime = prksPdfRuntimeShowing(tabId, generation, workId, null);
    const target = runtime && runtime.passageCorrection;
    return target && prksPdfAssetId(runtime.viewerFilePath) === target.assetId ? target.passageId : '';
};

/**
 * Shows a page of one file of the Work in the pane that owns it. `source`
 * names the document of the Passage: `source_sha256` of a recorded Passage,
 * `base_document_version` of a capture that waits. False when that pane does
 * not show that document: a replacement keeps the Asset and changes the pages.
 */
window.prksShowWorkPdfPage = function (tabId, generation, workId, assetId, pageIndex, source) {
    const ctx = typeof prksGetTabContext === 'function' ? prksGetTabContext(tabId) : null;
    if (!ctx || (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation))) return false;
    const runtime = typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
    const viewer = runtime && !runtime._destroyed ? runtime.viewer : null;
    if (!viewer || String(runtime.workId) !== String(workId) || typeof viewer.goToPage !== 'function') return false;
    if (!assetId || prksPdfAssetId(runtime.viewerFilePath) !== String(assetId)) return false;
    return prksShowPassagePageIn(runtime, assetId, pageIndex, source);
};

function prksShowPassagePageIn(runtime, assetId, pageIndex, source) {
    const viewer = runtime.viewer;
    const shown = runtime.passageSource;
    if (!shown) {
        // A failed read is not tried again on its own: Go to page asks once more.
        if (!runtime._passageSourceReading) prksReadPdfPassageSource(runtime.viewerFilePath, runtime);
        return false;
    }
    if (shown.asset_id !== String(assetId) || !source) return false;
    const recorded = typeof source.source_sha256 === 'string' && source.source_sha256 !== '';
    const named = recorded ? source.source_sha256 : source.base_document_version;
    if (typeof named !== 'string' || !named ||
        named !== (recorded ? shown.source_sha256 : shown.document_version)) return false;
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) return false;
    viewer.goToPage(pageIndex + 1);
    return true;
}

/* A jump waits this long for the reader of the Work to read its document. */
const PRKS_PASSAGE_JUMP_MS = 60000;

/**
 * Opens the Work in the focused pane. Its reader shows the Passage's first
 * page once it proves that it shows the Passage's document. `source` as for
 * `prksShowWorkPdfPage`. The jump belongs to that pane and that navigation.
 */
window.prksOpenPassagePage = function (workId, assetId, pageIndex, source) {
    const ctx = typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null;
    if (!ctx || !ctx.ui) return;
    // The pane's next route is this navigation's; a later route of the pane drops the jump.
    const jump = { workId: String(workId), assetId: String(assetId), pageIndex: pageIndex, source: source,
        at: Date.now(), generation: ctx.generation + 1 };
    ctx.ui.passageJump = jump;
    const end = function () {
        if (ctx.ui.passageJump === jump) ctx.ui.passageJump = null;
    };
    Promise.resolve(prksNavigate('#/works/' + encodeURIComponent(String(workId)), { tabId: ctx.tabId }))
        .then(function (went) {
            if (went === false) end();
        }, end);
};

function prksTakePendingPassagePage(ctx, generation, runtime) {
    const jump = ctx.ui && ctx.ui.passageJump;
    if (!jump || jump.workId !== String(runtime.workId) || jump.generation !== generation ||
        (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation))) return;
    const expired = Date.now() - jump.at > PRKS_PASSAGE_JUMP_MS;
    // Until a read proves the document, a later read (such as on reconnect) may still take the jump.
    if (!expired && !runtime.passageSource) return;
    ctx.ui.passageJump = null;
    if (expired || !runtime.viewer || typeof runtime.viewer.goToPage !== 'function' ||
        prksPdfAssetId(runtime.viewerFilePath) !== jump.assetId) return;
    prksShowPassagePageIn(runtime, jump.assetId, jump.pageIndex, jump.source);
}

function prksPdfPageLabelsRequest(work, runtime) {
    return function (info) {
        const bridge = window.prksPageLabels;
        if (!runtime || runtime._destroyed || !bridge || typeof bridge.open !== 'function') return;
        bridge.open(
            { id: String(work.id), title: work.title || '' },
            { pageNumber: info && info.pageNumber, returnFocus: document.activeElement },
        );
    };
}

/** Builds + awaits one viewer instance for a Work PDF; installs annotation persistence only in 'work' mode. */
async function prksMountPdfViewer(ctx, work, runtime, targetNode, initialPage, mode) {
    const generation = ctx.generation;
    const stale = function () {
        return typeof ctx.isCurrent === 'function' ? !ctx.isCurrent(generation) : !ctx.mounted;
    };
    const src =
        String(work.file_path || '') +
        (String(work.file_path || '').includes('?') ? '&' : '?') +
        'prksv=' +
        Date.now();
    const author = typeof getPrksAnnotationAuthor === 'function' ? getPrksAnnotationAuthor() : 'You';
    const typeMeta = typeof prksDocTypeMeta === 'function' ? prksDocTypeMeta(work.doc_type) : null;
    const popupViewer = { current: null };
    const popupCallbacks = prksPdfAnnotationPopupCallbacks(ctx, runtime, generation, popupViewer);
    const viewer = await createPrksPdfViewer({
        target: targetNode,
        src,
        mode: mode,
        annotationAuthor: author,
        ownerTabId: ctx && ctx.tabId != null ? String(ctx.tabId) : '',
        ownerGeneration: generation,
        documentTitle: work.title || 'Document',
        documentTypeLabel: typeMeta && typeMeta.label ? typeMeta.label : '',
        documentTypeColor: typeMeta && typeMeta.color ? typeMeta.color : undefined,
        documentTypeBorder: typeMeta && typeMeta.border ? typeMeta.border : undefined,
        initialPage: initialPage,
        onPageChange: (info) => runtime.lastPage && runtime.lastPage.onPageChange(info),
        onAnnotationCommentRequest: popupCallbacks.onAnnotationCommentRequest,
        onAnnotationCommentDismiss: popupCallbacks.onAnnotationCommentDismiss,
        onAnnotationDeleteRequest: popupCallbacks.onAnnotationDeleteRequest,
        onAnnotationDrawerToggle: function () {
            if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation)) return;
            if (!runtime || runtime._destroyed) return;
            if (runtime.viewer && runtime.viewer !== viewer) return;
            prksToggleAnnotationDrawer(ctx);
        },
        onPageLabelsRequest: prksPdfPageLabelsRequest(work, runtime),
        onPassageCaptureRequest: prksPdfPassageCaptureRequest(ctx, work, runtime, generation),
        passageCaptureLabel: prksI18n.t('passages.capture.action'),
        passageCaptureBusyLabel: prksI18n.t('passages.capture.busy'),
        onPassageProjectRequest: prksPdfPassageProjectRequest(ctx, work, runtime, generation),
        passageProjectLabel: prksI18n.t('passages.capture.toProject'),
        onError: (err) => console.error('PDF viewer failed', err),
    });
    popupViewer.current = viewer;
    if (stale() || (ctx.getResource ? ctx.getResource('pdf') !== runtime : false)) {
        if (viewer && typeof viewer.destroy === 'function') {
            try { viewer.destroy(); } catch (_e) {}
        }
        return null;
    }
    if (runtime.lastPage && typeof runtime.lastPage.setViewer === 'function') runtime.lastPage.setViewer(viewer);
    runtime.viewer = viewer;
    runtime.viewerFilePath = prksManagedPdfApiPath(work.file_path) || String(work.file_path || '');
    runtime.viewerStoredExport = null;
    prksShowPdfPageLabels(runtime);
    prksWatchPdfPageLabels(ctx, work, runtime);
    prksReadPdfPassageSource(work.file_path, runtime);
    prksWatchPdfPassageMarkers(runtime, work.file_path);
    if (
        runtime.annotationDrawer &&
        runtime.annotationDrawer.open &&
        typeof viewer.setAnnotationDrawerOpen === 'function'
    ) {
        try {
            viewer.setAnnotationDrawerOpen(true);
        } catch (_eDrawer) {}
    }
    runtime.viewerSetupToken = (runtime.viewerSetupToken || 0) + 1;
    const setupToken = runtime.viewerSetupToken;
    prksSyncAnnotationDrawer(ctx);
    prksAttachPdfSearch(ctx, runtime, viewer, generation);
    runtime.filePath = work.file_path || runtime.filePath || '';
    runtime._cowRemountPendingPath = '';
    // Resolve capability (async) then reconcile mutation lock in place — never
    // destroy/recreate the viewer because connectivity or cache readiness changed.
    // Durable bridge starts not-ready so setMutationEnabled stays false until
    // hydrate + pending + event bridge install complete.
    runtime.annotationDurableBridgeReady = false;
    await prksApplyPdfAnnotationCapability(ctx, runtime, work);
    if (stale() || (ctx.getResource ? ctx.getResource('pdf') !== runtime : false)) {
        return null;
    }
    const desired = prksPdfDesiredMode(runtime);
    if (desired !== mode && typeof viewer.setMutationEnabled === 'function') {
        viewer.setMutationEnabled(desired === 'work');
    }
    runtime.mode = desired;
    const needsPersistenceSetup =
        desired === 'work' ||
        runtime.annotationMutationReason === 'online_awaiting_base' ||
        runtime.annotationMutationReason === 'online_awaiting_bridge' ||
        runtime.annotationMutationReason === 'offline_awaiting_bridge';
    if (needsPersistenceSetup) {
        // Durable: hydrate + event bridge while still preview, then enable.
        // Legacy: work mode installs the full-list flush worker.
        prksEnsureAnnotationPersistence(ctx, runtime, work.id, viewer, setupToken);
    }
    return viewer;
}

export function initPdfViewerForWork(ctx, work) {
    if (!work || !work.file_path || !ctx) return;
    const _pdfGen = ctx.generation;
    // Capture the owner ticket before any deferred or async work. A later
    // setResource('pdf') would mint a fresh ticket and could attach after
    // this lifetime has ended. Registration uses this ticket only.
    const _pdfTicket = typeof ctx.resourceTicket === 'function' ? ctx.resourceTicket(_pdfGen) : null;
    const _pdfStale = function () {
        return !_pdfTicket
            || !ctx.resourceRegistry
            || typeof ctx.resourceRegistry.accepts !== 'function'
            || !ctx.resourceRegistry.accepts(_pdfTicket);
    };
    const setupTimer = setTimeout(() => {
        if (ctx && ctx.timers && ctx.timers.get('pdfDeferredSetup') === setupTimer) {
            ctx.clearTimer('pdfDeferredSetup');
        }
        if (_pdfStale()) return;
        const targetNode = ctx.query ? ctx.query('[data-prks-role="pdf-viewer"]') : null;
        if (!targetNode) return;
        const runtime =
            typeof createWorkPdfRuntime === 'function'
                ? createWorkPdfRuntime({
                      workId: String(work.id),
                      drawerStorage: prksAnnotationDrawerStorage(),
                  })
                : {
                      viewer: null,
                      workId: String(work.id),
                      pageSession: { workId: String(work.id), pageNumber: 1 },
                      annotationCache: { items: [], docId: null, workId: String(work.id) },
                      annotationList: { allItems: [], items: [], docId: null, workId: String(work.id), published: false },
                      syncState: { pendingChanges: false, inFlight: false },
                      hasPendingSync: function () { return false; },
                      flushAnnotations: async function () {},
                      flushLastPage: function () {},
                      getAnnotationHints: function () { return []; },
                      destroy: function () {},
                  };
        const lastPage = createPdfLastPageController(work, runtime);
        runtime.lastPage = lastPage;
        runtime.work = work;
        runtime.filePath = work.file_path || '';
        runtime.takePassageJump = function () { prksTakePendingPassagePage(ctx, _pdfGen, runtime); };
        const attached = typeof ctx.registerResource === 'function'
            ? ctx.registerResource(_pdfTicket, {
                kind: 'pdf',
                value: runtime,
                suspendable: true,
                // Parking follows an approved leave, so an unsaved popup comment is discarded here.
                suspend: function () {
                    if (runtime.viewer && typeof runtime.viewer.cancelPassageRegion === 'function') {
                        runtime.viewer.cancelPassageRegion();
                    }
                    if (typeof window.prksVueDismissWorkPdfAnnotationPopup === 'function') {
                        window.prksVueDismissWorkPdfAnnotationPopup(ctx);
                    }
                },
                resume: function () {
                    prksSyncAnnotationPopup(ctx);
                },
                dispose: function () {
                    const pane = typeof ctx.query === 'function' ? ctx.query('.work-pdf-pane') : null;
                    runtime.destroy();
                    if (pane && typeof window.prksApplyPdfAnnotationDrawerChrome === 'function') {
                        window.prksApplyPdfAnnotationDrawerChrome(pane, { placement: 'closed' });
                    }
                    if (typeof window.prksVueDismissWorkPdfAnnotationPopup === 'function') {
                        window.prksVueDismissWorkPdfAnnotationPopup(ctx);
                    }
                    if (typeof window.prksVueDismissWorkPdfAnnotationDrawer === 'function') {
                        window.prksVueDismissWorkPdfAnnotationDrawer(ctx);
                    }
                },
            })
            : 'rejected';
        if (attached === 'rejected') {
            if (typeof runtime.destroy === 'function') {
                try { runtime.destroy(); } catch (_e) {}
            }
            return;
        }
        targetNode.innerHTML = '';
        if (typeof bindPdfSurfaceSearch === 'function') {
            bindPdfSurfaceSearch(ctx, runtime, targetNode, _pdfGen);
        }
        prksWatchAnnotationDrawerPane(ctx, runtime, _pdfGen);
        prksLayoutAnnotationDrawer(ctx);
        void prksMountPdfViewer(ctx, work, runtime, targetNode, lastPage.initialPage, 'preview').catch((err) => {
            console.error('Failed to load PDF viewer', err);
        });
    }, 100);
    if (ctx && typeof ctx.setTimer === 'function') ctx.setTimer('pdfDeferredSetup', setupTimer);
}

/**
 * Reconciles a mounted Work PDF viewer's live mutation capability against
 * resolved annotation capability (not connectivity alone). Never destroys
 * or recreates the viewer (setMutationEnabled in place).
 */
function prksReconcilePdfMutationMode(ctx, runtime) {
    if (!ctx || !runtime || runtime._destroyed || !runtime.viewer) return;
    const exclusivePath = prksManagedPdfApiPath(runtime.filePath);
    if (exclusivePath && !prksViewerBoundToManagedPath(runtime, exclusivePath)) {
        // Shared-URL viewer surviving a failed COW remount — keep locked.
        runtime.annotationMutationAllowed = false;
        runtime.annotationMutationReason = 'cow_remount_pending';
        if (typeof runtime.viewer.setMutationEnabled === 'function') {
            runtime.viewer.setMutationEnabled(false);
        }
        return;
    }
    const desired = prksPdfDesiredMode(runtime);
    const online =
        typeof window.prksOfflineRuntimeState !== 'function' ||
        window.prksOfflineRuntimeState() === 'online';
    const needsPersistenceSetup =
        desired === 'work' ||
        runtime.annotationMutationReason === 'online_awaiting_base' ||
        runtime.annotationMutationReason === 'online_awaiting_bridge' ||
        runtime.annotationMutationReason === 'offline_awaiting_bridge';
    if (runtime.mode === desired) {
        // Mode unchanged can still need a (re)start: e.g. abandon left both
        // sides on preview with online_awaiting_base, then reconnect must
        // call ensure again — never early-return past that path.
        if (needsPersistenceSetup && !runtime.annotationPersistence) {
            prksEnsureAnnotationPersistence(
                ctx, runtime, runtime.workId, runtime.viewer, runtime.viewerSetupToken
            );
        }
        // Durable work mode: PDF-only materialization runs only while online.
        // Offline keeps work-capable editing via durable ops but pauses upload.
        if (desired === 'work' && runtime.annotationPersistence) {
            if (runtime.annotationMutationDurable) {
                if (online && typeof runtime.annotationPersistence.resume === 'function') {
                    runtime.annotationPersistence.resume();
                } else if (!online && typeof runtime.annotationPersistence.pause === 'function') {
                    runtime.annotationPersistence.pause();
                }
            }
        }
        return;
    }
    if (typeof runtime.viewer.setMutationEnabled === 'function') {
        runtime.viewer.setMutationEnabled(desired === 'work');
    }
    runtime.mode = desired;
    if (desired === 'work') {
        if (runtime.annotationMutationDurable) {
            prksEnsureAnnotationPersistence(ctx, runtime, runtime.workId, runtime.viewer, runtime.viewerSetupToken);
            if (runtime.annotationPersistence) {
                if (online && typeof runtime.annotationPersistence.resume === 'function') {
                    runtime.annotationPersistence.resume();
                } else if (!online && typeof runtime.annotationPersistence.pause === 'function') {
                    runtime.annotationPersistence.pause();
                }
            }
            return;
        }
        if (runtime.annotationPersistence && typeof runtime.annotationPersistence.resume === 'function') {
            runtime.annotationPersistence.resume();
        } else {
            prksEnsureAnnotationPersistence(ctx, runtime, runtime.workId, runtime.viewer, runtime.viewerSetupToken);
        }
    } else if (needsPersistenceSetup) {
        prksEnsureAnnotationPersistence(ctx, runtime, runtime.workId, runtime.viewer, runtime.viewerSetupToken);
    } else if (runtime.annotationPersistence && typeof runtime.annotationPersistence.pause === 'function') {
        runtime.annotationPersistence.pause();
    }
}

if (typeof prksOfflineRuntimeSubscribe === 'function') {
    prksOfflineRuntimeSubscribe(function () {
        if (typeof prksForEachLiveTabContext !== 'function') return;
        const online =
            typeof prksOfflineRuntimeState !== 'function' ||
            prksOfflineRuntimeState() === 'online';
        prksForEachLiveTabContext(function (ctx) {
            const runtime = ctx && ctx.getResource ? ctx.getResource('pdf') : null;
            if (!runtime) return;
            // Synchronously drop stale online_legacy / awaiting_* so mutation
            // locks flip before async re-resolve. Keep work only when durable
            // + base + bridge are already known — offline durable editing must
            // not blink into preview.
            if (!online && runtime.annotationMutationReason &&
                String(runtime.annotationMutationReason).indexOf('online_') === 0) {
                const keepDurableWork =
                    runtime.annotationMutationReason === 'online_durable' &&
                    runtime.annotationBaseReady === true &&
                    runtime.annotationDurableBridgeReady === true;
                if (!keepDurableWork) {
                    runtime.annotationMutationAllowed = false;
                    runtime.annotationMutationDurable = false;
                    runtime.annotationMutationReason = 'reresolving_offline';
                    prksReconcilePdfMutationMode(ctx, runtime);
                }
            }
            void prksApplyPdfAnnotationCapability(ctx, runtime, {
                id: runtime.workId,
                file_path: runtime.filePath,
            });
        });
    });
}
