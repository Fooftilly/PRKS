import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ViewerController } from './controller';
import { regionDrag, regionRect, type PrksPassageRegion } from './passage-selection';

type Finish = (region: PrksPassageRegion | null) => void;

export const PassageRegionContext = createContext<Finish | null>(null);

/**
 * The way to end the region pick that the host asked for, or null when none waits. The pick takes the focus into
 * the reader, and Escape cancels it only there: another pane keeps its own Escape.
 */
export function useControllerPassageRegion(controller: ViewerController): Finish | null {
    const [active, setActive] = useState(false);
    useEffect(() => controller.bindPassageRegionChrome(setActive), [controller]);
    useEffect(() => {
        const host = controller.host;
        if (!active || !host) return undefined;
        if (!host.contains(document.activeElement)) {
            host.querySelector<HTMLElement>('.prks-pdf-viewport')?.focus({ preventScroll: true });
        }
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            controller.finishPassageRegion(null);
        };
        host.addEventListener('keydown', onKey, true);
        return () => host.removeEventListener('keydown', onKey, true);
    }, [active, controller]);
    return active ? (region) => controller.finishPassageRegion(region) : null;
}

type Point = { x: number; y: number };

/** Covers one page while the host waits for a region. A drag gives the region; a click gives nothing. */
export function PassageRegionPicker({
    pageIndex,
    pageSize,
}: {
    pageIndex: number;
    pageSize: { width: number; height: number } | null | undefined;
}) {
    const finish = useContext(PassageRegionContext);
    const drag = useRef(regionDrag());
    const [drawn, setDrawn] = useState<{ from: Point; to: Point } | null>(null);
    const waiting = finish !== null;
    useEffect(() => {
        // A pick that ended mid-drag never hears the pointer's release.
        if (waiting) return;
        drag.current.reset();
        setDrawn(null);
    }, [waiting]);
    if (!finish) return null;
    const point = (event: React.PointerEvent<HTMLDivElement>): Point => {
        const box = event.currentTarget.getBoundingClientRect();
        return { x: event.clientX - box.left, y: event.clientY - box.top };
    };
    return (
        <div
            className="prks-pdf-passage-region"
            data-prks-role="pdf-passage-region"
            onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                const at = point(event);
                if (!drag.current.down(event.pointerId, at)) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                setDrawn({ from: at, to: at });
            }}
            onPointerMove={(event) => {
                const drawing = drag.current.move(event.pointerId, point(event));
                if (drawing) setDrawn(drawing);
            }}
            onPointerUp={(event) => {
                const ended = drag.current.up(event.pointerId, point(event));
                if (!ended) return;
                setDrawn(null);
                event.stopPropagation();
                const box = event.currentTarget.getBoundingClientRect();
                const rect = regionRect(ended.from, ended.to, { width: box.width, height: box.height }, pageSize);
                if (rect) finish({ pageIndex, rect });
            }}
            onPointerCancel={(event) => {
                if (drag.current.cancel(event.pointerId)) setDrawn(null);
            }}
        >
            {drawn ? (
                <div
                    className="prks-pdf-passage-region__box"
                    style={{
                        left: Math.min(drawn.from.x, drawn.to.x),
                        top: Math.min(drawn.from.y, drawn.to.y),
                        width: Math.abs(drawn.to.x - drawn.from.x),
                        height: Math.abs(drawn.to.y - drawn.from.y),
                    }}
                />
            ) : null}
        </div>
    );
}
