import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import { useStage, useStageState } from '@embedpdf/react/stage';
import { useInteraction, useInteractionState } from '@embedpdf/react/interaction';
import { useHistory } from '@embedpdf/react/history';
import { TOOLBAR_LABELS } from './toolbar-labels';
import type { PageColor, ToolbarLabels } from './toolbar-labels';
import type { PageColorChoice, ViewerMode } from './types';
import type { ViewerController } from './controller';
import type { HighlightMeanings } from './markup';
import { Icon, ICONS } from './icons';
import { pageLabel, resolvePageQuery } from './page-labels';
import { usePageLabels } from './page-labels-context';
import type { PageSpread } from './page-width';
import { useReaderFit } from './reader-fit';
import type { DocumentMapState } from './document-map-view';
import { useReadingPlaces } from './reading-places';
import { SentenceModeContext } from './sentence-mode';

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

const PAGE_SPREADS: readonly PageSpread[] = ['one', 'two', 'cover'];

const PAGE_COLORS: readonly PageColor[] = ['white', 'warm', 'dark'];

const MENU_MARGIN = 4;

function fitInReader(menu: HTMLDivElement, bar: Element, reader: Element) {
    menu.style.translate = '';
    menu.style.maxHeight = '';
    menu.style.overflowY = '';
    const edges = bar.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    const shift = Math.max(edges.left + MENU_MARGIN - box.left, Math.min(0, edges.right - MENU_MARGIN - box.right));
    if (shift) menu.style.translate = `${shift}px`;
    const bottom = reader.getBoundingClientRect().bottom - MENU_MARGIN;
    if (box.bottom > bottom) {
        menu.style.maxHeight = `${bottom - box.top}px`;
        menu.style.overflowY = 'auto';
    }
}

/**
 * Keeps an open menu inside the reader, also when the reader changes size, and
 * lets it scroll when it is taller than the reader. The controls wrap in a
 * narrow reader, so its button can be near either edge.
 */
function keepInReader(menu: HTMLDivElement | null) {
    const bar = menu?.closest('.prks-pdf-toolbar');
    const reader = menu?.closest('.prks-pdf-viewer');
    if (!menu || !bar || !reader) return;
    fitInReader(menu, bar, reader);
    const observer = new ResizeObserver(() => fitInReader(menu, bar, reader));
    observer.observe(reader);
    return () => observer.disconnect();
}

function MarkupTools({
    labels,
    meanings,
    toolId,
    named = false,
    onHighlight,
    onUnderline,
}: {
    labels: ToolbarLabels;
    meanings: HighlightMeanings;
    toolId: string | null;
    named?: boolean;
    onHighlight: () => void;
    onUnderline: () => void;
}) {
    const chosen = useSyncExternalStore(meanings.subscribe, meanings.chosen);
    return (
        <>
            <button
                type="button"
                className={toolId === 'highlight' ? 'is-active' : ''}
                title={chosen ? labels.highlightAs(chosen.name) : labels.highlight}
                aria-label={labels.highlight}
                aria-pressed={toolId === 'highlight'}
                onClick={onHighlight}
            >
                <span className="prks-pdf-toolbar__marker">
                    <Icon d={ICONS.highlight} />
                    {chosen ? <span className="prks-pdf-toolbar__ink" style={{ background: chosen.color }} /> : null}
                </span>
                {named ? labels.highlight : null}
            </button>
            <button
                type="button"
                className={toolId === 'underline' ? 'is-active' : ''}
                title={labels.underline}
                aria-label={labels.underline}
                aria-pressed={toolId === 'underline'}
                onClick={onUnderline}
            >
                <Icon d={ICONS.underline} />
                {named ? labels.underline : null}
            </button>
        </>
    );
}

function PointerTools({
    toolId,
    named = false,
    onTool,
}: {
    toolId: string | null;
    named?: boolean;
    onTool: (id: 'pointer' | 'pan') => void;
}) {
    return (
        <>
            <button
                type="button"
                className={toolId === 'pointer' ? 'is-active' : ''}
                title="Pointer"
                aria-label="Pointer"
                aria-pressed={toolId === 'pointer'}
                onClick={() => onTool('pointer')}
            >
                <Icon d={ICONS.pointer} />
                {named ? 'Pointer' : null}
            </button>
            <button
                type="button"
                className={toolId === 'pan' ? 'is-active' : ''}
                title="Pan"
                aria-label="Pan"
                aria-pressed={toolId === 'pan'}
                onClick={() => onTool('pan')}
            >
                <Icon d={ICONS.pan} />
                {named ? 'Pan' : null}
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

function HistoryTools({
    labels,
    named = false,
    onUndo,
    onRedo,
}: {
    labels: ToolbarLabels;
    named?: boolean;
    onUndo: () => void;
    onRedo: () => void;
}) {
    return (
        <>
            <button type="button" title={labels.undo} aria-label={labels.undo} onClick={onUndo}>
                <Icon d={ICONS.undo} />
                {named ? labels.undo : null}
            </button>
            <button type="button" title={labels.redo} aria-label={labels.redo} onClick={onRedo}>
                <Icon d={ICONS.redo} />
                {named ? labels.redo : null}
            </button>
        </>
    );
}

function DownloadTool({
    labels,
    named = false,
    onDownload,
}: {
    labels: ToolbarLabels;
    named?: boolean;
    onDownload: (from: HTMLElement) => void;
}) {
    return (
        <button
            type="button"
            title={labels.download}
            aria-label={labels.download}
            aria-haspopup="dialog"
            onClick={(event) => onDownload(event.currentTarget)}
        >
            <Icon d={ICONS.download} />
            {named ? labels.download : null}
        </button>
    );
}

function PageField({
    page,
    lastInRow,
    total,
    onGo,
    onNumbering,
}: {
    page: number;
    /** The page beside it at the end of the row, or the page itself. */
    lastInRow: number;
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
    const pages = lastInRow > page ? `${page}–${lastInRow}` : String(page);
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
                pages={pages}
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
                        {pages}
                        <span className="prks-pdf-toolbar__page-wide"> / {total || '—'}</span>
                    </span>
                ) : (
                    <>
                        {lastInRow > page ? <span className="prks-pdf-toolbar__page-last">–{lastInRow}</span> : null}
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
                    ref={keepInReader}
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
                <div ref={keepInReader} id={hintId} className="prks-pdf-toolbar__menu prks-pdf-toolbar__page-menu" role="status">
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
    pages,
    total,
    onNumbering,
    children,
}: {
    pages: string;
    total: number;
    onNumbering?: () => void;
    children: ReactNode;
}) {
    if (!onNumbering) return <span className="prks-pdf-toolbar__page-position">{children}</span>;
    const position = `PDF ${pages.includes('–') ? 'pages' : 'page'} ${pages} of ${total}`;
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
    mode,
    labels = TOOLBAR_LABELS,
    documentTitle,
    documentTypeLabel,
    documentTypeColor,
    documentTypeBorder,
    controller,
    onAnnotationDrawerToggle,
    onPageLabelsRequest,
    onDownloadRequest,
    onToolbarResize,
    pageColor,
    meanings,
    shownColor,
    map,
    outlineOpen,
    outlinePanelId,
    outlineButtonRef,
    onOutlineToggle,
}: {
    mode: ViewerMode;
    labels?: ToolbarLabels;
    documentTitle?: string;
    documentTypeLabel?: string;
    documentTypeColor?: string;
    documentTypeBorder?: string;
    controller: ViewerController;
    onAnnotationDrawerToggle?: () => void;
    onPageLabelsRequest?: (info: { pageNumber: number; pageCount: number }) => void;
    onDownloadRequest?: (from: HTMLElement) => void;
    onToolbarResize?: (toolbar: HTMLElement) => void;
    pageColor?: PageColorChoice;
    meanings: HighlightMeanings;
    shownColor: PageColor;
    map: DocumentMapState;
    outlineOpen: boolean;
    outlinePanelId: string;
    outlineButtonRef: RefObject<HTMLButtonElement | null>;
    onOutlineToggle: () => void;
}) {
    const stage = useStage();
    const places = useReadingPlaces();
    const sentences = useContext(SentenceModeContext);
    const fit = useReaderFit();
    const { zoomLevel, currentPageIndex, pageCount } = useStageState((state) => ({
        zoomLevel: state.zoomLevel,
        currentPageIndex: state.currentPageIndex,
        pageCount: state.pageCount,
    }));
    const interaction = useInteraction();
    const toolId = useInteractionState((state) => state.activeToolId);
    const history = useHistory();
    const work = mode === 'work';
    const pct = Math.round((zoomLevel || 1) * 100);
    const row = stage.listCurrentPages();
    const page = (row[0]?.index ?? currentPageIndex) + 1;
    const lastInRow = Math.max(page, page + row.length - 1);
    const total = pageCount;
    const markupId = toolId === 'highlight' || toolId === 'underline' ? toolId : null;
    const [zoomOpen, setZoomOpen] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const noRoomId = useId();
    const zoomWrap = useRef<HTMLDivElement | null>(null);
    const moreWrap = useRef<HTMLDivElement | null>(null);
    const bar = useRef<HTMLDivElement | null>(null);
    const title = (documentTitle || '').trim();
    const typeLabel = (documentTypeLabel || '').trim();
    const showIdentity = !!(title || typeLabel);

    const go = (n: number) => {
        if (!total) return;
        const next = Math.min(total, Math.max(1, n));
        stage.goToPage(next - 1);
    };

    useEffect(() => {
        const toolbar = bar.current;
        if (!toolbar || !onToolbarResize) return;
        const observer = new ResizeObserver(() => onToolbarResize(toolbar));
        observer.observe(toolbar);
        return () => observer.disconnect();
    }, [onToolbarResize]);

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
            if (controller.allowsUserAnnotationMutation()) interaction.activateTool('highlight');
            closeMenus();
        },
        onUnderline: () => {
            if (controller.allowsUserAnnotationMutation()) interaction.activateTool('underline');
            closeMenus();
        },
        onUndo: () => {
            if (controller.allowsUserAnnotationMutation()) void history.undo();
            closeMenus();
        },
        onRedo: () => {
            if (controller.allowsUserAnnotationMutation()) void history.redo();
            closeMenus();
        },
    };

    const typeColors = { '--doc-type-color': documentTypeColor, '--doc-type-border': documentTypeBorder } as CSSProperties;

    return (
        <div ref={bar} className="prks-pdf-toolbar" role="toolbar" aria-label="PDF reader">
            {showIdentity ? (
                <>
                    <div className="prks-pdf-toolbar__identity">
                        {title ? (
                            <span className="prks-pdf-toolbar__title" title={title}>
                                {title}
                            </span>
                        ) : null}
                        {typeLabel ? (
                            <span className="prks-doc-type prks-pdf-toolbar__type" style={typeColors} title={typeLabel}>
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
                    className={outlineOpen ? 'is-active' : ''}
                    title="Outline"
                    aria-label="Outline"
                    aria-expanded={outlineOpen}
                    aria-controls={outlineOpen ? outlinePanelId : undefined}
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
                    onClick={() => {
                        closeMenus();
                        controller.requestSearchOpen();
                    }}
                >
                    <Icon d={ICONS.search} />
                </button>
            </div>
            <span className="prks-pdf-toolbar__sep" />
            <div className={`prks-pdf-toolbar__group${work ? ' prks-pdf-toolbar__tools--in-more' : ''}`}>
                <PointerTools toolId={toolId} onTool={interaction.activateTool} />
            </div>
            <span className="prks-pdf-toolbar__sep" />
            <div className="prks-pdf-toolbar__group">
                <button
                    type="button"
                    className={work ? 'prks-pdf-toolbar__roomy' : ''}
                    title={labels.previousPage}
                    aria-label={labels.previousPage}
                    disabled={!stage.canGoPrevious()}
                    onClick={() => stage.previousPage()}
                >
                    <Icon d={ICONS.prev} />
                </button>
                <PageField
                    page={page}
                    lastInRow={lastInRow}
                    total={total}
                    onGo={(next) => places.jump(() => go(next))}
                    onNumbering={
                        work && onPageLabelsRequest
                            ? () => onPageLabelsRequest({ pageNumber: page, pageCount: total })
                            : undefined
                    }
                />
                <button
                    type="button"
                    className={work ? 'prks-pdf-toolbar__roomy' : ''}
                    title={labels.nextPage}
                    aria-label={labels.nextPage}
                    disabled={!stage.canGoNext()}
                    onClick={() => stage.nextPage()}
                >
                    <Icon d={ICONS.next} />
                </button>
            </div>
            <span className="prks-pdf-toolbar__sep" />
            <div className="prks-pdf-toolbar__group">
                <button
                    type="button"
                    className="prks-pdf-toolbar__roomy"
                    title={labels.zoomOut}
                    aria-label={labels.zoomOut}
                    onClick={() => stage.zoomOut()}
                >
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
                        <div ref={keepInReader} className="prks-pdf-toolbar__menu" role="menu">
                            <div className="prks-pdf-toolbar__compact" role="none">
                                <button type="button" role="menuitem" onClick={() => stage.zoomIn()}>
                                    {labels.zoomIn}
                                </button>
                                <button type="button" role="menuitem" onClick={() => stage.zoomOut()}>
                                    {labels.zoomOut}
                                </button>
                                <span className="prks-pdf-toolbar__menu-sep" />
                            </div>
                            {ZOOM_PRESETS.map((level) => (
                                <button
                                    key={level}
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                        fit.zoomTo(level);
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
                                    fit.fitWidth();
                                    setZoomOpen(false);
                                }}
                            >
                                Fit width
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                    stage.fitPage();
                                    setZoomOpen(false);
                                }}
                            >
                                Fit page
                            </button>
                            {total > 1 ? (
                                <div role="group" aria-label={labels.pagesInRow} className="prks-pdf-toolbar__choices">
                                    <span className="prks-pdf-toolbar__menu-sep" />
                                    {PAGE_SPREADS.map((spread) => (
                                        <button
                                            key={spread}
                                            type="button"
                                            role="menuitemradio"
                                            aria-checked={spread === fit.spread()}
                                            aria-describedby={spread !== 'one' && !fit.canPair() ? noRoomId : undefined}
                                            disabled={spread !== 'one' && !fit.canPair()}
                                            onClick={() => {
                                                fit.setSpread(spread);
                                                setZoomOpen(false);
                                            }}
                                        >
                                            {spread === 'one' ? labels.onePage : spread === 'two' ? labels.twoPages : labels.twoPagesCover}
                                        </button>
                                    ))}
                                    {fit.canPair() ? null : (
                                        <span id={noRoomId} className="prks-pdf-toolbar__page-hint">
                                            {labels.noRoomForTwo}
                                        </span>
                                    )}
                                </div>
                            ) : null}
                            {pageColor ? (
                                <div role="group" aria-label={labels.pageColor} className="prks-pdf-toolbar__choices">
                                    <span className="prks-pdf-toolbar__menu-sep" />
                                    <span className="prks-pdf-toolbar__page-hint" aria-hidden="true">
                                        {labels.pageColor}
                                    </span>
                                    {PAGE_COLORS.map((color) => (
                                        <button
                                            key={color}
                                            type="button"
                                            role="menuitemradio"
                                            aria-checked={color === shownColor}
                                            onClick={() => {
                                                pageColor.write(color);
                                                setZoomOpen(false);
                                            }}
                                        >
                                            <span className="prks-pdf-toolbar__swatch" data-color={color} />
                                            {labels.pageColors[color]}
                                        </button>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>
                <button
                    type="button"
                    className="prks-pdf-toolbar__roomy"
                    title={labels.zoomIn}
                    aria-label={labels.zoomIn}
                    onClick={() => stage.zoomIn()}
                >
                    <Icon d={ICONS.plus} />
                </button>
            </div>
            {work ? (
                <>
                    <span className="prks-pdf-toolbar__sep prks-pdf-toolbar__sep--secondary" />
                    <div className="prks-pdf-toolbar__secondary">
                        <div className="prks-pdf-toolbar__group">
                            <MarkupTools
                                labels={labels}
                                meanings={meanings}
                                toolId={markupId}
                                onHighlight={markup.onHighlight}
                                onUnderline={markup.onUnderline}
                            />
                        </div>
                        <span className="prks-pdf-toolbar__sep" />
                        <div className="prks-pdf-toolbar__group">
                            <HistoryTools labels={labels} onUndo={markup.onUndo} onRedo={markup.onRedo} />
                        </div>
                        {onDownloadRequest ? (
                            <>
                                <span className="prks-pdf-toolbar__sep" />
                                <div className="prks-pdf-toolbar__group">
                                    <DownloadTool labels={labels} onDownload={onDownloadRequest} />
                                </div>
                            </>
                        ) : null}
                    </div>
                </>
            ) : onDownloadRequest ? (
                <>
                    <span className="prks-pdf-toolbar__sep" />
                    <div className="prks-pdf-toolbar__group">
                        <DownloadTool labels={labels} onDownload={onDownloadRequest} />
                    </div>
                </>
            ) : null}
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
                    <div ref={keepInReader} className="prks-pdf-toolbar__menu prks-pdf-toolbar__menu--end" role="menu">
                        {work ? (
                            <>
                                <div className="prks-pdf-toolbar__compact" role="none">
                                    <button
                                        type="button"
                                        title={labels.previousPage}
                                        aria-label={labels.previousPage}
                                        disabled={!stage.canGoPrevious()}
                                        onClick={() => stage.previousPage()}
                                    >
                                        <Icon d={ICONS.prev} />
                                        {labels.previousPage}
                                    </button>
                                    <button
                                        type="button"
                                        title={labels.nextPage}
                                        aria-label={labels.nextPage}
                                        disabled={!stage.canGoNext()}
                                        onClick={() => stage.nextPage()}
                                    >
                                        <Icon d={ICONS.next} />
                                        {labels.nextPage}
                                    </button>
                                    <span className="prks-pdf-toolbar__menu-sep" />
                                </div>
                                <div className="prks-pdf-toolbar__compact-tools" role="none">
                                    <PointerTools
                                        named
                                        toolId={toolId}
                                        onTool={(id) => {
                                            interaction.activateTool(id);
                                            closeMenus();
                                        }}
                                    />
                                    <span className="prks-pdf-toolbar__menu-sep" />
                                </div>
                                <div className="prks-pdf-toolbar__narrow" role="none">
                                    <MarkupTools
                                        named
                                        labels={labels}
                                        meanings={meanings}
                                        toolId={markupId}
                                        onHighlight={markup.onHighlight}
                                        onUnderline={markup.onUnderline}
                                    />
                                    <HistoryTools named labels={labels} onUndo={markup.onUndo} onRedo={markup.onRedo} />
                                    {onDownloadRequest ? (
                                        <DownloadTool
                                            named
                                            labels={labels}
                                            onDownload={() => {
                                                const opener = moreWrap.current?.querySelector('button');
                                                closeMenus();
                                                if (opener) onDownloadRequest(opener);
                                            }}
                                        />
                                    ) : null}
                                    <span className="prks-pdf-toolbar__menu-sep" />
                                </div>
                            </>
                        ) : null}
                        <button
                            type="button"
                            data-prks-role="pdf-select-sentences"
                            onClick={() => {
                                closeMenus();
                                sentences.start();
                            }}
                        >
                            <Icon d={ICONS.sentence} />
                            {labels.sentence.select}
                        </button>
                        {map.offered ? (
                            <button
                                type="button"
                                data-prks-role="pdf-map-toggle"
                                aria-pressed={map.shown}
                                onClick={() => {
                                    closeMenus();
                                    map.toggle();
                                }}
                            >
                                <Icon d={ICONS.map} />
                                {labels.map.show}
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </div>
            {onAnnotationDrawerToggle ? (
                <div className="prks-pdf-toolbar__group prks-pdf-toolbar__end">
                    <AnnotationDrawerButton controller={controller} onToggle={onAnnotationDrawerToggle} />
                </div>
            ) : null}
        </div>
    );
}
