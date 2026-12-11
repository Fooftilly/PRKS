import type { Box } from './annotation-model';
import type { SelectionScope } from './passage-selection';

type Rect = { x: number; y: number; width: number; height: number };
type PageRef = unknown;
type Position = { page: PageRef; index: number };
type Range = { start: Position; end: Position };

/** The part of the selection capability the PRKS menus read. */
export interface SelectionSource {
    getSnapshot(): { pages: readonly { page: PageRef; segments: readonly { rect: Rect }[] }[]; range: Range | null };
    readTextInRange(range: Range): Promise<string>;
    clear(): void;
}

export type PageSelection = { pageIndex: number; rect: Box; segmentRects: Box[] };

function box(rect: Rect): Box {
    return { origin: { x: rect.x, y: rect.y }, size: { width: rect.width, height: rect.height } };
}

function bounds(rects: readonly Rect[]): Box {
    const x = Math.min(...rects.map((r) => r.x));
    const y = Math.min(...rects.map((r) => r.y));
    const right = Math.max(...rects.map((r) => r.x + r.width));
    const bottom = Math.max(...rects.map((r) => r.y + r.height));
    return { origin: { x, y }, size: { width: right - x, height: bottom - y } };
}

/** The selection, one entry per page, in the shape the Passage rules and markup creation read. */
export function pageSelections(source: SelectionSource, pageIndexOf: (page: PageRef) => number): PageSelection[] {
    const out: PageSelection[] = [];
    for (const item of source.getSnapshot().pages) {
        const rects = item.segments.map((segment) => segment.rect);
        const pageIndex = pageIndexOf(item.page);
        if (!rects.length || pageIndex < 0) continue;
        out.push({ pageIndex, rect: bounds(rects), segmentRects: rects.map(box) });
    }
    return out;
}

/**
 * The selected text of each page, in page order. A part of the range that
 * ends where the next page starts reads that page break as a line break,
 * which is not part of the page's text.
 */
export async function pageTexts(source: SelectionSource): Promise<string[]> {
    const { pages, range } = source.getSnapshot();
    if (!range || !pages.length) return [];
    const parts: string[] = [];
    for (let i = 0; i < pages.length; i += 1) {
        const start: Position = i === 0 ? range.start : { page: pages[i].page, index: 0 };
        const last = i === pages.length - 1;
        const end: Position = last ? range.end : { page: pages[i + 1].page, index: 0 };
        const text = await source.readTextInRange({ start, end });
        parts.push(last ? text : text.replace(/\r?\n$/, ''));
    }
    return parts;
}

/** The selection as the scope a Passage capture reads. */
export function selectionScope(source: SelectionSource, pageIndexOf: (page: PageRef) => number): SelectionScope {
    return {
        getSelectedText: () => ({
            wait: (done, failed) => {
                pageTexts(source).then(done, failed);
            },
        }),
        getFormattedSelection: () => pageSelections(source, pageIndexOf),
        clear: () => source.clear(),
    };
}
