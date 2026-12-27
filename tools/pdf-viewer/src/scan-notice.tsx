import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useCapability } from '@embedpdf/react/runtime';
import { useInteractionState } from '@embedpdf/react/interaction';
import { useStage } from '@embedpdf/react/stage';
import { PrksTextToken } from './text-plugin';
import { isScan, readTextGap, type TextGap } from './text-gap';
import { TOOLBAR_LABELS, type ToolbarLabels } from './toolbar-labels';

/** Shorter presses are clicks. */
const DRAG_PX = 12;

/** The pages without text of the open document, read once when somebody needs the answer. */
export class PageText {
    private gap: TextGap | null = null;
    private reading: Promise<TextGap> | null = null;
    private readonly listeners = new Set<() => void>();
    private pageHasText: (index: number) => Promise<boolean> = () => Promise.resolve(true);
    private pages = () => 0;

    use(pageHasText: (index: number) => Promise<boolean>, pages: () => number) {
        this.pageHasText = pageHasText;
        this.pages = pages;
    }

    readonly check = () => {
        this.reading ??= readTextGap(this.pages(), this.pageHasText, (gap) => {
            this.gap = gap;
            this.listeners.forEach((listener) => listener());
        });
        return this.reading;
    };

    readonly blank = async (index: number) => !(await this.pageHasText(index));

    readonly read = () => this.gap;

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };
}

export const PageTextContext = createContext(new PageText());

export function usePageTextOf(): PageText {
    const stage = useStage();
    const text = useCapability(PrksTextToken);
    const pages = useRef(new PageText()).current;
    pages.use((index) => text.pageHasText(index), () => stage.getPageCount());
    return pages;
}

export function useTextGap(needed: boolean): TextGap | null {
    const pages = useContext(PageTextContext);
    const gap = useSyncExternalStore(pages.subscribe, pages.read);
    useEffect(() => {
        if (needed) void pages.check();
    }, [needed, pages]);
    return gap;
}

/**
 * Says once per document that a drag over a page without text selects
 * nothing, and guides the user while they draw the region to transcribe.
 */
export function ScanNotice({
    labels = TOOLBAR_LABELS,
    drawing,
    onTranscribe,
}: {
    labels?: ToolbarLabels;
    drawing: boolean;
    onTranscribe?: () => void;
}) {
    const pages = useContext(PageTextContext);
    const pointer = useInteractionState((state) => state.activeToolId) === 'pointer';
    const [shown, setShown] = useState<'' | 'page' | 'scan'>('');
    const told = useRef(false);
    const box = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        const host = box.current?.parentElement;
        if (!host || !pointer) return;
        let from: { x: number; y: number; page: number } | null = null;
        const onDown = (event: PointerEvent) => {
            const page = event.target instanceof Element ? event.target.closest('[data-prks-page-index]') : null;
            // A drag with a finger scrolls.
            from = page && event.button === 0 && event.pointerType !== 'touch' && !told.current
                ? { x: event.clientX, y: event.clientY, page: Number(page.getAttribute('data-prks-page-index')) }
                : null;
        };
        const onUp = (event: PointerEvent) => {
            const start = from;
            from = null;
            if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_PX) return;
            void pages.blank(start.page).then(async (blank) => {
                if (!blank || told.current) return;
                told.current = true;
                setShown('page');
                if (isScan(await pages.check())) setShown((now) => (now ? 'scan' : now));
            }, () => undefined);
        };
        host.addEventListener('pointerdown', onDown, true);
        window.addEventListener('pointerup', onUp, true);
        return () => {
            host.removeEventListener('pointerdown', onDown, true);
            window.removeEventListener('pointerup', onUp, true);
        };
    }, [pages, pointer]);

    return (
        <div ref={box} className="prks-pdf-scan" role="status" data-prks-drawing={drawing || undefined}>
            {drawing ? (
                <p>{labels.drawRegion}</p>
            ) : shown ? (
                <>
                    <p>{shown === 'scan' ? labels.scan : labels.blankPage}</p>
                    {onTranscribe ? (
                        <button
                            type="button"
                            onClick={() => {
                                setShown('');
                                onTranscribe();
                            }}
                        >
                            {labels.transcribeRegion}
                        </button>
                    ) : null}
                    <button
                        type="button"
                        onClick={() => {
                            setShown('');
                            box.current?.parentElement?.querySelector<HTMLElement>('.prks-pdf-viewport')?.focus({ preventScroll: true });
                        }}
                    >
                        {labels.closeNotice}
                    </button>
                </>
            ) : null}
        </div>
    );
}
