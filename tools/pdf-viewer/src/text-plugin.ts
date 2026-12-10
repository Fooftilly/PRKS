import { createCapabilityToken, definePlugin } from '@embedpdf/react/runtime';
import { charRangesUnder } from './passage-selection';

export interface PrksTextCapability {
    /** The text under the rectangles of one page, one part per run of consecutive characters. */
    readTextUnder(pageIndex: number, rects: readonly unknown[]): Promise<string[]>;
}

export const PrksTextToken = createCapabilityToken<PrksTextCapability>('prks-text', {
    promises: { readTextUnder: true },
});

/**
 * The engine's text calls for one document, for what no plugin offers: the
 * text under a region the reader dragged, as a region Passage quotes it.
 */
export const prksTextPlugin = definePlugin({
    id: 'prks-text',
    token: PrksTextToken,
    scope: 'document',
    create: (ctx) => ({
        api: {
            async readTextUnder(pageIndex, rects) {
                const info = ctx.getPage(pageIndex);
                if (!info) return [];
                const page = ctx.doc.page(info.ref);
                const layout = await page.text.layout();
                const ranges = charRangesUnder(layout.charCount, (index) => layout.charQuad(index), rects);
                const parts: string[] = [];
                for (const range of ranges) parts.push(await page.text.slice(range));
                return parts;
            },
        },
    }),
});
