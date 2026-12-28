/**
 * The way of the lines from the marked texts to the margin. A line runs in the
 * gap between two rows of text, so it never strikes out letters. In the next
 * column the rows stand at other heights: there it changes to the nearest gap.
 */

type Box = { x: number; y: number; width: number; height: number };

/** One row of text in one column: how far its letters reach, not the height of its font. */
export interface TextRow {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

type Glyph = { loose: Box; tight?: Box; space?: true; empty?: true };

/** The structural part of the engine's text runs that the rows need. */
export interface TextRun {
    glyphs: readonly unknown[];
    /** Only turned text has it. No line can follow its rows. */
    rotation?: number;
}

type OpenRow = TextRow & { cellTop: number; cellBottom: number };

/** In row heights: a wider gap is a gutter, a narrower one is a space between words. */
const GUTTER = 1.2;

function sameRow(a: OpenRow, b: OpenRow): boolean {
    const heights = [a.cellBottom - a.cellTop, b.cellBottom - b.cellTop];
    const shared = Math.min(a.cellBottom, b.cellBottom) - Math.max(a.cellTop, b.cellTop);
    const apart = Math.max(a.left, b.left) - Math.min(a.right, b.right);
    return shared > Math.min(...heights) / 2 && apart < GUTTER * Math.max(...heights);
}

function widen(row: OpenRow, by: OpenRow): void {
    row.left = Math.min(row.left, by.left);
    row.right = Math.max(row.right, by.right);
    row.top = Math.min(row.top, by.top);
    row.bottom = Math.max(row.bottom, by.bottom);
    row.cellTop = Math.min(row.cellTop, by.cellTop);
    row.cellBottom = Math.max(row.cellBottom, by.cellBottom);
}

export function textRows(runs: readonly TextRun[]): TextRow[] {
    const parts: OpenRow[] = [];
    for (const { glyphs, rotation } of runs) {
        if (rotation !== undefined) continue;
        for (const { loose, tight, space, empty } of glyphs as readonly Glyph[]) {
            if (space || empty || !tight || !(tight.width > 0 && tight.height > 0)) continue;
            const letter = {
                left: tight.x, right: tight.x + tight.width, top: tight.y, bottom: tight.y + tight.height,
                cellTop: loose.y, cellBottom: loose.y + loose.height,
            };
            const last = parts.at(-1);
            if (last && sameRow(last, letter)) widen(last, letter);
            else parts.push(letter);
        }
    }
    // The parts of one row can come at different places of the file.
    const rows: OpenRow[] = [];
    for (const part of parts.sort((a, b) => a.left - b.left)) {
        const row = rows.find((other) => sameRow(other, part));
        if (row) widen(row, part);
        else rows.push(part);
    }
    return rows.map(({ left, right, top, bottom }) => ({ left, right, top, bottom }));
}

export interface Mark {
    top: number;
    bottom: number;
    right: number;
}

type Gap = { top: number; bottom: number; right: number; passes: Pass[]; laid: boolean };
type Pass = { way: Way<Mark>; at: number; gap: Gap; from: number; y: number };
type Way<Place extends Mark> = {
    mark: Place;
    index: number;
    /** The last marks of a row leave below the text, the others leave above it. */
    below: boolean;
    passes: Pass[];
    lane: number;
};

/** The space between two lines in one gap, if the gap has it. */
const STEP = 3;
const MIN_STEP = 2;
/** The width of a line: closer, two lines would lie on each other. */
const TOUCH = 1.5;

const middle = ({ top, bottom }: { top: number; bottom: number }) => (top + bottom) / 2;
const heightOf = ({ top, bottom }: { top: number; bottom: number }) => bottom - top;

/** From top to bottom, and from left to right in one row. */
function readingRows<Place extends Mark>(marks: readonly Place[]): Place[][] {
    const rows: Place[][] = [];
    for (const mark of [...marks].sort((a, b) => middle(a) - middle(b) || a.right - b.right)) {
        const row = rows.at(-1);
        const first = row?.[0];
        const shared = first ? Math.min(first.bottom, mark.bottom) - Math.max(first.top, mark.top) : 0;
        if (row && first && shared > Math.min(heightOf(first), heightOf(mark)) / 2) row.push(mark);
        else rows.push([mark]);
    }
    return rows.map((row) => row.sort((a, b) => a.right - b.right));
}

/** The gaps between the rows. Two rows that stand together share the gap between them. */
function gapsOf(rows: readonly TextRow[]) {
    const known = new Map<string, Gap>();
    const near = (row: TextRow, down: boolean): TextRow | null => {
        let found: TextRow | null = null;
        for (const other of rows) {
            const away = (middle(other) - middle(row)) * (down ? 1 : -1);
            if (away <= heightOf(row) / 2 || Math.min(row.right, other.right) <= Math.max(row.left, other.left)) continue;
            if (!found || away < (middle(found) - middle(row)) * (down ? 1 : -1)) found = other;
        }
        const space = found && (down ? found.top - row.bottom : row.top - found.bottom);
        return space !== null && space < heightOf(row) ? found : null;
    };
    return (row: TextRow, down: boolean): Gap => {
        const other = near(row, down);
        const [upper, lower] = down ? [row, other] : [other, row];
        const key = `${upper ? rows.indexOf(upper) : ''}|${lower ? rows.indexOf(lower) : ''}`;
        let gap = known.get(key);
        if (!gap) {
            const open = 0.4 * heightOf(row);
            const top = upper ? upper.bottom : row.top - open;
            const bottom = lower ? lower.top : row.bottom + open;
            gap = { top, bottom, right: Math.max(row.right, other?.right ?? row.right), passes: [], laid: false };
            known.set(key, gap);
        }
        return gap;
    };
}

function rowOf({ top, bottom, right }: Mark, rows: readonly TextRow[]): TextRow | null {
    let best: TextRow | null = null;
    let most = 0;
    for (const row of rows) {
        if (row.left >= right || row.right < right - heightOf(row)) continue;
        const shared = Math.min(row.bottom, bottom) - Math.max(row.top, top);
        if (shared > most) [best, most] = [row, shared];
    }
    return best;
}

/** The gaps that the line of a mark goes through, column by column. */
function pass(way: Way<Mark>, rows: readonly TextRow[], gapAt: (row: TextRow, down: boolean) => Gap): void {
    const { mark } = way;
    const enter = (gap: Gap, from: number) => {
        const next: Pass = { way, at: way.passes.length, gap, from, y: middle(gap) };
        gap.passes.push(next);
        way.passes.push(next);
    };
    const own = rowOf(mark, rows);
    let y = way.lane;
    let right = mark.right;
    if (own) {
        const gap = gapAt(own, way.below);
        enter(gap, right);
        y = middle(gap);
        right = Math.max(right, gap.right);
    }
    for (;;) {
        let next: TextRow | null = null;
        for (const row of rows) {
            const reach = heightOf(row) / 2;
            if (row.left > right && y > row.top - reach && y < row.bottom + reach && (!next || row.left < next.left)) next = row;
        }
        if (!next) return;
        const [above, below] = [gapAt(next, false), gapAt(next, true)];
        const gap = Math.abs(middle(above) - y) < Math.abs(middle(below) - y) ? above : below;
        enter(gap, next.left);
        y = middle(gap);
        right = Math.max(next.right, gap.right);
    }
}

/** Where a line comes into a gap: from the text above it, along it, or from the text below it. */
const side = ({ way, at }: Pass) => (at ? 0 : way.below ? -1 : 1);

function layGap(gap: Gap): void {
    if (gap.laid) return;
    gap.laid = true;
    const before = ({ way, at }: Pass): number => {
        if (!at) return 0;
        layGap(way.passes[at - 1].gap);
        return way.passes[at - 1].y;
    };
    const lines = gap.passes
        .map((line) => ({ line, before: before(line) }))
        .sort((a, b) => side(a.line) - side(b.line) || a.before - b.before
            // Coming down, the mark on the left takes the lowest line, so that the next ones do not cross it.
            || (a.line.way.index - b.line.way.index) * (side(a.line) || 1));
    const step = Math.min(STEP, Math.max(TOUCH, heightOf(gap) / lines.length));
    lines.forEach(({ line }, index) => {
        line.y = middle(gap) + (index - (lines.length - 1) / 2) * step;
    });
}

function pathOf({ mark, passes, lane, below }: Way<Mark>, edge: number): string {
    const from = below ? mark.bottom : mark.top;
    let x = mark.right;
    let y = passes[0]?.y ?? lane;
    const parts: (string | number)[] = ['M', x];
    if (y < mark.top || y > mark.bottom) {
        // Straight along the end of the mark: a long slant would run through the next letters.
        const slant = Math.min(MIN_STEP, Math.abs(y - from));
        parts.push(from, 'L', x, y - Math.sign(y - from) * slant, 'L', x + slant, y);
        x += slant;
    } else parts.push(y);
    const turn = (at: number, to: number) => {
        if (to === y) return;
        const end = Math.max(at, x + Math.abs(to - y));
        parts.push('H', end - Math.abs(to - y), 'L', end, to);
        x = end;
        y = to;
    };
    for (const next of passes.slice(1)) turn(next.from, next.y);
    if (passes.length) turn(Math.max(x, edge) + STEP, lane);
    parts.push('H', 20000);
    return parts.join(' ');
}

/**
 * The lines of the marks between the rows of all pages in view, from top to bottom at the margin: `lane` is
 * the height at which each one gets there. No two of them lie on each other.
 */
export function layLines<Place extends Mark>(
    marks: readonly Place[],
    rows: readonly TextRow[],
): (Place & { lane: number; path: string })[] {
    let index = 0;
    const gapAt = gapsOf(rows);
    const above = (row: readonly Place[]): number => {
        const own = rowOf(row[0], rows);
        const room = own ? Math.floor(heightOf(gapAt(own, false)) / MIN_STEP) : row.length;
        return Math.min(row.length - 1, Math.max(room, Math.ceil(row.length / 2)));
    };
    const ways: Way<Place>[] = readingRows(marks).flatMap((row) => row.map((mark, at) => {
        const below = at >= above(row);
        return { mark, index: index++, below, passes: [], lane: below ? mark.bottom : Math.min(...row.map(({ top }) => top)) };
    }));
    for (const way of ways) pass(way, rows, gapAt);
    let edge = 0;
    for (const { passes } of ways) {
        const last = passes.at(-1);
        if (!last) continue;
        for (const { gap } of passes) layGap(gap);
        edge = Math.max(edge, last.gap.right);
    }
    for (const way of ways) way.lane = way.passes.at(-1)?.y ?? way.lane;
    ways.sort((a, b) => a.lane - b.lane || a.index - b.index);
    for (let at = ways.length - 2; at >= 0; at -= 1) {
        ways[at].lane = Math.min(ways[at].lane, ways[at + 1].lane - MIN_STEP);
    }
    return ways.map((way) => ({ ...way.mark, lane: way.lane, path: pathOf(way, edge) }));
}
