export interface PrksPassageSelection {
    /** The selected text of each page, in page order. */
    text: string[];
    /** Per page, each rectangle as two corners in the space annotations use. */
    pages: { pageIndex: number; rects: number[][] }[];
}

type Box = { origin: { x: number; y: number }; size: { width: number; height: number } };
type PageSelection = { pageIndex: number; rect: Box; segmentRects?: Box[] };

function corners(box: Box): number[] | null {
    const { x, y } = box.origin;
    const { width, height } = box.size;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    return [x, y, x + width, y + height];
}

/** What the host needs to save a text selection as a Passage; null when there is nothing to save. */
export function passageSelection(formatted: readonly PageSelection[], text: unknown): PrksPassageSelection | null {
    if (!Array.isArray(text) || !text.some((part) => typeof part === 'string' && part.trim())) return null;
    const pages: PrksPassageSelection['pages'] = [];
    for (const item of formatted) {
        const segments = (item.segmentRects || []).map(corners).filter((rect) => rect !== null);
        const rects = segments.length ? segments : [corners(item.rect)].filter((rect) => rect !== null);
        if (rects.length) pages.push({ pageIndex: item.pageIndex, rects });
    }
    if (!pages.length) return null;
    return { text: text.map((part) => (typeof part === 'string' ? part : '')), pages };
}
