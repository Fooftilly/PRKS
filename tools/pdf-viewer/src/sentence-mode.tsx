import {
    createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type RefObject,
} from 'react';
import { useCapability, useDocuments, type PageContextValue } from '@embedpdf/react/runtime';
import { useSelection } from '@embedpdf/react/selection';
import { useStage } from '@embedpdf/react/stage';
import { outlinesOf } from './sentence-outline';
import { SentenceWalk, sentenceMove, type WalkMove, type WalkRange } from './sentence-walk';
import type { PrksPdfViewerOptions } from './types';
import { PrksTextToken, type PageSentences } from './text-plugin';
import type { ToolbarLabels } from './toolbar-labels';

type Tools = {
    selection: ReturnType<typeof useSelection>;
    documents: ReturnType<typeof useDocuments>;
    stage: ReturnType<typeof useStage>;
    readSentences: (page: number) => Promise<PageSentences>;
    pages: () => HTMLElement | null;
    onError: (error: unknown) => void;
    coveredBelow?: PrksPdfViewerOptions['coveredBelow'];
};
type State = {
    on: boolean;
    /** The usual menu of a selection is open for the selected sentence. */
    menu: boolean;
    /** The visible pages have no text. */
    blank: boolean;
    /** The part of the pages under another surface, in pixels. */
    covered: number;
    /** For a screen reader. */
    said: { text: string; count: number };
};

/** The hint over the pages covers this part of them. */
const HINT_PX = 56;
const EDGE_PX = 8;
const BLANK_MS = 5000;

/** Selects the text of the pages by sentence and word, with the keyboard only. */
export class SentenceMode {
    private state: State = { on: false, menu: false, blank: false, covered: 0, said: { text: '', count: 0 } };
    private readonly listeners = new Set<() => void>();
    private tools: Tools | null = null;
    private walk: SentenceWalk | null = null;
    private read = new Map<number, Promise<PageSentences>>();
    private wanted: WalkRange | null = null;
    private steps: Promise<unknown> = Promise.resolve();
    private waiting = 0;
    private padded: number | null = null;
    private view = { width: 0, height: 0 };
    private followAgain: (() => void) | null = null;
    private stopWatching: (() => void) | undefined;
    private blankTimer: ReturnType<typeof setTimeout> | undefined;

    use(tools: Tools) {
        this.tools = tools;
    }

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    readonly now = () => this.state;

    private set(change: Partial<State>) {
        this.state = { ...this.state, ...change };
        this.listeners.forEach((listener) => listener());
    }

    private pageOf(index: number): Promise<PageSentences> {
        const held = this.read.get(index) ?? this.tools!.readSentences(index);
        this.read.set(index, held);
        return held;
    }

    /** Runs an action on the sentence that the keys before it ask for: its page may still be read. */
    after(run: () => void) {
        this.step(async () => run());
    }

    /** Runs the steps one after the other: a page is read before the next key counts. */
    private step(run: (walk: SentenceWalk) => Promise<void>, held = false) {
        // A held key asks faster than a long page is read.
        if (held && this.waiting > 1) return;
        this.waiting += 1;
        const walk = this.walk;
        this.steps = this.steps
            .then(() => (walk && this.walk === walk ? run(walk) : undefined))
            .catch((error: unknown) => {
                if (this.walk === walk) this.stop();
                this.tools?.onError(error);
            })
            .finally(() => {
                this.waiting -= 1;
            });
    }

    start() {
        const tools = this.tools;
        if (this.walk || !tools?.selection.canSelect()) return;
        const count = tools.documents.listPages().length;
        this.read = new Map();
        this.walk = new SentenceWalk(() => count, async (page) => (await this.pageOf(page)).sentences);
        this.step(async (walk) => {
            const first = await this.firstPlace(tools);
            if (this.walk !== walk) return;
            if (!first) {
                this.walk = null;
                this.cover(true);
                this.set({ blank: true });
                clearTimeout(this.blankTimer);
                this.blankTimer = setTimeout(() => {
                    this.set({ blank: false });
                    if (!this.state.on) this.cover(false);
                }, BLANK_MS);
                return;
            }
            await walk.startAt(first);
            this.set({ on: true, menu: false, blank: false });
            this.stopWatching = tools.coveredBelow?.subscribe(this.placed);
            await this.show(walk, 'next');
        });
        tools.pages()?.focus({ preventScroll: true });
    }

    /** Makes room at the end of the last page, so that its text too can stand above what covers the pages. */
    private cover(on: boolean) {
        const { stage, coveredBelow } = this.tools!;
        // A surface over nearly all pages leaves nothing to follow.
        const covered = on ? Math.min(coveredBelow?.read() ?? 0, Math.max(0, stage.getViewportSize().height - 160)) : 0;
        if (covered === this.state.covered) return;
        const { padding } = stage.getSettings();
        const sides = typeof padding === 'number' ? { top: padding, right: padding, bottom: padding, left: padding } : padding;
        // The zoom of a whole page would follow the room.
        const roomy = stage.getZoomMode() !== 'fit-page' || covered === 0;
        if (!roomy) return this.set({ covered });
        this.padded ??= sides.bottom;
        stage.updateSettings({ padding: { ...sides, bottom: this.padded + covered } });
        if (!covered) this.padded = null;
        this.set({ covered });
    }

    /** The window or the notes have another size: the sentence and the keys stay in sight. */
    private readonly placed = () => {
        const tools = this.tools;
        if (!this.state.on || !tools) return;
        const { width, height } = tools.stage.getViewportSize();
        const before = this.state.covered;
        this.cover(true);
        if (this.state.covered === before && width === this.view.width && height === this.view.height) return;
        this.followAgain?.();
    };

    /** The sentence of the selected text, else the first one in view. */
    private async firstPlace({ selection, documents, stage }: Tools): Promise<{ page: number; sentence: number } | null> {
        const selected = selection.getRange()?.start;
        if (selected) {
            const page = documents.getPageIndex(selected.page);
            const sentence = (await this.pageOf(page)).sentences.findIndex((each) => each.end > selected.index);
            if (sentence >= 0) return { page, sentence };
        }
        for (const visible of stage.listVisiblePages()) {
            const { visibleRect: view } = visible;
            if (!view.width || !view.height) continue;
            const page = documents.getPageIndex(visible.ref);
            const { sentences, box } = await this.pageOf(page);
            const inView = (sentence: (typeof sentences)[number]) => {
                const word = box(sentence.start, sentence.words[0].end);
                return !!word && word.y >= view.y && word.y + word.height <= view.y + view.height
                    && word.x + word.width > view.x && word.x < view.x + view.width;
            };
            const sentence = sentences.findIndex(inView);
            if (sentence >= 0) return { page, sentence };
            // One long sentence can fill the view.
            const over = sentences.findIndex(({ start, end }) => {
                const whole = box(start, end);
                return !!whole && whole.y + whole.height > view.y;
            });
            if (over >= 0) return { page, sentence: over };
        }
        return null;
    }

    private async show(walk: SentenceWalk, move: WalkMove) {
        const range = await walk.range();
        if (!range || this.walk !== walk) return;
        this.wanted = range;
        this.select();
        const { page, sentence, word } = await walk.ending();
        const { box } = await this.pageOf(page);
        if (this.walk !== walk) return;
        const byWord = move === 'longer' || move === 'shorter';
        this.cover(true);
        this.set({ menu: false, said: { text: byWord ? word : sentence.text, count: this.state.said.count + 1 } });
        const lastWord = box(range.end.index - Math.max(1, word.length), range.end.index);
        const firstWord = box(sentence.start, sentence.words[0].end);
        this.followAgain = () => this.follow(page, byWord ? [lastWord] : [box(sentence.start, sentence.end), firstWord]);
        this.followAgain();
    }

    private select() {
        const { selection, documents } = this.tools!;
        const start = this.wanted && documents.getPage(this.wanted.start.page);
        const end = this.wanted && documents.getPage(this.wanted.end.page);
        if (!this.wanted || !start || !end) return this.stop();
        selection.select({
            start: { page: start.ref, index: this.wanted.start.index },
            end: { page: end.ref, index: this.wanted.end.index },
        });
    }

    /** Brings the first of `boxes` that fits into the view. */
    private follow(pageIndex: number, boxes: readonly (ReturnType<PageSentences['box']>)[]) {
        const { stage, documents } = this.tools!;
        const page = documents.getPage(pageIndex)?.ref;
        if (!page) return;
        const { width, height } = stage.getViewportSize();
        this.view = { width, height };
        const floor = height - this.state.covered - HINT_PX;
        const room = floor - EDGE_PX;
        const rects = boxes.flatMap((rect) => (rect ? [rect] : []));
        if (rects.length && !stage.pageRectToViewport(page, rects[0])) stage.reveal(page, { rect: rects[0], zoom: 'keep', behavior: 'instant' });
        const places = rects.flatMap((rect) => stage.pageRectToViewport(page, rect) ?? []);
        const at = places.find((place) => place.height <= room) ?? places[places.length - 1];
        if (!at) return;
        const inHeight = at.y >= EDGE_PX && at.y + at.height <= floor;
        const inWidth = at.x >= 0 && at.x + at.width <= width;
        if (inHeight && inWidth) return;
        stage.scrollBy({
            left: inWidth ? 0 : at.x - Math.max(EDGE_PX, (width - at.width) / 2),
            top: inHeight ? 0 : at.y - EDGE_PX - Math.max(0, room * 0.35 - at.height / 2),
            behavior: window.prksAnimationsReduced?.() ? 'instant' : 'smooth',
        });
    }

    /** Whether the key belongs to the mode. */
    press(event: ReactKeyboardEvent<HTMLElement>): boolean {
        if (!this.walk) return false;
        const plain = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
        if (event.key === 'Escape') {
            this.stop();
            return true;
        }
        if (event.key === 'Enter' && plain && event.target === event.currentTarget) {
            this.after(() => {
                if (this.state.on) this.set({ menu: true });
            });
            return true;
        }
        const move = sentenceMove(event);
        if (!move) return false;
        this.step(async (walk) => {
            if (await walk.move(move)) await this.show(walk, move);
        }, event.repeat);
        return true;
    }

    /** Shows the sentence again after an action of the menu took the selection. */
    readonly resume = () => {
        if (!this.state.on) return;
        this.select();
        this.set({ menu: false });
        const pages = this.tools?.pages();
        const active = document.activeElement;
        if (!active || active === document.body || pages?.contains(active)) pages?.focus({ preventScroll: true });
    };

    stop() {
        const { on } = this.state;
        this.leave();
        if (on) this.tools?.selection.clear();
    }

    private forget() {
        this.walk = null;
        this.wanted = null;
        this.followAgain = null;
        this.stopWatching?.();
        this.stopWatching = undefined;
    }

    /** The user presses a pointer on the pages: the selection is theirs again. */
    leave() {
        this.forget();
        if (!this.state.on) return;
        this.set({ on: false, menu: false, said: { text: '', count: this.state.said.count } });
        this.cover(false);
    }

    /** The document closes: nothing here may touch it later. */
    close() {
        this.forget();
        clearTimeout(this.blankTimer);
    }

    readonly selectionChanged = () => {
        const { selection, documents } = this.tools!;
        const wanted = this.wanted;
        if (!this.state.on || !wanted) return;
        const range = selection.getRange();
        const same = range && documents.getPageIndex(range.start.page) === wanted.start.page && range.start.index === wanted.start.index
            && documents.getPageIndex(range.end.page) === wanted.end.page && range.end.index === wanted.end.index;
        if (same) return;
        if (range) return this.leave();
        // An action used the selection, or the engine read the page again.
        queueMicrotask(() => {
            if (this.wanted === wanted && !selection.hasSelection()) this.resume();
        });
    };
}

export const SentenceModeContext = createContext(new SentenceMode());

export function useSentenceMode() {
    const mode = useContext(SentenceModeContext);
    return { mode, ...useSyncExternalStore(mode.subscribe, mode.now) };
}

export function useSentenceModeOf(host: RefObject<HTMLElement | null>, onError: (error: unknown) => void, coveredBelow?: PrksPdfViewerOptions['coveredBelow']): SentenceMode {
    const mode = useRef(new SentenceMode()).current;
    const selection = useSelection();
    const text = useCapability(PrksTextToken);
    mode.use({
        selection,
        documents: useDocuments(),
        stage: useStage(),
        readSentences: text.readSentences,
        pages: () => host.current?.querySelector<HTMLElement>('.prks-pdf-viewport') ?? null,
        onError,
        coveredBelow,
    });
    useEffect(() => selection.onChanged(mode.selectionChanged), [selection, mode]);
    useEffect(() => () => mode.close(), [mode]);
    return mode;
}

/** The frame around the selected sentences on one page. */
export function SentenceFrame({ page, size }: { page: PageContextValue; size: { width: number; height: number } | undefined }) {
    const { on } = useSentenceMode();
    const selection = useSelection();
    const lines = useSyncExternalStore(
        useCallback((listener: () => void) => selection.onChanged(listener), [selection]),
        () => selection.listSegments(page.ref),
    );
    if (!on || !lines.length || !size) return null;
    return (
        <svg className="prks-pdf-sentence" viewBox={`0 0 ${size.width} ${size.height}`} preserveAspectRatio="none" aria-hidden="true">
            {outlinesOf(lines.map((line) => line.rect), 2).map((path) => (
                <path key={path} d={path} />
            ))}
        </svg>
    );
}

/** The keys of the mode, and the words for a screen reader. */
export function SentenceHint({ labels, menu }: { labels: ToolbarLabels['sentence']; menu: boolean }) {
    const { on, blank, covered, said } = useSentenceMode();
    const keys = [
        ['↓ ↑', labels.next],
        [`${labels.shift} ↓ ↑`, labels.more],
        ['→ ←', labels.word],
        ...(menu ? [[labels.enter, labels.actions]] : []),
        [labels.escape, labels.end],
    ];
    return (
        <>
            <div className="prks-pdf-said" role="status" data-prks-role="pdf-sentence-said">
                {on ? <span key={said.count}>{said.text}</span> : null}
            </div>
            <div className="prks-pdf-keys" role="status" data-prks-role="pdf-sentence-keys" style={{ marginBottom: covered }}>
                {on ? keys.map(([key, action]) => <span key={key}><kbd>{key}</kbd> {action}</span>) : null}
                {blank ? <p>{labels.blank}</p> : null}
            </div>
        </>
    );
}
