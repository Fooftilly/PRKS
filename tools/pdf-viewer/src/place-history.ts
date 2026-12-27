/** A spot in the file: the page the reader was on, and the point of the page that was in view. */
export type Place<View> = {
    pageIndex: number;
    view: View & { anchor: { pageIndex: number; fractionX: number; fractionY: number } };
};

const KEPT = 50;
/** Two places closer than this share of a page are one place. */
const NEAR = 0.02;

function same<View>(a: Place<View>, b: Place<View>): boolean {
    const from = a.view.anchor;
    const to = b.view.anchor;
    return (
        from.pageIndex === to.pageIndex &&
        Math.abs(from.fractionX - to.fractionX) < NEAR &&
        Math.abs(from.fractionY - to.fractionY) < NEAR
    );
}

/** The places that jumps left, so that the reader can go back to them and forward again. */
export class PlaceHistory<View> {
    private back: Place<View>[] = [];
    private forward: Place<View>[] = [];
    /** Where the last result of Find was: steps from one result to the next are one jump. */
    private found: Place<View> | null = null;

    /** Whether the reader moved, so that there is a place to go back to. */
    jumped(from: Place<View>, to: Place<View>, find: boolean): boolean {
        const stepped = find && !!this.found && this.back.length > 0 && same(from, this.found);
        if (same(from, to)) return false;
        this.found = find ? to : null;
        if (stepped) return true;
        this.back.push(from);
        if (this.back.length > KEPT) this.back.shift();
        this.forward = [];
        return true;
    }

    /** The place to go to, or null when there is none in that direction. */
    step(direction: 'back' | 'forward', here: Place<View>): Place<View> | null {
        const [taken, other] = direction === 'back' ? [this.back, this.forward] : [this.forward, this.back];
        const place = taken.pop();
        if (!place) return null;
        other.push(here);
        this.found = null;
        return place;
    }

    previous(): Place<View> | null {
        return this.back[this.back.length - 1] ?? null;
    }
}
