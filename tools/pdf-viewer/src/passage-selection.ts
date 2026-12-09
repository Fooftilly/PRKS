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

type ReadText = (done: (text: unknown) => void, failed: () => void) => void;

/** The host answers true once the capture waits in the durable queue. */
export type CaptureAnswer = boolean | Promise<boolean> | void;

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
        deliver: (selection: PrksPassageSelection | null) => CaptureAnswer,
        settle: (saved: boolean) => void = () => undefined,
    ): boolean {
        if (busy) return false;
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
