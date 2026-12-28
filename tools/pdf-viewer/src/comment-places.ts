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
    return listed
        .flatMap(({ page, line, annotation }) => {
            if (annotation.id !== selectedId && (!hasComment(annotation) || !view.isVisible(page))) return [];
            const at = view.toViewport(page, line);
            return at ? [{ annotation, top: at.y, bottom: at.y + at.height, right: at.x + at.width }] : [];
        })
        .sort((a, b) => a.annotation.pageIndex - b.annotation.pageIndex || a.top - b.top || a.right - b.right);
}

/** Draws a line from each marked text to the right edge of the pages, where the margin takes it over. */
export function drawCommentLines(svg: SVGSVGElement, { places, selectedId }: PrksCommentPlaces) {
    while (svg.childElementCount > places.length) svg.lastElementChild?.remove();
    places.forEach(({ annotation, bottom, right }, index) => {
        const line = svg.children[index] ?? svg.appendChild(document.createElementNS(svg.namespaceURI as 'http://www.w3.org/2000/svg', 'path'));
        line.setAttribute('d', `M${right} ${bottom}H20000`);
        (line as SVGPathElement).style.color = String((annotation.raw as { color?: unknown }).color || '#475569');
        line.toggleAttribute('data-selected', annotation.id === selectedId);
    });
}
