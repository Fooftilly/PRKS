import type { Box } from './annotation-model';
import type { SelectionScope } from './passage-selection';

type Rect = { x: number; y: number; width: number; height: number };
type PageRef = unknown;
type Position = { page: PageRef; index: number };
type Range = { start: Position; end: Position };

/** The part of the selection capability the PRKS menus read. */
export interface SelectionSource {
    getSnapshot(): { pages: readonly { page: PageRef; segments: readonly { rect: Rect }[] }[]; range: Range | null };
    canCopy(): boolean;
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

/** The chosen characters of each selected page; the engine clamps an end past the last one. */
export type SelectedPart = { pageIndex: number; ranges: { start: number; count: number }[] };

export function selectedParts(source: SelectionSource, pageIndexOf: (page: PageRef) => number): SelectedPart[] {
    const { pages, range } = source.getSnapshot();
    if (!range) return [];
    return pages.map(({ page }, at) => {
        const start = at === 0 ? range.start.index : 0;
        const end = at === pages.length - 1 && range.end.index > 0 ? range.end.index : Infinity;
        return { pageIndex: pageIndexOf(page), ranges: [{ start, count: end - start }] };
    });
}

export type ReadParts = (parts: readonly SelectedPart[]) => Promise<string>;

/**
 * The selected text as it is read: the one text that the Copy button, the copy shortcut and Save as Passage give.
 */
export async function selectedText(
    source: SelectionSource,
    pageIndexOf: (page: PageRef) => number,
    read: ReadParts,
): Promise<string> {
    if (!source.canCopy()) throw new Error('This PDF does not allow its text to be copied.');
    return read(selectedParts(source, pageIndexOf));
}

/** The selection as the scope a Passage capture reads. */
export function selectionScope(
    source: SelectionSource,
    pageIndexOf: (page: PageRef) => number,
    readText: () => Promise<string>,
): SelectionScope {
    return {
        getSelectedText: () => ({
            wait: (done, failed) => {
                readText().then(done, failed);
            },
        }),
        getFormattedSelection: () => pageSelections(source, pageIndexOf),
        clear: () => source.clear(),
    };
}
