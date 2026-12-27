/**
 * How new markup meets the markup of the same look that is already there.
 * Works on the corners of the lines, so turned pages and turned text need no
 * case of their own. Holds no state and imports nothing from EmbedPDF.
 */

type Point = { readonly x: number; readonly y: number };
export type Quad = { readonly upperLeft: Point; readonly upperRight: Point; readonly lowerLeft: Point; readonly lowerRight: Point };

export interface Marked<R> {
    ref: R;
    quads: readonly Quad[];
    commented: boolean;
}

export type JoinPlan<R> =
    | { kind: 'new' }
    /** The text is marked already, by this one annotation. */
    | { kind: 'inside'; ref: R }
    /** `ref` takes the text and the lines of `absorbed`, which go. */
    | { kind: 'extend'; ref: R; quads: Quad[]; absorbed: R[] };

/** Points: words side by side share an edge, and rounding moves it a little. */
const TOUCH = 0.5;

type Span = [number, number];
interface Frame {
    origin: Point;
    along: Point;
    across: Point;
}

const minus = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;

function unit(v: Point): Point | null {
    const length = Math.hypot(v.x, v.y);
    return length > 0 ? { x: v.x / length, y: v.y / length } : null;
}

function frameOf(quad: Quad): Frame | null {
    const along = unit(minus(quad.upperRight, quad.upperLeft));
    if (!along) return null;
    const down = minus(quad.lowerLeft, quad.upperLeft);
    const normal = { x: -along.y, y: along.x };
    return { origin: quad.upperLeft, along, across: dot(down, normal) < 0 ? { x: along.y, y: -along.x } : normal };
}

function spanOn(quad: Quad, frame: Frame, axis: Point): Span {
    const at = [quad.upperLeft, quad.upperRight, quad.lowerLeft, quad.lowerRight].map((point) => dot(minus(point, frame.origin), axis));
    return [Math.min(...at), Math.max(...at)];
}

const shared = (a: Span, b: Span) => Math.min(a[1], b[1]) - Math.max(a[0], b[0]);

/** The place of `quad` on the line of `frame`, or null on another line. Neighbouring lines can overlap a little in height. */
function onLine(quad: Quad, own: Quad, frame: Frame): Span | null {
    const direction = unit(minus(quad.upperRight, quad.upperLeft));
    if (!direction || Math.abs(dot(direction, frame.along)) < 0.99) return null;
    const a = spanOn(own, frame, frame.across);
    const b = spanOn(quad, frame, frame.across);
    return shared(a, b) >= Math.min(a[1] - a[0], b[1] - b[0]) / 2 ? spanOn(quad, frame, frame.along) : null;
}

/** Points of text both quads cover; negative for a gap, null for another line. */
function overlap(a: Quad, b: Quad): number | null {
    const frame = frameOf(a);
    const span = frame && onLine(b, a, frame);
    return frame && span ? shared(spanOn(a, frame, frame.along), span) : null;
}

const overlaps = (a: readonly Quad[], b: readonly Quad[]) => a.some((one) => b.some((other) => (overlap(one, other) ?? 0) > TOUCH));

function covers(marked: readonly Quad[], quad: Quad): boolean {
    const frame = frameOf(quad);
    if (!frame) return true;
    const [start, end] = spanOn(quad, frame, frame.along);
    let reached = start;
    const spans = marked.map((one) => onLine(one, quad, frame)).filter((span): span is Span => !!span).sort((a, b) => a[0] - b[0]);
    for (const span of spans) if (span[0] <= reached + TOUCH) reached = Math.max(reached, span[1]);
    return reached >= end - TOUCH;
}

function union(a: Quad, b: Quad): Quad {
    const frame = frameOf(a);
    if (!frame) return b;
    const wide = (axis: Point): Span => {
        const one = spanOn(a, frame, axis);
        const other = spanOn(b, frame, axis);
        return [Math.min(one[0], other[0]), Math.max(one[1], other[1])];
    };
    const [left, right] = wide(frame.along);
    const [top, bottom] = wide(frame.across);
    const at = (u: number, v: number): Point => ({
        x: frame.origin.x + frame.along.x * u + frame.across.x * v,
        y: frame.origin.y + frame.along.y * u + frame.across.y * v,
    });
    return { upperLeft: at(left, top), upperRight: at(right, top), lowerLeft: at(left, bottom), lowerRight: at(right, bottom) };
}

/** The lines of both, in reading order: `added` and `held` each are in it, and they share at least one line. */
function merged(held: readonly Quad[], added: readonly Quad[]): Quad[] {
    const out = [...held];
    let before: Quad[] = [];
    let last = -1;
    for (const quad of added) {
        const hits = out.flatMap((one, index) => ((overlap(one, quad) ?? -Infinity) >= -TOUCH ? [index] : []));
        const [first] = hits;
        if (first === undefined) {
            if (last < 0) before.push(quad);
            else out.splice(++last, 0, quad);
            continue;
        }
        const line = hits.reduce((sum, index) => union(sum, out[index]!), quad);
        for (const index of hits.slice(1).reverse()) out.splice(index, 1);
        out.splice(first, 1, ...before, line);
        last = first + before.length;
        before = [];
    }
    return [...before, ...out];
}

/**
 * What a selection on one page becomes. An annotation with a comment is never
 * absorbed: when the text reaches two of them, the second one stays as it is.
 */
export function planJoin<R>(selected: readonly Quad[], held: readonly Marked<R>[]): JoinPlan<R> {
    const around = held.find((one) => selected.every((quad) => covers(one.quads, quad)));
    if (around) return { kind: 'inside', ref: around.ref };
    const touched = held.filter((one) => overlaps(one.quads, selected));
    const target = touched.find((one) => one.commented) ?? touched[0];
    if (!target) return { kind: 'new' };
    const absorbed = touched.filter((one) => one !== target && !one.commented);
    const quads = absorbed.reduce((sum, one) => merged(sum, one.quads), merged(target.quads, selected));
    return { kind: 'extend', ref: target.ref, quads, absorbed: absorbed.map((one) => one.ref) };
}
