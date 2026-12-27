import { createContext, useContext, useSyncExternalStore } from 'react';
import type { useStage } from '@embedpdf/react/stage';
import { FIRST_ZOOM_LIMIT, pageRows, pairIsReadable, usualWidth, type PageSpread } from './page-width';
import type { ReaderZoom } from './types';

type Stage = ReturnType<typeof useStage>;

const CLOSE = 0.01;
const SPREADS = { one: 'none', two: 'odd', cover: 'even' } as const;

/**
 * How the pages stand in the pane: one or two in a row, and the fit to its
 * width. The fit goes by the usual width of the file. The engine fits the
 * widest page, so one fold-out map would make every other page small. Where
 * the engine's own fit gives the same size, it stays in charge.
 */
export class ReaderFit {
    private stage: Stage | null = null;
    /** The level this fit set. The fit ends when the reader chooses another. */
    private level: number | null = null;
    /** `auto` until the reader chooses a zoom: fit width, up to a limit. */
    private fit: 'auto' | 'fit-width' = 'auto';
    private chosen: PageSpread = 'one';
    private readable = false;
    private changes = 0;
    private readonly listeners = new Set<() => void>();

    attach(stage: Stage, zoom: ReaderZoom, spread: PageSpread) {
        this.stage = stage;
        this.fit = zoom === 'auto' ? 'auto' : 'fit-width';
        this.chosen = spread;
        this.arrange();
        const offViewport = stage.onViewportChanged(() => this.arrange());
        const offZoom = stage.onZoomChanged(() => {
            if (this.level !== null && !this.holds(stage.getZoomLevel())) this.level = null;
        });
        return () => {
            offViewport();
            offZoom();
        };
    }

    /** The zoom the reader chose: a fit, or a fixed level. `auto` when they chose none. */
    mode(): ReaderZoom | null {
        const stage = this.stage;
        if (!stage) return null;
        const mode = stage.getZoomMode();
        const level = stage.getZoomLevel();
        if (mode === 'custom') return this.holds(level) ? this.fit : level;
        if (mode === 'fit-width') return this.fit;
        return mode === 'fit-page' ? mode : null;
    }

    fitWidth() {
        this.fit = 'fit-width';
        this.fitRow();
        this.tell();
    }

    zoomTo(level: number) {
        this.level = null;
        this.stage?.zoomTo(level);
        this.tell();
    }

    spread(): PageSpread {
        return this.chosen;
    }

    /** Two pages can stand in this pane at a size that is readable. */
    canPair(): boolean {
        return this.readable;
    }

    setSpread(spread: PageSpread) {
        const stage = this.stage;
        this.chosen = spread;
        this.arrange();
        if (stage && this.isPaired() && !this.pairIsWhole(stage)) {
            this.fitWidth();
            this.centreRow(stage);
        } else this.tell();
    }

    /** Page Up and Page Down move by a row: two pages are chosen and both fit across the pane. */
    movesByRow(): boolean {
        return !!this.stage && this.isPaired() && this.pairIsWhole(this.stage);
    }

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    readonly count = () => this.changes;

    private tell() {
        this.changes += 1;
        this.listeners.forEach((listener) => listener());
    }

    private holds(level: number) {
        return this.level !== null && Math.abs(level - this.level) < 0.001;
    }

    private isPaired() {
        return this.chosen !== 'one' && this.readable;
    }

    private space(stage: Stage) {
        const { padding } = stage.getSettings();
        return stage.getViewportSize().width - (typeof padding === 'number' ? 2 * padding : padding.left + padding.right);
    }

    private rowWidths(stage: Stage, spread: PageSpread) {
        return pageRows(stage.getPageCount(), spread).flatMap((row) => {
            const first = stage.getPageBox(row[0]);
            const last = stage.getPageBox(row[row.length - 1]);
            return first && last ? [last.x + last.width - first.x] : [];
        });
    }

    private pairIsWhole(stage: Stage) {
        return usualWidth(this.rowWidths(stage, this.chosen)) * stage.getZoomLevel() <= this.space(stage) + 1;
    }

    private arrange() {
        const stage = this.stage;
        if (!stage || !stage.getViewportSize().width) return;
        const { gap, spread } = stage.getSettings();
        const readable =
            stage.getPageCount() > 1 &&
            pairIsReadable(this.space(stage), usualWidth(this.rowWidths(stage, 'one')), typeof gap === 'number' ? gap : gap.px);
        const changed = readable !== this.readable;
        this.readable = readable;
        const wanted = SPREADS[this.isPaired() ? this.chosen : 'one'];
        if (spread !== wanted) stage.updateSettings({ spread: wanted });
        const mode = this.mode();
        if (mode === 'auto' || mode === 'fit-width') this.fitRow();
        if (spread !== wanted) this.centreRow(stage);
        if (changed) this.tell();
    }

    /** A fold-out makes the rows of the file wider than the pane, so the engine does not centre them. */
    private centreRow(stage: Stage) {
        const row = pageRows(stage.getPageCount(), this.isPaired() ? this.chosen : 'one').find((pages) =>
            pages.includes(stage.getCurrentPageIndex()),
        );
        const first = row && stage.getPageBox(row[0]);
        const last = row && stage.getPageBox(row[row.length - 1]);
        if (!first || !last) return;
        const middle = (first.screenX + last.screenX + last.width * stage.getZoomLevel()) / 2;
        stage.panBy(stage.getViewportSize().width / 2 - middle, 0);
    }

    private fitRow() {
        const stage = this.stage;
        if (!stage) return;
        this.level = null;
        const widths = this.rowWidths(stage, this.isPaired() ? this.chosen : 'one');
        const width = usualWidth(widths);
        const view = stage.getViewportSize();
        const limit = this.fit === 'auto' ? FIRST_ZOOM_LIMIT : Infinity;
        const fitting = this.space(stage) / width;
        if (!width || !view.width || (fitting <= limit && Math.max(...widths) <= width * (1 + CLOSE))) {
            stage.fitWidth();
            return;
        }
        const { minZoom, maxZoom } = stage.getSettings();
        this.level = Math.min(maxZoom, limit, Math.max(minZoom, fitting));
        // The top line stays where it is, as when the engine fits after a resize.
        stage.zoomTo(this.level, { around: { x: view.width / 2, y: 0 } });
    }
}

export const ReaderFitContext = createContext(new ReaderFit());

/** Renders again when the reader or the pane changes how the pages stand. */
export function useReaderFit() {
    const fit = useContext(ReaderFitContext);
    useSyncExternalStore(fit.subscribe, fit.count);
    return fit;
}
