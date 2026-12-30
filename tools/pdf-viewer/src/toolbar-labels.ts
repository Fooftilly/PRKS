/** English names, for a host that passes none. */
export const TOOLBAR_LABELS = {
    previousPage: 'Previous page',
    nextPage: 'Next page',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    highlight: 'Highlight',
    highlightAs: (meaning: string) => `Highlight: ${meaning}`,
    meanings: 'Highlight as',
    underline: 'Underline',
    copy: 'Copy',
    copyHint: 'Copy (with Shift: the lines as they are on the page)',
    undo: 'Undo',
    redo: 'Redo',
    backToPage: (page: string) => `Back to page ${page}`,
    backKeys: 'Back to the place before the jump (Alt+Left arrow)',
    scan: 'This PDF is a scan without text.',
    blankPage: 'This page has no text to select.',
    pagesWithoutText: (without: number, pages: number) => `${without} of ${pages} pages have no text`,
    transcribeRegion: 'Transcribe a region',
    drawRegion: 'Drag a rectangle on the page. Esc cancels.',
    closeNotice: 'Close',
    download: 'Download PDF',
    onePage: 'One page',
    twoPages: 'Two pages',
    twoPagesCover: 'Two pages with a cover',
    pagesInRow: 'Pages side by side',
    noRoomForTwo: 'Two pages need a wider pane.',
    pageColor: 'Page color',
    pageColors: { white: 'White', warm: 'Warm', dark: 'Dark' },
};

export type PageColor = 'white' | 'warm' | 'dark';

export type ToolbarLabels = typeof TOOLBAR_LABELS;
