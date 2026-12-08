import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ViewerController } from './controller';
import { regionRect, type PrksPassageRegion } from './passage-selection';

type Finish = (region: PrksPassageRegion | null) => void;

export const PassageRegionContext = createContext<Finish | null>(null);

/** The way to end the region pick that the host asked for, or null when none waits. */
export function useControllerPassageRegion(controller: ViewerController): Finish | null {
    const [active, setActive] = useState(false);
    useEffect(() => controller.bindPassageRegionChrome(setActive), [controller]);
    useEffect(() => {
        if (!active) return undefined;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            controller.finishPassageRegion(null);
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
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
    const from = useRef<Point | null>(null);
    const [drawn, setDrawn] = useState<{ from: Point; to: Point } | null>(null);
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
                event.currentTarget.setPointerCapture(event.pointerId);
                from.current = point(event);
                setDrawn({ from: from.current, to: from.current });
            }}
            onPointerMove={(event) => {
                if (from.current) setDrawn({ from: from.current, to: point(event) });
            }}
            onPointerUp={(event) => {
                const start = from.current;
                from.current = null;
                setDrawn(null);
                if (!start) return;
                event.stopPropagation();
                const box = event.currentTarget.getBoundingClientRect();
                const rect = regionRect(start, point(event), { width: box.width, height: box.height }, pageSize);
                if (rect) finish({ pageIndex, rect });
            }}
            onPointerCancel={() => {
                from.current = null;
                setDrawn(null);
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
