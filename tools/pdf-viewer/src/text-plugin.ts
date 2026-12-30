import { sliceText } from '@embedpdf/engine-core';
import { createCapabilityToken, definePlugin } from '@embedpdf/react/runtime';
import { textRows, type TextRow } from './comment-lines';
import { charRangesUnder } from './passage-selection';
import { readingText, textBlocks, type CharRange, type PageChars } from './reading-text';
import { sentencesOf, type Sentence } from './sentences';

type Rect = { x: number; y: number; width: number; height: number };

export interface PageSentences {
    sentences: readonly Sentence[];
    /** The box of the characters from `start` up to `end`, in page space. */
    box(start: number, end: number): Rect | null;
}

export interface PrksTextCapability {
    /** The chosen characters of the pages as one text, without the line breaks inside a paragraph. */
    readRanges(parts: readonly { pageIndex: number; ranges: readonly CharRange[] }[]): Promise<string>;
    /** The same for the characters under the rectangles of one page. */
    readTextUnder(pageIndex: number, rects: readonly unknown[]): Promise<string>;
    pageHasText(pageIndex: number): Promise<boolean>;
    readSentences(pageIndex: number): Promise<PageSentences>;
    /** The rows of the page's upright text, column by column. */
    readRows(pageIndex: number): Promise<TextRow[]>;
}

export const PrksTextToken = createCapabilityToken<PrksTextCapability>('prks-text', {
    promises: { readRanges: true, readTextUnder: true, pageHasText: true, readRows: true, readSentences: true },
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
            async readSentences(pageIndex) {
                const page = await charsOf(pageIndex);
                if (!page) return { sentences: [], box: () => null };
                return {
                    sentences: sentencesOf(textBlocks(page)),
                    box: (start, end) => {
                        const corners = Array.from({ length: end - start }, (_, index) => page.charQuad(start + index))
                            .flatMap((quad) => (quad ? [quad.upperLeft, quad.upperRight, quad.lowerLeft, quad.lowerRight] : []));
                        if (!corners.length) return null;
                        const x = Math.min(...corners.map((corner) => corner.x));
                        const y = Math.min(...corners.map((corner) => corner.y));
                        return {
                            x, y,
                            width: Math.max(...corners.map((corner) => corner.x)) - x,
                            height: Math.max(...corners.map((corner) => corner.y)) - y,
                        };
                    },
                };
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
