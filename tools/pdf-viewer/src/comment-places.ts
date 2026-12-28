import type { EngineRecord } from './annotation-model';
import type { PrksAnnotation, PrksCommentPlaces } from './types';

type Rect = { x: number; y: number; width: number; height: number };

/** An annotation that the margin shows, with the first line that it marks, in page space. */
export interface Commented<Page> {
    page: Page;
    line: Rect;
    annotation: PrksAnnotation;
}

/** The first marked line: a highlight of a paragraph starts there, and so does its comment. */
export function firstLine(record: Pick<EngineRecord, 'rect' | 'quadPoints'>): Rect {
    const quad = record.quadPoints?.[0];
    if (!quad) return record.rect;
    const corners = [quad.upperLeft, quad.upperRight, quad.lowerLeft, quad.lowerRight];
    const xs = corners.map(({ x }) => x);
    const ys = corners.map(({ y }) => y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Text on the page itself (free text), links and form fields hold no comment on it. */
export function takesComment(type: number): boolean {
    return type === 1 || (type >= 4 && type <= 15);
}

export function hasComment(annotation: Pick<PrksAnnotation, 'comment'>): boolean {
    return !!annotation.comment.trim();
}

const INKS: Readonly<Record<string, string>> = {
    '#ffcd45': '#92400e',
    '#86efac': '#166534',
    '#93c5fd': '#1e40af',
    '#f9a8d4': '#9d174d',
    '#fdba74': '#c2410c',
    '#c4b5fd': '#5b21b6',
    '#5eead4': '#115e59',
    '#fca5a5': '#991b1b',
    '#d9f99d': '#3f6212',
    '#cbd5e1': '#475569',
};

/** The dark form of a highlight color, for thin lines on a white page. */
export function inkOf(color: unknown): string {
    const own = String(color || '#475569').toLowerCase();
    return INKS[own] ?? `color-mix(in srgb, ${own} 55%, #0f172a)`;
}

/** The space between two lines that would otherwise run on top of each other. */
const LANE = 3;

type Spot = { top: number; bottom: number; right: number };

/** From top to bottom, and from left to right in one line of text. */
function inReadingOrder<Place extends Spot>(places: readonly Place[]): Place[][] {
    const rows: Place[][] = [];
    for (const place of [...places].sort((a, b) => a.top + a.bottom - b.top - b.bottom || a.right - b.right)) {
        const row = rows.at(-1);
        const first = row?.[0];
        const shared = first ? Math.min(first.bottom, place.bottom) - Math.max(first.top, place.top) : 0;
        if (row && first && shared > Math.min(first.bottom - first.top, place.bottom - place.top) / 2) row.push(place);
        else rows.push([place]);
    }
    return rows.map((row) => row.sort((a, b) => a.right - b.right));
}

/**
 * The last mark of a text line sends its line out below the text. The marks
 * before it send theirs out above the text, because their cards stand higher:
 * so the lines neither cover nor cross each other.
 */
function withLanes<Place extends Spot>(places: readonly Place[]): (Place & { lane: number })[] {
    const laid = inReadingOrder(places).flatMap((row) =>
        row.map((place, index) => ({ ...place, lane: index === row.length - 1 ? place.bottom : place.top })),
    );
    for (let index = laid.length - 2; index >= 0; index -= 1) {
        laid[index].lane = Math.min(laid[index].lane, laid[index + 1].lane - LANE);
    }
    return laid;
}

/**
 * The places of the comments on the pages in view, from top to bottom. The
 * selected annotation is in it on every page and without a comment too: its
 * comment is being written.
 */
export function placesOf<Page>(
    listed: readonly Commented<Page>[],
    selectedId: string,
    view: { isVisible: (page: Page) => boolean; toViewport: (page: Page, rect: Rect) => Rect | null },
): PrksCommentPlaces['places'] {
    return withLanes(listed.flatMap(({ page, line, annotation }) => {
            if (annotation.id !== selectedId && (!hasComment(annotation) || !view.isVisible(page))) return [];
            const at = view.toViewport(page, line);
            const ink = inkOf((annotation.raw as { color?: unknown } | undefined)?.color);
            return at ? [{ annotation, ink, top: at.y, bottom: at.y + at.height, right: at.x + at.width }] : [];
        }));
}

/** Draws a line from each marked text to the right edge of the pages, where the margin takes it over. */
export function drawCommentLines(svg: SVGSVGElement, { places, selectedId }: PrksCommentPlaces) {
    while (svg.childElementCount > places.length) svg.lastElementChild?.remove();
    places.forEach(({ annotation, top, bottom, right, lane, ink }, index) => {
        const line = svg.children[index] ?? svg.appendChild(document.createElementNS(svg.namespaceURI as 'http://www.w3.org/2000/svg', 'path'));
        const from = Math.abs(lane - top) < Math.abs(lane - bottom) ? top : bottom;
        line.setAttribute('d', `M${right} ${from}L${right + Math.abs(lane - from)} ${lane}H20000`);
        (line as SVGPathElement).style.stroke = ink;
        line.toggleAttribute('data-selected', annotation.id === selectedId);
    });
}
