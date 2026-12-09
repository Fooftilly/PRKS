export interface PrksPassageSelection {
    /** The selected text of each page, in page order. */
    text: string[];
    /** Per page, each rectangle as two corners in the space annotations use. */
    pages: { pageIndex: number; rects: number[][] }[];
}

type Box = { origin: { x: number; y: number }; size: { width: number; height: number } };
type PageSelection = { pageIndex: number; rect: Box; segmentRects?: Box[] };

function corners(box: Box): number[] | null {
    const { x, y } = box.origin;
    const { width, height } = box.size;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    return [x, y, x + width, y + height];
}

/** What the host needs to save a text selection as a Passage; null when there is nothing to save. */
export function passageSelection(formatted: readonly PageSelection[], text: unknown): PrksPassageSelection | null {
    if (!Array.isArray(text) || !text.some((part) => typeof part === 'string' && part.trim())) return null;
    const pages: PrksPassageSelection['pages'] = [];
    for (const item of formatted) {
        const segments = (item.segmentRects || []).map(corners).filter((rect) => rect !== null);
        const rects = segments.length ? segments : [corners(item.rect)].filter((rect) => rect !== null);
        if (rects.length) pages.push({ pageIndex: item.pageIndex, rects });
    }
    if (!pages.length) return null;
    return { text: text.map((part) => (typeof part === 'string' ? part : '')), pages };
}

export interface PrksTextSlice {
    pageIndex: number;
    charIndex: number;
    charCount: number;
}

type Glyph = { x: number; y: number; width: number; height: number };
type PageGeometry = { runs: { charStart: number; glyphs: Glyph[] }[] };

/**
 * The characters of a page whose centre lies in one of the rectangles, as
 * slices of consecutive characters in text order. Each rectangle is two
 * corners in the space annotations use.
 */
export function textSlicesUnder(
    pageIndex: number,
    geometry: PageGeometry | null | undefined,
    rects: readonly unknown[],
): PrksTextSlice[] {
    const boxes = rects.filter(
        (rect): rect is number[] => Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite),
    );
    if (!geometry || !boxes.length) return [];
    const under: number[] = [];
    for (const run of geometry.runs) {
        run.glyphs.forEach((glyph, offset) => {
            const x = glyph.x + glyph.width / 2;
            const y = glyph.y + glyph.height / 2;
            if (boxes.some((box) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])) {
                under.push(run.charStart + offset);
            }
        });
    }
    under.sort((a, b) => a - b);
    const slices: PrksTextSlice[] = [];
    for (const index of under) {
        const last = slices[slices.length - 1];
        if (last && index < last.charIndex + last.charCount) continue;
        if (last && index === last.charIndex + last.charCount) last.charCount += 1;
        else slices.push({ pageIndex, charIndex: index, charCount: 1 });
    }
    return slices;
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

type Point = { x: number; y: number };

/** One region drag. Only the pointer that started it, on the page where it started, moves, ends or cancels it. */
export type RegionDrag = ReturnType<typeof regionDrag>;

export function regionDrag() {
    let drag: { id: number; page: number | undefined; from: Point } | null = null;
    const own = (id: number, page: number | undefined) => drag !== null && drag.id === id && drag.page === page;
    return {
        down(id: number, at: Point, page?: number): boolean {
            if (drag) return false;
            drag = { id, page, from: at };
            return true;
        },
        move(id: number, at: Point, page?: number): { from: Point; to: Point } | null {
            return own(id, page) && drag ? { from: drag.from, to: at } : null;
        },
        up(id: number, at: Point, page?: number): { from: Point; to: Point } | null {
            if (!own(id, page) || !drag) return null;
            const from = drag.from;
            drag = null;
            return { from, to: at };
        },
        cancel(id: number, page?: number): boolean {
            if (!own(id, page)) return false;
            drag = null;
            return true;
        },
        /** Ends the drag that started on `page`: that page left, so its pointer's release never comes. */
        release(page: number): boolean {
            if (!drag || drag.page !== page) return false;
            drag = null;
            return true;
        },
        reset() {
            drag = null;
        },
    };
}

type ReadText = (done: (text: unknown) => void, failed: () => void) => void;

/** The host answers true once the capture waits in the durable queue. */
export type CaptureAnswer = boolean | Promise<boolean> | void;

/**
 * The host hears the activation before the text is read, so the capture keeps the state the host held then. The
 * answer saves the selection once it is read.
 */
export type CaptureStart = () => ((selection: PrksPassageSelection | null) => CaptureAnswer) | null | void;

function placeKey(selection: readonly PageSelection[]): string {
    return JSON.stringify(selection.map((item) => [item.pageIndex, item.rect.origin, item.rect.size]));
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
        settle: (saved: boolean) => void = () => undefined,
    ): boolean {
        if (busy) return false;
        const deliver = start();
        if (typeof deliver !== 'function') return false;
        busy = true;
        onBusy(true);
        const finish = (saved: unknown) => {
            busy = false;
            onBusy(false);
            settle(saved === true);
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
    getSelectedText(): { wait(done: (text: string[]) => void, failed: (error: unknown) => void): void };
    getFormattedSelection(): PageSelection[] | null | undefined;
    clear(): void;
}

/**
 * Hands the selection to the host through `capture`, so the menu runs one capture at a time. The selection clears
 * only once saved, and only while the user has not selected other text since.
 */
export function captureSelection(
    capture: ReturnType<typeof oneCaptureAtATime>,
    scope: SelectionScope,
    formatted: readonly PageSelection[],
    start: CaptureStart,
): boolean {
    return capture(
        (done, failed) => scope.getSelectedText().wait(done, failed),
        formatted,
        start,
        (saved) => {
            if (saved && sameSelection(scope.getFormattedSelection() || [], formatted)) scope.clear();
        },
    );
}
