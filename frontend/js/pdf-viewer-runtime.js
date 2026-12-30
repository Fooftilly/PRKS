/**
 * Cached loader for the isolated PRKS PDF viewer bundle.
 * Production UI stays vanilla JS; React lives only inside the vendor file.
 */

const DEFAULT_ASSET_BASE = '/vendor/prks-pdf-viewer/';
const loaders = new Map();

function normalizeBase(assetBaseUrl) {
    const raw = assetBaseUrl || DEFAULT_ASSET_BASE;
    return String(raw).replace(/\/?$/, '/');
}

function ensureViewerCss(base) {
    if (typeof document === 'undefined') return;
    const href = base + 'prks-pdf-viewer.css';
    if (document.querySelector('link[data-prks-pdf-viewer-css="' + href + '"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.setAttribute('data-prks-pdf-viewer-css', href);
    document.head.appendChild(link);
}

export function loadPrksPdfViewerModule(assetBaseUrl) {
    const base = normalizeBase(assetBaseUrl);
    if (!loaders.has(base)) {
        ensureViewerCss(base);
        const loading = import(base + 'prks-pdf-viewer.js');
        loaders.set(base, loading);
        // A failed load must not answer the next try.
        loading.catch(() => loaders.delete(base));
    }
    return loaders.get(base);
}

// Keep in sync with VIEWER_BUILD_MESSAGE in sw.source.js.
const VIEWER_BUILD_MESSAGE = 'prks-pdf-viewer-build';

/** Asks the service worker to finish caching the viewer build, so a later offline document finds every part. */
function askForViewerBuild() {
    try {
        if (typeof navigator === 'undefined' || navigator.onLine === false) return;
        const controller = navigator.serviceWorker && navigator.serviceWorker.controller;
        if (controller) controller.postMessage({ type: VIEWER_BUILD_MESSAGE });
    } catch (_e) { /* no service worker: nothing to fill */ }
}

export async function createPrksPdfViewer(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const assetBaseUrl = normalizeBase(opts.assetBaseUrl || DEFAULT_ASSET_BASE);
    const mod = await loadPrksPdfViewerModule(assetBaseUrl);
    askForViewerBuild();
    return mod.createPrksPdfViewer({
        ...opts,
        assetBaseUrl,
    });
}

/** Whether a PDF, a file or an address, can be read: 'readable', 'locked' or 'damaged'. */
export async function inspectPdf(source) {
    const mod = await loadPrksPdfViewerModule();
    return mod.inspectPdf(source, DEFAULT_ASSET_BASE);
}
