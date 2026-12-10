import { useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
    DocumentGate,
    Viewer,
    useCapability,
    useDocuments,
    type PageRef,
} from '@embedpdf/react/runtime';
import { Stage, useStage } from '@embedpdf/react/stage';
import { useInteraction } from '@embedpdf/react/interaction';
import { SelectionClipboard, SelectionHandles, SelectionMenu, useSelection, useSelectionState } from '@embedpdf/react/selection';
import { AnnotationMenu, useAnnotation, useAnnotationState } from '@embedpdf/react/annotation';
import { useHistory } from '@embedpdf/react/history';
import { useSearch } from '@embedpdf/react/search';
import { ViewerController } from './controller';
import { buildPlugins, createEngine, srcToOpenInput } from './plugins';
import { PageView } from './page-view';
import {
    clearPdfSearchFlight,
    commitPdfSearch,
    searchCommitScope,
    type PdfSearchFlightSlot,
} from './search-commit';
import { PdfSearchBar } from './search-bar';
import { Toolbar } from './toolbar';
import { NARROW_VIEWER_PX, OutlinePanel } from './outline-panel';
import { PageLabelsContext, useControllerPageLabels } from './page-labels-context';
import { PassageMarkersContext, useControllerPassageMarkers } from './passage-markers-context';
import { PassageRegionContext, PassageRegionCover, usePassageRegionTool } from './passage-region';
import { SelectionActions } from './selection-menu';
import { AnnotationActions, annotationActionsOf } from './annotation-menu';
import { AnnotationIds, AnnotationIdsContext } from './annotation-ids';
import {
    importRecord,
    mergePrks,
    toDraft,
    toPatch,
    toPrks,
    type EngineRecord,
    type Written,
} from './annotation-model';
import { PrksTextToken } from './text-plugin';
import type { PrksAnnotation, PrksPdfViewerHandle, PrksPdfViewerOptions, ViewerMode } from './types';
import './styles.css';

type Record_ = EngineRecord & { page: PageRef };
type Caller = { allowed: boolean; echo: boolean };

function normalizeAnnotation(raw: Record<string, unknown>): PrksAnnotation {
    const custom = raw.custom as { prksComment?: unknown } | null | undefined;
    const contents = typeof raw.contents === 'string' ? raw.contents : '';
    const comment = (custom && typeof custom.prksComment === 'string' && custom.prksComment) || contents;
    return {
        id: String(raw.id),
        type: String(raw.type),
        pageIndex: raw.pageIndex as number,
        rects: Array.isArray(raw.segmentRects) ? raw.segmentRects : raw.rect,
        text: contents,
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

/**
 * Binds the controller API to the plugin capabilities. PRKS keeps its stored
 * annotation shape: `written` holds what PRKS last wrote per annotation, so
 * fields the engine record has no place for (`custom`) and values it spells
 * otherwise read back as written.
 */
function ApiBinder({
    controller,
    ids,
    mode,
    initialPage,
    onPageChange,
    onAnnotationSelect,
    onAnnotationCommentRequest,
    onAnnotationCommentDismiss,
}: {
    controller: ViewerController;
    ids: AnnotationIds;
    mode: ViewerMode;
    initialPage?: number;
    onPageChange?: PrksPdfViewerOptions['onPageChange'];
    onAnnotationSelect?: PrksPdfViewerOptions['onAnnotationSelect'];
    onAnnotationCommentRequest?: PrksPdfViewerOptions['onAnnotationCommentRequest'];
    onAnnotationCommentDismiss?: PrksPdfViewerOptions['onAnnotationCommentDismiss'];
}) {
    const stage = useStage();
    const annotation = useAnnotation();
    const selection = useSelection();
    const search = useSearch();
    const history = useHistory();
    const interaction = useInteraction();
    const documents = useDocuments();
    const text = useCapability(PrksTextToken);
    const annotationsReady = useAnnotationState((state) => state.status === 'ready');
    const selecting = useSelectionState((state) => state.isSelecting);
    const selectingRef = useRef(selecting);
    selectingRef.current = selecting;
    const written = useRef(new Map<string, Written>()).current;
    const echoes = useRef(new Map<string, number>()).current;
    const loading = useRef(new Map<string, Promise<void>>()).current;
    const searchFlight = useRef<PdfSearchFlightSlot>({ current: null });
    const initialPageDone = useRef(false);
    const callbacks = useRef({ onPageChange, onAnnotationSelect, onAnnotationCommentRequest, onAnnotationCommentDismiss });
    callbacks.current = { onPageChange, onAnnotationSelect, onAnnotationCommentRequest, onAnnotationCommentDismiss };
    const modeRef = useRef(mode);
    modeRef.current = mode;

    const records = () => annotation.list() as unknown as Record_[];
    const remember = (record: Record_) => ids.keep(record);
    const idOf = (ref: unknown) => {
        const held = ids.held(ref);
        if (held) return held;
        const record = annotation.get(ref as never) as unknown as Record_ | null;
        return record ? remember(record) : null;
    };
    const find = (id: string) => records().find((record) => remember(record) === id) || null;
    const pageIndexOf = (record: Record_) => documents.getPageIndex(record.page);
    const expectEcho = (id: string) => echoes.set(id, (echoes.get(id) || 0) + 1);
    const takeEcho = (id: string) => {
        const left = echoes.get(id) || 0;
        if (!left) return false;
        if (left === 1) echoes.delete(id);
        else echoes.set(id, left - 1);
        return true;
    };

    /**
     * Settles when the engine holds the write. A refused write restores what
     * PRKS held and rejects, so reconciliation fails closed. Callers that do
     * not wait leave no unhandled rejection: the error is reported here.
     */
    const engineWrite = (write: Promise<unknown>, id: string, before: Written | undefined, echo: boolean) => {
        const done = write.then(
            () => undefined,
            (error: unknown) => {
                if (before) written.set(id, before);
                else written.delete(id);
                if (echo) takeEcho(id);
                controller.reportError(error);
                throw error;
            },
        );
        done.catch(() => undefined);
        return done;
    };

    const shown = useRef('');
    const selectedRecord = () => {
        const selected = annotation.selection.getSelected();
        return selected.length === 1 ? (selected[0] as unknown as Record_) : null;
    };
    /**
     * Tells the host which annotation is selected, once per change. The engine
     * coalesces a clear and a select in one tick into no event, so the handle
     * settles its own selections too. Outside work mode nothing is told;
     * `again` tells the current selection once work mode returns.
     */
    const settleSelection = (current: Record_ | null, again = false) => {
        if (modeRef.current !== 'work') return;
        const currentId = current ? remember(current) : '';
        const previous = shown.current;
        if (currentId === previous && !again) return;
        shown.current = currentId;
        if (previous && previous !== currentId) callbacks.current.onAnnotationCommentDismiss?.({ annotationId: previous });
        if (!current) return;
        const pageIndex = pageIndexOf(current);
        callbacks.current.onAnnotationSelect?.({ annotationId: currentId, pageIndex });
        const actions = annotationActionsOf(current);
        if (actions.commentable) {
            callbacks.current.onAnnotationCommentRequest?.({
                annotationId: currentId,
                pageIndex,
                deletable: !!actions.deletable,
            });
        }
    };

    useEffect(() => {
        if (mode === 'work' && annotationsReady) settleSelection(selectedRecord(), true);
    }, [mode, annotationsReady]);

    /**
     * Writes each PRKS id as the record's /NM, so the id survives a save. The
     * engine names a nameless create with its own UUID, and a file without
     * names gets ids from object numbers.
     */
    const pinNames = async () => {
        for (const record of records()) {
            const id = remember(record);
            if (record.nm === id) continue;
            expectEcho(id);
            await engineWrite(annotation.update(record.ref as never, { nm: id } as never), id, written.get(id), true);
        }
    };

    useEffect(() => {
        if (!annotationsReady) return;
        records().forEach(remember);
        controller.markAnnotationsLoaded();
    }, [annotationsReady]);

    useEffect(() => {
        if (initialPageDone.current) return;
        initialPageDone.current = true;
        if (Number.isFinite(initialPage) && (initialPage as number) > 1) {
            stage.goToPage(Math.floor(initialPage as number) - 1, { behavior: 'instant' });
        }
    }, [stage, initialPage]);

    useEffect(() => {
        const emit = (kind: 'create' | 'update' | 'delete', id: string) => {
            if (takeEcho(id)) return;
            controller.emitAnnotation({ kind, annotationId: id, documentId: documents.getActiveId() || '', committed: true });
        };
        const offPage = stage.onPageChanged((event) => {
            callbacks.current.onPageChange?.({ pageNumber: event.pageIndex + 1, pageCount: stage.getPageCount() });
        });
        const offCreated = annotation.onCreated(({ annotation: record }) => {
            emit('create', remember(record as unknown as Record_));
        });
        const offUpdated = annotation.onUpdated(({ annotation: record }) => {
            emit('update', remember(record as unknown as Record_));
        });
        const offDeleted = annotation.onDeleted(({ refs }) => {
            for (const ref of refs) {
                const id = ids.held(ref);
                if (!id) continue;
                ids.forget(ref);
                written.delete(id);
                emit('delete', id);
            }
        });
        // An event can arrive after the handle already settled a later select, so it reads the selection now.
        const offSelection = annotation.onSelectionChanged(() => settleSelection(selectedRecord()));
        return () => {
            offPage();
            offCreated();
            offUpdated();
            offDeleted();
            offSelection();
        };
    }, [controller, stage, annotation, documents]);

    useEffect(() => {
        const revealSearchResult = (index: number) => {
            if (index >= 0) search.goToHit(index);
        };
        const activeHit = (hit: unknown) => (hit ? search.getActiveHitIndex() : -1);
        /**
         * Who asked for a write, read when the handle is called: a write that
         * waits for a load runs after the caller's reconcile may have ended.
         * Only a reconcile's writes are PRKS's own, so only their events are dropped.
         */
        const callerOf = (): Caller => ({
            allowed: controller.allowsAnnotationMutation(),
            echo: controller.allowsProgrammaticAnnotationMutation(),
        });
        const update = (id: string, patch: Record<string, unknown>, caller: Caller) => {
            if (!caller.allowed) return Promise.resolve();
            const record = find(id);
            if (!record) return Promise.resolve();
            const before = written.get(id);
            const stored = mergePrks(before ? before.stored : toPrks(record, pageIndexOf(record), null, idOf), patch);
            const enginePatch = toPatch(patch, record);
            written.set(id, { stored, fields: { ...(before ? before.fields : {}), ...enginePatch } });
            if (!Object.keys(enginePatch).length) return Promise.resolve();
            if (record.nm !== id) enginePatch.nm = id;
            if (caller.echo) expectEcho(id);
            return engineWrite(annotation.update(record.ref as never, enginePatch as never), id, before, caller.echo);
        };
        const remove = async (id: string, caller: Caller) => {
            if (!caller.allowed) return;
            const record = find(id);
            if (!record) return;
            if (caller.echo) expectEcho(id);
            await engineWrite(annotation.delete(record.ref as never), id, written.get(id), caller.echo);
        };
        /**
         * Loads a stored PRKS annotation. An import keeps it out of undo and
         * keeps its author and dates; it shows only once the engine wrote it,
         * so later writes for the same id wait for it.
         */
        const load = (pageIndex: number, object: Record<string, unknown>, caller: Caller) => {
            const draft = toDraft(object);
            if (!draft) {
                // A canonical annotation the engine cannot hold must fail the projection, not vanish.
                const error = new Error(`PRKS cannot write annotation ${String(object.id)} of type ${String(object.type)}`);
                controller.reportError(error);
                return Promise.reject(error);
            }
            const id = String(object.id);
            const page = documents.getPage(pageIndex);
            if (!page) {
                const error = new Error(`PRKS cannot write annotation ${id} on missing page ${pageIndex + 1}`);
                controller.reportError(error);
                return Promise.reject(error);
            }
            const before = written.get(id);
            const { subtype: _subtype, nm: _nm, ...fields } = draft;
            written.set(id, { stored: object, fields: { subtype: draft.subtype, ...fields } });
            const echo = caller.echo;
            if (echo) expectEcho(id);
            const bundle = {
                format: 'embedpdf/annotations',
                version: 1,
                pages: [{ page: page.ref, position: page.index, size: page.size }],
                items: [{ data: importRecord(object, draft, page.ref), resources: {} }],
                resources: {},
            };
            const imported = annotation.import(bundle as never, { history: false }).then((result) => {
                if (!result.dropped.length) return;
                const reasons = result.dropped.map((drop) => (drop.field ? `${drop.field}: ${drop.reason}` : drop.reason));
                const error = new Error(`The reader left out annotation ${id} or its fields: ${reasons.join(', ')}`);
                if (result.annotations.length) controller.reportError(error);
                else throw error;
            });
            const done = engineWrite(imported, id, before, echo);
            loading.set(id, done);
            const settle = () => {
                if (loading.get(id) === done) loading.delete(id);
            };
            done.then(settle, settle);
            return done;
        };
        /** Runs `run` once a load of `id` settled; a load that failed leaves nothing for it to change. */
        const afterLoad = <T,>(id: string, run: () => Promise<T>) => {
            const pending = loading.get(id);
            return pending ? pending.then(run, run) : run();
        };
        controller.attach(
            {
                zoomIn: () => stage.zoomIn(),
                zoomOut: () => stage.zoomOut(),
                fitWidth: () => stage.fitWidth(),
                fitPage: () => stage.fitPage(),
                goToPage: (pageNumber) => stage.goToPage(pageNumber - 1, { behavior: 'instant' }),
                getCurrentPage: () => stage.getCurrentPageIndex() + 1,
                getPageCount: () => stage.getPageCount(),
                setInteractionMode: (m) => interaction.activateTool(m === 'pan' ? 'pan' : 'pointer'),
                activateMarkupTool: (tool) => {
                    // Programmatic depth never authorizes a markup tool: reconcile uses create/update/delete.
                    if (!controller.allowsUserAnnotationMutation()) return;
                    interaction.activateTool(tool);
                },
                clearActiveTool: () => {
                    const active = interaction.getActiveToolId();
                    if (active === 'highlight' || active === 'underline') interaction.activateDefaultTool();
                },
                undo: () => {
                    if (controller.allowsUserAnnotationMutation()) void history.undo();
                },
                redo: () => {
                    if (controller.allowsUserAnnotationMutation()) void history.redo();
                },
                getAnnotations: () => {
                    const held = records().map((record) => {
                        const id = remember(record);
                        return normalizeAnnotation(toPrks(record, pageIndexOf(record), written.get(id), idOf));
                    });
                    const shown = new Set(held.map((item) => item.id));
                    for (const id of loading.keys()) {
                        const stored = written.get(id)?.stored;
                        if (stored && !shown.has(id)) held.push(normalizeAnnotation(stored));
                    }
                    return held;
                },
                jumpToAnnotation: (id, pageIndex) => {
                    const record = find(id);
                    if (!record) {
                        if (pageIndex != null && Number.isFinite(pageIndex)) stage.goToPage(pageIndex);
                        return;
                    }
                    stage.reveal(record.page, {
                        behavior: 'smooth',
                        rect: record.rect,
                        zoom: 'keep',
                        align: { x: 0.5, y: 0.22 },
                    });
                    annotation.selection.select([record.ref as never]);
                },
                updateAnnotation: (id, patch) => {
                    const caller = callerOf();
                    return afterLoad(id, () => update(id, patch, caller));
                },
                createAnnotation: (pageIndex, object) => {
                    const caller = callerOf();
                    if (!caller.allowed) return Promise.resolve();
                    const id = String(object.id);
                    // A second load of the same object joins the first: the engine would refuse its name.
                    const pending = loading.get(id);
                    if (pending) return pending.then(() => update(id, object, caller));
                    return load(pageIndex, object, caller);
                },
                deleteAnnotation: (id) => {
                    const caller = callerOf();
                    return afterLoad(id, () => remove(id, caller));
                },
                selectAnnotation: (id) => {
                    const record = find(id);
                    if (!record) return;
                    annotation.selection.select([record.ref as never]);
                    settleSelection(record);
                },
                deselectAnnotation: () => {
                    annotation.selection.clear();
                    settleSelection(null);
                },
                saveCopy: async () => {
                    await pinNames();
                    const bytes = await documents.download(undefined, { mode: 'rewrite' });
                    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
                },
                readTextUnder: (pageIndex, rects) => text.readTextUnder(pageIndex, rects),
                getDocumentId: () => documents.getActiveId(),
                isSelecting: () => selectingRef.current,
                openSearch: () => {
                    controller.presentSearch();
                    controller.focusSearch();
                },
                closeSearch: () => {
                    clearPdfSearchFlight(searchFlight.current);
                    controller.nextSearchSeq();
                    controller.dismissSearch();
                    search.clear();
                },
                clearSearchMatches: () => {
                    clearPdfSearchFlight(searchFlight.current);
                    controller.nextSearchSeq();
                    search.clear();
                },
                commitSearch: (query, epoch) => {
                    commitPdfSearch({
                        query,
                        epoch,
                        scope: searchCommitScope(search),
                        beginSeq: () => controller.nextSearchSeq(),
                        currentSeq: () => controller.searchSeqCurrent(),
                        settle: (result) => {
                            controller.emitSearchSettled(result);
                            if (result.total > 0) revealSearchResult(result.activeIndex);
                        },
                        flight: searchFlight.current,
                    });
                },
                searchNext: () => activeHit(search.nextHit()),
                searchPrevious: () => activeHit(search.previousHit()),
                revealSearchResult,
            },
            () => {},
        );
    }, [controller, stage, annotation, selection, search, history, interaction, documents, text]);

    return null;
}

function Overlay({
    options,
    mode,
    controller,
}: {
    options: PrksPdfViewerOptions;
    mode: ViewerMode;
    controller: ViewerController;
}) {
    return (
        <>
            {mode === 'work' ? (
                <>
                    <SelectionMenu>
                        <SelectionActions
                            controller={controller}
                            onPassageCaptureRequest={options.onPassageCaptureRequest}
                            passageCaptureLabel={options.passageCaptureLabel}
                            passageCaptureBusyLabel={options.passageCaptureBusyLabel}
                            onPassageProjectRequest={options.onPassageProjectRequest}
                            passageProjectLabel={options.passageProjectLabel}
                        />
                    </SelectionMenu>
                    <AnnotationMenu>
                        <AnnotationActions onDeleteRequest={options.onAnnotationDeleteRequest} />
                    </AnnotationMenu>
                </>
            ) : null}
            <SelectionHandles />
            <PassageRegionCover />
        </>
    );
}

function Reader({
    options,
    mode,
    controller,
}: {
    options: PrksPdfViewerOptions;
    mode: ViewerMode;
    controller: ViewerController;
}) {
    const [outlineOpen, setOutlineOpen] = useState(false);
    const outlineButtonRef = useRef<HTMLButtonElement | null>(null);
    const outlinePanelId = useId();
    const region = usePassageRegionTool(controller);
    const host = useRef<HTMLElement | null>(controller.host);
    const ids = useRef(new AnnotationIds()).current;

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

    return (
        <AnnotationIdsContext.Provider value={ids}>
        <PassageRegionContext.Provider value={region}>
            <ApiBinder
                controller={controller}
                ids={ids}
                mode={mode}
                initialPage={options.initialPage}
                onPageChange={options.onPageChange}
                onAnnotationSelect={options.onAnnotationSelect}
                onAnnotationCommentRequest={options.onAnnotationCommentRequest}
                onAnnotationCommentDismiss={options.onAnnotationCommentDismiss}
            />
            <SelectionClipboard target={host} />
            <Toolbar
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
            <div className="prks-pdf-stage">
                <PdfSearchBar
                    controller={controller}
                    ownerTabId={options.ownerTabId}
                    ownerGeneration={options.ownerGeneration}
                />
                <OutlinePanel
                    open={outlineOpen}
                    panelId={outlinePanelId}
                    returnFocusRef={outlineButtonRef}
                    onClose={() => setOutlineOpen(false)}
                />
                <div className="prks-pdf-viewport-host">
                    <div className="prks-pdf-viewport" role="region" aria-label="PDF pages" tabIndex={0}>
                        <Stage
                            className="prks-pdf-stage-view"
                            overlay={<Overlay options={options} mode={mode} controller={controller} />}
                        >
                            {(page) => <PageView page={page} />}
                        </Stage>
                    </div>
                </div>
            </div>
        </PassageRegionContext.Provider>
        </AnnotationIdsContext.Provider>
    );
}

function Failed({ controller, error, engine = false }: { controller: ViewerController; error: unknown; engine?: boolean }) {
    useEffect(() => {
        const failure = error instanceof Error ? error : new Error(String(error));
        controller.fail(failure);
        if (engine) controller.reportError(failure);
    }, [controller, error, engine]);
    return <div className="prks-pdf-status prks-pdf-status--error">Could not open PDF.</div>;
}

function ViewerTree({
    options,
    mode,
    controller,
    engine,
    plugins,
    source,
}: {
    options: PrksPdfViewerOptions;
    mode: ViewerMode;
    controller: ViewerController;
    engine: () => ReturnType<typeof createEngine>;
    plugins: ReturnType<typeof buildPlugins>;
    source: Parameters<typeof srcToOpenInput>[0];
}) {
    const pageLabels = useControllerPageLabels(controller);
    const passageMarkers = useControllerPassageMarkers(controller);
    const initialDocuments = useRef([{ source: () => srcToOpenInput(source) }]).current;
    const identity = useRef(options.annotationAuthor ? { displayName: options.annotationAuthor } : null).current;

    return (
        <PageLabelsContext.Provider value={pageLabels}>
            <PassageMarkersContext.Provider value={passageMarkers}>
                <Viewer
                    engine={engine}
                    plugins={plugins}
                    initialDocuments={initialDocuments}
                    identity={identity}
                    fallback={<div className="prks-pdf-status">Loading PDF engine…</div>}
                    renderError={(error) => <Failed controller={controller} error={error} engine />}
                >
                    <DocumentGate
                        fallback={<div className="prks-pdf-status">Loading document…</div>}
                        error={(failed) => <Failed controller={controller} error={failed.error} />}
                        locked={() => <Failed controller={controller} error={new Error('PDF is locked')} />}
                    >
                        <Reader options={options} mode={mode} controller={controller} />
                    </DocumentGate>
                </Viewer>
            </PassageMarkersContext.Provider>
        </PageLabelsContext.Provider>
    );
}

export async function createPrksPdfViewer(options: PrksPdfViewerOptions): Promise<PrksPdfViewerHandle> {
    const host = document.createElement('div');
    host.className = 'prks-pdf-viewer';
    host.style.height = '100%';
    const base = new URL((options.assetBaseUrl || '/vendor/prks-pdf-viewer/').replace(/\/?$/, '/'), window.location.origin)
        .href;
    host.dataset.wasmUrl = `${base}embedpdf.wasm`;
    if (options.ownerTabId) {
        host.dataset.prksOwnerTabId = String(options.ownerTabId);
        host.dataset.prksOwnerGeneration = options.ownerGeneration == null ? '' : String(options.ownerGeneration);
    }
    options.target.appendChild(host);
    const controller = new ViewerController();
    controller.host = host;
    controller.setErrorSink(options.onError);
    // A thunk: the Viewer owns the engine and destroys it, with its worker, on unmount.
    const engine = () => createEngine(base);
    const plugins = buildPlugins(options.initialZoom || 'fit-width');
    const root = createRoot(host);
    // Mode is the one live-mutable piece of viewer state. A new `mode` prop
    // is a plain React update: it never reopens the engine or the document.
    let currentMode: ViewerMode = options.mode || 'work';
    controller.setUserMutationEnabled(currentMode === 'work');
    const renderTree = () => {
        root.render(
            <ViewerTree
                options={options}
                mode={currentMode}
                controller={controller}
                engine={engine}
                plugins={plugins}
                source={options.src}
            />,
        );
    };
    renderTree();
    const handle = controller.asHandle();
    handle.setMutationEnabled = (enabled: boolean) => {
        // The controller gate changes first: create/update/delete read it at once.
        controller.setUserMutationEnabled(enabled);
        const nextMode: ViewerMode = enabled ? 'work' : 'preview';
        if (nextMode === currentMode) return;
        if (!enabled) {
            // An active markup tool must stop before the toolbar rerenders.
            try {
                handle.clearActiveTool();
            } catch {
                /* viewer not ready: no tool to clear */
            }
        }
        currentMode = nextMode;
        renderTree();
    };
    if (options.onAnnotationChange) handle.onAnnotationEvent(options.onAnnotationChange);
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
        // The caller gets no handle to destroy a viewer whose document failed to open.
        handle.destroy();
        throw error;
    }
    options.onReady?.(handle);
    return handle;
}
