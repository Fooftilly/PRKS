type KeyPress = { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean };

const STEP_PX = 60;
/** The part of the old screen that stays in view, so the reader finds the line again. */
const KEPT_SHARE = 0.1;

/** Where a reading key moves the pages: to an end, or by screen pixels. Null for any other key. */
export function readingKeyMove(press: KeyPress, viewHeight: number): 'first' | 'last' | { x: number; y: number } | null {
    if (press.ctrlKey || press.altKey || press.metaKey) return null;
    const screen = Math.max(STEP_PX, viewHeight * (1 - KEPT_SHARE));
    if (press.key === ' ') return { x: 0, y: press.shiftKey ? -screen : screen };
    if (press.shiftKey) return null;
    switch (press.key) {
        case 'ArrowUp':
            return { x: 0, y: -STEP_PX };
        case 'ArrowDown':
            return { x: 0, y: STEP_PX };
        case 'ArrowLeft':
            return { x: -STEP_PX, y: 0 };
        case 'ArrowRight':
            return { x: STEP_PX, y: 0 };
        case 'PageUp':
            return { x: 0, y: -screen };
        case 'PageDown':
            return { x: 0, y: screen };
        case 'Home':
            return 'first';
        case 'End':
            return 'last';
        default:
            return null;
    }
}

/** The place in the list of highlight colors that a digit names, or -1. Shift is allowed: some keyboards need it for a digit. */
export function meaningKey(press: KeyPress): number {
    return !press.ctrlKey && !press.altKey && !press.metaKey && /^[1-9]$/.test(press.key) ? Number(press.key) - 1 : -1;
}

/** Alt with an arrow, as in a browser: the place before or after a jump. */
export function placeStep(press: KeyPress): 'back' | 'forward' | null {
    if (!press.altKey || press.ctrlKey || press.metaKey || press.shiftKey) return null;
    if (press.key === 'ArrowLeft') return 'back';
    return press.key === 'ArrowRight' ? 'forward' : null;
}
