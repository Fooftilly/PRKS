import type { OutlineChapter } from './outline';
import type { PageSpread } from './page-width';
import type { PrksPassageMarker, PrksPassageRegion } from './passage-selection';
import type {
    MarkupTool,
    PrksAnnotation,
    PrksAnnotationEvent,
    PrksCommentPlaces,
    PrksPdfSearchDriver,
    PrksPdfSearchSettled,
    PrksPdfViewerHandle,
    InteractionMode,
    ReaderZoom,
} from './types';

type ReadyApi = {
    zoomIn: () => void;
    zoomOut: () => void;
    fitWidth: () => void;
    fitPage: () => void;
    setZoom: (zoom: ReaderZoom) => void;
    setSpread: (spread: PageSpread) => void;
    goToPage: PrksPdfViewerHandle['goToPage'];
    getCurrentPage: () => number;
    getPageCount: () => number;
    getChapters: () => Promise<OutlineChapter[]>;
    setInteractionMode: (mode: InteractionMode) => void;
    activateMarkupTool: (tool: MarkupTool) => void;
    clearActiveTool: () => void;
    undo: () => void;
    redo: () => void;
    getAnnotations: () => PrksAnnotation[];
    getAnnotation: (annotationId: string) => PrksAnnotation | null;
    canLoadAnnotation: (annotation: Record<string, unknown>) => boolean;
    jumpToAnnotation: (annotationId: string, pageIndex?: number) => void;
    updateAnnotation: (annotationId: string, patch: Record<string, unknown>) => Promise<void>;
    createAnnotation: (pageIndex: number, annotation: Record<string, unknown>) => Promise<void>;
    deleteAnnotation: (id: string) => Promise<void>;
    selectAnnotation: (id: string) => void;
    deselectAnnotation: () => void;
    scrollBy: (dx: number, dy: number) => void;
    saveCopy: () => Promise<ArrayBuffer>;
    readTextUnder: (pageIndex: number, rects: readonly number[][]) => Promise<string>;
    getDocumentId: () => string | null;
    isSelecting: () => boolean;
    openSearch: (options?: { focus?: boolean }) => void;
    closeSearch: () => void;
    commitSearch: (query: string, epoch: number, options?: { fromStart?: boolean }) => void;
    clearSearchMatches: () => void;
    searchNext: () => number;
    searchPrevious: () => number;
    revealSearchResult: (index: number) => void;
};

type SearchChrome = {
    open: (focus: boolean) => void;
    close: () => void;
    focus: () => void;
    /** Display-only. Must not emit another query intent. */
    setQuery?: (query: string) => void;
    applySettlement?: (result: PrksPdfSearchSettled) => void;
    isOpen?: () => boolean;
    /** Closes the bar the way its Close button does. */
    requestClose?: () => void;
};

export class ViewerController {
    readonly ready: Promise<void>;
    /** What unlocked the document, for a second copy of its bytes. It never leaves this object. */
    password: string | undefined;
    private resolveReady!: () => void;
    private annotationLoad: { status: 'loading' | 'ready' } | { status: 'failed'; error: Error } = { status: 'loading' };
    private annotationWaiters: { resolve: () => void; reject: (error: Error) => void }[] = [];
    private rejectReady!: (err: Error) => void;
    private api: ReadyApi | null = null;
    private annotationListeners = new Set<(event: PrksAnnotationEvent) => void>();
    private commentListeners = new Set<(places: PrksCommentPlaces) => void>();
    /** The annotation whose comment is being written, or ''. */
    writtenComment = '';
    private startComments: ((tell: (places: PrksCommentPlaces) => void) => () => void) | null = null;
    private stopComments: (() => void) | null = null;
    private destroyed = false;
    private failed = false;
    private destroyImpl: () => void = () => {};
    private errorSink: ((error: Error) => void) | undefined;
    /** Nestable depth: create/update/delete may run while user input is locked. */
    private programmaticMutationDepth = 0;
    private searchDriver: PrksPdfSearchDriver | null = null;
    private searchSeq = 0;
    private searchChrome: SearchChrome = {
        open: () => {},
        close: () => {},
        focus: () => {},
        setQuery: () => {},
        applySettlement: () => {},
    };
    private outlineChrome: { onSearchPresented: () => void } = { onSearchPresented: () => {} };
    private drawerOpen = false;
    private drawerChrome: { setOpen: (open: boolean) => void } = { setOpen: () => {} };
    private pageLabels: unknown = null;
    private pageLabelChrome: (labels: unknown) => void = () => {};
    private passageMarkers: readonly PrksPassageMarker[] = [];
    /** The element the viewer renders into. */
    host: HTMLElement | null = null;
    private passageRegionDone: ((region: PrksPassageRegion | null) => void) | null = null;
    private passageRegionChrome: (active: boolean) => void = () => {};
    private passageMarkerChrome: (markers: readonly PrksPassageMarker[]) => void = () => {};
    /**
     * Synchronous user-mutation gate. Updated immediately by setMutationEnabled
     * — do not rely only on React mode rerender for create/update/delete.
     */
    private userMutationEnabled = true;

    constructor() {
        this.ready = new Promise((resolve, reject) => {
            this.resolveReady = resolve;
            this.rejectReady = reject;
        });
    }

    /** Settles once the annotations are listed, or rejects while they could not load. */
    whenAnnotationsLoaded(): Promise<void> {
        const load = this.annotationLoad;
        if (load.status === 'failed') return Promise.reject(load.error);
        if (this.destroyed) return Promise.reject(new Error('viewer destroyed'));
        if (load.status === 'ready') return Promise.resolve();
        return new Promise((resolve, reject) => this.annotationWaiters.push({ resolve, reject }));
    }

    markAnnotationsLoading() {
        this.annotationLoad = { status: 'loading' };
    }

    markAnnotationsLoaded() {
        this.annotationLoad = { status: 'ready' };
        this.settleAnnotationWaiters((waiter) => waiter.resolve());
    }

    markAnnotationsFailed(error: Error) {
        this.annotationLoad = { status: 'failed', error };
        this.settleAnnotationWaiters((waiter) => waiter.reject(error));
    }

    /** Follows the engine's annotation status for the document. */
    applyAnnotationStatus(status: string | undefined) {
        if (status === 'ready') {
            this.markAnnotationsLoaded();
        } else if (status === 'error' || status === 'forbidden') {
            // An empty list here would read as "the PDF has no annotations".
            const error = Object.assign(new Error(`The reader could not list the PDF's annotations (${status})`), {
                code: 'ANNOTATIONS_UNREADABLE',
            });
            this.markAnnotationsFailed(error);
            this.reportError(error);
        } else {
            this.markAnnotationsLoading();
        }
    }

    private settleAnnotationWaiters(settle: (waiter: { resolve: () => void; reject: (error: Error) => void }) => void) {
        const waiters = this.annotationWaiters;
        this.annotationWaiters = [];
        waiters.forEach(settle);
    }

    setUserMutationEnabled(enabled: boolean) {
        this.userMutationEnabled = !!enabled;
    }

    allowsUserAnnotationMutation() {
        return this.userMutationEnabled;
    }

    beginProgrammaticAnnotationMutation() {
        this.programmaticMutationDepth += 1;
    }

    endProgrammaticAnnotationMutation() {
        this.programmaticMutationDepth = Math.max(0, this.programmaticMutationDepth - 1);
    }

    allowsProgrammaticAnnotationMutation() {
        return this.programmaticMutationDepth > 0;
    }

    /** User input enabled, or reconcile wrapped in begin/endProgrammatic. */
    allowsAnnotationMutation() {
        return this.userMutationEnabled || this.programmaticMutationDepth > 0;
    }

    setSearchDriver(driver: PrksPdfSearchDriver | null) {
        this.searchDriver = driver;
    }

    hasSearchDriver() {
        return !!this.searchDriver;
    }

    bindSearchChrome(chrome: SearchChrome) {
        this.searchChrome = chrome;
    }

    bindAnnotationDrawerChrome(chrome: { setOpen: (open: boolean) => void }) {
        this.drawerChrome = chrome;
        chrome.setOpen(this.drawerOpen);
    }

    setAnnotationDrawerOpen(open: boolean) {
        this.drawerOpen = !!open;
        this.drawerChrome.setOpen(this.drawerOpen);
    }

    bindPageLabelChrome(show: (labels: unknown) => void) {
        this.pageLabelChrome = show;
        show(this.pageLabels);
        return () => {
            if (this.pageLabelChrome === show) this.pageLabelChrome = () => {};
        };
    }

    setPageLabels(labels: unknown) {
        this.pageLabels = labels;
        this.pageLabelChrome(labels);
    }

    bindPassageMarkerChrome(show: (markers: readonly PrksPassageMarker[]) => void) {
        this.passageMarkerChrome = show;
        show(this.passageMarkers);
        return () => {
            if (this.passageMarkerChrome === show) this.passageMarkerChrome = () => {};
        };
    }

    setPassageMarkers(markers: readonly PrksPassageMarker[] | null) {
        this.passageMarkers = Array.isArray(markers) ? markers : [];
        this.passageMarkerChrome(this.passageMarkers);
    }

    bindPassageRegionChrome(show: (active: boolean) => void) {
        this.passageRegionChrome = show;
        show(this.passageRegionDone !== null);
        return () => {
            if (this.passageRegionChrome === show) this.passageRegionChrome = () => {};
        };
    }

    /** Waits for one dragged rectangle. A second pick ends the first with null. */
    pickPassageRegion(): Promise<PrksPassageRegion | null> {
        this.finishPassageRegion(null);
        return new Promise((resolve) => {
            this.passageRegionDone = resolve;
            this.passageRegionChrome(true);
        });
    }

    finishPassageRegion(region: PrksPassageRegion | null) {
        const done = this.passageRegionDone;
        if (!done) return;
        this.passageRegionDone = null;
        this.passageRegionChrome(false);
        done(region);
    }

    bindOutlineChrome(chrome: { onSearchPresented: () => void }) {
        this.outlineChrome = chrome;
    }

    presentSearch(focus = true) {
        this.searchChrome.open(focus);
        this.outlineChrome.onSearchPresented();
    }

    isSearchOpen() {
        return typeof this.searchChrome.isOpen === 'function' && this.searchChrome.isOpen();
    }

    requestSearchClose() {
        if (typeof this.searchChrome.requestClose === 'function') this.searchChrome.requestClose();
    }

    dismissSearch() {
        this.searchChrome.close();
    }

    focusSearch() {
        this.searchChrome.focus();
    }

    /** The toolbar Find control. The runtime owns the open state when it drives search. */
    requestSearchOpen() {
        if (this.destroyed || !this.api) return;
        if (this.searchDriver && typeof this.searchDriver.onOpen === 'function') this.searchDriver.onOpen();
        else this.api.openSearch();
    }

    revealSearchResult(index: number) {
        if (this.destroyed || !this.api) return;
        this.api.revealSearchResult(index);
    }

    emitSearchQuery(query: string) {
        if (this.searchDriver) this.searchDriver.onQuery(query);
    }

    emitSearchNext() {
        if (this.searchDriver) this.searchDriver.onNext();
    }

    emitSearchPrevious() {
        if (this.searchDriver) this.searchDriver.onPrevious();
    }

    emitSearchClose() {
        if (this.searchDriver) this.searchDriver.onClose();
    }

    emitSearchSettled(result: PrksPdfSearchSettled) {
        if (this.searchDriver) this.searchDriver.onSettled(result);
        if (typeof this.searchChrome.applySettlement === 'function') {
            this.searchChrome.applySettlement(result);
        }
    }

    private showSearchQuery(query: string) {
        if (typeof this.searchChrome.setQuery === 'function') this.searchChrome.setQuery(query);
    }

    nextSearchSeq() {
        this.searchSeq += 1;
        return this.searchSeq;
    }

    searchSeqCurrent() {
        return this.searchSeq;
    }

    attach(api: ReadyApi, destroyImpl: () => void) {
        this.api = api;
        this.destroyImpl = destroyImpl;
        this.resolveReady();
    }

    setErrorSink(sink: ((error: Error) => void) | undefined) {
        this.errorSink = sink;
    }

    /** A user action that failed after the viewer was ready. */
    readonly reportError = (error: unknown) => {
        this.errorSink?.(error instanceof Error ? error : new Error(String(error)));
    };

    fail(err: Error) {
        if (this.destroyed || this.api || this.failed) return;
        this.failed = true;
        this.rejectReady(err);
        this.markAnnotationsFailed(err);
    }

    onAnnotation(listener: (event: PrksAnnotationEvent) => void) {
        this.annotationListeners.add(listener);
        return () => this.annotationListeners.delete(listener);
    }

    emitAnnotation(event: PrksAnnotationEvent) {
        for (const fn of this.annotationListeners) fn(event);
    }

    /** `start` follows the places of the comments; it runs only while somebody listens. */
    bindCommentPlaces(start: (tell: (places: PrksCommentPlaces) => void) => () => void) {
        this.startComments = start;
        this.followComments();
        return () => {
            this.stopComments?.();
            this.stopComments = null;
            this.startComments = null;
        };
    }

    private followComments() {
        this.stopComments?.();
        this.stopComments = this.commentListeners.size && this.startComments
            ? this.startComments((places) => this.commentListeners.forEach((listener) => listener(places)))
            : null;
    }

    asHandle(): PrksPdfViewerHandle {
        const need = (): ReadyApi => {
            if (this.destroyed) throw new Error('viewer destroyed');
            if (!this.api) throw new Error('viewer not ready');
            return this.api;
        };
        return {
            destroy: () => {
                if (this.destroyed) return;
                this.destroyed = true;
                // A host that waits for a region or for the annotations must not wait for a viewer that is gone.
                this.finishPassageRegion(null);
                const gone = new Error('viewer destroyed');
                this.settleAnnotationWaiters((waiter) => waiter.reject(gone));
                this.destroyImpl();
                this.api = null;
                this.annotationListeners.clear();
                this.commentListeners.clear();
                this.followComments();
            },
            // Overwritten in createPrksPdfViewer() with the real live-mode
            // toggle -- this placeholder syncs the controller gate only.
            setMutationEnabled: (enabled: boolean) => {
                this.setUserMutationEnabled(enabled);
            },
            beginProgrammaticAnnotationMutation: () => {
                this.beginProgrammaticAnnotationMutation();
            },
            endProgrammaticAnnotationMutation: () => {
                this.endProgrammaticAnnotationMutation();
            },
            zoomIn: () => need().zoomIn(),
            zoomOut: () => need().zoomOut(),
            fitWidth: () => need().fitWidth(),
            fitPage: () => need().fitPage(),
            setZoom: (zoom) => need().setZoom(zoom),
            setSpread: (spread) => need().setSpread(spread),
            goToPage: (pageNumber, options) => need().goToPage(pageNumber, options),
            getCurrentPage: () => (this.api ? this.api.getCurrentPage() : 1),
            getPageCount: () => (this.api ? this.api.getPageCount() : 0),
            getChapters: async () => need().getChapters(),
            setInteractionMode: (mode) => need().setInteractionMode(mode),
            activateMarkupTool: (tool) => need().activateMarkupTool(tool),
            clearActiveTool: () => need().clearActiveTool(),
            undo: () => need().undo(),
            redo: () => need().redo(),
            getAnnotations: () => (this.api ? this.api.getAnnotations() : []),
            getAnnotation: (id) => (this.api ? this.api.getAnnotation(id) : null),
            canLoadAnnotation: (annotation) => (this.api ? this.api.canLoadAnnotation(annotation) : false),
            whenAnnotationsLoaded: () => this.whenAnnotationsLoaded(),
            jumpToAnnotation: (id, pageIndex) => need().jumpToAnnotation(id, pageIndex),
            updateAnnotation: (id, patch) => need().updateAnnotation(id, patch),
            createAnnotation: (pageIndex, annotation) => need().createAnnotation(pageIndex, annotation),
            deleteAnnotation: (id) => need().deleteAnnotation(id),
            selectAnnotation: (id) => need().selectAnnotation(id),
            deselectAnnotation: () => need().deselectAnnotation(),
            onCommentPlaces: (callback) => {
                if (this.destroyed) return () => {};
                this.commentListeners.add(callback);
                this.followComments();
                return () => {
                    if (this.commentListeners.delete(callback)) this.followComments();
                };
            },
            writeComment: (id) => {
                if (this.destroyed || this.writtenComment === id) return;
                this.writtenComment = id;
                this.followComments();
            },
            scrollBy: (dx, dy) => need().scrollBy(dx, dy),
            onAnnotationEvent: (callback) => this.onAnnotation(callback),
            saveCopy: () => need().saveCopy(),
            readTextUnder: (pageIndex, rects) => need().readTextUnder(pageIndex, rects),
            getDocumentId: () => (this.api ? this.api.getDocumentId() : null),
            isSelecting: () => (this.api ? this.api.isSelecting() : false),
            openSearch: (options) => {
                if (this.destroyed || !this.api) return;
                this.api.openSearch(options);
            },
            closeSearch: () => {
                if (this.destroyed || !this.api) return;
                this.api.closeSearch();
            },
            commitSearch: (query, epoch, options) => {
                if (this.destroyed || !this.api) return;
                this.showSearchQuery(query);
                this.api.commitSearch(query, epoch, options);
            },
            clearSearchMatches: () => {
                if (this.destroyed || !this.api) return;
                this.showSearchQuery('');
                this.api.clearSearchMatches();
            },
            searchNext: () => (this.api && !this.destroyed ? this.api.searchNext() : -1),
            searchPrevious: () => (this.api && !this.destroyed ? this.api.searchPrevious() : -1),
            setSearchDriver: (driver) => {
                this.setSearchDriver(driver);
            },
            setAnnotationDrawerOpen: (open: boolean) => {
                if (this.destroyed) return;
                this.setAnnotationDrawerOpen(open);
            },
            setPageLabels: (labels) => {
                if (this.destroyed) return;
                this.setPageLabels(labels);
            },
            setPassageMarkers: (markers) => {
                if (this.destroyed) return;
                this.setPassageMarkers(markers);
            },
            pickPassageRegion: () => (this.destroyed ? Promise.resolve(null) : this.pickPassageRegion()),
            cancelPassageRegion: () => this.finishPassageRegion(null),
        };
    }
}
