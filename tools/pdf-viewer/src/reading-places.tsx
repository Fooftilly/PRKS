import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useStage } from '@embedpdf/react/stage';
import { PlaceHistory, type Place } from './place-history';
import { Icon, ICONS } from './icons';
import { pageText } from './page-labels';
import { usePageLabels } from './page-labels-context';
import type { ToolbarLabels } from './toolbar-labels';

type Stage = ReturnType<typeof useStage>;
type StagePlace = Place<ReturnType<Stage['getViewpoint']>>;

/** Moves that take the reader away from a place, and the way back. Scrolling is not such a move. */
export class ReadingPlaces {
    private readonly history = new PlaceHistory<ReturnType<Stage['getViewpoint']>>();
    private readonly listeners = new Set<() => void>();
    private marked: StagePlace | null = null;
    private stage: Stage | null = null;
    /** Counts the jumps and the steps, so that each one shows the button again. */
    moves = 0;

    use(stage: Stage) {
        this.stage = stage;
    }

    private here(stage: Stage): StagePlace {
        return { pageIndex: stage.getCurrentPageIndex(), view: stage.getViewpoint() };
    }

    /** Keeps the place where a press began: a link reports itself only after it moved the pages. */
    mark() {
        this.marked = this.stage && this.here(this.stage);
    }

    followedLink() {
        if (this.stage && this.marked) this.settle(this.stage, this.marked, false);
    }

    jump(move: () => void, find = false) {
        const stage = this.stage;
        if (!stage) return move();
        const from = this.here(stage);
        move();
        if (!stage.isMoving()) return this.settle(stage, from, find);
        const stop = stage.onMotionEnded(() => {
            stop();
            this.settle(stage, from, find);
        });
    }

    private settle(stage: Stage, from: StagePlace, find: boolean) {
        if (this.history.jumped(from, this.here(stage), find)) this.tell();
    }

    step(direction: 'back' | 'forward') {
        const stage = this.stage;
        const place = stage && this.history.step(direction, this.here(stage));
        if (!place) return;
        stage.goToPage(place.pageIndex, { behavior: 'instant', viewpoint: place.view });
        this.tell();
    }

    previousPage(): number | null {
        const place = this.history.previous();
        return place && place.pageIndex + 1;
    }

    private tell() {
        this.moves += 1;
        this.listeners.forEach((listener) => listener());
    }

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    readonly count = () => this.moves;
}

export const ReadingPlacesContext = createContext(new ReadingPlaces());
export const useReadingPlaces = () => useContext(ReadingPlacesContext);

const SHOWN_MS = 8000;

/** The way back, for a short time after a jump and for as long as the pointer or the focus is on it. */
export function BackToPlace({ labels }: { labels: ToolbarLabels }) {
    const places = useReadingPlaces();
    const pages = usePageLabels();
    const moves = useSyncExternalStore(places.subscribe, places.count);
    const [shownFor, setShownFor] = useState(0);
    const [held, setHeld] = useState(false);
    const button = useRef<HTMLButtonElement | null>(null);
    const page = places.previousPage();
    const shown = moves > 0 && shownFor !== moves && page !== null;

    useEffect(() => {
        if (!shown || held) return;
        const timer = setTimeout(() => setShownFor(moves), SHOWN_MS);
        return () => clearTimeout(timer);
    }, [shown, held, moves]);

    useEffect(() => {
        if (!shown) setHeld(false);
    }, [shown]);

    return (
        <div className="prks-pdf-back" role="status">
            {shown && page !== null ? (
                <button
                    ref={button}
                    type="button"
                    title={labels.backKeys}
                    aria-keyshortcuts="Alt+ArrowLeft"
                    onPointerEnter={() => setHeld(true)}
                    onPointerLeave={() => setHeld(document.activeElement === button.current)}
                    onFocus={() => setHeld(true)}
                    onBlur={() => setHeld(false)}
                    onClick={(event) => {
                        const viewport = event.currentTarget.closest('.prks-pdf-viewer')?.querySelector<HTMLElement>('.prks-pdf-viewport');
                        places.step('back');
                        if (places.previousPage() === null) viewport?.focus({ preventScroll: true });
                    }}
                >
                    <Icon d={ICONS.back} />
                    {labels.backToPage(pageText(pages, page))}
                </button>
            ) : null}
        </div>
    );
}
