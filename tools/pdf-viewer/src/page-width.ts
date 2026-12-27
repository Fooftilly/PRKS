/** The width that most pages of the file have. Of several such widths it is the widest, so that every page of those fits. */
export function usualWidth(widths: readonly number[]): number {
    const counts = new Map<number, number>();
    for (const width of widths) {
        const key = Math.round(width);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
}

/** One page, or two beside each other. With a cover the first page stands alone, so that page 2 is a left page. */
export type PageSpread = 'one' | 'two' | 'cover';

/** Above this a page is only larger, not easier to read. */
export const FIRST_ZOOM_LIMIT = 1.5;

/** Below this the text of two pages is too small to read. */
const PAIR_ZOOM = 0.7;

export function pairIsReadable(space: number, pageWidth: number, gap: number): boolean {
    return pageWidth > 0 && space / (2 * pageWidth + gap) >= PAIR_ZOOM;
}

/** The pages that stand in one row, by their index. */
export function pageRows(pageCount: number, spread: PageSpread): number[][] {
    const rows: number[][] = [];
    let index = 0;
    if (spread === 'cover' && pageCount) rows.push([index++]);
    const size = spread === 'one' ? 1 : 2;
    for (; index < pageCount; index += size) {
        rows.push(Array.from({ length: Math.min(size, pageCount - index) }, (_, step) => index + step));
    }
    return rows;
}
