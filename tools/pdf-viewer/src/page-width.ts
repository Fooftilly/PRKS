/** The width that most pages of the file have. Of several such widths it is the widest, so that every page of those fits. */
export function usualWidth(widths: readonly number[]): number {
    const counts = new Map<number, number>();
    for (const width of widths) {
        const key = Math.round(width);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
}
