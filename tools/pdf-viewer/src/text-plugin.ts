import { sliceText } from '@embedpdf/engine-core';
import { createCapabilityToken, definePlugin } from '@embedpdf/react/runtime';
import { charRangesUnder } from './passage-selection';

export interface PrksTextCapability {
    /** The text under the rectangles of one page, one part per run of consecutive characters. */
    readTextUnder(pageIndex: number, rects: readonly unknown[]): Promise<string[]>;
    pageHasText(pageIndex: number): Promise<boolean>;
}

export const PrksTextToken = createCapabilityToken<PrksTextCapability>('prks-text', {
    promises: { readTextUnder: true, pageHasText: true },
});

/**
 * The engine's text calls for one document, for what no plugin offers: the
 * text under a region the reader dragged, as a region Passage quotes it, and
 * whether a page has text.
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
                if (!ranges.length) return [];
                // One read of the page text: every part comes from the same text.
                const text = await page.text.get();
                return ranges.map((range) => sliceText(text, range));
            },
            async pageHasText(pageIndex) {
                const info = ctx.getPage(pageIndex);
                return !!info && !!(await ctx.doc.page(info.ref).text.get()).text.trim();
            },
        },
    }),
});
