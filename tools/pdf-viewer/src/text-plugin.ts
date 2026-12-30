import { sliceText } from '@embedpdf/engine-core';
import { createCapabilityToken, definePlugin } from '@embedpdf/react/runtime';
import { textRows, type TextRow } from './comment-lines';
import { charRangesUnder } from './passage-selection';
import { readingText, type CharRange, type PageChars } from './reading-text';

export interface PrksTextCapability {
    /** The chosen characters of the pages as one text, without the line breaks inside a paragraph. */
    readRanges(parts: readonly { pageIndex: number; ranges: readonly CharRange[] }[]): Promise<string>;
    /** The same for the characters under the rectangles of one page. */
    readTextUnder(pageIndex: number, rects: readonly unknown[]): Promise<string>;
    pageHasText(pageIndex: number): Promise<boolean>;
    /** The rows of the page's upright text, column by column. */
    readRows(pageIndex: number): Promise<TextRow[]>;
}

export const PrksTextToken = createCapabilityToken<PrksTextCapability>('prks-text', {
    promises: { readRanges: true, readTextUnder: true, pageHasText: true, readRows: true },
});

/**
 * The engine's text calls for one document, for what no plugin offers: the
 * text of a selection as it is read, the text under an annotation, and whether
 * a page has text.
 */
export const prksTextPlugin = definePlugin({
    id: 'prks-text',
    token: PrksTextToken,
    scope: 'document',
    create: (ctx) => {
        const charsOf = async (pageIndex: number): Promise<PageChars | null> => {
            const info = ctx.getPage(pageIndex);
            if (!info) return null;
            const page = ctx.doc.page(info.ref);
            const [layout, text] = await Promise.all([page.text.layout(), page.text.get()]);
            const chars = Array.from({ length: text.charCount }, (_, index) => sliceText(text, { start: index, count: 1 }));
            return {
                charCount: chars.length,
                charText: (index) => chars[index] ?? '',
                charQuad: (index) => layout.charQuad(index),
            };
        };
        return { api: {
            async readRanges(parts) {
                const read = await Promise.all(
                    parts.map(async ({ pageIndex, ranges }) => ({ page: await charsOf(pageIndex), ranges })),
                );
                return readingText(read.flatMap(({ page, ranges }) => (page ? [{ page, ranges }] : [])));
            },
            async readTextUnder(pageIndex, rects) {
                const page = await charsOf(pageIndex);
                if (!page) return '';
                return readingText([{ page, ranges: charRangesUnder(page.charCount, page.charQuad, rects) }]);
            },
            async pageHasText(pageIndex) {
                const info = ctx.getPage(pageIndex);
                return !!info && !!(await ctx.doc.page(info.ref).text.get()).text.trim();
            },
            async readRows(pageIndex) {
                const info = ctx.getPage(pageIndex);
                return info ? textRows((await ctx.doc.page(info.ref).text.layout()).runs) : [];
            },
        } };
    },
});
