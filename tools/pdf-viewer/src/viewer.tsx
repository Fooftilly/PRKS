import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
    DocumentGate,
    Viewer,
    useCapability,
    useDocuments,
    useKernel,
    type PageRef,
} from '@embedpdf/react/runtime';
import { Stage, useStage } from '@embedpdf/react/stage';
import { useInteraction } from '@embedpdf/react/interaction';
import { copySelection, SelectionHandles, SelectionMenu, useSelection, useSelectionState } from '@embedpdf/react/selection';
import { AnnotationMenu, useAnnotation, useAnnotationState } from '@embedpdf/react/annotation';
import { useHistory } from '@embedpdf/react/history';
import { useSearch } from '@embedpdf/react/search';
import { useLink } from '@embedpdf/react/link';
import type { AnnotationRef } from '@embedpdf/engine-core';
import { ViewerController } from './controller';
import { assetBase, inspectPdf, PdfOpenError } from './inspect-pdf';
import { buildPlugins, createEngine, srcToOpenInput } from './plugins';
import { PageView } from './page-view';
import {
    commitPdfSearch,
    dropPdfSearch,
    searchCommitScope,
    type PdfSearchFlightSlot,
} from './search-commit';
import { PdfSearchBar } from './search-bar';
import { Toolbar } from './toolbar';
import { useOutline } from '@embedpdf/react/outline';
import { NARROW_VIEWER_PX, OutlinePanel } from './outline-panel';
import { outlineChapters, readOutline } from './outline';
import { PageLabelsContext, useControllerPageLabels } from './page-labels-context';
import { PassageMarkersContext, useControllerPassageMarkers } from './passage-markers-context';
import { PassageRegionContext, PassageRegionCover, usePassageRegionTool } from './passage-region';
import { SelectionActions, SelectionUses } from './selection-menu';
import { AnnotationActions, annotationActionsOf } from './annotation-menu';
import { AnnotationIds, AnnotationIdsContext } from './annotation-ids';
import {
    baseOf,
    HIGHLIGHT,
    importRecord,
    meaningOf,
    mergePrks,
    rememberMeanings,
    subjectFor,
    subjectOf,
    subtypeName,
    subtypeCode,
    toDraft,
    toPatch,
    toPrks,
    writtenNew,
    type EngineRecord,
    type Written,
} from './annotation-model';
import { layLines, type TextRow } from './comment-lines';
import { drawCommentLines, firstLine, placesOf, takesComment, type Commented } from './comment-places';
import { HighlightMeanings } from './markup';
import { PrksTextToken } from './text-plugin';
import { SelectionClipboard, useReadingSelection } from './selection-clipboard';
import { PrksSyncToken } from './sync-plugin';
import { PrksMarkupToken } from './markup-plugin';
import type { PrksAnnotation, PrksPdfViewerHandle, PrksPdfViewerOptions, ReaderZoom, ViewerMode } from './types';
import type { PageSpread } from './page-width';
import { meaningKey, placeStep, readingKeyMove } from './reading-keys';
import { BackToPlace, ReadingPlaces, ReadingPlacesContext, useReadingPlaces } from './reading-places';
import { TOOLBAR_LABELS } from './toolbar-labels';
import { PageTextContext, ScanNotice, usePageTextOf } from './scan-notice';
import { inMenu } from './floating-menu';
import { SentenceHint, SentenceModeContext, useSentenceMode, useSentenceModeOf } from './sentence-mode';
import { ReaderFit, ReaderFitContext, useReaderFit } from './reader-fit';
import { DocumentMap, useDocumentMap } from './document-map-view';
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

function isFindShortcut(event: KeyboardEvent, letter: string | undefined) {
    if (event.repeat || letter !== 'f') return false;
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
const NO_ROWS: readonly TextRow[] = [];

function ApiBinder({
    controller,
    ids,
    meanings,
    mode,
    initialPage,
    initialZoom,
    initialSpread,
    onPageChange,
    onZoomChange,
    onSpreadChange,
    onAnnotationSelect,
    onAnnotationCommentRequest,
    onAnnotationCommentDismiss,
}: {
    controller: ViewerController;
    ids: AnnotationIds;
    meanings: HighlightMeanings;
    mode: ViewerMode;
    initialPage?: number;
    initialZoom: ReaderZoom;
    initialSpread: PageSpread;
    onPageChange?: PrksPdfViewerOptions['onPageChange'];
    onZoomChange?: PrksPdfViewerOptions['onZoomChange'];
    onSpreadChange?: PrksPdfViewerOptions['onSpreadChange'];
    onAnnotationSelect?: PrksPdfViewerOptions['onAnnotationSelect'];
    onAnnotationCommentRequest?: PrksPdfViewerOptions['onAnnotationCommentRequest'];
    onAnnotationCommentDismiss?: PrksPdfViewerOptions['onAnnotationCommentDismiss'];
}) {
    const stage = useStage();
    const annotation = useAnnotation();
    const selection = useSelection();
    const search = useSearch();
    const link = useLink();
    const places = useReadingPlaces();
    const fit = useReaderFit();
    const history = useHistory();
    const interaction = useInteraction();
    const documents = useDocuments();
    const outline = useOutline();
    const kernel = useKernel();
    const text = useCapability(PrksTextToken);
    const sync = useCapability(PrksSyncToken);
    const annotationStatus = useAnnotationState((state) => state.status);
    const annotationsReady = annotationStatus === 'ready';
    const selecting = useSelectionState((state) => state.isSelecting);
    const selectingRef = useRef(selecting);
    selectingRef.current = selecting;
    const written = useRef(new Map<string, Written>()).current;
    // What PRKS wrote for a deleted annotation, by its old id: the engine record has no place for `custom`.
    const writtenGone = useRef(new Map<string, Written>()).current;
    const echoes = useRef(new Map<string, number>()).current;
    const loading = useRef(new Map<string, Promise<void>>()).current;
    const searchFlight = useRef<PdfSearchFlightSlot>({ current: null });
    const initialPageDone = useRef(false);
    const callbacks = useRef({ onPageChange, onZoomChange, onSpreadChange, onAnnotationSelect, onAnnotationCommentRequest, onAnnotationCommentDismiss });
    callbacks.current = { onPageChange, onZoomChange, onSpreadChange, onAnnotationSelect, onAnnotationCommentRequest, onAnnotationCommentDismiss };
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
    const annotationOf = (record: Record_) => normalizeAnnotation(toPrks(record, pageIndexOf(record), written.get(remember(record)), idOf));
    meanings.meaningOf = (record) => meaningOf(toPrks(record, 0, written.get(remember(record as Record_)), idOf));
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
     * The document's bytes with each PRKS id as the record's /NM, so the id
     * survives a save. The engine names a nameless create with its own UUID,
     * and a file without names gets ids from object numbers. The names go into
     * a copy: a write to the open document would be a step of its undo history.
     */
    const savedBytes = async () => {
        const pins = records().flatMap((record) => {
            const id = remember(record);
            return record.nm === id ? [] : [{ ref: record.ref as unknown as AnnotationRef, id }];
        });
        if (!pins.length) return documents.download(undefined, { mode: 'rewrite' });
        // An incremental save keeps the object numbers the refs name.
        const bytes = await documents.download(undefined, { mode: 'incremental' });
        const copy = await kernel.engine.open({ kind: 'bytes', bytes }, { password: controller.password });
        try {
            for (const { ref, id } of pins) await copy.page(ref.page).annotations.update(ref, { nm: id });
            return await copy.download({ mode: 'rewrite' });
        } finally {
            await copy.close();
        }
    };

    useEffect(() => {
        if (annotationStatus === 'ready') records().forEach((record) => ids.show(record));
        controller.applyAnnotationStatus(annotationStatus);
    }, [annotationStatus]);

    useEffect(() => {
        if (initialPageDone.current) return;
        initialPageDone.current = true;
        if (Number.isFinite(initialPage) && (initialPage as number) > 1) {
            stage.goToPage(Math.floor(initialPage as number) - 1, { behavior: 'instant' });
        }
    }, [stage, initialPage]);

    useEffect(() => {
        const tell = (kind: 'create' | 'update' | 'delete', id: string) => {
            controller.emitAnnotation({ kind, annotationId: id, documentId: documents.getActiveId() || '', committed: true });
        };
        const emit = (kind: 'create' | 'update' | 'delete', id: string) => {
            if (!takeEcho(id)) tell(kind, id);
        };
        const offPage = stage.onPageChanged((event) => {
            callbacks.current.onPageChange?.({ pageNumber: event.pageIndex + 1, pageCount: stage.getPageCount() });
        });
        let zoom = initialZoom;
        const tellZoom = () => {
            const next = fit.mode();
            if (next === zoom || next === null) return;
            zoom = next;
            callbacks.current.onZoomChange?.(next);
        };
        const offZoom = stage.onZoomChanged(tellZoom);
        const offSettings = stage.onSettingsChanged(tellZoom);
        let spread = initialSpread;
        const offFit = fit.subscribe(() => {
            tellZoom();
            if (fit.spread() === spread) return;
            spread = fit.spread();
            callbacks.current.onSpreadChange?.(spread);
        });
        const offCreated = annotation.onCreated(({ annotation: record }) => {
            const created = record as unknown as Record_;
            const id = ids.show(created);
            const meaning = created.subtype === 'highlight' && !echoes.has(id) && !written.has(id) ? meanings.ofNew(created.color) : null;
            if (meaning) written.set(id, writtenNew(created, pageIndexOf(created), meaning, idOf));
            emit('create', id);
        });
        const offUpdated = annotation.onUpdated(({ annotation: record }) => {
            emit('update', remember(record as unknown as Record_));
        });
        const offDeleted = annotation.onDeleted(({ refs }) => {
            for (const ref of refs) {
                const id = ids.held(ref);
                if (!id) continue;
                const told = !takeEcho(id);
                ids.forget(ref, told);
                const before = written.get(id);
                if (before) writtenGone.set(id, before);
                written.delete(id);
                if (told) tell('delete', id);
            }
        });
        // Undo of a delete and redo of a create read the page again instead of announcing a create.
        // A page read that brings back what PRKS deleted stays untold: the host projects its state over it.
        const offResynced = annotation.onResynced(({ pages }) => {
            if (pages === 'all') return;
            const read = new Set(pages.map((page) => page.objectNumber));
            for (const record of records()) {
                if (!read.has(record.page.objectNumber) || ids.shown(record.ref)) continue;
                const gone = ids.goneAs(record.ref);
                const id = ids.show(record);
                const before = gone && writtenGone.get(gone.id);
                if (before) {
                    writtenGone.delete(gone.id);
                    written.set(id, { ...before, stored: { ...before.stored, id } });
                }
                if (gone?.told) tell('create', id);
                else if (gone && id !== gone.id) {
                    // PRKS already shows another annotation under its id (a kind or page change recreated it).
                    expectEcho(id);
                    void engineWrite(sync.delete(record.ref as never), id, undefined, true);
                }
            }
        });
        // An event can arrive after the handle already settled a later select, so it reads the selection now.
        const offSelection = annotation.onSelectionChanged(() => settleSelection(selectedRecord()));
        return () => {
            offPage();
            offZoom();
            offSettings();
            offFit();
            offCreated();
            offUpdated();
            offDeleted();
            offResynced();
            offSelection();
        };
    }, [controller, stage, annotation, documents, sync, fit]);

    // A stored annotation changes no text, so a page is read once. The lines start again with each comment box.
    const pageRows = useRef({ id: null as string | null, rows: new Map<number, readonly TextRow[]>() });
    const showRows = useRef(() => {});
    useEffect(() => controller.bindCommentPlaces((tell) => {
        let listed: Commented<Record_['page']>[] = [];
        let queued = false;
        let ended = false;
        const { id, rows } = pageRows.current;
        const file = documents.getActiveId();
        if (id !== file) {
            pageRows.current.id = file;
            rows.clear();
        }
        const readRows = (page: Record_['page']) => {
            const index = documents.getPageIndex(page);
            const known = rows.get(index);
            if (known) return known;
            rows.set(index, NO_ROWS);
            text.readRows(index).then((read) => {
                rows.set(index, read);
                if (read.length) showRows.current();
            }, () => rows.delete(index));
            return NO_ROWS;
        };
        const toViewport = (page: Record_['page'], rect: { x: number; y: number; width: number; height: number }) =>
            stage.pageRectToViewport(page, rect);
        /** On a page that is turned the rows stand upright, and no line can follow them. */
        const isUpright = (page: Record_['page']) => {
            const wide = toViewport(page, { x: 0, y: 0, width: 2, height: 1 });
            return !!wide && wide.width > wide.height;
        };
        /** A line crosses the page beside its own in a spread. */
        const rowsInView = () => {
            const near = new Set(listed.filter(({ page }) => stage.isPageVisible(page))
                .flatMap(({ page }) => [-1, 0, 1].map((step) => documents.getPageIndex(page) + step)));
            return [...near].flatMap((index) => {
                const page = index < 0 ? null : documents.getPage(index)?.ref;
                if (!page || !stage.isPageVisible(page) || !isUpright(page)) return [];
                return readRows(page).flatMap(({ left, top, right, bottom }) => {
                    const at = toViewport(page, { x: left, y: top, width: right - left, height: bottom - top });
                    return at ? [{ left: at.x, top: at.y, right: at.x + at.width, bottom: at.y + at.height }] : [];
                });
            });
        };
        const show = () => {
            const selected = selectedRecord();
            const next = {
                places: layLines(placesOf(listed, controller.writtenComment, {
                    isVisible: (page) => stage.isPageVisible(page),
                    toViewport,
                }), rowsInView()),
                selectedId: selected ? remember(selected) : '',
                currentPage: stage.getCurrentPageIndex() + 1,
            };
            const lines = controller.host?.querySelector<SVGSVGElement>('.prks-pdf-comment-lines');
            if (lines) drawCommentLines(lines, next);
            tell(next);
        };
        const list = () => {
            listed = records()
                .filter((record) => takesComment(subtypeCode(record.subtype)))
                .map((record) => ({ page: record.page, line: firstLine(record), rect: record.rect, annotation: annotationOf(record) }));
            show();
        };
        // Loading a file changes many annotations in one turn.
        const listSoon = () => {
            if (queued) return;
            queued = true;
            queueMicrotask(() => {
                queued = false;
                if (!ended) list();
            });
        };
        const stops = [
            stage.onCameraChanged(show),
            stage.onViewportChanged(show),
            stage.onSettingsChanged(show),
            annotation.onCreated(listSoon),
            annotation.onUpdated(listSoon),
            annotation.onDeleted(listSoon),
            annotation.onResynced(listSoon),
            annotation.onSelectionChanged(show),
            controller.onAnnotation(listSoon),
        ];
        showRows.current = () => {
            if (!ended) show();
        };
        list();
        return () => {
            ended = true;
            stops.forEach((stop) => stop());
            controller.host?.querySelector('.prks-pdf-comment-lines')?.replaceChildren();
        };
    }), [controller, stage, annotation, documents, text, annotationStatus]);

    useEffect(() => fit.attach(stage, initialZoom, initialSpread), [fit, stage]);

    useEffect(() => {
        const revealSearchResult = (index: number) => {
            if (index >= 0) places.jump(() => search.goToHit(index), true);
        };
        const step = (move: () => unknown) => {
            let hit: unknown = null;
            places.jump(() => {
                hit = move();
            }, true);
            return activeHit(hit);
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
            const base = baseOf(record, pageIndexOf(record), before ?? null, idOf);
            let stored = mergePrks(base.stored, patch);
            const page = typeof patch.pageIndex === 'number' ? patch.pageIndex : pageIndexOf(record);
            if (('type' in patch && subtypeName(patch.type) !== record.subtype) || page !== pageIndexOf(record)) {
                // The engine changes neither the kind nor the page of an annotation in place.
                // A replacement that cannot load fails before the delete, or puts the original back.
                if (!toDraft(stored) || !documents.getPage(page)) return load(page, stored, caller);
                const original = toPrks(record, pageIndexOf(record), before ?? null, idOf);
                return remove(id, caller).then(() =>
                    load(page, stored, caller).catch(async (error: unknown) => {
                        await load(pageIndexOf(record), original, caller).catch(() => undefined);
                        throw error;
                    }),
                );
            }
            const enginePatch = toPatch(patch, record);
            let meaningsHeld = before?.meanings;
            if (stored.type === HIGHLIGHT) {
                const named = subjectFor(record, base.stored, stored, caller.echo ? () => subjectOf(stored) : (meaning) => meanings.nameOf(meaning));
                stored = named.stored;
                if (named.subject !== (record.subject || null)) enginePatch.subject = named.subject;
                meaningsHeld = rememberMeanings({ stored, fields: {}, meanings: meaningsHeld }, [base.stored, record.subject], [stored, named.subject]).meanings;
            }
            written.set(id, { stored, fields: { ...base.fields, ...enginePatch }, meanings: meaningsHeld });
            if (!Object.keys(enginePatch).length) {
                // Beside a subject of another program, the engine does not see a new meaning in the same color.
                if (!caller.echo && meaningOf(stored) !== meaningOf(base.stored)) {
                    controller.emitAnnotation({ kind: 'update', annotationId: id, documentId: documents.getActiveId() || '', committed: true });
                }
                return Promise.resolve();
            }
            if (record.nm !== id) enginePatch.nm = id;
            if (caller.echo) expectEcho(id);
            const write = caller.echo
                ? sync.update(record.ref as never, enginePatch as never)
                : annotation.update(record.ref as never, enginePatch as never);
            return engineWrite(write, id, before, caller.echo);
        };
        const remove = async (id: string, caller: Caller) => {
            if (!caller.allowed) return;
            const record = find(id);
            if (!record) return;
            if (caller.echo) expectEcho(id);
            const write = caller.echo ? sync.delete(record.ref as never) : annotation.delete(record.ref as never);
            await engineWrite(write, id, written.get(id), caller.echo);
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
            written.set(id, { stored: object, fields: { subtype: draft.subtype, ...fields }, meanings: before?.meanings });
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
        /** Runs `run` once a load of `id` succeeded. A failed load fails the write too. */
        const afterLoad = <T,>(id: string, run: () => Promise<T>) => {
            const pending = loading.get(id);
            return pending ? pending.then(run) : run();
        };
        controller.attach(
            {
                zoomIn: () => stage.zoomIn(),
                zoomOut: () => stage.zoomOut(),
                fitWidth: () => fit.fitWidth(),
                fitPage: () => stage.fitPage(),
                setZoom: (zoom) => {
                    if (zoom === 'fit-width') fit.fitWidth();
                    else if (zoom === 'fit-page') stage.fitPage();
                    else if (zoom !== 'auto') fit.zoomTo(zoom);
                },
                setSpread: (spread) => fit.setSpread(spread),
                goToPage: (pageNumber, options) => {
                    const [x0, y0, x1, y1] = options?.rect ?? [];
                    const go = () =>
                        y1 === undefined
                            ? stage.goToPage(pageNumber - 1, { behavior: 'instant' })
                            : stage.reveal(pageNumber - 1, {
                                  behavior: 'instant',
                                  rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
                                  zoom: 'keep',
                                  align: { x: 0.5, y: 0.22 },
                              });
                    if (options?.jump) places.jump(go);
                    else go();
                },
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
                getAnnotations: () => records().map(annotationOf),
                getChapters: async () => outlineChapters(await readOutline(outline, documents)),
                getAnnotation: (id) => {
                    const record = find(id);
                    return record ? annotationOf(record) : null;
                },
                canLoadAnnotation: (object) => toDraft(object) !== null,
                jumpToAnnotation: (id, pageIndex) => {
                    const record = find(id);
                    if (!record) {
                        if (pageIndex != null && Number.isFinite(pageIndex)) places.jump(() => stage.goToPage(pageIndex));
                        return;
                    }
                    places.jump(() =>
                        stage.reveal(record.page, {
                            behavior: window.prksAnimationsReduced?.() ? 'instant' : 'smooth',
                            rect: record.rect,
                            zoom: 'keep',
                            align: { x: 0.5, y: 0.22 },
                        }),
                    );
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
                    // A failed load left nothing to delete.
                    const pending = loading.get(id);
                    const run = () => remove(id, caller);
                    return pending ? pending.then(run, run) : run();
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
                scrollBy: (dx, dy) => stage.panBy(-dx, -dy),
                saveCopy: async () => {
                    const bytes = await savedBytes();
                    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
                },
                readTextUnder: (pageIndex, rects) => text.readTextUnder(pageIndex, rects),
                getDocumentId: () => documents.getActiveId(),
                isSelecting: () => selectingRef.current,
                openSearch: ({ focus = true } = {}) => {
                    controller.presentSearch(focus);
                    if (focus) controller.focusSearch();
                },
                closeSearch: () => {
                    dropPdfSearch(searchFlight.current, () => controller.nextSearchSeq());
                    controller.dismissSearch();
                    search.clear();
                },
                clearSearchMatches: () => {
                    dropPdfSearch(searchFlight.current, () => controller.nextSearchSeq());
                    search.clear();
                },
                commitSearch: (query, epoch, { fromStart = false } = {}) => {
                    // Page 1 is where a file without a remembered place opens: no place to go back to.
                    const jumps = !fromStart || stage.getCurrentPageIndex() > 0;
                    commitPdfSearch({
                        query,
                        epoch,
                        scope: searchCommitScope(search, (move) => (jumps ? places.jump(move, true) : move()), fromStart),
                        beginSeq: () => controller.nextSearchSeq(),
                        currentSeq: () => controller.searchSeqCurrent(),
                        // The scope reveals the first hit; the count settling MUST NOT move the reader.
                        settle: (result) => controller.emitSearchSettled(result),
                        flight: searchFlight.current,
                    });
                },
                searchNext: () => step(() => search.nextHit()),
                searchPrevious: () => step(() => search.previousHit()),
                revealSearchResult,
            },
            () => {},
        );
    }, [controller, stage, annotation, selection, search, history, interaction, documents, outline, text, sync, places, fit]);

    useEffect(
        () =>
            link.onActivated(({ activation }) => {
                if (activation.status !== 'revealed') return;
                places.followedLink();
                // The page of the link can leave the view, and the focus must not leave the reader with it.
                controller.host?.querySelector<HTMLElement>('.prks-pdf-viewport')?.focus({ preventScroll: true });
            }),
        [link, places, controller],
    );

    return null;
}

function Overlay({
    options,
    mode,
    controller,
    meanings,
}: {
    options: PrksPdfViewerOptions;
    mode: ViewerMode;
    controller: ViewerController;
    meanings: HighlightMeanings;
}) {
    const { on: bySentence } = useSentenceMode();
    return (
        <>
            <svg className="prks-pdf-comment-lines" aria-hidden="true" />
            <SelectionMenu>
                {options.selectionUses?.length ? (
                    <SelectionUses uses={options.selectionUses} controller={controller} />
                ) : (
                    <SelectionActions
                        controller={controller}
                        editing={mode === 'work'}
                        meanings={meanings}
                        onPassageCaptureRequest={options.onPassageCaptureRequest}
                        passageCaptureLabel={options.passageCaptureLabel}
                        passageCaptureBusyLabel={options.passageCaptureBusyLabel}
                        onPassageProjectRequest={options.onPassageProjectRequest}
                        passageProjectLabel={options.passageProjectLabel}
                        onLookUpRequest={options.onLookUpRequest}
                        lookUpLabels={options.lookUpLabels}
                        readOnly={options.readOnly}
                        coveredBelow={options.coveredBelow}
                        labels={options.toolbarLabels}
                    />
                )}
            </SelectionMenu>
            {mode === 'work' ? (
                <AnnotationMenu>
                    <AnnotationActions onDeleteRequest={options.onAnnotationDeleteRequest} />
                </AnnotationMenu>
            ) : null}
            {bySentence ? null : <SelectionHandles />}
            <PassageRegionCover />
        </>
    );
}

const NO_CHANGE = () => () => {};
const WHITE = () => 'white' as const;

function Reader({
    options,
    mode,
    controller,
    meanings,
}: {
    options: PrksPdfViewerOptions;
    mode: ViewerMode;
    controller: ViewerController;
    meanings: HighlightMeanings;
}) {
    const [outlineOpen, setOutlineOpen] = useState(false);
    const color = useSyncExternalStore(options.pageColor?.subscribe ?? NO_CHANGE, options.pageColor?.read ?? WHITE);
    const outlineButtonRef = useRef<HTMLButtonElement | null>(null);
    const outlinePanelId = useId();
    const region = usePassageRegionTool(controller);
    const selection = useSelection();
    const markup = useCapability(PrksMarkupToken);
    const host = useRef<HTMLElement | null>(controller.host);
    const ids = useRef(new AnnotationIds()).current;
    const stage = useStage();
    const places = useRef(new ReadingPlaces()).current;
    places.use(stage);
    const fit = useRef(new ReaderFit()).current;
    const pageText = usePageTextOf();
    const reading = useReadingSelection();
    const sentences = useSentenceModeOf(host, controller.reportError, options.coveredBelow);
    const bySentence = useSyncExternalStore(sentences.subscribe, () => sentences.now().on);
    const map = useDocumentMap(options.documentMap, host.current);
    const onTranscribe = mode === 'work' ? options.onTranscribeRegionRequest : undefined;
    const highlightAs = (id: string, quiet = false) => {
        meanings.choose(id);
        return markup.markSelection('highlight', quiet);
    };
    // While PRKS stores the last highlight no text can be marked, and the keys are faster than that.
    const owed = useRef<{ id: string; range: NonNullable<ReturnType<typeof sentences.selected>> }[]>([]);
    const modeNow = useRef(mode);
    modeNow.current = mode;
    const writes = useRef(false);
    writes.current ||= mode === 'work';
    const settling = useRef(false);
    const settleOwed = async () => {
        if (settling.current) return;
        settling.current = true;
        try {
            while (owed.current.length && modeNow.current === 'work' && controller.allowsUserAnnotationMutation()) {
                const { id, range } = owed.current[0];
                await sentences.onRange(range, async () => {
                    // PRKS can start to store while a step before this one runs.
                    if (modeNow.current !== 'work' || !controller.allowsUserAnnotationMutation()) return;
                    owed.current.shift();
                    await highlightAs(id, true);
                });
            }
        } catch (error) {
            controller.reportError(error);
        } finally {
            settling.current = false;
        }
    };
    useEffect(() => {
        if (mode === 'work') void settleOwed();
    }, [mode]);
    useEffect(() => {
        // Who may only read gets no highlights later.
        if (!bySentence && !writes.current) owed.current = [];
    }, [bySentence]);
    const onReadingKey = (event: ReactKeyboardEvent<HTMLElement>) => {
        const target = event.target as HTMLElement;
        if (event.defaultPrevented || event.nativeEvent.isComposing || isForeignEditable(target)) return;
        // Space presses a focused control, such as an action of the selection menu.
        if (event.key === ' ' && target !== event.currentTarget) return;
        const meaning = meanings.list()[meaningKey(event)];
        if (meaning && sentences.started()) {
            event.preventDefault();
            sentences.after(() => {
                const range = sentences.selected();
                if (!range) return;
                owed.current.push({ id: meaning.id, range });
                void settleOwed();
            });
            return;
        }
        if (meaning && selection.hasSelection() && mode === 'work' && controller.allowsUserAnnotationMutation()) {
            event.preventDefault();
            void highlightAs(meaning.id).catch(controller.reportError);
            return;
        }
        const copies = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
            && options.shortcutLetter?.(event.nativeEvent) === 'c';
        if (copies && sentences.busy()) {
            event.preventDefault();
            sentences.settled(() => {
                if (selection.hasSelection()) void copySelection(reading).catch(controller.reportError);
            });
            return;
        }
        if (!inMenu(target)) {
            const starts = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
                && options.singleKeyLetter?.(event.nativeEvent) === 's';
            if (starts) sentences.start();
            if (starts || sentences.press(event)) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
        }
        const move = readingKeyMove(event, stage.getViewportSize().height);
        if (!move) return;
        event.preventDefault();
        if (event.key === 'PageDown' && fit.movesByRow()) stage.nextPage();
        else if (event.key === 'PageUp' && fit.movesByRow()) stage.previousPage();
        else if (move === 'first') stage.goToFirstPage();
        else if (move === 'last') stage.goToLastPage();
        else stage.panBy(-move.x, -move.y);
    };

    useEffect(() => {
        const reader = host.current;
        if (!reader) return;
        const onPlaceKey = (event: KeyboardEvent) => {
            const step = placeStep(event);
            if (!step || event.defaultPrevented || event.isComposing) return;
            // On a Mac these keys move the caret by one word.
            const field = event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]');
            if (field && /Mac|iP(hone|ad)/.test(navigator.platform)) return;
            // Also with no place left: the browser would leave the file.
            event.preventDefault();
            places.step(step);
        };
        reader.addEventListener('keydown', onPlaceKey);
        return () => reader.removeEventListener('keydown', onPlaceKey);
    }, [places]);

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
        <ReadingPlacesContext.Provider value={places}>
        <ReaderFitContext.Provider value={fit}>
        <PageTextContext.Provider value={pageText}>
        <SentenceModeContext.Provider value={sentences}>
            <ApiBinder
                controller={controller}
                ids={ids}
                meanings={meanings}
                mode={mode}
                initialPage={options.initialPage}
                initialZoom={options.initialZoom || 'auto'}
                initialSpread={options.initialSpread || 'one'}
                onPageChange={options.onPageChange}
                onZoomChange={options.onZoomChange}
                onSpreadChange={options.onSpreadChange}
                onAnnotationSelect={options.onAnnotationSelect}
                onAnnotationCommentRequest={options.onAnnotationCommentRequest}
                onAnnotationCommentDismiss={options.onAnnotationCommentDismiss}
            />
            <SelectionClipboard target={host} />
            <Toolbar
                mode={mode}
                labels={options.toolbarLabels}
                documentTitle={options.documentTitle}
                documentTypeLabel={options.documentTypeLabel}
                documentTypeColor={options.documentTypeColor}
                documentTypeBorder={options.documentTypeBorder}
                controller={controller}
                onAnnotationDrawerToggle={options.onAnnotationDrawerToggle}
                onPageLabelsRequest={options.onPageLabelsRequest}
                onDownloadRequest={options.onDownloadRequest}
                onToolbarResize={options.onToolbarResize}
                pageColor={options.pageColor}
                meanings={meanings}
                shownColor={color}
                map={map}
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
            <div className={`prks-pdf-stage${map.shown ? ' prks-pdf-stage--map' : ''}`}>
                <PdfSearchBar
                    controller={controller}
                    ownerTabId={options.ownerTabId}
                    ownerGeneration={options.ownerGeneration}
                    labels={options.toolbarLabels}
                    onTranscribe={onTranscribe}
                />
                <OutlinePanel
                    open={outlineOpen}
                    panelId={outlinePanelId}
                    returnFocusRef={outlineButtonRef}
                    onClose={() => setOutlineOpen(false)}
                />
                <div
                    className={`prks-pdf-viewport-host${bySentence ? ' prks-pdf-viewport-host--keys' : ''}`}
                    onPointerDownCapture={(event) => {
                        places.mark();
                        if (!inMenu(event.target as Element)) sentences.leave();
                    }}
                    onKeyDownCapture={() => places.mark()}
                >
                    <BackToPlace labels={options.toolbarLabels || TOOLBAR_LABELS} />
                    <ScanNotice
                        labels={options.toolbarLabels}
                        drawing={!!region && !region.drawn}
                        onTranscribe={onTranscribe}
                    />
                    <SentenceHint labels={(options.toolbarLabels || TOOLBAR_LABELS).sentence} menu={mode === 'work' || !!options.selectionUses?.length} />
                    <div
                        className="prks-pdf-viewport"
                        data-prks-page-color={color}
                        // A screen reader in browse mode keeps the arrow keys, except in an application.
                        role={bySentence ? 'application' : 'region'}
                        aria-label="PDF pages"
                        tabIndex={0}
                        onKeyDown={onReadingKey}
                    >
                        <Stage
                            className="prks-pdf-stage-view"
                            overlay={<Overlay options={options} mode={mode} controller={controller} meanings={meanings} />}
                        >
                            {(page) => <PageView page={page} />}
                        </Stage>
                    </div>
                </div>
                {map.shown ? <DocumentMap labels={(options.toolbarLabels || TOOLBAR_LABELS).map} /> : null}
            </div>
        </SentenceModeContext.Provider>
        </PageTextContext.Provider>
        </ReaderFitContext.Provider>
        </ReadingPlacesContext.Provider>
        </PassageRegionContext.Provider>
        </AnnotationIdsContext.Provider>
    );
}

function Failed({ controller, error, engine = false }: { controller: ViewerController; error: unknown; engine?: boolean }) {
    useEffect(() => {
        // A failed document names its error as plain data, not as an Error.
        const failure = error instanceof Error ? error : new Error(String((error as { message?: unknown } | null)?.message ?? error));
        controller.fail(failure);
        if (engine) controller.reportError(failure);
    }, [controller, error, engine]);
    return <div className="prks-pdf-status prks-pdf-status--error">Could not open PDF.</div>;
}

function Locked({
    controller,
    documentId,
    onLocked,
}: {
    controller: ViewerController;
    documentId: string;
    onLocked: PrksPdfViewerOptions['onLocked'];
}) {
    const documents = useDocuments();
    const told = useRef(false);
    useEffect(() => {
        if (told.current) return;
        told.current = true;
        if (!onLocked) {
            controller.fail(new PdfOpenError('locked', 'PDF is locked'));
            return;
        }
        onLocked({
            unlock: async (password) => {
                try {
                    await documents.unlock(documentId, { password });
                    controller.password = password;
                    return true;
                } catch (error) {
                    if ((error as { code?: unknown } | null)?.code === 'permission-denied') return false;
                    throw error;
                }
            },
            close: () => controller.fail(new PdfOpenError('locked', 'PDF is locked')),
        });
    }, [controller, documentId, documents, onLocked]);
    return null;
}

function ViewerTree({
    options,
    mode,
    controller,
    meanings,
    engine,
    plugins,
    source,
}: {
    meanings: HighlightMeanings;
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
                        locked={({ id }) => <Locked controller={controller} documentId={id} onLocked={options.onLocked} />}
                    >
                        <Reader options={options} mode={mode} controller={controller} meanings={meanings} />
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
    const base = assetBase(options.assetBaseUrl);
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
    const meanings = new HighlightMeanings(options.highlights);
    const plugins = buildPlugins(options.initialZoom || 'auto', options.annotationAuthor || null, meanings);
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
                meanings={meanings}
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
        if (!isFindShortcut(event, options.shortcutLetter?.(event)) || event.defaultPrevented || controller.hasSearchDriver()) return;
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
        if (error instanceof PdfOpenError) throw error;
        // The viewer reports no engine code, so the file is asked once more.
        const condition = await inspectPdf(options.src, base).catch(() => 'failed' as const);
        throw new PdfOpenError(condition === 'readable' ? 'failed' : condition, error);
    }
    options.onReady?.(handle);
    return handle;
}
