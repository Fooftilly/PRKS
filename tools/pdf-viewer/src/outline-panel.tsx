import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { useDocuments, type PageRef } from '@embedpdf/react/runtime';
import { useOutline } from '@embedpdf/react/outline';
import { useStage } from '@embedpdf/react/stage';
import {
    buildOutline,
    markedEntry,
    outlineAt,
    outlineKey,
    outlineParents,
    visibleOutline,
    type OutlineNode,
} from './outline';
import { useReadingPlaces } from './reading-places';
import { Icon, ICONS } from './icons';
import { pageName, pageText } from './page-labels';
import { usePageLabels } from './page-labels-context';

export const NARROW_VIEWER_PX = 640;
/** The line of the view, from its top, that says which entry the reader is in. */
const READING_LINE = 0.2;

type LoadState =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'error' }
    | { status: 'ready'; nodes: OutlineNode[] };

function OutlineItem({
    node,
    setSize,
    position,
    expanded,
    focusId,
    currentId,
    onToggle,
    onActivate,
    onFocusItem,
}: {
    node: OutlineNode;
    setSize: number;
    position: number;
    expanded: ReadonlySet<string>;
    focusId: string;
    currentId: string;
    onToggle: (id: string) => void;
    onActivate: (node: OutlineNode) => void;
    onFocusItem: (id: string) => void;
}) {
    const baseId = useId();
    const hasChildren = node.children.length > 0;
    const isOpen = hasChildren && expanded.has(node.id);
    const titleId = `${baseId}-title`;
    const pageId = `${baseId}-page`;
    const linked = node.pageIndex != null;
    const labels = usePageLabels();
    const pageNumber = (node.pageIndex ?? 0) + 1;
    return (
        <li
            role="treeitem"
            className="prks-pdf-outline__item"
            data-outline-id={node.id}
            aria-level={node.level}
            aria-setsize={setSize}
            aria-posinset={position}
            aria-expanded={hasChildren ? isOpen : undefined}
            aria-disabled={linked ? undefined : true}
            aria-current={node.id === currentId ? 'location' : undefined}
            aria-labelledby={linked ? `${titleId} ${pageId}` : titleId}
            tabIndex={node.id === focusId ? 0 : -1}
            onFocus={(event) => {
                if (event.target === event.currentTarget) onFocusItem(node.id);
            }}
            onClick={(event) => {
                event.stopPropagation();
                onFocusItem(node.id);
                onActivate(node);
            }}
        >
            <div className="prks-pdf-outline__row" style={{ '--depth': node.level - 1 } as CSSProperties}>
                <span
                    className="prks-pdf-outline__twisty"
                    aria-hidden="true"
                    onClick={
                        hasChildren
                            ? (event) => {
                                  event.stopPropagation();
                                  onFocusItem(node.id);
                                  onToggle(node.id);
                              }
                            : undefined
                    }
                >
                    {hasChildren ? <Icon d={isOpen ? ICONS.chevronDown : ICONS.next} size={12} /> : null}
                </span>
                <span id={titleId} className="prks-pdf-outline__title" title={node.title}>
                    {node.title}
                </span>
                {linked ? (
                    <span id={pageId} className="prks-pdf-outline__page" aria-label={pageName(labels, pageNumber)}>
                        {pageText(labels, pageNumber)}
                    </span>
                ) : null}
            </div>
            {isOpen ? (
                <ul role="group" className="prks-pdf-outline__group">
                    {node.children.map((child, index) => (
                        <OutlineItem
                            key={child.id}
                            node={child}
                            setSize={node.children.length}
                            position={index + 1}
                            expanded={expanded}
                            focusId={focusId}
                            currentId={currentId}
                            onToggle={onToggle}
                            onActivate={onActivate}
                            onFocusItem={onFocusItem}
                        />
                    ))}
                </ul>
            ) : null}
        </li>
    );
}

/**
 * Overlay over the pages, so opening it never changes the viewer width, zoom
 * or reading position.
 */
export function OutlinePanel({
    open,
    panelId,
    onClose,
    returnFocusRef,
}: {
    open: boolean;
    panelId: string;
    onClose: () => void;
    returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
    const outline = useOutline();
    const documents = useDocuments();
    const stage = useStage();
    const places = useReadingPlaces();
    const [load, setLoad] = useState<LoadState>({ status: 'idle' });
    const wanted = open || load.status !== 'idle';
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const [focusId, setFocusId] = useState('');
    const [currentId, setCurrentId] = useState('');
    // The focus enters the tree once, on the entry of the present place.
    const [entered, setEntered] = useState(false);
    // A click names the entry, also where the end of the file keeps it from the reading line.
    const picked = useRef<{ id: string; x: number; y: number } | null>(null);
    const nodes = load.status === 'ready' ? load.nodes : null;
    const marked = currentId && markedEntry(currentId, expanded);
    const panelRef = useRef<HTMLElement | null>(null);
    const treeRef = useRef<HTMLUListElement | null>(null);
    const headingId = useId();

    useEffect(() => {
        if (!wanted) return;
        let alive = true;
        setLoad({ status: 'loading' });
        outline.ensureLoaded().then(
            () => {
                if (!alive) return;
                const nodes = buildOutline(
                    outline.getChildren(null),
                    (item) => outline.getChildren(item.ref),
                    (page) => documents.getPageIndex(page as PageRef),
                );
                setLoad({ status: 'ready', nodes });
            },
            () => {
                if (alive) setLoad({ status: 'error' });
            },
        );
        return () => {
            alive = false;
        };
    }, [wanted, outline, documents]);

    useEffect(() => {
        if (open) panelRef.current?.focus();
    }, [open]);

    useEffect(() => {
        if (!open || !nodes) {
            setEntered(false);
            return;
        }
        const placed = () => {
            const line = { x: 0, y: stage.getViewportSize().height * READING_LINE };
            let at = { pageIndex: stage.getCurrentPageIndex(), y: 0 };
            for (const page of stage.listVisiblePages()) {
                const point = stage.viewportToPage(page.pageIndex, line);
                if (point && point.y >= 0) at = { pageIndex: page.pageIndex, y: point.y };
            }
            return outlineAt(nodes, at.pageIndex, at.y);
        };
        const follow = () => {
            const { x, y } = stage.getCamera();
            const chosen = picked.current;
            const kept = chosen && chosen.x === x && chosen.y === y ? chosen.id : null;
            if (kept === null) picked.current = null;
            const id = kept ?? placed();
            setCurrentId(id);
            return id;
        };
        setFocusId(follow() || (nodes[0]?.id ?? ''));
        setEntered(true);
        return stage.onCameraChanged(follow);
    }, [open, nodes, stage]);

    // Shows the entry when the panel opens and when the reader comes to another one, and leaves the branches alone in between.
    useEffect(() => {
        if (!open || !currentId) return;
        setExpanded((held) => {
            const parents = outlineParents(currentId).filter((id) => !held.has(id));
            return parents.length ? new Set([...held, ...parents]) : held;
        });
        if (!treeRef.current?.contains(document.activeElement)) setFocusId(currentId);
        const frame = requestAnimationFrame(() => {
            treeRef.current
                ?.querySelector(`[data-outline-id="${currentId}"] > .prks-pdf-outline__row`)
                ?.scrollIntoView({ block: 'nearest' });
        });
        return () => cancelAnimationFrame(frame);
    }, [open, currentId]);

    useEffect(() => {
        if (!entered) return;
        const active = document.activeElement;
        if (active !== panelRef.current && !treeRef.current?.contains(active)) return;
        const item = focusId
            ? treeRef.current?.querySelector<HTMLElement>(`[data-outline-id="${focusId}"]`)
            : null;
        if (item && item !== active) item.focus();
    }, [entered, focusId, expanded]);

    const close = () => {
        onClose();
        returnFocusRef.current?.focus();
    };

    const activate = (node: OutlineNode) => {
        if (node.page == null) return;
        const page = node.page as PageRef;
        // The reader keeps their zoom and the view does not move sideways.
        places.jump(() => {
            if (node.top == null) stage.goToPage(page, { behavior: 'instant', arrivalAlign: { x: 'keep' } });
            else stage.goToDestination({ kind: 'xyz', page, x: null, y: node.top, zoom: null }, { behavior: 'instant' });
        });
        const { x, y } = stage.getCamera();
        picked.current = { id: node.id, x, y };
        setCurrentId(node.id);
        const viewer = panelRef.current?.closest<HTMLElement>('.prks-pdf-viewer');
        if (viewer && viewer.clientWidth < NARROW_VIEWER_PX) {
            onClose();
            viewer.querySelector<HTMLElement>('.prks-pdf-viewport')?.focus();
        }
    };

    const toggle = (id: string) => {
        setExpanded((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
        }
        if (load.status !== 'ready' || !treeRef.current?.contains(event.target as Node)) return;
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const result = outlineKey(load.nodes, expanded, focusId, event.key);
        if (!result) return;
        event.preventDefault();
        event.stopPropagation();
        if (result.expanded !== expanded) setExpanded(result.expanded);
        setFocusId(result.focusId);
        if (result.activate) {
            const row = visibleOutline(load.nodes, result.expanded).find((r) => r.node.id === result.focusId);
            if (row) activate(row.node);
        }
    };

    return (
        <aside
            ref={panelRef}
            id={panelId}
            className="prks-pdf-outline"
            data-prks-role="pdf-outline"
            aria-labelledby={headingId}
            tabIndex={-1}
            hidden={!open}
            onKeyDown={onKeyDown}
        >
            <div className="prks-pdf-outline__header">
                <span id={headingId} className="prks-pdf-outline__heading">
                    Outline
                </span>
                <button type="button" title="Close outline" aria-label="Close outline" onClick={close}>
                    <Icon d={ICONS.close} />
                </button>
            </div>
            {load.status === 'idle' || load.status === 'loading' ? (
                <p className="prks-pdf-outline__state" role="status">
                    Loading outline…
                </p>
            ) : load.status === 'error' ? (
                <p className="prks-pdf-outline__state prks-pdf-outline__state--error" role="status">
                    Could not read the outline.
                </p>
            ) : load.nodes.length === 0 ? (
                <p className="prks-pdf-outline__state" role="status">
                    This PDF has no outline.
                </p>
            ) : (
                <ul ref={treeRef} role="tree" className="prks-pdf-outline__tree" aria-labelledby={headingId}>
                    {load.nodes.map((node, index) => (
                        <OutlineItem
                            key={node.id}
                            node={node}
                            setSize={load.nodes.length}
                            position={index + 1}
                            expanded={expanded}
                            focusId={focusId}
                            currentId={marked}
                            onToggle={toggle}
                            onActivate={activate}
                            onFocusItem={setFocusId}
                        />
                    ))}
                </ul>
            )}
        </aside>
    );
}
