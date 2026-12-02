import type { PdfBookmarkObject, PdfDestinationObject, PdfLinkTarget } from '@embedpdf/models';

const ACTION_GOTO = 1;
const ZOOM_XYZ = 1;
const ZOOM_FIT_H = 3;
const ZOOM_FIT_BH = 7;

export type OutlineNode = {
    id: string;
    title: string;
    level: number;
    pageIndex: number | null;
    /** Destination y in PDF user space (origin bottom-left); null means the page top. */
    top: number | null;
    children: OutlineNode[];
};

export type OutlineScrollTarget = {
    pageNumber: number;
    pageCoordinates?: { x: number; y: number };
};

function destinationOf(target: PdfLinkTarget | undefined): PdfDestinationObject | null {
    if (!target) return null;
    if (target.type === 'destination') return target.destination;
    if (target.type === 'action' && target.action.type === ACTION_GOTO) return target.action.destination;
    return null;
}

// The engine reports a missing coordinate as 0, so 0 cannot mean a real y.
function coordinate(y: number | undefined): number | null {
    return typeof y === 'number' && Number.isFinite(y) && y !== 0 ? y : null;
}

function destinationTop(dest: PdfDestinationObject): number | null {
    const zoom = dest.zoom;
    if (zoom.mode === ZOOM_XYZ && 'params' in zoom) return coordinate(zoom.params.y);
    if (zoom.mode === ZOOM_FIT_H || zoom.mode === ZOOM_FIT_BH) return coordinate(dest.view[0]);
    return null;
}

/** Entries without an in-document page stay, unlinked. */
export function buildOutline(bookmarks: readonly PdfBookmarkObject[], pageCount: number): OutlineNode[] {
    const walk = (items: readonly PdfBookmarkObject[], level: number, prefix: string): OutlineNode[] =>
        items.map((item, index) => {
            const id = prefix ? `${prefix}.${index}` : String(index);
            const dest = destinationOf(item.target);
            const inRange = !!dest && Number.isInteger(dest.pageIndex) && dest.pageIndex >= 0 && dest.pageIndex < pageCount;
            return {
                id,
                title: (item.title || '').trim() || 'Untitled',
                level,
                pageIndex: inRange && dest ? dest.pageIndex : null,
                top: inRange && dest ? destinationTop(dest) : null,
                children: walk(item.children || [], level + 1, id),
            };
        });
    return walk(bookmarks, 1, '');
}

/**
 * Ignores the destination zoom so the reader keeps theirs, and its x so the
 * view does not shift sideways. `cropBottom` is the CropBox origin, as in the
 * engine's own page-to-device conversion.
 */
export function outlineScrollTarget(
    node: OutlineNode,
    pageHeight: number,
    cropBottom = 0,
): OutlineScrollTarget | null {
    if (node.pageIndex == null) return null;
    const pageNumber = node.pageIndex + 1;
    if (node.top == null || !(pageHeight > 0)) return { pageNumber };
    const y = Math.min(pageHeight, Math.max(0, pageHeight - (node.top - cropBottom)));
    if (y < 1) return { pageNumber };
    return { pageNumber, pageCoordinates: { x: 0, y } };
}

type VisibleEntry = { node: OutlineNode; parentId: string | null };

export function visibleOutline(nodes: readonly OutlineNode[], expanded: ReadonlySet<string>): VisibleEntry[] {
    const out: VisibleEntry[] = [];
    const walk = (items: readonly OutlineNode[], parentId: string | null) => {
        for (const node of items) {
            out.push({ node, parentId });
            if (node.children.length && expanded.has(node.id)) walk(node.children, node.id);
        }
    };
    walk(nodes, null);
    return out;
}

export type OutlineKeyResult = {
    focusId: string;
    expanded: ReadonlySet<string>;
    activate: boolean;
};

/** Null for keys the tree does not own, so they reach the page. */
export function outlineKey(
    nodes: readonly OutlineNode[],
    expanded: ReadonlySet<string>,
    focusId: string,
    key: string,
): OutlineKeyResult | null {
    const rows = visibleOutline(nodes, expanded);
    if (!rows.length) return null;
    let index = rows.findIndex((row) => row.node.id === focusId);
    if (index < 0) index = 0;
    const row = rows[index];
    const stay = (next: ReadonlySet<string> = expanded, activate = false): OutlineKeyResult => ({
        focusId: row.node.id,
        expanded: next,
        activate,
    });
    const move = (to: number): OutlineKeyResult => ({ focusId: rows[to].node.id, expanded, activate: false });
    switch (key) {
        case 'ArrowDown':
            return move(Math.min(rows.length - 1, index + 1));
        case 'ArrowUp':
            return move(Math.max(0, index - 1));
        case 'Home':
            return move(0);
        case 'End':
            return move(rows.length - 1);
        case 'ArrowRight': {
            if (!row.node.children.length) return stay();
            if (!expanded.has(row.node.id)) return stay(new Set(expanded).add(row.node.id));
            return move(index + 1);
        }
        case 'ArrowLeft': {
            if (row.node.children.length && expanded.has(row.node.id)) {
                const next = new Set(expanded);
                next.delete(row.node.id);
                return stay(next);
            }
            if (row.parentId == null) return stay();
            return { focusId: row.parentId, expanded, activate: false };
        }
        case 'Enter':
        case ' ':
            return stay(expanded, true);
        default:
            return null;
    }
}
