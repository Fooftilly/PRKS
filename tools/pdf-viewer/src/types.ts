export type ViewerMode = 'work' | 'preview';
export type InteractionMode = 'pointer' | 'pan';
export type MarkupTool = 'highlight' | 'underline';

import type { CaptureNotice, CaptureStart, PrksPassageMarker, PrksPassageRegion, PrksPassageSelection } from './passage-selection';
import type { OutlineChapter } from './outline';
import type { PageSpread } from './page-width';
import type { PageColor, ToolbarLabels } from './toolbar-labels';
import type { HighlightChoice } from './markup';

export type { CaptureNotice, PrksPassageMarker, PrksPassageRegion, PrksPassageSelection };

/** The host's choice of page color. `subscribe` tells when it can have changed, also from another reader. */
export type PageColorChoice = {
    read: () => PageColor;
    write: (color: PageColor) => void;
    subscribe: (listener: () => void) => () => void;
};

/** Whether the reader wants the map of the document. `subscribe` tells when it can have changed, also from another reader. */
export type DocumentMapChoice = {
    read: () => boolean;
    write: (shown: boolean) => void;
    subscribe: (listener: () => void) => () => void;
};

/** A fit that follows the size of the viewer, or a fixed level (1 = 100%). `auto` is fit width up to a limit, until the reader chooses a zoom. */
export type ReaderZoom = 'auto' | 'fit-width' | 'fit-page' | number;

export type ViewerSrc = string | Blob | ArrayBuffer;

export type SelectionUse = {
    /** The name of the control, in the interface language. */
    label: string;
    take: (text: string) => void;
};

/** A PDF that asks for its password. The viewer waits until `unlock` succeeds or `close` ends it. */
export interface LockedPdf {
    /** False for a wrong password. The password goes only to the PDF engine of this tab. */
    unlock: (password: string) => Promise<boolean>;
    close: () => void;
}

export interface PrksPdfViewerOptions {
    target: HTMLElement;
    src: ViewerSrc;
    mode?: ViewerMode;
    annotationAuthor?: string;
    documentTitle?: string;
    documentTypeLabel?: string;
    documentTypeColor?: string;
    documentTypeBorder?: string;
    /** What `onZoomChange` told last. Without it the zoom is `auto`. */
    initialZoom?: ReaderZoom;
    /** What `onSpreadChange` told last. Without it one page stands in a row. */
    initialSpread?: PageSpread;
    /** 1-based page to open after the first layout is ready. */
    initialPage?: number;
    /** Pane owner stamped on the search surface. Search does not store this. */
    ownerTabId?: string;
    ownerGeneration?: number | string;
    assetBaseUrl?: string;
    onReady?: (viewer: PrksPdfViewerHandle) => void;
    /** Without it a PDF with a password does not open. */
    onLocked?: (locked: LockedPdf) => void;
    onPageChange?: (info: { pageNumber: number; pageCount: number }) => void;
    /** The reader chose another zoom. A fit that only follows a new size is not told. */
    onZoomChange?: (zoom: ReaderZoom) => void;
    /** The reader chose one or two pages in a row. A pane that is too narrow for two is not told. */
    onSpreadChange?: (spread: PageSpread) => void;
    onAnnotationChange?: (event: PrksAnnotationEvent) => void;
    onAnnotationSelect?: (info: { annotationId: string; pageIndex: number }) => void;
    onAnnotationCommentRequest?: (info: {
        annotationId: string;
        pageIndex: number;
        deletable: boolean;
    }) => void;
    onAnnotationCommentDismiss?: (info: { annotationId: string }) => void;
    onAnnotationDeleteRequest?: (info: { annotationId: string; pageIndex: number }) => void;
    /** The reader activated Save as Passage. The host owns the save. */
    onPassageCaptureRequest?: CaptureStart;
    /** Lets the user draw a region and type its text. The reader offers it where pages have no text. */
    onTranscribeRegionRequest?: () => void;
    /** The name of that control, in the interface language. Without it the control is absent. */
    passageCaptureLabel?: string;
    passageCaptureBusyLabel?: string;
    /** The reader asked to add the selected text to a Research Project. The host owns the choice and the saves. */
    onPassageProjectRequest?: CaptureStart;
    /** The name of that control, in the interface language. Without it the control is absent. */
    passageProjectLabel?: string;
    /** Fills `element` at the selected word with what the host knows about it. The answer empties it. */
    onLookUpRequest?: (word: string, element: HTMLElement, close: () => void) => () => void;
    /** The names of that control and of its card, in the interface language. Without them the control is absent. */
    lookUpLabels?: { action: (word: string) => string; card: (word: string) => string };
    /** The user can never mark text here, so the menu of a selection only looks up and copies, at once. */
    readOnly?: () => boolean;
    /** What the selected text of a preview can be used for, such as the title of a form. The reader sends the text; the host owns the form. */
    selectionUses?: SelectionUse[];
    /** Names of the toolbar controls, in the interface language. */
    toolbarLabels?: ToolbarLabels;
    /** The Latin letter of a shortcut on any keyboard layout. Without it the viewer has no shortcut for Find. */
    shortcutLetter?: (event: KeyboardEvent) => string;
    /** The same for a letter pressed alone, or '' while the user turned such shortcuts off. Without it the viewer has none. */
    singleKeyLetter?: (event: KeyboardEvent) => string;
    /** How many pixels at the lower edge of the viewer another surface covers. */
    coveredBelow?: { read: () => number; subscribe: (listener: () => void) => () => void };
    /** Without it the pages are white and the zoom menu offers no color. */
    pageColor?: PageColorChoice;
    /** Without it there is no map of the document. */
    documentMap?: DocumentMapChoice;
    /** The colors of the highlighter with their meanings. Without it there is one color, and it means nothing. */
    highlights?: HighlightChoice;
    /** Toolbar control. Does not own the drawer session. */
    onAnnotationDrawerToggle?: () => void;
    /** The toolbar has a size, or a new one: its controls can wrap. */
    onToolbarResize?: (toolbar: HTMLElement) => void;
    /** Toolbar control. The host owns the page numbering editor. */
    onPageLabelsRequest?: (info: { pageNumber: number; pageCount: number }) => void;
    /** Toolbar control. The host makes the file; `from` is the control to give the focus back to. */
    onDownloadRequest?: (from: HTMLElement) => void;
    onError?: (error: Error) => void;
}

export interface PrksAnnotation {
    id: string;
    type: string;
    pageIndex: number;
    rects: unknown;
    text: string;
    comment: string;
    raw: unknown;
}

export interface PrksAnnotationEvent {
    kind: 'create' | 'update' | 'delete';
    annotationId: string;
    documentId: string;
    committed: boolean;
}

/** The comments beside the pages, in pixels from the upper left corner of the page area. */
export interface PrksCommentPlaces {
    places: readonly {
        annotation: PrksAnnotation;
        /** The first line that the annotation marks. */
        top: number;
        bottom: number;
        /** Where all that the annotation marks ends. */
        end: number;
        right: number;
        /** Where the line gets to the margin. No two lines lie on each other. */
        lane: number;
        /** The way of the line over the pages. */
        path: string;
        /** The dark form of the annotation's color. */
        ink: string;
    }[];
    /** The selected annotation, or ''. */
    selectedId: string;
    /** 1-based. */
    currentPage: number;
}

export interface PrksPdfViewerHandle {
    destroy(): void;
    /**
     * Enable/disable user-driven annotation mutation. Synchronous: the
     * controller gate flips before any React mode rerender. Disabling leaves
     * existing annotations rendered and scroll/zoom/page navigation working;
     * it removes markup-tool activation and blocks user-driven
     * create/update/delete.
     *
     * Live user-input mutation lock, independent of document/viewer lifetime.
     * Never recreates the PDF engine or document — toggles the same work-mode
     * controller gate in place.
     *
     * Programmatic create/update/delete used by PRKS reconcile still run while
     * disabled when wrapped in begin/endProgrammaticAnnotationMutation.
     */
    setMutationEnabled(enabled: boolean): void;
    /**
     * Allow create/update/deleteAnnotation while user input is locked
     * (preview / setMutationEnabled(false)). Nestable; must be balanced.
     */
    beginProgrammaticAnnotationMutation(): void;
    endProgrammaticAnnotationMutation(): void;
    zoomIn(): void;
    zoomOut(): void;
    fitWidth(): void;
    fitPage(): void;
    setZoom(zoom: ReaderZoom): void;
    setSpread(spread: PageSpread): void;
    /** With `jump`, the reader can go back to the place before it. `rect` is a place of that page to show, as a Passage stores it. */
    goToPage(pageNumber: number, options?: { jump?: boolean; rect?: readonly number[] }): void;
    getCurrentPage(): number;
    getPageCount(): number;
    /** The chapters that the outline of the PDF names. Empty when the PDF has no outline. */
    getChapters(): Promise<OutlineChapter[]>;
    setInteractionMode(mode: InteractionMode): void;
    activateMarkupTool(tool: MarkupTool): void;
    clearActiveTool(): void;
    undo(): void;
    redo(): void;
    getAnnotations(): PrksAnnotation[];
    /** One annotation as getAnnotations() lists it, without converting the others; null when the viewer does not hold it. */
    getAnnotation(annotationId: string): PrksAnnotation | null;
    /** Whether this reader can draw a stored annotation of this kind and shape. One it cannot draw is never loaded, and stays stored. */
    canLoadAnnotation(annotation: Record<string, unknown>): boolean;
    /**
     * Resolves once the viewer lists the PDF's own annotations. Before that, getAnnotations() misses them.
     * Rejects with code ANNOTATIONS_UNREADABLE while the viewer could not list them (the list is then not the PDF's), and when it failed to open or is destroyed.
     */
    whenAnnotationsLoaded(): Promise<void>;
    jumpToAnnotation(annotationId: string, pageIndex?: number): void;
    /** Settles once the engine holds the change; rejects when the engine refuses it. */
    updateAnnotation(annotationId: string, patch: Record<string, unknown>): Promise<void>;
    /** Settles once the engine holds the annotation; rejects when the engine refuses it. */
    createAnnotation(pageIndex: number, annotation: Record<string, unknown>): Promise<void>;
    deleteAnnotation(annotationId: string): Promise<void>;
    selectAnnotation(annotationId: string): void;
    deselectAnnotation(): void;
    /**
     * Tells where the comments of the pages in view stand, now and in the same
     * frame as each move of the pages. While somebody listens, thin lines lead
     * from the marked text to the right edge.
     */
    onCommentPlaces(callback: (places: PrksCommentPlaces) => void): () => void;
    /** The annotation whose comment is being written, or '': it has a place on every page and without a comment too. */
    writeComment(id: string): void;
    /** Moves the pages as a wheel does. */
    scrollBy(dx: number, dy: number): void;
    onAnnotationEvent(callback: (event: PrksAnnotationEvent) => void): () => void;
    saveCopy(): Promise<ArrayBuffer>;
    /**
     * The text of one page under the rectangles, one part for each run of
     * consecutive characters. Each rectangle is two corners in the space
     * annotations use. Empty when the page has no text there.
     */
    readTextUnder(pageIndex: number, rects: readonly number[][]): Promise<string>;
    getDocumentId(): string | null;
    isSelecting(): boolean;
    /**
     * In-document search on this viewer instance. These do not reload the
     * document or create another viewer.
     */
    /** `focus: false` leaves the focus where it is. */
    openSearch(options?: { focus?: boolean }): void;
    closeSearch(): void;
    /** `fromStart` shows the first match of the document, not the first one from the page in view. */
    commitSearch(query: string, epoch: number, options?: { fromStart?: boolean }): void;
    clearSearchMatches(): void;
    searchNext(): number;
    searchPrevious(): number;
    setSearchDriver(driver: PrksPdfSearchDriver | null): void;
    /** Pressed state for the toolbar control. Does not reload the document. */
    setAnnotationDrawerOpen(open: boolean): void;
    /**
     * One label for each page, in PDF order. An empty string is a page
     * without a label. `null` shows PDF positions only. Navigation stays on
     * PDF positions; labels change only what the reader sees and can type.
     */
    setPageLabels(labels: readonly string[] | null): void;
    /** The Passages of the file to mark on its pages. The marks take no pointer input. */
    setPassageMarkers(markers: readonly PrksPassageMarker[] | null): void;
    /**
     * Lets the user drag one rectangle on a page. Null when the user pressed
     * Escape, when another pick started, or when the viewer was destroyed.
     */
    pickPassageRegion(): Promise<PrksPassageRegion | null>;
    /** Ends a waiting region pick with null. */
    cancelPassageRegion(): void;
}

export interface PrksPdfSearchDriver {
    onOpen?: () => void;
    onQuery: (query: string) => void;
    onNext: () => void;
    onPrevious: () => void;
    onClose: () => void;
    onSettled: (result: { epoch: number; total: number; activeIndex: number }) => void;
}

export interface PrksPdfSearchSettled {
    epoch: number;
    total: number;
    activeIndex: number;
}

declare global {
    interface Window {
        prksAnimationsReduced?: () => boolean;
    }
}
