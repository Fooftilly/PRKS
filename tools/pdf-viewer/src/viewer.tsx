import { useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EmbedPDF, useRegistry } from '@embedpdf/core/react';
import { usePdfiumEngine } from '@embedpdf/engines/react';
import {
    DocumentContent,
    useDocumentManagerCapability,
} from '@embedpdf/plugin-document-manager/react';
import { Viewport } from '@embedpdf/plugin-viewport/react';
import { Scroller, useScroll, useScrollCapability } from '@embedpdf/plugin-scroll/react';
import { ZoomMode, ZoomGestureWrapper, useZoom, useZoomCapability } from '@embedpdf/plugin-zoom/react';
import {
    GlobalPointerProvider,
    useInteractionManager,
} from '@embedpdf/plugin-interaction-manager/react';
import { usePan } from '@embedpdf/plugin-pan/react';
import { useAnnotation, useAnnotationCapability } from '@embedpdf/plugin-annotation/react';
import { useHistoryCapability } from '@embedpdf/plugin-history/react';
import { useSearchCapability } from '@embedpdf/plugin-search/react';
import { useSelectionCapability } from '@embedpdf/plugin-selection/react';
import type { PdfAnnotationObject } from '@embedpdf/models';
import { ViewerController } from './controller';
import { buildPluginRegistrations, srcToInitialDocument } from './plugins';
import { PageView } from './page-view';
import { clearPdfSearchFlight, commitPdfSearch, type PdfSearchFlightSlot } from './search-commit';
import { PdfSearchBar } from './search-bar';
import { Toolbar } from './toolbar';
import { NARROW_VIEWER_PX, OutlinePanel } from './outline-panel';
import { PageLabelsContext, useControllerPageLabels } from './page-labels-context';
import { PassageMarkersContext, useControllerPassageMarkers } from './passage-markers-context';
import { PassageRegionContext, useControllerPassageRegion } from './passage-region';
import { WheelZoom } from './gestures';
import type {
    PrksAnnotation,
    PrksPdfViewerHandle,
    PrksPdfViewerOptions,
} from './types';
import { textSlicesUnder } from './passage-selection';
import './styles.css';

function normalizeAnnotation(raw: PdfAnnotationObject): PrksAnnotation {
    const custom =
        raw && typeof raw === 'object' && 'custom' in raw
            ? (raw as { custom?: { prksComment?: string } }).custom
            : undefined;
    const comment =
        (custom && typeof custom.prksComment === 'string' && custom.prksComment) ||
        (typeof raw.contents === 'string' ? raw.contents : '');
    const rects =
        'segmentRects' in raw && Array.isArray((raw as { segmentRects?: unknown }).segmentRects)
            ? (raw as { segmentRects: unknown }).segmentRects
            : raw.rect;
    return {
        id: String(raw.id),
        type: String(raw.type),
        pageIndex: raw.pageIndex,
        rects,
        text: typeof raw.contents === 'string' ? raw.contents : '',
        comment,
        raw,
    };
}

function isFindShortcut(event: KeyboardEvent) {
    if (event.repeat || (event.key !== 'f' && event.key !== 'F')) return false;
    return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
}

function isForeignEditable(target: EventTarget | null) {
    if (!(target instanceof HTMLElement)) return false;
    if (target.closest('[data-prks-role="pdf-search"]')) return false;
    return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
}

function isNarrowViewer(inside: Element | null) {
    const viewer = inside?.closest<HTMLElement>('.prks-pdf-viewer');
    return !!viewer && viewer.clientWidth < NARROW_VIEWER_PX;
}

function ApiBinder({
    controller,
    mode,
    initialPage,
    onPageChange,
    onAnnotationSelect,
    onAnnotationCommentDismiss,
}: {
    controller: ViewerController;
    mode: 'work' | 'preview';
    initialPage?: number;
    onPageChange?: PrksPdfViewerOptions['onPageChange'];
    onAnnotationSelect?: PrksPdfViewerOptions['onAnnotationSelect'];
    onAnnotationCommentDismiss?: PrksPdfViewerOptions['onAnnotationCommentDismiss'];
}) {
    const searchFlight = useRef<PdfSearchFlightSlot>({ current: null });
    const { registry, activeDocumentId } = useRegistry();
    const { provides: docs } = useDocumentManagerCapability();
    const { provides: zoomCap } = useZoomCapability();
    const { provides: scrollCap } = useScrollCapability();
    const { provides: annotationCap } = useAnnotationCapability();
    const { provides: historyCap } = useHistoryCapability();
    const docId = activeDocumentId || '';
    const { provides: zoom } = useZoom(docId);
    const { provides: scroll, state: scrollState } = useScroll(docId);
    const { provides: pan } = usePan(docId);
    const { provides: interaction } = useInteractionManager(docId);
    const { provides: annotation } = useAnnotation(docId);
    const { provides: selectionCap } = useSelectionCapability();
    const { provides: searchCap } = useSearchCapability();
    const scrollStateRef = useRef(scrollState);
    scrollStateRef.current = scrollState;
    const pendingPageRef = useRef(
        Number.isFinite(initialPage) && (initialPage as number) > 1
            ? Math.floor(initialPage as number)
            : 0,
    );
    const restoreDeadlineRef = useRef(0);

    useEffect(() => {
        if (!annotationCap) return;
        const stop = annotationCap.onAnnotationEvent((evt) => {
            if (evt.type === 'loaded') controller.markAnnotationsLoaded();
            // Emitted by the PRKS plugin patch; not in the plugin's event types.
            if ((evt.type as string) === 'loadFailed') controller.failAnnotationsLoaded();
        });
        // The plugin does not replay its events, and its read can finish before this effect runs.
        const plugin = registry?.getPlugin('annotation') as {
            isInitialLoadComplete?: Map<string, boolean>;
            initialLoadFailed?: Map<string, unknown>;
        } | null;
        if (activeDocumentId && plugin?.isInitialLoadComplete?.get(activeDocumentId)) {
            controller.markAnnotationsLoaded();
        } else if (activeDocumentId && plugin?.initialLoadFailed?.has(activeDocumentId)) {
            controller.failAnnotationsLoaded();
        }
        return stop;
    }, [annotationCap, controller, registry, activeDocumentId]);

    useEffect(() => {
        if (!registry || !docs || !activeDocumentId) return;
        const engine = registry.getEngine();
        const scrollForDoc = () => scroll || scrollCap?.forDocument(activeDocumentId);
        const applyInitialPage = () => {
            const target = pendingPageRef.current;
            if (!target) return;
            if (!restoreDeadlineRef.current) restoreDeadlineRef.current = Date.now() + 8000;
            if (Date.now() > restoreDeadlineRef.current) {
                pendingPageRef.current = 0;
                return;
            }
            const sc = scrollForDoc();
            if (!sc) return;
            try {
                const total = sc.getTotalPages() || 0;
                if (total < 1) return;
                const page = Math.min(target, total);
                if (page <= 1) {
                    pendingPageRef.current = 0;
                    return;
                }
                sc.scrollToPage({ pageNumber: page, behavior: 'instant' });
            } catch {
                /* layout not ready */
            }
        };
        const handlePage = (evt: { pageNumber: number; totalPages: number }) => {
            onPageChange?.({ pageNumber: evt.pageNumber, pageCount: evt.totalPages });
        };
        const unsubPage = scrollCap?.onPageChange(handlePage);
        const unsubLayoutReady = scrollCap?.onLayoutReady((evt) => {
            if (evt.documentId && evt.documentId !== activeDocumentId) return;
            applyInitialPage();
        });
        const unsubLayoutChange = scrollCap?.onLayoutChange((evt) => {
            if (evt.documentId && evt.documentId !== activeDocumentId) return;
            applyInitialPage();
        });
        const unsubZoom = zoomCap?.onZoomChange((evt) => {
            if (evt.documentId && evt.documentId !== activeDocumentId) return;
            requestAnimationFrame(applyInitialPage);
        });
        applyInitialPage();
        controller.bindInitialPageRestore(() => {
            pendingPageRef.current = 0;
        });
        const restoreTimer = pendingPageRef.current
            ? window.setInterval(() => {
                  applyInitialPage();
                  if (!pendingPageRef.current) window.clearInterval(restoreTimer);
              }, 150)
            : 0;
        const revealSearchResult = (index: number) => {
            if (index < 0) return;
            const result = searchCap?.forDocument(activeDocumentId)?.getState()?.results?.[index];
            if (!result) return;
            pendingPageRef.current = 0;
            const rect = result.rects[0];
            scrollForDoc()?.scrollToPage({
                pageNumber: result.pageIndex + 1,
                behavior: 'auto',
                alignX: 50,
                alignY: 50,
                pageCoordinates: rect
                    ? { x: rect.origin.x + rect.size.width / 2, y: rect.origin.y + rect.size.height / 2 }
                    : undefined,
            });
        };
        const unsubAnn = annotationCap?.onAnnotationEvent((evt) => {
            if (evt.type === 'loaded') return;
            controller.emitAnnotation({
                kind: evt.type,
                annotationId: evt.annotation.id,
                documentId: evt.documentId,
                committed: evt.committed === true,
            });
            if (evt.type === 'create' && evt.committed) {
                annotation?.setActiveTool(null);
                interaction?.activate('pointerMode');
            }
        });
        let lastSelected = '';
        const unsubSel =
            mode === 'work' && annotation
                ? annotation.onStateChange(() => {
                      const selected = annotation.getSelectedAnnotations() || [];
                      const first = selected[0];
                      const id = first && first.object ? String(first.object.id) : '';
                      if (id === lastSelected) return;
                      const previousSelected = lastSelected;
                      if (previousSelected) {
                          onAnnotationCommentDismiss?.({ annotationId: previousSelected });
                      }
                      lastSelected = id;
                      if (!id) return;
                      const pi = first.object.pageIndex;
                      onAnnotationSelect?.({
                          annotationId: id,
                          pageIndex: Number.isFinite(pi) ? pi : 0,
                      });
                  })
                : undefined;
        controller.attach(
            {
                zoomIn: () => (zoom || zoomCap?.forDocument(activeDocumentId))?.zoomIn(),
                zoomOut: () => (zoom || zoomCap?.forDocument(activeDocumentId))?.zoomOut(),
                fitWidth: () =>
                    (zoom || zoomCap?.forDocument(activeDocumentId))?.requestZoom(ZoomMode.FitWidth),
                fitPage: () =>
                    (zoom || zoomCap?.forDocument(activeDocumentId))?.requestZoom(ZoomMode.FitPage),
                goToPage: (pageNumber) => {
                    (scroll || scrollCap?.forDocument(activeDocumentId))?.scrollToPage({
                        pageNumber,
                        behavior: 'instant',
                    });
                },
                getCurrentPage: () =>
                    (scroll || scrollCap?.forDocument(activeDocumentId))?.getCurrentPage() ||
                    scrollStateRef.current.currentPage ||
                    1,
                getPageCount: () =>
                    (scroll || scrollCap?.forDocument(activeDocumentId))?.getTotalPages() ||
                    scrollStateRef.current.totalPages ||
                    0,
                setInteractionMode: (m) => {
                    annotation?.setActiveTool(null);
                    if (m === 'pan') pan?.enablePan();
                    else {
                        pan?.disablePan();
                        interaction?.activate('pointerMode');
                    }
                },
                activateMarkupTool: (tool) => {
                    // User tool activation only — programmatic depth must never
                    // authorize markup tools (reconcile uses create/update/delete).
                    if (!controller.allowsUserAnnotationMutation()) return;
                    pan?.disablePan();
                    annotation?.setActiveTool(tool);
                },
                clearActiveTool: () => annotation?.setActiveTool(null),
                undo: () => {
                    if (!controller.allowsUserAnnotationMutation()) return;
                    historyCap?.forDocument(activeDocumentId)?.undo();
                },
                redo: () => {
                    if (!controller.allowsUserAnnotationMutation()) return;
                    historyCap?.forDocument(activeDocumentId)?.redo();
                },
                getAnnotations: () => {
                    const items = annotation?.getAnnotations() || [];
                    return items.map((ta) => normalizeAnnotation(ta.object));
                },
                jumpToAnnotation: (annotationId, pageIndex) => {
                    const got = annotation?.getAnnotationById(annotationId);
                    const obj = got?.object;
                    const pi =
                        obj?.pageIndex ??
                        (pageIndex != null && Number.isFinite(pageIndex) ? pageIndex : undefined);
                    if (pi == null || !Number.isFinite(pi)) return;
                    const rect = obj?.rect;
                    (scroll || scrollCap?.forDocument(activeDocumentId))?.scrollToPage({
                        pageNumber: pi + 1,
                        behavior: 'smooth',
                        alignX: 50,
                        alignY: 22,
                        pageCoordinates: rect
                            ? { x: rect.origin.x + rect.size.width / 2, y: rect.origin.y }
                            : undefined,
                    });
                    annotation?.selectAnnotation(pi, annotationId);
                },
                updateAnnotation: (annotationId, patch) => {
                    // Synchronous controller gate — do not rely only on React mode.
                    if (!controller.allowsAnnotationMutation()) {
                        return;
                    }
                    const got = annotation?.getAnnotationById(annotationId);
                    const obj = got?.object;
                    const pi = obj?.pageIndex;
                    if (pi == null || !Number.isFinite(pi)) return;
                    annotation?.updateAnnotation(pi, annotationId, patch as never);
                },
                createAnnotation: (pageIndex, annotationObj) => {
                    if (!controller.allowsAnnotationMutation()) {
                        return;
                    }
                    annotation?.createAnnotation(pageIndex, annotationObj as never);
                },
                deleteAnnotation: async (annotationId) => {
                    if (!controller.allowsAnnotationMutation()) {
                        return;
                    }
                    const got = annotation?.getAnnotationById(annotationId);
                    const obj = got?.object;
                    const pi = obj?.pageIndex;
                    if (pi == null || !Number.isFinite(pi)) return;
                    annotation?.deleteAnnotation(pi, annotationId);
                },
                selectAnnotation: (annotationId) => {
                    const got = annotation?.getAnnotationById(annotationId);
                    const obj = got?.object;
                    const pi = obj?.pageIndex;
                    if (pi == null || !Number.isFinite(pi)) return;
                    annotation?.selectAnnotation(pi, annotationId);
                },
                deselectAnnotation: () => {
                    annotation?.deselectAnnotation();
                },
                saveCopy: async () => {
                    await annotation?.commit()?.toPromise();
                    const pdfDoc = docs.getDocument(activeDocumentId);
                    if (!pdfDoc) throw new Error('no document');
                    const buf = await engine.saveAsCopy(pdfDoc).toPromise();
                    return buf;
                },
                readTextUnder: async (pageIndex, rects) => {
                    const pdfDoc = docs.getDocument(activeDocumentId);
                    const page = pdfDoc?.pages[pageIndex];
                    if (!pdfDoc || !page) return [];
                    const geometry = await engine.getPageGeometry(pdfDoc, page).toPromise();
                    const slices = textSlicesUnder(pageIndex, geometry, rects);
                    return slices.length ? engine.getTextSlices(pdfDoc, slices).toPromise() : [];
                },
                getDocumentId: () => activeDocumentId,
                isSelecting: () => {
                    const scope = selectionCap?.forDocument(activeDocumentId);
                    return !!scope?.getState()?.selecting;
                },
                openSearch: () => {
                    controller.presentSearch();
                    try {
                        searchCap?.forDocument(activeDocumentId)?.startSearch();
                    } catch {
                        /* document not ready; the bar can still open */
                    }
                    controller.focusSearch();
                },
                closeSearch: () => {
                    clearPdfSearchFlight(searchFlight.current);
                    controller.nextSearchSeq();
                    controller.dismissSearch();
                    try {
                        searchCap?.forDocument(activeDocumentId)?.stopSearch();
                    } catch {
                        /* session already stopped */
                    }
                },
                clearSearchMatches: () => {
                    clearPdfSearchFlight(searchFlight.current);
                    controller.nextSearchSeq();
                    const scope = searchCap?.forDocument(activeDocumentId);
                    if (!scope) return;
                    try {
                        const task = scope.searchAllPages('');
                        if (task && typeof task.toPromise === 'function') {
                            task.toPromise().catch(() => {});
                        }
                    } catch {
                        /* document not ready */
                    }
                },
                commitSearch: (query, epoch) => {
                    commitPdfSearch({
                        query,
                        epoch,
                        scope: searchCap?.forDocument(activeDocumentId),
                        beginSeq: () => controller.nextSearchSeq(),
                        currentSeq: () => controller.searchSeqCurrent(),
                        settle: (result) => {
                            controller.emitSearchSettled(result);
                            if (result.total > 0) revealSearchResult(result.activeIndex);
                        },
                        flight: searchFlight.current,
                    });
                },
                searchNext: () => {
                    const index = searchCap?.forDocument(activeDocumentId)?.nextResult();
                    if (typeof index !== 'number') return -1;
                    revealSearchResult(index);
                    return index;
                },
                searchPrevious: () => {
                    const index = searchCap?.forDocument(activeDocumentId)?.previousResult();
                    if (typeof index !== 'number') return -1;
                    revealSearchResult(index);
                    return index;
                },
                revealSearchResult,
            },
            () => {},
        );
        return () => {
            window.clearInterval(restoreTimer);
            if (typeof unsubPage === 'function') unsubPage();
            if (typeof unsubAnn === 'function') unsubAnn();
            if (typeof unsubSel === 'function') unsubSel();
            if (typeof unsubLayoutReady === 'function') unsubLayoutReady();
            if (typeof unsubLayoutChange === 'function') unsubLayoutChange();
            if (typeof unsubZoom === 'function') unsubZoom();
        };
    }, [
        registry,
        docs,
        activeDocumentId,
        zoom,
        zoomCap,
        scroll,
        scrollCap,
        pan,
        interaction,
        annotation,
        annotationCap,
        historyCap,
        selectionCap,
        searchCap,
        controller,
        mode,
        onPageChange,
        onAnnotationSelect,
        onAnnotationCommentDismiss,
    ]);

    return null;
}

function ViewerTree({
    options,
    controller,
    plugins,
    wasmUrl,
}: {
    options: PrksPdfViewerOptions;
    controller: ViewerController;
    plugins: ReturnType<typeof buildPluginRegistrations>;
    wasmUrl: string;
}) {
    const { engine, isLoading, error } = usePdfiumEngine({
        wasmUrl,
        worker: true,
        fontFallback: null,
    });
    const mode = options.mode || 'work';
    const [outlineOpen, setOutlineOpen] = useState(false);
    const outlineButtonRef = useRef<HTMLButtonElement | null>(null);
    const outlinePanelId = useId();
    const pageLabels = useControllerPageLabels(controller);
    const passageMarkers = useControllerPassageMarkers(controller);
    const passageRegion = useControllerPassageRegion(controller);

    useEffect(() => {
        // In a narrow viewer the outline and the find bar would overlap, so one closes the other.
        controller.bindOutlineChrome({
            onSearchPresented: () => {
                if (isNarrowViewer(outlineButtonRef.current)) setOutlineOpen(false);
            },
        });
        return () => controller.bindOutlineChrome({ onSearchPresented: () => {} });
    }, [controller]);

    useEffect(() => {
        if (!outlineOpen) return;
        const viewer = outlineButtonRef.current?.closest<HTMLElement>('.prks-pdf-viewer');
        if (!viewer) return;
        const observer = new ResizeObserver(() => {
            if (!isNarrowViewer(viewer) || !controller.isSearchOpen()) return;
            // Keep the overlay that holds focus.
            const panel = document.getElementById(outlinePanelId);
            if (panel && panel.contains(document.activeElement)) controller.requestSearchClose();
            else setOutlineOpen(false);
        });
        observer.observe(viewer);
        return () => observer.disconnect();
    }, [outlineOpen, controller, outlinePanelId]);

    useEffect(() => {
        if (error) {
            controller.fail(error instanceof Error ? error : new Error(String(error)));
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
    }, [error, options, controller]);

    if (error) {
        return <div className="prks-pdf-status prks-pdf-status--error">PDF engine failed to load.</div>;
    }
    if (isLoading || !engine) {
        return <div className="prks-pdf-status">Loading PDF engine…</div>;
    }

    return (
        <PageLabelsContext.Provider value={pageLabels}>
        <PassageMarkersContext.Provider value={passageMarkers}>
        <PassageRegionContext.Provider value={passageRegion}>
        <EmbedPDF engine={engine} plugins={plugins}>
            {({ activeDocumentId }) => (
                <>
                    <ApiBinder
                        controller={controller}
                        mode={mode}
                        initialPage={options.initialPage}
                        onPageChange={options.onPageChange}
                        onAnnotationSelect={options.onAnnotationSelect}
                        onAnnotationCommentDismiss={options.onAnnotationCommentDismiss}
                    />
                    {activeDocumentId ? (
                        <Toolbar
                            documentId={activeDocumentId}
                            mode={mode}
                            documentTitle={options.documentTitle}
                            documentTypeLabel={options.documentTypeLabel}
                            documentTypeColor={options.documentTypeColor}
                            documentTypeBorder={options.documentTypeBorder}
                            controller={controller}
                            onAnnotationDrawerToggle={options.onAnnotationDrawerToggle}
                            onPageLabelsRequest={options.onPageLabelsRequest}
                            outlineOpen={outlineOpen}
                            outlinePanelId={outlinePanelId}
                            outlineButtonRef={outlineButtonRef}
                            onOutlineToggle={() => {
                                if (!outlineOpen && controller.isSearchOpen() && isNarrowViewer(outlineButtonRef.current)) {
                                    controller.requestSearchClose();
                                }
                                setOutlineOpen((open) => !open);
                            }}
                        />
                    ) : null}
                    <div className="prks-pdf-stage">
                        {activeDocumentId ? (
                            <PdfSearchBar
                                documentId={activeDocumentId}
                                controller={controller}
                                ownerTabId={options.ownerTabId}
                                ownerGeneration={options.ownerGeneration}
                            />
                        ) : null}
                        <DocumentContent documentId={activeDocumentId}>
                            {({ isLoading: docLoading, isError, isLoaded }) => {
                                if (docLoading) {
                                    return <div className="prks-pdf-status">Loading document…</div>;
                                }
                                if (isError) {
                                    controller.fail(new Error('Could not open PDF'));
                                    return (
                                        <div className="prks-pdf-status prks-pdf-status--error">
                                            Could not open PDF.
                                        </div>
                                    );
                                }
                                if (!isLoaded || !activeDocumentId) return null;
                                return (
                                    <>
                                    <OutlinePanel
                                        documentId={activeDocumentId}
                                        open={outlineOpen}
                                        panelId={outlinePanelId}
                                        returnFocusRef={outlineButtonRef}
                                        onClose={() => setOutlineOpen(false)}
                                        onNavigate={() => controller.cancelInitialPageRestore()}
                                    />
                                    <GlobalPointerProvider documentId={activeDocumentId}>
                                        <div className="prks-pdf-viewport-host">
                                            <Viewport
                                                documentId={activeDocumentId}
                                                className="prks-pdf-viewport"
                                                role="region"
                                                aria-label="PDF pages"
                                                tabIndex={0}
                                            >
                                                <ZoomGestureWrapper
                                                    documentId={activeDocumentId}
                                                    enableWheel={false}
                                                >
                                                    <Scroller
                                                        documentId={activeDocumentId}
                                                        renderPage={(layout) => (
                                                            <PageView
                                                                documentId={activeDocumentId}
                                                                layout={layout}
                                                                workMode={mode === 'work'}
                                                                onCommentRequest={
                                                                    options.onAnnotationCommentRequest
                                                                }
                                                                onCommentDismiss={
                                                                    options.onAnnotationCommentDismiss
                                                                }
                                                                onDeleteRequest={
                                                                    options.onAnnotationDeleteRequest
                                                                }
                                                                onPassageCaptureRequest={
                                                                    options.onPassageCaptureRequest
                                                                }
                                                                passageCaptureLabel={options.passageCaptureLabel}
                                                                passageCaptureBusyLabel={options.passageCaptureBusyLabel}
                                                                onPassageProjectRequest={
                                                                    options.onPassageProjectRequest
                                                                }
                                                                passageProjectLabel={options.passageProjectLabel}
                                                            />
                                                        )}
                                                    />
                                                </ZoomGestureWrapper>
                                                <WheelZoom documentId={activeDocumentId} />
                                            </Viewport>
                                        </div>
                                    </GlobalPointerProvider>
                                    </>
                                );
                            }}
                        </DocumentContent>
                    </div>
                </>
            )}
        </EmbedPDF>
        </PassageRegionContext.Provider>
        </PassageMarkersContext.Provider>
        </PageLabelsContext.Provider>
    );
}

export async function createPrksPdfViewer(
    options: PrksPdfViewerOptions,
): Promise<PrksPdfViewerHandle> {
    const initial = await srcToInitialDocument(options.src);
    const plugins = buildPluginRegistrations(
        [initial],
        options.annotationAuthor,
    );
    const host = document.createElement('div');
    host.className = 'prks-pdf-viewer';
    host.style.height = '100%';
    const base = (options.assetBaseUrl || '/vendor/prks-pdf-viewer/').replace(/\/?$/, '/');
    const wasmUrl = new URL(`${base}pdfium.wasm`, window.location.origin).href;
    host.dataset.wasmUrl = wasmUrl;
    if (options.ownerTabId) {
        host.dataset.prksOwnerTabId = String(options.ownerTabId);
        host.dataset.prksOwnerGeneration =
            options.ownerGeneration == null ? '' : String(options.ownerGeneration);
    }
    options.target.appendChild(host);
    try {
        await fetch(wasmUrl);
    } catch {
        /* engine load reports wasm failures */
    }
    const controller = new ViewerController();
    controller.host = host;
    const root = createRoot(host);
    // `currentMode` is the one piece of live-mutable viewer state. Re-rendering
    // the same `<ViewerTree>` element type with a new `mode` prop is an
    // ordinary React prop update -- it never remounts `EmbedPDF`/the pdfium
    // engine/document, so toggling it is safe to do at any time without
    // losing in-memory (including unsaved) annotation state.
    let currentMode: 'work' | 'preview' = options.mode || 'work';
    controller.setUserMutationEnabled(currentMode === 'work');
    const renderTree = () => {
        root.render(
            <ViewerTree
                options={{ ...options, mode: currentMode }}
                controller={controller}
                plugins={plugins}
                wasmUrl={wasmUrl}
            />,
        );
    };
    renderTree();
    const handle = controller.asHandle();
    handle.setMutationEnabled = (enabled: boolean) => {
        // Synchronous controller gate first — ApiBinder create/update/delete
        // consult this immediately; do not wait for React mode rerender.
        controller.setUserMutationEnabled(enabled);
        const nextMode = enabled ? 'work' : 'preview';
        if (nextMode === currentMode) return;
        if (!enabled) {
            // Leaving 'work' mode: synchronously return the annotation
            // plugin to a non-mutating pointer state *before* the render
            // that flips ApiBinder's own mode-gated implementations -- an
            // already-active markup tool (Highlight, etc.) must never stay
            // selectable the instant PRKS goes offline, and must not rely
            // solely on the toolbar button disappearing a frame later.
            try {
                handle.clearActiveTool();
            } catch {
                /* viewer not ready yet -- nothing to clear */
            }
        }
        currentMode = nextMode;
        renderTree();
    };
    if (options.onAnnotationChange) {
        handle.onAnnotationEvent(options.onAnnotationChange);
    }
    const onFindKey = (event: KeyboardEvent) => {
        if (!isFindShortcut(event) || event.defaultPrevented || controller.hasSearchDriver()) return;
        if (isForeignEditable(event.target)) return;
        event.preventDefault();
        handle.openSearch();
    };
    // A Work runtime binds this shortcut on its surface; a standalone preview has only this one.
    host.addEventListener('keydown', onFindKey);
    const origDestroy = handle.destroy.bind(handle);
    handle.destroy = () => {
        host.removeEventListener('keydown', onFindKey);
        origDestroy();
        root.unmount();
        host.remove();
    };
    try {
        await controller.ready;
    } catch (error) {
        // A document that fails to open must not leave a live React root and
        // engine behind: the caller never gets a handle to destroy it with.
        handle.destroy();
        throw error;
    }
    options.onReady?.(handle);
    return handle;
}
