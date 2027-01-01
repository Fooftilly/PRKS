/**
 * PDF viewer and annotation integration — loaded on demand when opening a work with a PDF.
 */

import {
    createPdfExportCoordinator,
    prksAnnotationMaterializationReclaimed,
    prksAnnotationMutationWaitDeadline,
    prksManagedPdfApiPath,
    prksViewerBoundToManagedPath,
    prksWaitOutAnnotationMaterialization,
} from '/js/pdf-managed-write.js';
import { createPdfAnnotationCatchUp } from '/js/pdf-annotation-catch-up.js';
import { createPdfAnnotationEdits } from '/js/pdf-annotation-edits.js';
import { createPdfViewerReplacement } from '/js/pdf-viewer-replacement.js';
import { createPrksPdfViewer, inspectPdf } from '/js/pdf-viewer-runtime.js';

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

/** The e-book that the pane shows (`features/book`), or null. */
function prksOpenBook(ctx) {
    return (ctx && !ctx.destroyed && typeof ctx.getResource === 'function' && ctx.getResource('book')) || null;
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

/** The color and the meaning of a highlight; null for another kind of annotation. */
function prksHighlightOf(item) {
    const raw = item && item.raw && typeof item.raw === 'object' ? item.raw : item;
    if (!raw || Number(raw.type) !== 9) return null;
    const custom = raw.custom && typeof raw.custom === 'object' ? raw.custom : {};
    return {
        color: String(raw.color || raw.strokeColor || ''),
        meaning: typeof custom.prksMeaning === 'string' ? custom.prksMeaning : '',
    };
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
        highlight: prksHighlightOf(item),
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

// The Research Notes pane mounts a new header, with an empty status element.
window.prksRepaintPdfAnnotationSyncStatus = function (ctx) {
    const runtime = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
    if (runtime && typeof runtime.repaintSyncStatus === 'function') runtime.repaintSyncStatus();
};

/** The overlay drawer starts at the lower edge of the PDF toolbar, so the toolbar stays usable. */
function prksPlaceAnnotationDrawerBelowToolbar(toolbar) {
    const pane = toolbar.closest('.work-pdf-pane');
    if (!pane) return;
    const top = toolbar.getBoundingClientRect().bottom - pane.getBoundingClientRect().top;
    pane.style.setProperty('--pdf-annotation-drawer-top', Math.max(0, top) + 'px');
}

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
                viewer.goToPage(Number(resolvedPage) + 1, { jump: true });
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


function prksPdfUserMutationStillAllowed(pdf) {
    if (!pdf) return false;
    if (pdf.annotationMutationAllowed === false) return false;
    // Without the durable queue there is no save path: markup is read-only.
    if (pdf.annotationMutationDurable !== true) return false;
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
        const viewer = ticket.viewer;
        if (!viewer || pdf.viewer !== viewer || typeof viewer.deleteAnnotation !== 'function') return;
        // User path: plain delete after lock releases — never beginProgrammatic.
        await viewer.deleteAnnotation(ticket.annId);
        if (typeof window.closePdfAnnotationEditor === 'function') {
            window.closePdfAnnotationEditor(owner, { annId: ticket.annId, reason: 'delete' });
        }
    } catch (_e) {}
};

/** Waits until PRKS wrote its own annotations into the viewer. False when the popup of `ticket` may not write then. */
async function prksAnnotationPopupMayWrite(owner, pdf, ticket) {
    const until = prksAnnotationMutationWaitDeadline();
    do {
        await prksWaitOutAnnotationMaterialization(pdf, { deadline: until });
    } while (prksAnnotationMaterializationReclaimed(pdf, until));
    if (owner && owner.destroyed) return false;
    if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return false;
    if (typeof pdf.annotationPopupWriteStill === 'function' && !pdf.annotationPopupWriteStill(ticket)) return false;
    if (prksPdfUserMutationStillAllowed(pdf)) return true;
    prksRefusePdfUserMutation(pdf);
    return false;
}

/**
 * Gives the popup's highlight another meaning, with the color of that meaning,
 * or none: then the color stays. The comment draft is not touched. The
 * viewer's update event records the change, as for a comment.
 */
window.savePdfAnnotationMeaning = async function (ctx, meaning, captured) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || typeof pdf.captureAnnotationPopupTicket !== 'function') return;
    const ticket = pdf.captureAnnotationPopupTicket(captured);
    if (!ticket || !ticket.annId || ticket.direct) return;
    const viewer = ticket.viewer;
    let comment = '';
    try {
        if (!(await prksAnnotationPopupMayWrite(owner, pdf, ticket))) return;
        // The writer can take its gate again before this function resumes.
        while (!prksPdfUserMutationStillAllowed(pdf)) {
            if (!(await prksAnnotationPopupMayWrite(owner, pdf, ticket))) return;
        }
        const live = viewer && pdf.viewer === viewer ? prksFindViewerAnnotation(viewer, ticket.annId) : null;
        const now = prksHighlightOf(live);
        if (!now) return;
        const { prksMeaning: _before, ...rest } = live.custom || {};
        const custom = meaning ? { ...rest, prksMeaning: meaning.id } : rest;
        const color = meaning ? { color: meaning.color, strokeColor: meaning.color } : {};
        if (now.meaning === (meaning ? meaning.id : '') && (!meaning || now.color.toLowerCase() === meaning.color)) return;
        comment = prksAnnotationCommentText(live);
        if (typeof pdf.noteAnnotationEditAttempt === 'function') pdf.noteAnnotationEditAttempt(ticket.annId, comment);
        await viewer.updateAnnotation(ticket.annId, { ...color, custom: Object.keys(custom).length ? custom : null });
    } catch (_e) {
        prksReportPdfAnnotationEditNotSaved(pdf, ticket.annId, comment);
    } finally {
        if (owner && !owner.destroyed) prksSyncAnnotationPopup(owner);
    }
};

window.savePdfAnnotationComment = async function (ctx, text, captured) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const pdf = prksPdfRuntime(owner);
    if (!pdf || typeof pdf.captureAnnotationPopupTicket !== 'function') return;
    const ticket = pdf.captureAnnotationPopupTicket(captured);
    if (!ticket || !ticket.annId || ticket.direct) return;
    const val = (text == null ? '' : String(text)).trim();
    try {
        if (!(await prksAnnotationPopupMayWrite(owner, pdf, ticket))) return;
        // The writer can take its gate again before this function resumes.
        while (!prksPdfUserMutationStillAllowed(pdf)) {
            if (!(await prksAnnotationPopupMayWrite(owner, pdf, ticket))) return;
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
        const held = liveAnn ? liveAnn.custom : ticket.custom;
        const baseCustom = held && typeof held === 'object' ? held : {};
        const patch = {
            custom: Object.assign({}, baseCustom, { prksComment: val }),
            contents: val,
        };
        // User path: plain update after lock — never beginProgrammatic.
        // The viewer's committed update event is what records the durable
        // SET intent; this function never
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
        // The popup draft stays unsaved, and leaving keeps asking, until the
        // durable queue holds the edit: the viewer alone loses it on close.
        if (typeof pdf.whenAnnotationEditRecorded === 'function' &&
            !(await pdf.whenAnnotationEditRecorded(ticket.annId))) {
            return;
        }
        if (owner && owner.destroyed) return;
        if (!prksAnnotationPopupGenerationCurrent(owner, ticket)) return;
        if (typeof pdf.annotationPopupStill === 'function' && pdf.annotationPopupStill(ticket)) {
            if (typeof pdf.noteAnnotationPopupComment === 'function' &&
                pdf.noteAnnotationPopupComment(ticket, val)) {
                prksSyncAnnotationPopup(owner);
            }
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

/** The height of the PDF pane under the notes, which are a drawer over it in a narrow pane. */
function prksPdfCoveredByNotes(ctx) {
    const pdf = ctx.root?.querySelector('.work-pdf-pane')?.getBoundingClientRect();
    const notes = ctx.root?.querySelector('.work-notes-pane')?.getBoundingClientRect();
    if (!pdf || !notes || !notes.width || notes.left >= pdf.right || notes.right <= pdf.left) return 0;
    return Math.max(0, pdf.bottom - Math.max(notes.top, pdf.top));
}

/** Tells when the reader or the notes of the pane have another size, after both are laid out. */
function prksWatchPdfPlace(ctx, listener) {
    if (typeof ResizeObserver !== 'function') return () => undefined;
    let frame = 0;
    const observer = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(listener);
    });
    ctx.root?.querySelectorAll('.work-pdf-pane, .work-notes-pane').forEach(pane => observer.observe(pane));
    return () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
    };
}

function prksSingleKeyLetter(event) {
    return window.prksSingleKeyShortcuts?.() === false ? '' : window.prksShortcutLetter(event);
}

function prksPdfToolbarLabels() {
    return {
        previousPage: prksI18n.t('pdfViewer.previousPage'),
        nextPage: prksI18n.t('pdfViewer.nextPage'),
        zoomIn: prksI18n.t('pdfViewer.zoomIn'),
        zoomOut: prksI18n.t('pdfViewer.zoomOut'),
        highlight: prksI18n.t('pdfViewer.highlight'),
        highlightAs: meaning => prksI18n.t('pdfViewer.highlightAs', { meaning }),
        meanings: prksI18n.t('pdfViewer.meanings'),
        underline: prksI18n.t('pdfViewer.underline'),
        copy: prksI18n.t('pdfViewer.copy'),
        copyHint: prksI18n.t('pdfViewer.copyHint'),
        undo: prksI18n.t('pdfViewer.undo'),
        redo: prksI18n.t('pdfViewer.redo'),
        backToPage: page => prksI18n.t('pdfViewer.backToPage', { page }),
        backKeys: prksI18n.t('pdfViewer.backKeys'),
        scan: prksI18n.t('pdfViewer.scan'),
        blankPage: prksI18n.t('pdfViewer.blankPage'),
        pagesWithoutText: (without, count) => prksI18n.t('pdfViewer.pagesWithoutText', { without, count }),
        transcribeRegion: prksI18n.t('passages.region.action'),
        drawRegion: prksI18n.t('pdfViewer.drawRegion'),
        closeNotice: prksI18n.t('common.action.close'),
        sentence: {
            select: prksI18n.t('pdfViewer.sentence.select'),
            shift: prksI18n.t('shortcuts.key.shift'),
            enter: prksI18n.t('shortcuts.key.enter'),
            escape: prksI18n.t('shortcuts.key.escape'),
            next: prksI18n.t('pdfViewer.sentence.next'),
            more: prksI18n.t('pdfViewer.sentence.more'),
            word: prksI18n.t('pdfViewer.sentence.word'),
            actions: prksI18n.t('pdfViewer.sentence.actions'),
            end: prksI18n.t('pdfViewer.sentence.end'),
            blank: prksI18n.t('pdfViewer.blankPage'),
        },
        onePage: prksI18n.t('pdfViewer.onePage'),
        twoPages: prksI18n.t('pdfViewer.twoPages'),
        twoPagesCover: prksI18n.t('pdfViewer.twoPagesCover'),
        pagesInRow: prksI18n.t('pdfViewer.pagesInRow'),
        download: prksI18n.t('pdfDownload.open'),
        noRoomForTwo: prksI18n.t('pdfViewer.noRoomForTwo'),
        map: {
            show: prksI18n.t('pdfViewer.map.show'),
            page: page => prksI18n.t('pdfViewer.map.page', { page }),
            marks: count => prksI18n.t('pdfViewer.map.marks', { count }),
            results: count => prksI18n.t('pdfViewer.map.results', { count }),
        },
        pageColor: prksI18n.t('pdfViewer.pageColor'),
        pageColors: {
            white: prksI18n.t('pdfViewer.pageColorWhite'),
            warm: prksI18n.t('pdfViewer.pageColorWarm'),
            dark: prksI18n.t('pdfViewer.pageColorDark'),
        },
    };
}

const PRKS_PDF_PAGE_COLOR_KEY = 'prks.pdfPageColor';

const PRKS_PDF_MAP_KEY = 'prks.pdfMap';

/** Whether the readers of this device show the map of the document. */
const prksPdfDocumentMap = (function () {
    const listeners = new Set();
    let shown = true;
    try {
        shown = localStorage.getItem(PRKS_PDF_MAP_KEY) !== 'off';
    } catch (_e) { /* A device without storage starts with the map. */ }
    return {
        read: () => shown,
        write(next) {
            shown = next;
            try {
                localStorage.setItem(PRKS_PDF_MAP_KEY, next ? 'on' : 'off');
            } catch (_e) { /* The choice then lasts for this page. */ }
            listeners.forEach(listener => listener());
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
})();

/** The page color of every open reader on this device, one for the light and one for the dark theme. */
const prksPdfPageColor = (function () {
    const scheme = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const listeners = new Set();
    const tell = () => listeners.forEach(listener => listener());
    if (scheme) scheme.addEventListener('change', tell);
    if (typeof MutationObserver === 'function') {
        new MutationObserver(tell).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }
    const theme = function () {
        const chosen = document.documentElement.getAttribute('data-theme');
        return chosen === 'dark' || (chosen !== 'light' && scheme && scheme.matches) ? 'dark' : 'light';
    };
    const stored = function () {
        try {
            const value = JSON.parse(localStorage.getItem(PRKS_PDF_PAGE_COLOR_KEY));
            return value && typeof value === 'object' ? value : {};
        } catch (_e) {
            return {};
        }
    };
    return {
        read() {
            const color = stored()[theme()];
            return color === 'warm' || color === 'dark' ? color : 'white';
        },
        write(color) {
            try {
                localStorage.setItem(PRKS_PDF_PAGE_COLOR_KEY, JSON.stringify({ ...stored(), [theme()]: color }));
            } catch (_e) { /* A device without storage shows white pages. */ }
            tell();
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
})();

window.prksReaderPageColor = prksPdfPageColor;

/**
 * Rows for CodeMirror hints: { id, displayText } from the current annotation list cache.
 */
/**
 * Mount the PRKS PDF viewer read-only ('preview' mode: no annotation
 * mutation, nothing persisted) for a PDF that is not a Work yet, such as a
 * Processing queue item. Resolves the viewer; the caller destroys it.
 * `selectionUses` are what the selected text can be used for: { label, take(text) }.
 */
window.prksMountPdfPreview = function (target, src, title, { selectionUses } = {}) {
    return createPrksPdfViewer({
        target: target,
        src: src,
        mode: 'preview',
        documentTitle: title || 'Document',
        toolbarLabels: prksPdfToolbarLabels(),
        shortcutLetter: window.prksShortcutLetter,
        singleKeyLetter: prksSingleKeyLetter,
        pageColor: prksPdfPageColor,
        documentMap: prksPdfDocumentMap,
        selectionUses,
        onError: (err) => console.error('PDF preview failed', err),
    });
};

window.prksInspectPdf = inspectPdf;

window.prksGetPdfAnnotationHintList = function (ctx) {
    const owner = prksPdfOwnerOrFocused(ctx);
    const book = prksOpenBook(owner);
    if (book) return book.highlights();
    const pdf = prksPdfRuntime(owner);
    if (pdf && typeof pdf.getAnnotationHints === 'function') return pdf.getAnnotationHints();
    return [];
};

/** The place that a `[[pdf:…]]` link names: the annotation, and after an @ its Work, because two files can hold one id. */
function prksPdfLinkPlace(target) {
    const named = /^(.+)@(W-[\w-]+)$/.exec(target);
    return named ? { id: named[1], workId: named[2], pageIndex: Number.NaN } : { id: target, workId: '', pageIndex: Number.NaN };
}

/**
 * Follows a `[[pdf:id]]` or `[[pdf:id@W-…]]` link of the Research Notes. An annotation of the pane's
 * own PDF shows in place; for one of another Work, that Work opens at it.
 * `target` is how the link was opened: 'current', 'background' or 'tile'.
 */
window.prksJumpToPdfAnnotationFromNotes = async function (annId, ctx, target = 'current') {
    if (annId == null || annId === '') return;
    const place = prksPdfLinkPlace(String(annId));
    const owner = prksPdfOwnerOrFocused(ctx);
    if (target !== 'background' && await prksShowOwnPdfAnnotation(owner, place)) return;
    await prksFollowAnnotationLink(owner, place, target);
};

/** The chapters of the pane's PDF, with the name of each page. Empty while it shows none or has no outline. */
window.prksWorkPdfChapters = async function (ctx) {
    const viewer = prksPdfViewer(ctx);
    if (!viewer || typeof viewer.getChapters !== 'function') return [];
    const chapters = await viewer.getChapters();
    const runtime = prksPdfRuntime(ctx);
    if (!runtime || runtime.viewer !== viewer) return [];
    return chapters.map(({ title, pageIndex }) => ({
        title,
        page: pageIndex === null ? null : pageIndex + 1,
        pageName: pageIndex === null ? '' : prksPdfPageReference(runtime.pageLabels, pageIndex + 1),
    }));
};

/* The pane in which a tab opened its last highlight of another Work. */
const prksHighlightPanes = new Map();

function prksPaneOnScreen(ctx) {
    return !!ctx && !ctx.destroyed && ctx.mounted && !ctx.suspended && !!ctx.root && ctx.root.getClientRects().length > 0;
}

/**
 * Shows a highlight beside the note of `ctx`: in the pane that has its Work,
 * else in the pane of the last highlight, else in a new one. The note then keeps
 * the focus of the workspace. Where no pane fits, a new tab shows it.
 */
window.prksShowHighlightBeside = async function (place, ctx, intent) {
    if (intent === 'background') {
        await prksFollowAnnotationLink(ctx, place, 'background');
        return;
    }
    if (await prksShowOwnPdfAnnotation(ctx, place)) return;
    let shown = null;
    prksForEachLiveTabContext(function (live) {
        if (!prksPaneOnScreen(live)) return;
        const reader = prksOpenBook(live) || (prksPdfViewer(live) && prksPdfRuntime(live));
        if (reader && String(reader.workId) === place.workId) shown = live;
    });
    const last = prksGetTabContext(prksHighlightPanes.get(ctx.tabId));
    if (!shown && last !== ctx && prksPaneOnScreen(last)) shown = last;
    if (shown) {
        await prksFollowAnnotationLink(shown, place, 'current');
        return;
    }
    const narrow = prksWorkspaceIsNarrowFallback();
    const tabId = await prksFollowAnnotationLink(ctx, place, narrow ? 'background' : 'tile');
    if (!tabId) return;
    if (!prksPaneOnScreen(prksGetTabContext(tabId))) {
        await prksWorkspaceActivateTab(tabId);
        return;
    }
    prksHighlightPanes.set(ctx.tabId, tabId);
    prksWorkspaceFocusTab(ctx.tabId);
};

/** Without the server, the Work that `place` names is the best answer.
 * Answers the tab in which another Work opened. */
async function prksFollowAnnotationLink(owner, place, target) {
    const generation = owner && owner.generation;
    const id = String(place.id);
    let found = await prksLocatePdfAnnotation(id, place.workId, !place.anyWork);
    if (place.workId && !found.workId && !found.missing) found = place;
    if (!owner || (typeof owner.isCurrent === 'function' && !owner.isCurrent(generation))) return;
    if (!found.workId) {
        void prksAlertMessage(
            prksI18n.t(found.missing ? 'work.annotations.linkMissing' : 'work.annotations.linkUnavailable'),
            prksI18n.t(found.missing ? 'work.annotations.linkMissingTitle' : 'work.annotations.linkUnavailableTitle'));
        return;
    }
    const book = prksOpenBook(owner);
    if (target !== 'background' && book && book.workId === found.workId) {
        void prksRevealWorkPdf(owner);
        book.showHighlight(id);
        return;
    }
    const pdf = prksPdfRuntime(owner);
    if (target !== 'background' && pdf && prksPdfViewer(owner) && String(pdf.workId) === found.workId) {
        await window.jumpToPdfAnnotation(id, found.pageIndex, null, owner);
        return;
    }
    return prksOpenWorkAtPlace(owner, {
        workId: found.workId, pageIndex: found.pageIndex, id: id, anyWork: place.anyWork || !place.workId,
    }, target);
}

/** Where an annotation is: this device's unsent changes first, then the server.
 * Copies of a file hold the same id: a link that names `workId` never leads to
 * another copy, except when `exact` is false. */
async function prksLocatePdfAnnotation(id, workId = '', exact = true) {
    const only = exact ? workId : '';
    const store = window.prksSync && window.prksSync.store;
    const mine = new Map();
    try {
        (store ? await store.listOperations() : []).filter(function (op) {
            return op.status !== 'acknowledged' && /_PDF_ANNOTATION$/.test(op.operation) &&
                op.payload && op.payload.annotation_id === id;
        }).sort((a, b) => (a.sequence || 0) - (b.sequence || 0)).forEach(op => mine.set(String(op.entity_id), op));
    } catch (_e) { /* The server still knows every sent annotation. */ }
    if (only && mine.has(only) && mine.get(only).operation === 'DELETE_PDF_ANNOTATION') return { missing: true };
    const live = Array.from(mine.values()).filter(op => op.operation !== 'DELETE_PDF_ANNOTATION' &&
        (!only || String(op.entity_id) === only));
    const saved = live.find(op => String(op.entity_id) === workId) || live.at(-1);
    const here = saved && { workId: String(saved.entity_id), pageIndex: prksPageIndexFromAnnotationObject(saved.payload.annotation) };
    if (here && (!workId || mine.has(workId))) return here;
    try {
        const response = await prksRequest('/api/annotations/' + encodeURIComponent(id) +
            (workId ? '?work_id=' + encodeURIComponent(workId) : ''));
        if (response.status === 404) return here || { missing: true };
        if (!response.ok) return {};
        // Another file can hold the same id: a delete here is only for its own file.
        const { locations, named_work_id: named } = await response.json();
        const moved = named && named !== workId && mine.get(named);
        if (moved && moved.operation === 'DELETE_PDF_ANNOTATION') return { missing: true };
        if (moved) return { workId: named, pageIndex: prksPageIndexFromAnnotationObject(moved.payload.annotation) };
        const places = locations.filter(row => !mine.has(String(row.work_id)));
        const place = places.find(row => String(row.work_id) === (named || workId)) || (only ? null : places[0]);
        if (!place) return here || { missing: true };
        return { workId: String(place.work_id), pageIndex: place.page_index === null ? Number.NaN : place.page_index };
    } catch (_e) {
        return {};
    }
}
window.prksLocatePdfAnnotation = prksLocatePdfAnnotation;

/* A place in a PDF waits here, by tab, for the reader of the Work that has it.
 * It belongs to one navigation of that tab: a later route of the tab drops it. */
const prksPendingPdfJumps = new Map();

/** `target` is 'current', 'background' or 'tile'. Answers the tab that opened. */
async function prksOpenWorkAtPlace(owner, jump, target) {
    jump.generation = 1;
    const hash = '#/works/' + encodeURIComponent(jump.workId);
    let tabId = null;
    const wait = function (tab) {
        tabId = tab;
        prksPendingPdfJumps.set(tab, jump);
    };
    if (target === 'background') {
        const tab = await prksWorkspaceOpenTab(hash, { activate: false });
        if (tab) wait(tab.id);
        return tabId;
    }
    let went = false;
    try {
        if (target === 'tile') {
            went = await prksWorkspaceNavigate(hash, { target: 'tile', onTab: wait });
        } else {
            jump.generation = owner.generation + 1;
            wait(owner.tabId);
            went = await prksNavigate(hash, { tabId: owner.tabId });
        }
    } catch (_e) { /* The page tells why it did not open. */ }
    // The split refused before it made a tab: it has no room, or no pane to divide.
    if (target === 'tile' && went === false && !tabId) return prksOpenWorkAtPlace(owner, jump, 'background');
    if (went === false && prksPendingPdfJumps.get(tabId) === jump) prksPendingPdfJumps.delete(tabId);
    return went === false ? null : tabId;
}

/** Runs once the reader shows the annotations of its Work, unsent changes included. */
async function prksTakePendingAnnotationJump(owner, runtime) {
    const jump = prksPendingPdfJumps.get(owner.tabId);
    if (!jump || jump.assetId || owner.generation < jump.generation) return;
    prksPendingPdfJumps.delete(owner.tabId);
    if (owner.generation !== jump.generation || jump.workId !== String(runtime.workId)) return;
    const saved = runtime.annotationCache ? runtime.annotationCache.items : [];
    const shown = window.prksEffectiveWorkAnnotations(saved, jump.workId, window.prksPdfAssetOf(runtime)).some(item => String(item.id) === jump.id);
    if (shown || !runtime.annotationBaseReady) {
        await window.jumpToPdfAnnotation(jump.id, jump.pageIndex, null, owner);
        return;
    }
    // Its place can have changed while the tab waited.
    await prksFollowAnnotationLink(owner, jump, 'current');
}

/** Whether the pane's own reader holds the annotation of `place`; it then shows it. */
async function prksShowOwnPdfAnnotation(owner, place) {
    const book = prksOpenBook(owner);
    if (book && (!place.workId || book.workId === place.workId) && book.highlights().some(item => item.id === String(place.id))) {
        void prksRevealWorkPdf(owner);
        book.showHighlight(String(place.id));
        return true;
    }
    if (!prksPdfViewer(owner)) return false;
    const id = String(place.id);
    const pdf = prksPdfRuntime(owner);
    if (place.workId && !(pdf && String(pdf.workId) === place.workId)) return false;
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
                    return true;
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
                return true;
            }
        }
    } catch (_e) {}
    return false;
}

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
            void prksRevealWorkPdf(owner);
            viewer.jumpToAnnotation(annId, Number.isFinite(pi) ? pi : undefined);
        }
    } catch (err) {
        console.error('Jump to annotation failed', err);
    }
};

/** @param {unknown[]} items @param {string | null} [docId] @param {string | null} [workId] @param {any} [ctx] */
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

    // A viewer that cannot read the PDF's own annotations stays read-only.
    function watchAnnotationRead(target) {
        if (!target || typeof target.whenAnnotationsLoaded !== 'function') return;
        target.whenAnnotationsLoaded().catch(async function (err) {
            if (!err || err.code !== 'ANNOTATIONS_UNREADABLE') return;
            if (!stillLive() || liveAnnotationViewer() !== target) return;
            runtime.unreadableAnnotationViewer = target;
            try {
                await prksApplyPdfAnnotationCapability(ctx, runtime, {
                    id: workId,
                    file_path: runtime.filePath,
                });
            } finally {
                renderSyncIndicator();
            }
        });
    }
    watchAnnotationRead(viewer);
    runtime.repaintSyncStatus = renderSyncIndicator;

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

    let worker = null;
    // The place the last replacement opened at. The user can move the old viewer until it shows.
    let openedAt = null;

    function followOldViewer(next) {
        const session = runtime.pageSession;
        if (!session || !openedAt || openedAt.viewer !== next) return;
        if (session.zoom !== openedAt.zoom) next.setZoom(session.zoom);
        if (session.spread !== openedAt.spread) next.setSpread(session.spread);
        if (session.pageNumber !== openedAt.page) next.goToPage(session.pageNumber);
    }

    async function createReplacementViewer(target, newPath, desiredMode) {
        const pageSession = runtime.pageSession;
        const initialPage = pageSession && Number.isFinite(Number(pageSession.pageNumber))
            ? Math.max(1, Math.floor(Number(pageSession.pageNumber)))
            : 1;
        const work = runtime.work || { id: workId, file_path: newPath };
        const src =
            String(newPath) +
            (String(newPath).includes('?') ? '&' : '?') +
            'prksv=' +
            Date.now();
        const generation = ctx && typeof ctx.generation === 'number' ? ctx.generation : 0;
        const { options, owner } = prksPdfViewerOptions(ctx, work, runtime, generation);
        const created = await createPrksPdfViewer({ ...options, target, src, mode: desiredMode, initialPage });
        owner.viewer = created;
        openedAt = { viewer: created, page: initialPage, zoom: options.initialZoom, spread: options.initialSpread };
        return created;
    }

    // One function for every viewer, so offAnnotationEvent removes what
    // onAnnotationEvent added.
    function onAnnotationEvent(event) {
        const taken = edits.onAnnotationEvent(event);
        // An undo or a redo can change the color that the open popup shows.
        if (event && event.kind === 'update' && runtime.annotationPopup && runtime.annotationPopup.annId === event.annotationId) {
            prksSyncAnnotationPopup(ctx);
        }
        return taken;
    }

    function applyCapability() {
        return prksApplyPdfAnnotationCapability(ctx, runtime, {
            id: workId,
            file_path: runtime.filePath,
        });
    }

    const replacement = createPdfViewerReplacement({
        runtime,
        stillLive,
        liveViewer: liveAnnotationViewer,
        onAnnotationEvent,
        restoreEffective: (opts) => catchUp.restoreEffective(opts),
        applyCapability,
        desiredMode: () => prksPdfDesiredMode(runtime),
        viewerHost: () => (ctx && typeof ctx.query === 'function' ? ctx.query('[data-prks-role="pdf-viewer"]') : null),
        closeAnnotationPopup() {
            if (typeof runtime.closeAnnotationPopup !== 'function') return;
            runtime.closeAnnotationPopup();
            prksSyncAnnotationPopup(ctx);
        },
        createViewer: createReplacementViewer,
        viewerMounted(next) {
            viewer = next;
            followOldViewer(next);
            watchAnnotationRead(next);
        },
        viewerDetached(old) {
            if (viewer === old) viewer = null;
        },
        showDocument(next, newPath) {
            if (runtime.annotationDocumentReplaced) runtime.pageLabels = null;
            prksShowPdfPageLabels(runtime);
            if (runtime.annotationDocumentReplaced) prksWatchPdfPageLabels(ctx, { id: workId }, runtime);
            prksSyncAnnotationDrawer(ctx);
            if (typeof window.prksPassageSourceChanged === 'function') {
                window.prksPassageSourceChanged(String(workId), prksPdfAssetId(newPath));
            }
            prksReadPdfPassageSource(newPath, runtime);
            prksWatchPdfPassageMarkers(runtime, newPath);
        },
        attachSearch(next, host) {
            const searchGeneration = ctx && typeof ctx.generation === 'number' ? ctx.generation : runtime._searchGeneration;
            bindPdfSurfaceSearch(ctx, runtime, host, searchGeneration);
            prksAttachPdfSearch(ctx, runtime, next, searchGeneration);
        },
    });

    const catchUp = createPdfAnnotationCatchUp({
        runtime,
        workId,
        stillLive,
        setupEligible,
        abandonSetup,
        liveViewer: liveAnnotationViewer,
        renderSyncIndicator,
        paintList: (items, docId) => renderAnnotationFallbackList(items, docId, workId, ctx),
        applyCapability,
        viewerBound: viewerBoundToManagedPath,
        managedPath: prksManagedPdfApiPath,
        lockPendingRemount: replacement.lockPendingRemount,
        openDocument: replacement.openDocument,
        holdsLocalEdits: () => edits.localEditUnrecorded() || edits.holdsUnsavedAnnotation(),
        holdsUnsavedComment: () => typeof window.prksVueWorkPdfCommentUnsaved === 'function' &&
            window.prksVueWorkPdfCommentUnsaved(ctx) === true,
        isManaged: prksIsUserMarkupAnnotation,
        isAnnotationObject: isLikelyAnnotationObject,
        viewerAnnotations: prksViewerAnnotationObjects,
        newerEditIds: (exceptId) => edits.newerEditIds(exceptId),
        requestFlush: (reason) => exportCoordinator.requestFlush(reason),
        exportCurrent: () => exportCoordinator.exportCurrent(),
        worker: () => worker,
    });

    const exportCoordinator = createPdfExportCoordinator({
        runtime,
        workId,
        syncState,
        stillLive,
        liveViewer: liveAnnotationViewer,
        renderSyncIndicator,
        catchUp: catchUp.catchUp,
        restoreEffective: catchUp.restoreEffective,
        holdsUnsavedAnnotation: () => edits.holdsUnsavedAnnotation(),
        isManaged: prksIsUserMarkupAnnotation,
        readPassageSource: () => prksReadPdfPassageSource(runtime.filePath, runtime, true),
        rebindToStoredExport: replacement.rebindToStoredExport,
        replaceViewer: replacement.replaceViewer,
        lockPendingRemount: replacement.lockPendingRemount,
        scheduleRemount: replacement.scheduleRemount,
    });
    const requestFlush = exportCoordinator.requestFlush;
    prksEnsureAnnotationBeforeUnloadGuard();

    const edits = createPdfAnnotationEdits({
        runtime,
        workId,
        syncState,
        stillLive,
        liveViewer: liveAnnotationViewer,
        renderSyncIndicator,
        restoreEffective: catchUp.restoreEffective,
        releaseHeldMaterialization: () => exportCoordinator.releaseHeldMaterialization(),
        workerDestroyed: () => !!(worker && worker.destroyed),
        findViewerAnnotation: prksFindViewerAnnotation,
        viewerAnnotations: prksViewerAnnotationObjects,
        commentText: prksAnnotationCommentText,
    });
    const newerEditIds = edits.newerEditIds;
    runtime.unrecordedAnnotationEditIds = function () { return newerEditIds(); };
    runtime.whenAnnotationEditRecorded = edits.whenAnnotationEditRecorded;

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

    const SYNC_TONES = ['hidden', 'saving', 'saved', 'warning', 'error', 'conflict', 'local', 'materializing', 'offline'];

    /** What the collapsed Notes row has room for. */
    const SYNC_SHORT_LABELS = {
        saving: 'work.annotations.short.saving',
        saved: 'work.annotations.short.saved',
        warning: 'work.annotations.short.pdfBehind',
        error: 'work.annotations.short.notSaved',
        conflict: 'work.annotations.short.conflict',
        local: 'work.annotations.short.local',
        materializing: 'work.annotations.short.saving',
        offline: 'work.annotations.short.offline',
    };

    function paintSyncLabel(el, tone, label, shortKey) {
        SYNC_TONES.forEach(function (t) { el.classList.remove('work-annotation-sync-status--' + t); });
        el.replaceChildren();
        el.classList.add('work-annotation-sync-status--' + (SYNC_TONES.indexOf(tone) === -1 ? 'saved' : tone));
        const labelEl = document.createElement('span');
        labelEl.className = 'work-annotation-sync-status__label';
        labelEl.title = label;
        labelEl.setAttribute('data-prks-short', prksI18n.t(shortKey || SYNC_SHORT_LABELS[tone]));
        const textEl = document.createElement('span');
        textEl.className = 'work-annotation-sync-status__text';
        textEl.textContent = label;
        labelEl.appendChild(textEl);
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
            if (edits.localEditUnrecorded() && el.classList.contains('work-annotation-sync-status--saved')) {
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
            let label;
            let shortKey;
            if (conflicts.length) {
                tone = 'conflict';
                label = 'Conflict';
            } else if (localSaveFailed) {
                tone = 'error';
                label = 'Could not save locally';
            } else if (materializeFailed) {
                tone = 'error';
                label = 'Materialization failed';
                shortKey = SYNC_SHORT_LABELS.warning;
            } else if (edits.localEditUnrecorded()) {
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
            } else if (durable && syncState.pdfScanRefused && window.prksPdfAnnotationBytesBehind(runtime)) {
                tone = 'warning';
                label = prksI18n.t(syncState.pdfScanRefused === 'MALWARE_DETECTED'
                    ? 'work.annotations.pdfScanDetected'
                    : 'work.annotations.pdfScanIncomplete');
            } else if (materializing) {
                tone = 'materializing';
                label = 'Materialization pending';
            } else if (runtime.annotationMutationReason === 'annotations_unreadable') {
                tone = 'error';
                label = prksI18n.t('work.annotations.unreadable');
                shortKey = 'work.annotations.short.readOnly';
            } else if (!online) {
                tone = 'offline';
                label = runtime.annotationMutationAllowed === true
                    ? 'Offline · editable'
                    : 'Offline · read-only';
            } else if (runtime._annotationCatchUpBlocksMutation) {
                tone = 'offline';
                shortKey = 'work.annotations.short.readOnly';
                label = prksI18n.t(!runtime.annotationDocumentReplaced
                    ? 'work.annotations.reloading'
                    : runtime.annotationDocumentAwaitsComment
                        ? 'work.annotations.documentReplacedComment'
                        : 'work.annotations.documentReplaced');
            } else if (typeof prksLibraryReadOnly === 'function' && prksLibraryReadOnly()) {
                tone = 'offline';
                label = prksI18n.t('libraryRole.pdfReadOnly');
            } else if (runtime.annotationMutationReason === 'online_read_only') {
                // The saved PDF lacks these whether or not this browser can write.
                const lacking = window.prksPdfAnnotationsMissingFromPdf(runtime).length;
                tone = lacking ? 'warning' : 'offline';
                shortKey = 'work.annotations.short.readOnly';
                label = lacking
                    ? prksI18n.t('work.annotations.readOnlyPdfIncomplete', { count: lacking })
                    : prksI18n.t('work.annotations.readOnlyNoStorage');
            } else if (durable && window.prksPdfAnnotationsMissingFromPdf(runtime).length) {
                tone = 'warning';
                label = prksI18n.t('work.annotations.pdfIncomplete', {
                    count: window.prksPdfAnnotationsMissingFromPdf(runtime).length,
                });
            } else if (durable) {
                tone = 'saved';
                const t = prksFormatSyncClock(syncState.lastSuccessAt);
                label = t ? prksI18n.t('work.annotations.pdfUpdatedAt', { time: t }) : prksI18n.t('work.annotations.saved');
            } else {
                tone = 'saved';
                const t = prksFormatSyncClock(syncState.lastSuccessAt);
                label = t ? prksI18n.t('work.annotations.savedAt', { time: t }) : prksI18n.t('work.annotations.saved');
            }

            paintSyncLabel(el, tone, label, shortKey);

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
                let choice = apply ? 'apply' : 'discard';
                let reread = false;
                try {
                    const elsewhere = window.prksAnnotationOfOtherFile(op, runtime);
                    if (!apply && !elsewhere &&
                        (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
                        let serverAnn = null;
                        if (typeof result.current_value === 'string' && result.current_value) {
                            try {
                                const parsed = JSON.parse(result.current_value);
                                if (parsed && typeof parsed === 'object') serverAnn = parsed;
                            } catch (_eParse) { /* bounded preview only */ }
                        }
                        const present = typeof result.current_state === 'boolean'
                            ? result.current_state
                            : !!serverAnn;
                        if (present && !serverAnn) {
                            // The refusal names a live annotation but carries no body: read it.
                            reread = true;
                        } else {
                            const ack = {
                                work_id: String(workId),
                                annotation_id: annId,
                                present: present,
                                annotation: serverAnn,
                                server_revision: result.current_revision,
                                code: 'ACKNOWLEDGED',
                                changed: true,
                            };
                            // No order of the operation: the refusal told a newer state than the one that it was made on.
                            if (result.main_file !== false && !await window.prksOfflineReconcilePdfAnnotation(ack, { payload: op.payload })) {
                                throw new Error('reconcile failed');
                            }
                            window.prksAdoptServerPdfAnnotation(runtime, ack);
                            choice = 'adopted';
                        }
                    }
                    await window.prksSync.resolveConflict(op, choice);
                    if (reread) await catchUp.catchUpFromStaleBase();
                    // Project only after the resolved operation leaves the
                    // pending set, so other pending changes stay displayed.
                    try {
                        if (typeof window.prksRefreshPendingPdfAnnotations === 'function') {
                            await window.prksRefreshPendingPdfAnnotations();
                        }
                        if (!await catchUp.restoreEffective() && stillLive()) {
                            renderAnnotationFallbackList(
                                catchUp.effectiveAnnotations(),
                                runtime.annotationCache && runtime.annotationCache.docId,
                                workId,
                                ctx
                            );
                        }
                    } catch (_eProject) { /* the decision is recorded; projection is best-effort */ }
                    // Keep-server / discard may leave server materialization lagging
                    // the live canonical set — refresh gens from the server, never
                    // trust cached runtime integers alone.
                    void catchUp.catchUp();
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

    if (!await catchUp.readInitialBase()) {
        abandonSetup();
        return;
    }

    // If first snapshot failed while online, keep retrying without reopening Work.
    if (!runtime.annotationBaseReady && isOnlineRuntime() &&
        runtime._annotationBaseHydrationNeedsRetry) {
        catchUp.scheduleBaseHydrationRetry();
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

    if (!runtime.annotationCache) {
        window.prksBindPdfAnnotationDocument(runtime, viewer.getDocumentId ? viewer.getDocumentId() : null, workId);
    }

    if (!await catchUp.adoptByteMarkup(viewer)) {
        abandonSetup();
        return;
    }

    if (!await catchUp.projectIntoSetupViewer(viewer)) {
        abandonSetup();
        return;
    }
    void prksTakePendingAnnotationJump(ctx, runtime);
    renderSyncIndicator();

    function liveAnnotationViewer() {
        // Prefer runtime.viewer after a COW remount rebinds it without
        // bumping viewerSetupToken (persistence stillLive stays true).
        return (runtime && runtime.viewer) || viewer;
    }

    function viewerBoundToManagedPath(path) {
        return prksViewerBoundToManagedPath(runtime, path);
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
            exportCoordinator.attachWorker(worker);
            runtime._flushAnnotationsImpl = async function () {
                if (!stillLive() || (worker && worker.destroyed)) return;
                try {
                    syncState.localMutationSeen = true;
                    await requestFlush('materialize');
                } catch (_e) {}
            };
            runtime._annotationEventHandler = onAnnotationEvent;
            runtime.reportAnnotationEditNotSaved = edits.reportEditNotSaved;
            runtime.annotationUnsaved = edits.annotationUnsaved;
            runtime.noteAnnotationEditAttempt = edits.noteEditAttempt;
            runtime._onAnnotationPopupClosed = (annId) => {
                edits.popupClosed(annId);
                catchUp.commentClosed();
            };
            const bridgeViewer = liveAnnotationViewer();
            if (bridgeViewer && typeof bridgeViewer.onAnnotationEvent === 'function') {
                bridgeViewer.onAnnotationEvent(onAnnotationEvent);
            }
            // Durable event bridge is installed — mutations may now be enabled
            // once capability sees base + bridge ready.
            runtime.annotationDurableBridgeReady = true;
            void applyCapability().then(function () {
                if (!stillLive()) return;
                void catchUp.showAcknowledged();
            });
            if (window.prksSync && typeof window.prksSync.subscribe === 'function') {
                stopSyncSubscribe = window.prksSync.subscribe(catchUp.onSyncEvent);
            }
            if (typeof window.prksOfflineRuntimeSubscribe === 'function') {
                stopOfflineSubscribe = window.prksOfflineRuntimeSubscribe(catchUp.onConnectivityChange);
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

const PRKS_PDF_LAST_PAGE_DEBOUNCE_MS = 900;

function createPdfLastPageController(work, runtime) {
    const workId = work && work.id;
    const assetId = prksPdfAssetId((work && work.file_path) || '');
    let debounceTimer = null;
    let alive = true;
    let persistOk = false;
    let changed = false;
    /** The page shows a match of the search: the remembered page stays until the reader moves the document. */
    let held = false;
    /** The last input was outside Find: a click or a key alone moves nothing, but the next page change is its. */
    let movedByReader = false;
    /** The last turn since the last save, also to the saved page again: another device can have saved one since. */
    let turnedAt = null;
    const openedAt = Date.now();

    function remembers() {
        return !!assetId && !!window.prksReadingPlaces &&
            typeof window.prksGetPdfRememberLastPageEnabled === 'function' &&
            window.prksGetPdfRememberLastPageEnabled();
    }

    function debounceClear() {
        if (debounceTimer != null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
        }
    }

    function persistNow() {
        const session = runtime && runtime.pageSession;
        if (!changed || !remembers() || !session || session.workId !== workId) return;
        changed = false;
        const page = Math.floor(session.pageNumber);
        window.prksReadingPlaces.save(assetId, { page, zoom: session.zoom, spread: session.spread }, turnedAt);
        turnedAt = null;
    }

    function persistDebounced() {
        if (!alive || held) return;
        changed = true;
        if (!remembers()) return;
        const sess = runtime && runtime.pageSession;
        if (!sess || sess.workId !== workId) return;
        debounceClear();
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            if (alive) persistNow();
        }, PRKS_PDF_LAST_PAGE_DEBOUNCE_MS);
    }

    const place = remembers() ? window.prksReadingPlaces.open(assetId, work.reading_place) : null;
    const initialPage = place ? place.page : 1;
    if (initialPage <= 1) persistOk = true;
    if (runtime) {
        runtime.pageSession = {
            workId,
            pageNumber: initialPage,
            zoom: place ? place.zoom : undefined,
            spread: place ? place.spread : undefined,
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
        holdUntilMoved(host) {
            held = true;
            ['wheel', 'touchmove', 'pointerdown', 'keydown'].forEach((type) => host.addEventListener(type, (event) => {
                movedByReader = !event.target.closest('[data-prks-role="pdf-search"]');
                if (movedByReader && (type === 'wheel' || type === 'touchmove')) held = false;
            }, { capture: true, passive: true }));
        },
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
            if (movedByReader) held = false;
            if (runtime) {
                if (!held && (!runtime.pageSession || runtime.pageSession.pageNumber !== pn)) turnedAt = Date.now();
                runtime.pageSession = {
                    workId,
                    pageNumber: pn,
                    zoom: runtime.pageSession && runtime.pageSession.zoom,
                    spread: runtime.pageSession && runtime.pageSession.spread,
                };
            }
            persistDebounced();
        },
        onZoomChange(zoom) {
            if (!alive || !runtime || !runtime.pageSession) return;
            runtime.pageSession.zoom = zoom;
            persistDebounced();
        },
        onSpreadChange(spread) {
            if (!alive || !runtime || !runtime.pageSession) return;
            runtime.pageSession.spread = spread;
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
 *
 * The latest call decides: an offline answer needs cache reads, so it can
 * arrive after the answer of a reconnect. An overtaken call ends with the
 * latest one.
 */
function prksApplyPdfAnnotationCapability(ctx, runtime, work) {
    if (!runtime || runtime._destroyed) return Promise.resolve(null);
    const call = (runtime._capabilityCall || 0) + 1;
    runtime._capabilityCall = call;
    runtime._capabilityApplied = prksResolveAndApplyPdfCapability(ctx, runtime, work, call);
    return runtime._capabilityApplied;
}

async function prksResolveAndApplyPdfCapability(ctx, runtime, work, call) {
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
    if (runtime._capabilityCall !== call) return runtime._capabilityApplied;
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

window.prksApplyPdfAnnotationCapability = prksApplyPdfAnnotationCapability;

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
function prksPdfAnnotationPopupCallbacks(ctx, runtime, generation, owner) {
    function stillThisViewer() {
        const viewer = owner.viewer;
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
            const viewer = owner.viewer;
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
        ctx.query('.work-workspace')?.dispatchEvent(new CustomEvent('prks:work-pdf-page-labels'));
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
 * in place of the durable create and answers whether it was saved;
 * `options.saved` hears the saved capture with its id and gives the answer.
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
    return write.then(function (saved) {
        if (save) return saved === true;
        const told = options && typeof options.saved === 'function' && saved && saved.entity_id
            ? options.saved(Object.assign({}, capture, { id: saved.entity_id })) : null;
        return told || true;
    }, function (err) {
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
            }, correction, { saved: prksSavedPassageTeller(ctx, generation) });
        };
    };
}

/** What the reader says at the marked text once its Passage is saved; nothing in a pane that moved on. */
function prksSavedPassageTeller(ctx, generation) {
    return function (passage) {
        return prksPdfPaneShown(ctx, generation) && typeof window.prksSavedPassageNotice === 'function'
            ? window.prksSavedPassageNotice(ctx, passage) : null;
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
 * names the annotation. True or a notice once the Passage waits to be sent. A second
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
    let text = '';
    if (rects.length && Number.isSafeInteger(pageIndex)) {
        try {
            text = await viewer.readTextUnder(pageIndex, rects);
        } catch (_e) {
            text = '';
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
        shown, correction, { saved: prksSavedPassageTeller(owner, ticket.generation) });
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

/** The open e-book of the pane, when it shows `workId`. */
function prksBookShowing(tabId, generation, workId) {
    const ctx = typeof prksGetTabContext === 'function' ? prksGetTabContext(tabId) : null;
    if (!ctx || (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation))) return null;
    const book = prksOpenBook(ctx);
    return book && book.workId === String(workId) ? book : null;
}

/** Shows a Passage of an e-book. False when the book is not the document of the Passage. */
function prksShowPassageInBook(ctx, book, assetId, source) {
    if (book.assetId !== String(assetId) || !source || !source.passage ||
        !prksIsPassageDocument(book.document(), assetId, source)) return false;
    void prksRevealWorkPdf(ctx);
    book.showPassage(String(source.passage));
    return true;
}

/** What an e-book shows when it opens in this tab: `{ highlight }` or `{ passage }`, or null. */
window.prksTakeBookJump = function (ctx, workId) {
    const jump = prksPendingPdfJumps.get(ctx.tabId);
    if (!jump || ctx.generation < jump.generation) return null;
    prksPendingPdfJumps.delete(ctx.tabId);
    if (ctx.generation !== jump.generation || jump.workId !== String(workId)) return null;
    return jump.assetId ? { passage: String((jump.source && jump.source.passage) || '') } : { highlight: jump.id };
};

/**
 * The next capture in the pane's reader corrects `passageId`. An empty id
 * ends that. False when the reader does not show the file.
 */
window.prksSetPdfPassageCorrection = function (tabId, generation, workId, assetId, passageId) {
    const book = prksBookShowing(tabId, generation, workId);
    if (book) {
        if (book.assetId !== String(assetId || '')) return false;
        book.correction = passageId ? String(passageId) : '';
        return true;
    }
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
    // The pick focuses the viewport and hears Escape there, so the PDF must show first.
    await prksRevealWorkPdf(prksGetTabContext(tabId));
    if (prksPdfRuntimeShowing(tabId, generation, workId, assetId || '') !== runtime || runtime.viewer !== viewer) {
        return 'unavailable';
    }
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
            unsaved: text !== '',
            okLabel: okLabel,
        });
        if (typed === null || !String(typed).trim()) return 'cancelled';
        if (!shown()) return 'unavailable';
        let refusal = null;
        const saved = await prksSavePdfPassage(runtime.workId, runtime,
            { text: String(typed), pages: [{ pageIndex: region.pageIndex, rects: [region.rect] }] }, null, shown,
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
    const book = prksBookShowing(tabId, generation, workId);
    if (book) return book.correction;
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
    const book = prksOpenBook(ctx);
    if (book) return book.workId === String(workId) && prksShowPassageInBook(ctx, book, assetId, source);
    const runtime = typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
    const viewer = runtime && !runtime._destroyed ? runtime.viewer : null;
    if (!viewer || String(runtime.workId) !== String(workId) || typeof viewer.goToPage !== 'function') return false;
    if (!assetId || prksPdfAssetId(runtime.viewerFilePath) !== String(assetId)) return false;
    return prksShowPassagePageIn(ctx, runtime, assetId, pageIndex, source);
};

window.prksPdfPageNow = function (ctx) {
    const runtime = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
    if (!runtime || runtime._destroyed || !runtime.viewer) return null;
    const page = runtime.viewer.getCurrentPage();
    return { page, label: prksPdfPageLabelText(runtime.pageLabels, page) };
};

/** Shows a page, from 1, now or once the PDF is there. False without a PDF. */
window.prksShowPdfPage = function (ctx, page) {
    const runtime = ctx && typeof ctx.getResource === 'function' ? ctx.getResource('pdf') : null;
    if (!runtime || runtime._destroyed) return false;
    if (!runtime.viewer) {
        runtime.pageOnOpen = page;
        return true;
    }
    // The viewer can be here before its first page is shown: the newest link wins.
    runtime.pageOnOpen = null;
    const count = runtime.viewer.getPageCount();
    void prksRevealWorkPdf(ctx);
    runtime.viewer.goToPage(page > count ? 1 : page, { jump: true });
    if (page > count) window.prksSayPdfShorter?.(page, count);
    return true;
};

/** Whether the shown document is the one that a Passage was taken from. */
function prksIsPassageDocument(shown, assetId, source) {
    if (!shown || shown.asset_id !== String(assetId) || !source) return false;
    const recorded = typeof source.source_sha256 === 'string' && source.source_sha256 !== '';
    const named = recorded ? source.source_sha256 : source.base_document_version;
    return typeof named === 'string' && named !== '' && named === (recorded ? shown.source_sha256 : shown.document_version);
}

function prksShowPassagePageIn(ctx, runtime, assetId, pageIndex, source) {
    const viewer = runtime.viewer;
    const shown = runtime.passageSource;
    if (!shown) {
        // A failed read is not tried again on its own: Go to page asks once more.
        if (!runtime._passageSourceReading) prksReadPdfPassageSource(runtime.viewerFilePath, runtime);
        return false;
    }
    if (!prksIsPassageDocument(shown, assetId, source)) return false;
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) return false;
    void prksRevealWorkPdf(ctx);
    const rect = source.rect;
    viewer.goToPage(pageIndex + 1, Array.isArray(rect) ? { jump: true, rect: rect } : { jump: true });
    return true;
}

/** What `prksShowWorkPdfPage` needs to know of a Passage: its id for an e-book, its document, and its first line on its first page. */
window.prksPassageJumpSource = function (row) {
    const first = Array.isArray(row.geometry) ? row.geometry.find(page => page && page.page_index === row.page_index_start) : null;
    return { passage: row.id, source_sha256: row.source_sha256, base_document_version: row.base_document_version,
        rect: first && Array.isArray(first.rects) ? first.rects[0] : undefined };
};

/* A jump waits this long for the reader of the Work to read its document. */
const PRKS_PASSAGE_JUMP_MS = 60000;

/**
 * Opens the Work. Its reader shows the Passage's first page once it proves
 * that it shows the Passage's document. `source` as for `prksShowWorkPdfPage`.
 * `owner` is the pane that asks, or the focused one.
 */
window.prksOpenPassagePage = function (workId, assetId, pageIndex, source, owner, target) {
    const ctx = owner || (typeof prksGetFocusedTabContext === 'function' ? prksGetFocusedTabContext() : null);
    if (!ctx) return;
    void prksOpenWorkAtPlace(ctx, { workId: String(workId), assetId: String(assetId), pageIndex: pageIndex,
        source: source, at: target === 'background' ? null : Date.now() }, target || 'current');
};

function prksTakePendingPassagePage(ctx, generation, runtime) {
    const jump = prksPendingPdfJumps.get(ctx.tabId);
    if (!jump || !jump.assetId || jump.workId !== String(runtime.workId) || jump.generation !== generation ||
        (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation))) return;
    // A tab in the background starts to wait when it is first shown.
    if (jump.at === null) jump.at = Date.now();
    const expired = Date.now() - jump.at > PRKS_PASSAGE_JUMP_MS;
    // Until a read proves the document, a later read (such as on reconnect) may still take the jump.
    if (!expired && !runtime.passageSource) return;
    prksPendingPdfJumps.delete(ctx.tabId);
    if (expired || !runtime.viewer || typeof runtime.viewer.goToPage !== 'function' ||
        prksPdfAssetId(runtime.viewerFilePath) !== jump.assetId) return;
    prksShowPassagePageIn(ctx, runtime, jump.assetId, jump.pageIndex, jump.source);
}

/**
 * Follows a `[[passage:PS-…]]` link of the Research Notes. A Passage of the
 * pane's own PDF shows in place; for any other, its Work opens at it.
 */
window.prksOpenPassageFromNotes = async function (passageId, ctx, target = 'current') {
    const owner = prksPdfOwnerOrFocused(ctx);
    if (!owner) return;
    const generation = owner.generation;
    const pdf = prksPdfRuntime(owner);
    const book = prksOpenBook(owner);
    const found = await window.prksLocatePassage(String(passageId), book ? book.workId : pdf ? String(pdf.workId) : '');
    if (typeof owner.isCurrent === 'function' && !owner.isCurrent(generation)) return;
    const row = found.row;
    if (!row) {
        void prksAlertMessage(prksI18n.t(found.missing ? 'passages.link.missing' : 'passages.link.unavailable'),
            prksI18n.t(found.missing ? 'passages.link.missingTitle' : 'passages.link.unavailableTitle'));
        return;
    }
    const source = window.prksPassageJumpSource(row);
    const own = pdf && prksPdfViewer(owner) && String(pdf.workId) === String(row.work_id) &&
        prksPdfAssetId(pdf.viewerFilePath) === String(row.asset_id);
    if (row.source_state !== 'current') {
        void prksAlertMessage(prksI18n.t('passages.link.replaced'), prksI18n.t('passages.link.unavailableTitle'));
        return;
    }
    if (book && book.workId === String(row.work_id) && target === 'current') {
        if (!prksShowPassageInBook(owner, book, row.asset_id, source)) {
            void prksAlertMessage(prksI18n.t('passages.notShown'), prksI18n.t('passages.link.unavailableTitle'));
        }
        return;
    }
    if (own && target === 'current') {
        if (!prksShowPassagePageIn(owner, pdf, row.asset_id, row.page_index_start, source)) {
            void prksAlertMessage(prksI18n.t('passages.notShown'), prksI18n.t('passages.link.unavailableTitle'));
        }
        return;
    }
    window.prksOpenPassagePage(row.work_id, row.asset_id, row.page_index_start, source, owner, target);
};

/** Where a Passage is: this device's unsent changes and the pane's own Work first, then the server. */
window.prksLocatePassage = async function (id, workId) {
    let waiting = [];
    try {
        waiting = await window.prksSync.store.listOperations();
    } catch (_e) { /* The server still knows every sent Passage. */ }
    const op = waiting.find(entry => entry.operation === 'CREATE_PASSAGE' && entry.entity_id === id);
    const place = op && op.local_context && op.local_context.work_id;
    for (const work of new Set([place, workId].filter(Boolean))) {
        let rows = [];
        try {
            const read = await window.prksReadWorkPassages(work);
            rows = read && Array.isArray(read.value) ? read.value : [];
        } catch (_e) { /* A Work that no server has yet has no list. */ }
        const row = window.prksEffectiveWorkPassages(rows, waiting, work).find(item => item.id === id);
        if (row) return { row: row };
    }
    if (waiting.some(entry => entry.operation === 'DELETE_PASSAGE' && entry.entity_id === id &&
        window.prksDurableDeletionAwaitsServer(entry))) return { missing: true };
    try {
        const response = await prksRequest('/api/passages/' + encodeURIComponent(id));
        if (response.status === 404) return { missing: true };
        return response.ok ? { row: await response.json() } : {};
    } catch (_e) {
        return {};
    }
};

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

/** Tells the page (WorkPdfProblem.vue) what stands in place of the PDF; null when the PDF shows. */
function prksTellPdfProblem(ctx, problem) {
    const pane = ctx && typeof ctx.query === 'function' ? ctx.query('.work-pdf-pane') : null;
    if (pane) pane.dispatchEvent(new CustomEvent('prks-pdf-problem', { detail: problem }));
}

/** The viewer waits for a password. The page asks for it, and hands it to the PDF engine only. */
function prksPdfLockedRequest(ctx, runtime, generation) {
    return function (locked) {
        const stale = typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation);
        if (stale || !runtime || runtime._destroyed) {
            locked.close();
            return;
        }
        runtime.lockedPdf = locked;
        prksTellPdfProblem(ctx, {
            kind: 'locked',
            unlock: async function (password) {
                const opened = await locked.unlock(password);
                if (opened && runtime.lockedPdf === locked) {
                    runtime.lockedPdf = null;
                    prksTellPdfProblem(ctx, null);
                }
                return opened;
            },
        });
    };
}

/**
 * What each viewer of a Work PDF gets, the first one and a replacement. The
 * caller stores the created viewer in `owner.viewer`: a callback of a viewer
 * that the page has replaced does nothing.
 */
function prksPdfViewerOptions(ctx, work, runtime, generation) {
    const owner = { viewer: null };
    // A replacement loads while the viewer before it still shows: only the shown one tells the place.
    const lastPage = () => (!runtime.viewer || runtime.viewer === owner.viewer ? runtime.lastPage : null);
    const typeMeta = typeof prksDocTypeMeta === 'function' ? prksDocTypeMeta(work.doc_type) : null;
    const options = {
        annotationAuthor: typeof getPrksAnnotationAuthor === 'function' ? getPrksAnnotationAuthor() : 'You',
        ownerTabId: ctx && ctx.tabId != null ? String(ctx.tabId) : '',
        ownerGeneration: generation,
        documentTitle: work.title || 'Document',
        documentTypeLabel: typeMeta && typeMeta.label ? typeMeta.label : '',
        documentTypeColor: typeMeta && typeMeta.color ? typeMeta.color : undefined,
        documentTypeBorder: typeMeta && typeMeta.border ? typeMeta.border : undefined,
        toolbarLabels: prksPdfToolbarLabels(),
        shortcutLetter: window.prksShortcutLetter,
        singleKeyLetter: prksSingleKeyLetter,
        coveredBelow: { read: () => prksPdfCoveredByNotes(ctx), subscribe: listener => prksWatchPdfPlace(ctx, listener) },
        pageColor: prksPdfPageColor,
        documentMap: prksPdfDocumentMap,
        highlights: window.prksHighlightMeanings,
        initialZoom: (runtime.pageSession && runtime.pageSession.zoom) || undefined,
        initialSpread: (runtime.pageSession && runtime.pageSession.spread) || undefined,
        onPageChange: (info) => lastPage()?.onPageChange(info),
        onZoomChange: (zoom) => lastPage()?.onZoomChange(zoom),
        onSpreadChange: (spread) => lastPage()?.onSpreadChange(spread),
        ...prksPdfAnnotationPopupCallbacks(ctx, runtime, generation, owner),
        onAnnotationDrawerToggle: function () {
            if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent(generation)) return;
            if (!runtime || runtime._destroyed) return;
            if (runtime.viewer && runtime.viewer !== owner.viewer) return;
            prksToggleAnnotationDrawer(ctx);
        },
        onToolbarResize: prksPlaceAnnotationDrawerBelowToolbar,
        onPageLabelsRequest: prksPdfPageLabelsRequest(work, runtime),
        onDownloadRequest: (from) => window.prksOpenPdfDownload?.(String(work.id), { returnFocus: from }),
        onLocked: prksPdfLockedRequest(ctx, runtime, generation),
        onPassageCaptureRequest: prksPdfPassageCaptureRequest(ctx, work, runtime, generation),
        passageCaptureLabel: prksI18n.t('passages.capture.action'),
        passageCaptureBusyLabel: prksI18n.t('passages.capture.busy'),
        onTranscribeRegionRequest: function () {
            const assetId = prksPdfAssetId(runtime.viewerFilePath);
            void window.prksBeginPdfPassageRegion(ctx.tabId, generation, work.id, assetId).then(function (outcome) {
                if (outcome !== 'unavailable' || !prksPdfPaneShown(ctx, generation)) return;
                void prksAlertDialog({ title: prksI18n.t('passages.region.action'), message: prksI18n.t('passages.notShown') });
            });
        },
        onPassageProjectRequest: prksPdfPassageProjectRequest(ctx, work, runtime, generation),
        passageProjectLabel: prksI18n.t('passages.capture.toProject'),
        onLookUpRequest: (word, element, close) => window.prksOpenLookUp({ word, element, tabId: ctx.tabId, workId: work.id, close }),
        lookUpLabels: {
            action: word => prksI18n.t('dictionary.action', { word }),
            card: word => prksI18n.t('dictionary.card', { word }),
        },
        readOnly: () => window.prksLibraryReadOnly?.() === true,
        onError: (err) => console.error('PDF viewer failed', err),
    };
    return { options, owner };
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
    const { options, owner } = prksPdfViewerOptions(ctx, work, runtime, generation);
    const viewer = await createPrksPdfViewer({ ...options, target: targetNode, src, mode, initialPage });
    owner.viewer = viewer;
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
    ctx.query('.work-workspace')?.dispatchEvent(new CustomEvent('prks:work-pdf-shown'));
    prksReadPdfPassageSource(work.file_path, runtime);
    prksWatchPdfPassageMarkers(runtime, work.file_path);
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
        runtime.annotationMutationReason === 'online_read_only' ||
        runtime.annotationMutationReason === 'offline_read_only' ||
        runtime.annotationMutationReason === 'offline_awaiting_base' ||
        runtime.annotationMutationReason === 'offline_awaiting_bridge';
    if (needsPersistenceSetup) {
        // Hydrate + event bridge while still preview, then enable.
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
                    if (runtime.lockedPdf) runtime.lockedPdf.close();
                    runtime.lockedPdf = null;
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
        const found = window.prksTakeFoundInPdf?.(String(work.id), String(ctx.tabId));
        if (found && runtime.findOnOpen(found)) lastPage.holdUntilMoved(targetNode);
        runtime.pageOnOpen = window.prksTakePageOnOpen?.(String(work.id), String(ctx.tabId)) ?? null;
        prksWatchAnnotationDrawerPane(ctx, runtime, _pdfGen);
        prksLayoutAnnotationDrawer(ctx);
        void prksMountPdfViewer(ctx, work, runtime, targetNode, lastPage.initialPage, 'preview').then((viewer) => {
            if (viewer && runtime.pageOnOpen) window.prksShowPdfPage(ctx, runtime.pageOnOpen);
            runtime.pageOnOpen = null;
        }).catch((err) => {
            if (runtime._destroyed) return;
            console.error('Failed to load PDF viewer', err);
            if (!runtime.viewer) {
                prksTellPdfProblem(ctx, {
                    kind: err && err.condition === 'damaged' ? 'damaged' : 'failed',
                    file: String(work.file_path || ''),
                });
            }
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
        runtime.annotationMutationReason === 'online_read_only' ||
        runtime.annotationMutationReason === 'offline_read_only' ||
        runtime.annotationMutationReason === 'offline_awaiting_base' ||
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
            // Synchronously drop stale awaiting_* so mutation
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
