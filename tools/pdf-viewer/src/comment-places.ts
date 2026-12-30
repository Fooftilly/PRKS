import type { EngineRecord } from './annotation-model';
import type { PrksAnnotation, PrksCommentPlaces } from './types';

type Rect = { x: number; y: number; width: number; height: number };

/** An annotation that the margin shows, with the first line that it marks and all that it marks, in page space. */
export interface Commented<Page> {
    page: Page;
    line: Rect;
    rect: Rect;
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

/**
 * The places of the comments on the pages in view. The one
 * being written is in it on every page and without a comment too.
 */
export function placesOf<Page>(
    listed: readonly Commented<Page>[],
    writtenId: string,
    view: { isVisible: (page: Page) => boolean; toViewport: (page: Page, rect: Rect) => Rect | null },
) {
    return listed.flatMap(({ page, line, rect, annotation }) => {
            if (annotation.id !== writtenId && (!hasComment(annotation) || !view.isVisible(page))) return [];
            const at = view.toViewport(page, line);
            const all = view.toViewport(page, rect);
            const ink = inkOf((annotation.raw as { color?: unknown } | undefined)?.color);
            return at && all ? [{ annotation, ink, top: at.y, bottom: at.y + at.height, end: all.y + all.height, right: at.x + at.width }] : [];
        });
}

/** Draws a line from each marked text to the right edge of the pages, where the margin takes it over. */
export function drawCommentLines(svg: SVGSVGElement, { places, selectedId }: PrksCommentPlaces) {
    while (svg.childElementCount > places.length) svg.lastElementChild?.remove();
    places.forEach(({ annotation, path, ink }, index) => {
        const line = svg.children[index] ?? svg.appendChild(document.createElementNS(svg.namespaceURI as 'http://www.w3.org/2000/svg', 'path'));
        line.setAttribute('d', path);
        (line as SVGPathElement).style.stroke = ink;
        line.toggleAttribute('data-selected', annotation.id === selectedId);
    });
}
