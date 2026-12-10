import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useDocuments, pageRefsEqual, type PageContextValue, type PageRef } from '@embedpdf/react/runtime';
import { useInteraction } from '@embedpdf/react/interaction';
import { useStage } from '@embedpdf/react/stage';
import type { ViewerController } from './controller';
import { regionRect } from './passage-selection';

type Point = { x: number; y: number };
type Drawn = { page: PageRef; from: Point; to: Point };

const TOOL = 'prks-passage-region';

export type RegionPick = { drawn: Drawn | null } | null;

export const PassageRegionContext = createContext<RegionPick>(null);

/**
 * While the host waits for a region, a tool of the reader's own takes the
 * pointer: a drag on a page gives the region, a click gives nothing, Escape
 * cancels. The interaction plugin owns the gesture, also when it leaves the
 * page or the page leaves the view.
 */
export function usePassageRegionTool(controller: ViewerController): RegionPick {
    const interaction = useInteraction();
    const documents = useDocuments();
    const stage = useStage();
    const [active, setActive] = useState(false);
    const [drawn, setDrawn] = useState<Drawn | null>(null);
    const drag = useRef<Drawn | null>(null);

    useEffect(() => controller.bindPassageRegionChrome(setActive), [controller]);

    useEffect(() => {
        const finish = (to: Point) => {
            const ended = drag.current;
            drag.current = null;
            setDrawn(null);
            if (!ended) return;
            const info = documents.getPage(ended.page);
            const zoom = stage.getZoomLevel();
            if (!info || !(zoom > 0)) return;
            const scale = (p: Point) => ({ x: p.x * zoom, y: p.y * zoom });
            const shown = { width: info.size.width * zoom, height: info.size.height * zoom };
            const rect = regionRect(scale(ended.from), scale(to), shown, info.size);
            if (rect) controller.finishPassageRegion({ pageIndex: documents.getPageIndex(ended.page), rect });
        };
        // A cancelled gesture reaches onPointerUp too; only the release event tells it from a real release.
        let released: Point | null = null;
        const offEnded = interaction.onGestureEnded(({ toolId }) => {
            const point = released;
            released = null;
            if (toolId === TOOL && point) finish(point);
        });
        const offCancelled = interaction.onGestureCancelled(({ toolId }) => {
            released = null;
            if (toolId !== TOOL) return;
            drag.current = null;
            setDrawn(null);
        });
        const offTool = interaction.registerTool({
            id: TOOL,
            cursor: 'crosshair',
            touch: 'draw',
            onPointerDown: ({ page, point }) => {
                drag.current = { page, from: point, to: point };
                setDrawn(drag.current);
                return true;
            },
            onPointerMove: ({ point }) => {
                if (!drag.current) return;
                drag.current = { ...drag.current, to: point };
                setDrawn(drag.current);
            },
            onPointerUp: ({ point }) => {
                released = point;
            },
        });
        return () => {
            offTool();
            offEnded();
            offCancelled();
        };
    }, [controller, documents, interaction, stage]);

    useEffect(() => {
        if (!active) return undefined;
        interaction.pushTool(TOOL);
        const host = controller.host;
        if (host && !host.contains(document.activeElement)) {
            host.querySelector<HTMLElement>('.prks-pdf-viewport')?.focus({ preventScroll: true });
        }
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            controller.finishPassageRegion(null);
        };
        host?.addEventListener('keydown', onKey, true);
        return () => {
            host?.removeEventListener('keydown', onKey, true);
            drag.current = null;
            setDrawn(null);
            if (interaction.getActiveToolId() === TOOL) interaction.popTool();
        };
    }, [active, controller, interaction]);

    return active ? { drawn } : null;
}

/**
 * Covers the view while the host waits for a region, above the menus, so a
 * drag that starts over a menu draws the region too. The press goes on to
 * the Stage, whose active tool is the region tool.
 */
export function PassageRegionCover() {
    const pick = useContext(PassageRegionContext);
    if (!pick) return null;
    return <div className="prks-pdf-passage-region" data-prks-role="pdf-passage-region" />;
}

/** The rectangle being dragged on this page. */
export function PassageRegionBox({ page }: { page: PageContextValue }) {
    const drawn = useContext(PassageRegionContext)?.drawn;
    if (!drawn || !pageRefsEqual(drawn.page, page.ref)) return null;
    const a = page.transform.toPixels(drawn.from);
    const b = page.transform.toPixels(drawn.to);
    return (
        <div
            className="prks-pdf-passage-region__box"
            style={{
                left: Math.min(a.x, b.x),
                top: Math.min(a.y, b.y),
                width: Math.abs(b.x - a.x),
                height: Math.abs(b.y - a.y),
            }}
        />
    );
}
