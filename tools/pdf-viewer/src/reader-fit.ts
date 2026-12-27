import { createContext, useContext } from 'react';
import type { useStage } from '@embedpdf/react/stage';
import { usualWidth } from './page-width';
import type { ReaderZoom } from './types';

type Stage = ReturnType<typeof useStage>;

const CLOSE = 0.01;

/**
 * Fit width by the usual page width of the file. The engine fits the widest
 * page, so one fold-out map would make every other page small. Where the
 * engine's own fit gives the same size, it stays in charge.
 */
export class ReaderFit {
    private stage: Stage | null = null;
    /** The level this fit set. The fit ends when the reader chooses another. */
    private level: number | null = null;

    attach(stage: Stage) {
        this.stage = stage;
        const refit = () => {
            if (this.mode() === 'fit-width') this.fitWidth();
        };
        refit();
        return stage.onViewportChanged(refit);
    }

    /** The zoom the reader chose: a fit, or a fixed level. */
    mode(): ReaderZoom | null {
        const stage = this.stage;
        if (!stage) return null;
        const mode = stage.getZoomMode();
        const level = stage.getZoomLevel();
        if (mode === 'custom') return this.level !== null && Math.abs(level - this.level) < 0.001 ? 'fit-width' : level;
        return mode === 'fit-width' || mode === 'fit-page' ? mode : null;
    }

    fitWidth() {
        const stage = this.stage;
        if (!stage) return;
        this.level = null;
        const widths: number[] = [];
        for (let index = 0; index < stage.getPageCount(); index += 1) {
            const box = stage.getPageBox(index);
            if (box) widths.push(box.width);
        }
        const width = usualWidth(widths) ?? stage.getPageBox(stage.getCurrentPageIndex())?.width;
        const view = stage.getViewportSize();
        if (!width || !view.width || Math.max(...widths) <= width * (1 + CLOSE)) {
            stage.fitWidth();
            return;
        }
        const { padding, minZoom, maxZoom } = stage.getSettings();
        const sides = typeof padding === 'number' ? 2 * padding : padding.left + padding.right;
        this.level = Math.min(maxZoom, Math.max(minZoom, (view.width - sides) / width));
        // The top line stays where it is, as when the engine fits after a resize.
        stage.zoomTo(this.level, { around: { x: view.width / 2, y: 0 } });
    }
}

export const ReaderFitContext = createContext(new ReaderFit());
export const useReaderFit = () => useContext(ReaderFitContext);
