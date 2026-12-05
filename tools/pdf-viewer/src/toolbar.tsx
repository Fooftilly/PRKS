import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import { useDocumentState } from '@embedpdf/core/react';
import { ZoomMode, useZoom } from '@embedpdf/plugin-zoom/react';
import { useScroll } from '@embedpdf/plugin-scroll/react';
import { usePan } from '@embedpdf/plugin-pan/react';
import { useAnnotation } from '@embedpdf/plugin-annotation/react';
import { useHistoryCapability } from '@embedpdf/plugin-history/react';
import { useInteractionManager } from '@embedpdf/plugin-interaction-manager/react';
import type { ViewerMode } from './types';
import type { ViewerController } from './controller';
import { Icon, ICONS } from './icons';
import { pageLabel, resolvePageQuery } from './page-labels';
import { usePageLabels } from './page-labels-context';

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

function MarkupTools({
    toolId,
    onHighlight,
    onUnderline,
}: {
    toolId: string | null;
    onHighlight: () => void;
    onUnderline: () => void;
}) {
    return (
        <>
            <button
                type="button"
                className={toolId === 'highlight' ? 'is-active' : ''}
                title="Highlight"
                aria-label="Highlight"
                aria-pressed={toolId === 'highlight'}
                onClick={onHighlight}
            >
                <Icon d={ICONS.highlight} />
            </button>
            <button
                type="button"
                className={toolId === 'underline' ? 'is-active' : ''}
                title="Underline"
                aria-label="Underline"
                aria-pressed={toolId === 'underline'}
                onClick={onUnderline}
            >
                <Icon d={ICONS.underline} />
            </button>
        </>
    );
}

function AnnotationDrawerButton({
    controller,
    onToggle,
}: {
    controller: ViewerController;
    onToggle: () => void;
}) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        controller.bindAnnotationDrawerChrome({ setOpen });
        return () => controller.bindAnnotationDrawerChrome({ setOpen: () => {} });
    }, [controller]);
    return (
        <button
            type="button"
            className={open ? 'is-active' : ''}
            title="Annotations"
            aria-label="Annotations"
            aria-pressed={open}
            onClick={onToggle}
        >
            <Icon d={ICONS.list} />
        </button>
    );
}

function HistoryTools({ onUndo, onRedo }: { onUndo: () => void; onRedo: () => void }) {
    return (
        <>
            <button type="button" title="Undo" aria-label="Undo" onClick={onUndo}>
                <Icon d={ICONS.undo} />
            </button>
            <button type="button" title="Redo" aria-label="Redo" onClick={onRedo}>
                <Icon d={ICONS.redo} />
            </button>
        </>
    );
}

function PageField({
    page,
    total,
    onGo,
    onNumbering,
}: {
    page: number;
    total: number;
    onGo: (n: number) => void;
    onNumbering?: () => void;
}) {
    const labels = usePageLabels();
    const shown = labels ? pageLabel(labels, page).trim() : String(page);
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(shown);
    const [choices, setChoices] = useState<number[]>([]);
    const [missing, setMissing] = useState('');
    const inputRef = useRef<HTMLInputElement | null>(null);
    const wrapRef = useRef<HTMLSpanElement | null>(null);
    const editingRef = useRef(false);
    const focusedText = useRef(shown);
    const hintId = useId();
    const digits = Math.max(2, String(total || 0).length);
    const width = labels ? Math.min(12, Math.max(3, (editing ? draft : shown).length)) : digits;

    useEffect(() => {
        if (!editing) setDraft(shown);
    }, [shown, editing]);

    const close = () => {
        editingRef.current = false;
        setEditing(false);
        setChoices([]);
        setMissing('');
        setDraft(shown);
    };

    const go = (next: number) => {
        close();
        inputRef.current?.blur();
        if (next !== page) onGo(next);
    };

    const commit = (ask: boolean) => {
        if (!editingRef.current) return;
        const raw = draft.trim();
        // The page or the labels can change under a box that has focus: its text then names another page.
        if (!raw || (!ask && raw === focusedText.current)) {
            close();
            if (ask) inputRef.current?.blur();
            return;
        }
        const query = resolvePageQuery(raw, labels, total);
        if (query.kind === 'page') {
            go(query.page);
        } else if (!ask) {
            close();
        } else if (query.kind === 'choose') {
            setMissing('');
            setChoices(query.pages);
        } else {
            setChoices([]);
            setMissing(raw);
        }
    };

    const isolate = (event: ReactKeyboardEvent) => {
        event.stopPropagation();
    };

    const popup = choices.length > 0 || !!missing;

    return (
        <span
            ref={wrapRef}
            className="prks-pdf-toolbar__pages prks-pdf-toolbar__cluster"
            onBlur={(event) => {
                const next = event.relatedTarget;
                if (next instanceof Node && wrapRef.current?.contains(next)) return;
                if (popup) close();
                else commit(false);
            }}
        >
            <input
                ref={inputRef}
                className={'prks-pdf-toolbar__page-input' + (labels ? ' prks-pdf-toolbar__page-input--label' : '')}
                type="text"
                inputMode={labels ? 'text' : 'numeric'}
                autoComplete="off"
                spellCheck={false}
                disabled={!total}
                aria-label={labels ? 'Page label' : 'Page number'}
                aria-invalid={missing ? true : undefined}
                aria-describedby={popup ? hintId : undefined}
                title={
                    labels
                        ? `Page label${shown ? ` ${shown}` : ''}. Type a label, or # and a number for a PDF page.`
                        : 'Page number'
                }
                placeholder={labels ? '–' : undefined}
                value={editing ? draft : shown}
                style={{ width: `${width + 0.8}ch` }}
                onFocus={(event) => {
                    if (editingRef.current) return;
                    editingRef.current = true;
                    focusedText.current = shown;
                    setEditing(true);
                    setDraft(shown);
                    const el = event.currentTarget;
                    requestAnimationFrame(() => {
                        // select() would give the focus back after a fast Enter.
                        if (document.activeElement === el) el.select();
                    });
                }}
                onChange={(event) => {
                    editingRef.current = true;
                    setEditing(true);
                    setDraft(event.target.value);
                    setChoices([]);
                    setMissing('');
                }}
                onKeyDown={(event) => {
                    isolate(event);
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        commit(true);
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        close();
                        inputRef.current?.blur();
                    } else if (event.key === 'ArrowDown' && choices.length) {
                        event.preventDefault();
                        wrapRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
                    }
                }}
                onKeyUp={isolate}
            />
            <PagePosition
                page={page}
                total={total}
                onNumbering={
                    onNumbering &&
                    (() => {
                        close();
                        onNumbering();
                    })
                }
            >
                {labels ? (
                    <span className="prks-pdf-toolbar__page-total prks-pdf-toolbar__page-total--label">
                        <span className="prks-pdf-toolbar__page-wide">PDF </span>
                        {page}
                        <span className="prks-pdf-toolbar__page-wide"> / {total || '—'}</span>
                    </span>
                ) : (
                    <>
                        <span className="prks-pdf-toolbar__page-sep" aria-hidden="true">
                            /
                        </span>
                        <span className="prks-pdf-toolbar__page-total" style={{ minWidth: `${digits}ch` }}>
                            {total || '—'}
                        </span>
                    </>
                )}
            </PagePosition>
            {choices.length ? (
                <div
                    className="prks-pdf-toolbar__menu prks-pdf-toolbar__page-menu"
                    role="menu"
                    aria-label={`Pages that match ${draft.trim()}`}
                    // Safari gives a clicked button no focus: the input's blur would close the menu before the click.
                    onMouseDown={(event) => event.preventDefault()}
                    onKeyDown={(event) => {
                        isolate(event);
                        const items = Array.from(
                            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
                        );
                        const at = items.indexOf(document.activeElement as HTMLButtonElement);
                        if (event.key === 'Escape') {
                            event.preventDefault();
                            setChoices([]);
                            inputRef.current?.focus();
                        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                            event.preventDefault();
                            const step = event.key === 'ArrowDown' ? 1 : -1;
                            items[(at + step + items.length) % items.length]?.focus();
                        }
                    }}
                >
                    <span id={hintId} className="prks-pdf-toolbar__page-hint">
                        {choices.length} pages match this text
                    </span>
                    {choices.map((n) => {
                        const label = pageLabel(labels, n).trim();
                        return (
                            <button key={n} type="button" role="menuitem" onClick={() => go(n)}>
                                {label ? `${label} · PDF page ${n}` : `PDF page ${n}`}
                            </button>
                        );
                    })}
                </div>
            ) : null}
            {missing ? (
                <div id={hintId} className="prks-pdf-toolbar__menu prks-pdf-toolbar__page-menu" role="status">
                    <span className="prks-pdf-toolbar__page-hint">
                        No page has the label “{missing}”. Type # and a number for a PDF page.
                    </span>
                </div>
            ) : null}
        </span>
    );
}

/** The position beside the page box. In a Work it is the control that opens Page numbering. */
function PagePosition({
    page,
    total,
    onNumbering,
    children,
}: {
    page: number;
    total: number;
    onNumbering?: () => void;
    children: ReactNode;
}) {
    if (!onNumbering) return <span className="prks-pdf-toolbar__page-position">{children}</span>;
    const position = `PDF page ${page} of ${total}`;
    return (
        <button
            type="button"
            className="prks-pdf-toolbar__page-position"
            title={`Page numbering (${position})`}
            aria-label={`Page numbering, ${position}`}
            aria-haspopup="dialog"
            disabled={!total}
            onClick={onNumbering}
        >
            {children}
        </button>
    );
}

export function Toolbar({
    documentId,
    mode,
    documentTitle,
    documentTypeLabel,
    documentTypeColor,
    documentTypeBorder,
    controller,
    onAnnotationDrawerToggle,
    onPageLabelsRequest,
    outlineOpen,
    outlinePanelId,
    outlineButtonRef,
    onOutlineToggle,
}: {
    documentId: string;
    mode: ViewerMode;
    documentTitle?: string;
    documentTypeLabel?: string;
    documentTypeColor?: string;
    documentTypeBorder?: string;
    controller: ViewerController;
    onAnnotationDrawerToggle?: () => void;
    onPageLabelsRequest?: (info: { pageNumber: number; pageCount: number }) => void;
    outlineOpen: boolean;
    outlinePanelId: string;
    outlineButtonRef: RefObject<HTMLButtonElement | null>;
    onOutlineToggle: () => void;
}) {
    const { provides: zoom, state: zoomState } = useZoom(documentId);
    const { provides: scroll, state: scrollState } = useScroll(documentId);
    const { provides: pan, isPanning } = usePan(documentId);
    const { provides: annotation } = useAnnotation(documentId);
    const { provides: historyCap } = useHistoryCapability();
    const { provides: interaction } = useInteractionManager(documentId);
    const history = historyCap?.forDocument(documentId);
    const outlineAvailable = useDocumentState(documentId)?.status === 'loaded';
    const outlineShown = outlineAvailable && outlineOpen;
    const work = mode === 'work';
    const pct = Math.round((zoomState?.currentZoomLevel || 1) * 100);
    const page = (scroll && scroll.getCurrentPage()) || scrollState.currentPage || 1;
    const total = (scroll && scroll.getTotalPages()) || scrollState.totalPages || 0;
    const toolId = annotation?.getActiveTool()?.id || null;
    const pointerActive = !isPanning && !toolId;
    const [zoomOpen, setZoomOpen] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const zoomWrap = useRef<HTMLDivElement | null>(null);
    const moreWrap = useRef<HTMLDivElement | null>(null);
    const title = (documentTitle || '').trim();
    const typeLabel = (documentTypeLabel || '').trim();
    const showIdentity = !!(title || typeLabel);

    const go = (n: number) => {
        if (!total) return;
        const next = Math.min(total, Math.max(1, n));
        scroll?.scrollToPage({ pageNumber: next, behavior: 'auto' });
    };

    useEffect(() => {
        if (!zoomOpen && !moreOpen) return;
        const onPointer = (event: PointerEvent) => {
            const t = event.target;
            if (!(t instanceof Node)) return;
            if (zoomWrap.current && zoomWrap.current.contains(t)) return;
            if (moreWrap.current && moreWrap.current.contains(t)) return;
            setZoomOpen(false);
            setMoreOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            setZoomOpen(false);
            setMoreOpen(false);
        };
        document.addEventListener('pointerdown', onPointer);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('pointerdown', onPointer);
            document.removeEventListener('keydown', onKey);
        };
    }, [zoomOpen, moreOpen]);

    const closeMenus = () => {
        setZoomOpen(false);
        setMoreOpen(false);
    };

    const markup = {
        onHighlight: () => {
            pan?.disablePan();
            annotation?.setActiveTool('highlight');
            closeMenus();
        },
        onUnderline: () => {
            pan?.disablePan();
            annotation?.setActiveTool('underline');
            closeMenus();
        },
        onUndo: () => {
            history?.undo();
            closeMenus();
        },
        onRedo: () => {
            history?.redo();
            closeMenus();
        },
    };

    const badgeStyle =
        documentTypeColor || documentTypeBorder
            ? {
                  background: documentTypeColor || undefined,
                  borderColor: documentTypeBorder || documentTypeColor || undefined,
              }
            : undefined;

    return (
        <div className="prks-pdf-toolbar" role="toolbar" aria-label="PDF reader">
            {showIdentity ? (
                <>
                    <div className="prks-pdf-toolbar__identity">
                        {title ? (
                            <span className="prks-pdf-toolbar__title" title={title}>
                                {title}
                            </span>
                        ) : null}
                        {typeLabel ? (
                            <span className="prks-pdf-toolbar__type" style={badgeStyle} title={typeLabel}>
                                {typeLabel}
                            </span>
                        ) : null}
                    </div>
                    <span className="prks-pdf-toolbar__sep" />
                </>
            ) : null}
            <div className="prks-pdf-toolbar__group">
                <button
                    ref={outlineButtonRef}
                    type="button"
                    className={outlineShown ? 'is-active' : ''}
                    title="Outline"
                    aria-label="Outline"
                    disabled={!outlineAvailable}
                    aria-expanded={outlineShown}
                    aria-controls={outlineShown ? outlinePanelId : undefined}
                    onClick={() => {
                        closeMenus();
                        onOutlineToggle();
                    }}
                >
                    <Icon d={ICONS.outline} />
                </button>
                <button
                    type="button"
                    title="Find in document (Ctrl+F)"
                    aria-label="Find in document"
                    aria-keyshortcuts="Control+F Meta+F"
                    disabled={!outlineAvailable}
                    onClick={() => {
                        closeMenus();
                        controller.requestSearchOpen();
                    }}
                >
                    <Icon d={ICONS.search} />
                </button>
            </div>
            <span className="prks-pdf-toolbar__sep" />
            <div className="prks-pdf-toolbar__group">
                <button
                    type="button"
                    className={pointerActive ? 'is-active' : ''}
                    title="Pointer"
                    aria-label="Pointer"
                    aria-pressed={pointerActive}
                    onClick={() => {
                        annotation?.setActiveTool(null);
                        pan?.disablePan();
                        interaction?.activate('pointerMode');
                    }}
                >
                    <Icon d={ICONS.pointer} />
                </button>
                <button
                    type="button"
                    className={isPanning ? 'is-active' : ''}
                    title="Pan"
                    aria-label="Pan"
                    aria-pressed={!!isPanning}
                    onClick={() => {
                        annotation?.setActiveTool(null);
                        pan?.enablePan();
                    }}
                >
                    <Icon d={ICONS.pan} />
                </button>
            </div>
            <span className="prks-pdf-toolbar__sep" />
            <div className="prks-pdf-toolbar__group">
                <button
                    type="button"
                    title="Previous page"
                    aria-label="Previous page"
                    disabled={page <= 1}
                    onClick={() => go(page - 1)}
                >
                    <Icon d={ICONS.prev} />
                </button>
                <PageField
                    page={page}
                    total={total}
                    onGo={go}
                    onNumbering={
                        work && onPageLabelsRequest
                            ? () => onPageLabelsRequest({ pageNumber: page, pageCount: total })
                            : undefined
                    }
                />
                <button
                    type="button"
                    title="Next page"
                    aria-label="Next page"
                    disabled={!total || page >= total}
                    onClick={() => go(page + 1)}
                >
                    <Icon d={ICONS.next} />
                </button>
            </div>
            <span className="prks-pdf-toolbar__sep" />
            <div className="prks-pdf-toolbar__group">
                <button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => zoom?.zoomOut()}>
                    <Icon d={ICONS.minus} />
                </button>
                <div className="prks-pdf-toolbar__cluster" ref={zoomWrap}>
                    <button
                        type="button"
                        className="prks-pdf-toolbar__zoom"
                        title="Zoom level"
                        aria-label={`${pct}% zoom`}
                        aria-haspopup="menu"
                        aria-expanded={zoomOpen}
                        onClick={() => {
                            setMoreOpen(false);
                            setZoomOpen((open) => !open);
                        }}
                    >
                        <span className="prks-pdf-toolbar__zoom-pct">{pct}%</span>
                        <Icon d={ICONS.chevronDown} size={12} />
                    </button>
                    {zoomOpen ? (
                        <div className="prks-pdf-toolbar__menu" role="menu">
                            {ZOOM_PRESETS.map((level) => (
                                <button
                                    key={level}
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                        zoom?.requestZoom(level);
                                        setZoomOpen(false);
                                    }}
                                >
                                    {Math.round(level * 100)}%
                                </button>
                            ))}
                            <span className="prks-pdf-toolbar__menu-sep" />
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    zoom?.requestZoom(ZoomMode.FitWidth);
                                    setZoomOpen(false);
                                }}
                            >
                                Fit width
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    zoom?.requestZoom(ZoomMode.FitPage);
                                    setZoomOpen(false);
                                }}
                            >
                                Fit page
                            </button>
                        </div>
                    ) : null}
                </div>
                <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => zoom?.zoomIn()}>
                    <Icon d={ICONS.plus} />
                </button>
            </div>
            {onAnnotationDrawerToggle ? (
                <>
                    <span className="prks-pdf-toolbar__sep" />
                    <div className="prks-pdf-toolbar__group">
                        <AnnotationDrawerButton controller={controller} onToggle={onAnnotationDrawerToggle} />
                    </div>
                </>
            ) : null}
            {work ? (
                <>
                    <span className="prks-pdf-toolbar__sep prks-pdf-toolbar__sep--secondary" />
                    <div className="prks-pdf-toolbar__secondary">
                        <div className="prks-pdf-toolbar__group">
                            <MarkupTools toolId={toolId} onHighlight={markup.onHighlight} onUnderline={markup.onUnderline} />
                        </div>
                        <span className="prks-pdf-toolbar__sep" />
                        <div className="prks-pdf-toolbar__group">
                            <HistoryTools onUndo={markup.onUndo} onRedo={markup.onRedo} />
                        </div>
                    </div>
                    <div className="prks-pdf-toolbar__cluster prks-pdf-toolbar__more" ref={moreWrap}>
                        <button
                            type="button"
                            title="More tools"
                            aria-label="More tools"
                            aria-haspopup="menu"
                            aria-expanded={moreOpen}
                            onClick={() => {
                                setZoomOpen(false);
                                setMoreOpen((open) => !open);
                            }}
                        >
                            ⋯
                        </button>
                        {moreOpen ? (
                            <div className="prks-pdf-toolbar__menu prks-pdf-toolbar__menu--end" role="menu">
                                <MarkupTools toolId={toolId} onHighlight={markup.onHighlight} onUnderline={markup.onUnderline} />
                                <HistoryTools onUndo={markup.onUndo} onRedo={markup.onRedo} />
                            </div>
                        ) : null}
                    </div>
                </>
            ) : null}
        </div>
    );
}
