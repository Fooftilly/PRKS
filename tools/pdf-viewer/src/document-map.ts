import type { OutlineNode } from './outline';

/** Fewer pages than this are in one look without a map. */
export const MAP_MIN_PAGES = 10;
/** A mark is this high with its gap. Marks that are nearer than this are joined, so that each one can be hit. */
export const MARK_STEP = 6;
/** The heights that the style sheet gives a mark and a result of Find. */
export const MARK_PX = 5;
export const RESULT_PX = 2;
/** The least height that the style sheet gives the frame of the view. */
export const VIEW_PX = 8;

export type Chapter = { title: string; from: number; to: number };
export type Joined<Item> = { at: number; items: readonly Item[] };

/**
 * The blocks of the first outline level, by the place in the file and not by
 * their order in the outline. `placeOf` gives a place from 0 to 1.
 */
export function chaptersOf(nodes: readonly OutlineNode[], placeOf: (pageIndex: number, top: number) => number | null): Chapter[] {
    const starts = nodes
        .flatMap(({ title, pageIndex, top }) => {
            const from = pageIndex === null ? null : placeOf(pageIndex, top ?? 0);
            return from === null ? [] : [{ title, from }];
        })
        .sort((a, b) => a.from - b.from);
    return starts.map(({ title, from }, at) => ({ title, from, to: starts[at + 1]?.from ?? 1 }));
}

export function chapterAt(chapters: readonly Chapter[], place: number): Chapter | null {
    return chapters.filter(({ from }) => from <= place).at(-1) ?? null;
}

/**
 * The page at a height of the file. Pages of a spread can end at different
 * heights: the one that reaches the place counts. Below them all it is the longest.
 */
export function pageAt(boxes: readonly ({ y: number; height: number } | null)[], y: number): number {
    let found = 0;
    let least = Infinity;
    boxes.forEach((box, index) => {
        if (!box || box.y > y) return;
        const missing = Math.max(0, y - box.y - box.height);
        if (missing > least) return;
        least = missing;
        found = index;
    });
    return found;
}

/**
 * Joins what stands at the same place of a map that is `height` pixels high.
 * `at` of the result is in pixels, and a mark `thick` pixels high ends inside the map.
 */
export function joinMarks<Item extends { at: number }>(marks: readonly Item[], height: number, thick: number): Joined<Item>[] {
    const joined: { at: number; items: Item[] }[] = [];
    for (const mark of [...marks].sort((a, b) => a.at - b.at)) {
        const at = Math.max(0, Math.min(mark.at * height, height - thick));
        const last = joined.at(-1);
        if (last && at - last.at < MARK_STEP) last.items.push(mark);
        else joined.push({ at, items: [mark] });
    }
    return joined;
}

/** The mark under the pointer, by its middle: `at` is the upper edge of a mark that is `thick` pixels high. */
export function markAt<Item>(joined: readonly Joined<Item>[], y: number, thick: number): Joined<Item> | null {
    let nearest: Joined<Item> | null = null;
    let least = MARK_STEP;
    for (const mark of joined) {
        const away = Math.abs(mark.at + thick / 2 - y);
        if (away > least) continue;
        least = away;
        nearest = mark;
    }
    return nearest;
}

/** The colors of a joined mark side by side, each as wide as its share. */
export function markColors(colors: readonly string[]): string {
    const counts = new Map<string, number>();
    for (const color of colors) counts.set(color, (counts.get(color) ?? 0) + 1);
    if (counts.size === 1) return colors[0]!;
    let from = 0;
    const stops = [...counts].map(([color, count]) => {
        const to = from + (count / colors.length) * 100;
        const stop = `${color} ${from.toFixed(1)}% ${to.toFixed(1)}%`;
        from = to;
        return stop;
    });
    return `linear-gradient(to right, ${stops.join(', ')})`;
}
