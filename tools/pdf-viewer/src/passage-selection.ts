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
