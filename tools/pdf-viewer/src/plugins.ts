import { localEngine } from '@embedpdf/engine';
import type { OpenInput } from '@embedpdf/react/runtime';
import { stagePlugin } from '@embedpdf/react/stage';
import { renderPlugin } from '@embedpdf/react/render';
import { interactionPlugin } from '@embedpdf/react/interaction';
import { selectionPlugin } from '@embedpdf/react/selection';
import { annotationPlugin } from '@embedpdf/react/annotation';
import { historyPlugin } from '@embedpdf/react/history';
import { searchPlugin } from '@embedpdf/react/search';
import { outlinePlugin } from '@embedpdf/react/outline';
import { linkPlugin } from '@embedpdf/react/link';
import type { ReaderZoom, ViewerSrc } from './types';
import { PRKS_TOOL_DEFAULTS, type HighlightMeanings } from './markup';
import { prksTextPlugin } from './text-plugin';
import { prksSyncPlugin } from './sync-plugin';
import { prksMarkupPlugin } from './markup-plugin';

/**
 * Every engine file comes from the viewer's own asset folder. Explicit
 * sources never fall back to a CDN, and the default fonts for Hebrew and
 * Arabic stay out of the bundle as before.
 */
export function createEngine(assetBase: string) {
    return localEngine({
        worker: `${assetBase}embedpdf-worker.js`,
        encoderWorker: `${assetBase}encoder-worker.js`,
        // The page fetches the wasm: the service worker caches what the page
        // loads, so the reader opens offline after one online open.
        wasmLoader: async () => {
            const response = await fetch(`${assetBase}embedpdf.wasm`, { credentials: 'same-origin' });
            if (!response.ok) throw new Error(`embedpdf.wasm request failed: ${response.status}`);
            return response.arrayBuffer();
        },
        defaultFallbackFonts: false,
    });
}

export async function srcToOpenInput(src: ViewerSrc): Promise<OpenInput> {
    if (typeof src === 'string') {
        const response = await fetch(src, { credentials: 'same-origin' });
        if (!response.ok) throw new Error(`PDF request failed: ${response.status}`);
        return { kind: 'bytes', bytes: new Uint8Array(await response.arrayBuffer()) };
    }
    if (src instanceof ArrayBuffer) return { kind: 'bytes', bytes: new Uint8Array(src.slice(0)) };
    return { kind: 'bytes', bytes: new Uint8Array(await src.arrayBuffer()) };
}

export function buildPlugins(initialZoom: ReaderZoom, author: string | null, meanings: HighlightMeanings) {
    return [
        stagePlugin({ zoom: typeof initialZoom === 'number' ? { level: initialZoom } : { mode: initialZoom === 'auto' ? 'fit-width' : initialZoom }, scrollBehavior: 'instant', scrollChaining: false }),
        renderPlugin(),
        interactionPlugin(),
        selectionPlugin(),
        prksMarkupPlugin(author, meanings),
        annotationPlugin({
            tools: [
                { id: 'highlight', defaults: PRKS_TOOL_DEFAULTS.highlight },
                { id: 'underline', defaults: PRKS_TOOL_DEFAULTS.underline },
            ],
            afterCreate: { select: false, tool: 'default', editText: false },
            editable: false,
        }),
        historyPlugin(),
        searchPlugin(),
        outlinePlugin(),
        linkPlugin(),
        prksTextPlugin,
        prksSyncPlugin,
    ];
}
