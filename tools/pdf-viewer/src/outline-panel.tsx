import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { useRegistry } from '@embedpdf/core/react';
import { useDocumentManagerCapability } from '@embedpdf/plugin-document-manager/react';
import { useScroll } from '@embedpdf/plugin-scroll/react';
import { buildOutline, outlineKey, outlineScrollTarget, visibleOutline, type OutlineNode } from './outline';
import { Icon, ICONS } from './icons';
import { pageName, pageText } from './page-labels';
import { usePageLabels } from './page-labels-context';

export const NARROW_VIEWER_PX = 640;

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
    onToggle,
    onActivate,
    onFocusItem,
}: {
    node: OutlineNode;
    setSize: number;
    position: number;
    expanded: ReadonlySet<string>;
    focusId: string;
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
    documentId,
    open,
    panelId,
    onClose,
    onNavigate,
    returnFocusRef,
}: {
    documentId: string;
    open: boolean;
    panelId: string;
    onClose: () => void;
    onNavigate: () => void;
    returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
    const { registry } = useRegistry();
    const { provides: docs } = useDocumentManagerCapability();
    const { provides: scroll } = useScroll(documentId);
    const [load, setLoad] = useState<LoadState>({ status: 'idle' });
    const wanted = open || load.status !== 'idle';
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const [focusId, setFocusId] = useState('');
    const panelRef = useRef<HTMLElement | null>(null);
    const treeRef = useRef<HTMLUListElement | null>(null);
    const headingId = useId();

    useEffect(() => {
        if (!wanted) return;
        const doc = docs?.getDocument(documentId);
        const engine = registry?.getEngine();
        if (!doc || !engine) return;
        let alive = true;
        setLoad({ status: 'loading' });
        engine
            .getBookmarks(doc)
            .toPromise()
            .then(
                (result) => {
                    if (!alive) return;
                    const nodes = buildOutline(result.bookmarks || [], doc.pageCount);
                    setLoad({ status: 'ready', nodes });
                    setFocusId(nodes.length ? nodes[0].id : '');
                },
                () => {
                    if (alive) setLoad({ status: 'error' });
                },
            );
        return () => {
            alive = false;
        };
    }, [wanted, registry, docs, documentId]);

    useEffect(() => {
        if (open) panelRef.current?.focus();
    }, [open]);

    useEffect(() => {
        const active = document.activeElement;
        if (active !== panelRef.current && !treeRef.current?.contains(active)) return;
        const item = focusId
            ? treeRef.current?.querySelector<HTMLElement>(`[data-outline-id="${focusId}"]`)
            : null;
        if (item && item !== active) item.focus();
    }, [open, focusId, expanded, load]);

    const close = () => {
        onClose();
        returnFocusRef.current?.focus();
    };

    const activate = (node: OutlineNode) => {
        const doc = docs?.getDocument(documentId);
        if (!doc || !scroll) return;
        const page = node.pageIndex != null ? doc.pages[node.pageIndex] : undefined;
        const target = outlineScrollTarget(node, page ? page.size.height : 0, page?.boxes?.crop.bottom ?? 0);
        if (!target) return;
        onNavigate();
        // 'auto' scrolls synchronously (viewport patch); any other behavior waits a frame.
        scroll.scrollToPage({ ...target, behavior: 'auto' });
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
