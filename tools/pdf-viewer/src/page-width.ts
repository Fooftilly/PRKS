/** The width that most pages of the file have, or null when no width is the most common one. */
export function usualWidth(widths: readonly number[]): number | null {
    const counts = new Map<number, number>();
    for (const width of widths) {
        const key = Math.round(width);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (!ranked.length || (ranked.length > 1 && ranked[0][1] === ranked[1][1])) return null;
    return ranked[0][0];
}
