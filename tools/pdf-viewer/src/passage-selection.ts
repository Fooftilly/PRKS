export interface PrksPassageSelection {
    /** The selected text as it is read. */
    text: string;
    /** Per page, each rectangle as two corners in the space annotations use. */
    pages: { pageIndex: number; rects: number[][] }[];
}

type Box = { origin: { x: number; y: number }; size: { width: number; height: number } };
export type PageSelection = { pageIndex: number; rect: Box; segmentRects?: Box[] };

function corners(box: Box): number[] | null {
    const { x, y } = box.origin;
    const { width, height } = box.size;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    return [x, y, x + width, y + height];
}

/** What the host needs to save a text selection as a Passage; null when there is nothing to save. */
export function passageSelection(formatted: readonly PageSelection[], text: unknown): PrksPassageSelection | null {
    if (typeof text !== 'string' || !text.trim()) return null;
    const pages: PrksPassageSelection['pages'] = [];
    for (const item of formatted) {
        const segments = (item.segmentRects || []).map(corners).filter((rect) => rect !== null);
        const rects = segments.length ? segments : [corners(item.rect)].filter((rect) => rect !== null);
        if (rects.length) pages.push({ pageIndex: item.pageIndex, rects });
    }
    if (!pages.length) return null;
    return { text, pages };
}

type Quad = {
    upperLeft: { x: number; y: number };
    upperRight: { x: number; y: number };
    lowerLeft: { x: number; y: number };
    lowerRight: { x: number; y: number };
};

/**
 * The characters of a page whose centre lies in one of the rectangles, as
 * ranges of consecutive characters in text order. Each rectangle is two
 * corners in the space annotations use.
 */
export function charRangesUnder(
    charCount: number,
    charQuad: (index: number) => Quad | null,
    rects: readonly unknown[],
): { start: number; count: number }[] {
    const boxes = rects.filter(
        (rect): rect is number[] => Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite),
    );
    const ranges: { start: number; count: number }[] = [];
    if (!boxes.length || !(charCount > 0)) return ranges;
    for (let index = 0; index < charCount; index += 1) {
        const quad = charQuad(index);
        if (!quad) continue;
        const x = (quad.upperLeft.x + quad.upperRight.x + quad.lowerLeft.x + quad.lowerRight.x) / 4;
        const y = (quad.upperLeft.y + quad.upperRight.y + quad.lowerLeft.y + quad.lowerRight.y) / 4;
        if (!boxes.some((box) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])) continue;
        const last = ranges[ranges.length - 1];
        if (last && index === last.start + last.count) last.count += 1;
        else ranges.push({ start: index, count: 1 });
    }
    return ranges;
}

/** A Passage on one page, for the reader to mark. Each rectangle is two corners in the space annotations use. */
export interface PrksPassageMarker {
    id: string;
    pageIndex: number;
    rects: readonly unknown[];
}

export interface PrksPassageMarkerBox {
    id: string;
    /** Parts of the page, in percent. */
    left: number;
    top: number;
    width: number;
    height: number;
}

/** The marks of one page as parts of the page, so they follow the zoom. */
export function markerBoxes(
    markers: readonly PrksPassageMarker[] | null | undefined,
    pageIndex: number,
    size: { width: number; height: number } | null | undefined,
): PrksPassageMarkerBox[] {
    if (!markers || !size || !(size.width > 0) || !(size.height > 0)) return [];
    const boxes: PrksPassageMarkerBox[] = [];
    for (const marker of markers) {
        if (!marker || marker.pageIndex !== pageIndex || !Array.isArray(marker.rects)) continue;
        for (const rect of marker.rects) {
            if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) continue;
            const x0 = Math.max(0, Math.min(rect[0], rect[2]));
            const y0 = Math.max(0, Math.min(rect[1], rect[3]));
            const x1 = Math.min(size.width, Math.max(rect[0], rect[2]));
            const y1 = Math.min(size.height, Math.max(rect[1], rect[3]));
            if (x1 <= x0 || y1 <= y0) continue;
            boxes.push({
                id: marker.id,
                left: (x0 / size.width) * 100,
                top: (y0 / size.height) * 100,
                width: ((x1 - x0) / size.width) * 100,
                height: ((y1 - y0) / size.height) * 100,
            });
        }
    }
    return boxes;
}

export interface PrksPassageRegion {
    pageIndex: number;
    /** Two corners in the space annotations use. */
    rect: number[];
}

const REGION_MIN_PX = 4;

/**
 * The rectangle a user dragged on a page, in page units. `shown` is the size
 * of the page on screen, in the units of the two points. Null for a click.
 */
export function regionRect(
    from: { x: number; y: number },
    to: { x: number; y: number },
    shown: { width: number; height: number },
    size: { width: number; height: number } | null | undefined,
): number[] | null {
    if (!size || !(size.width > 0) || !(size.height > 0) || !(shown.width > 0) || !(shown.height > 0)) return null;
    const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));
    const x0 = clamp(Math.min(from.x, to.x), shown.width);
    const x1 = clamp(Math.max(from.x, to.x), shown.width);
    const y0 = clamp(Math.min(from.y, to.y), shown.height);
    const y1 = clamp(Math.max(from.y, to.y), shown.height);
    if (x1 - x0 < REGION_MIN_PX || y1 - y0 < REGION_MIN_PX) return null;
    const fx = size.width / shown.width;
    const fy = size.height / shown.height;
    return [x0 * fx, y0 * fy, x1 * fx, y1 * fy];
}

type ReadText = (done: (text: unknown) => void, failed: () => void) => void;

/** What the menu shows at the selection after a capture, and after each action that answers with another one. */
export interface CaptureNotice {
    message: string;
    actions: readonly { label: string; run: () => CaptureNotice | null | Promise<CaptureNotice | null> }[];
}

/** The host answers once the capture waits in the durable queue: true clears the selection, a notice stays at it. */
export type CaptureAnswer = boolean | CaptureNotice | Promise<boolean | CaptureNotice> | void;

/**
 * The host hears the activation before the text is read, so the capture keeps the state the host held then. The
 * answer saves the selection once it is read.
 */
export type CaptureStart = () => ((selection: PrksPassageSelection | null) => CaptureAnswer) | null | void;

/** Each line counts: more words of the last line can leave the outer box as it is. */
export function placeKey(selection: readonly PageSelection[]): string {
    return JSON.stringify(selection.map((item) => [item.pageIndex, item.segmentRects]));
}

/** Whether the document still holds the selection that was captured. */
export function sameSelection(current: readonly PageSelection[], captured: readonly PageSelection[]): boolean {
    return current.length > 0 && placeKey(current) === placeKey(captured);
}

/**
 * Save as Passage reads the selected text before it hands the selection over. A second activation before the host
 * answers would save the same words twice. The host hears null when nothing can be saved, so it can say why.
 */
export function oneCaptureAtATime(onBusy: (busy: boolean) => void = () => undefined) {
    let busy = false;
    return function capture(
        read: ReadText,
        formatted: readonly PageSelection[],
        start: CaptureStart,
        settle: (saved: boolean | CaptureNotice) => void = () => undefined,
    ): boolean {
        if (busy) return false;
        const deliver = start();
        if (typeof deliver !== 'function') return false;
        busy = true;
        onBusy(true);
        const finish = (saved: unknown) => {
            busy = false;
            onBusy(false);
            settle(saved === true || (saved !== null && typeof saved === 'object' && (saved as CaptureNotice)));
        };
        const hand = (selection: PrksPassageSelection | null) => {
            let answer: CaptureAnswer;
            try {
                answer = deliver(selection);
            } catch {
                finish(false);
                return;
            }
            Promise.resolve(answer).then(finish, () => finish(false));
        };
        read(
            (text) => hand(passageSelection(formatted, text)),
            () => hand(null),
        );
        return true;
    };
}

/** The part of the selection plugin's document scope that a capture uses. */
export interface SelectionScope {
    getSelectedText(): { wait(done: (text: string) => void, failed: (error: unknown) => void): void };
    getFormattedSelection(): PageSelection[] | null | undefined;
    clear(): void;
}

/**
 * Hands the selection to the host through `capture`, so the menu runs one capture at a time. The selection clears
 * only once saved, and only while the user has not selected other text since. A notice keeps it: `noted` shows it.
 */
export function captureSelection(
    capture: ReturnType<typeof oneCaptureAtATime>,
    scope: SelectionScope,
    formatted: readonly PageSelection[],
    start: CaptureStart,
    noted: (notice: CaptureNotice) => void = () => undefined,
): boolean {
    return capture(
        (done, failed) => scope.getSelectedText().wait(done, failed),
        formatted,
        start,
        (saved) => {
            if (!saved || !sameSelection(scope.getFormattedSelection() || [], formatted)) return;
            if (saved === true) scope.clear();
            else noted(saved);
        },
    );
}
