import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useSearch, useSearchState } from '@embedpdf/react/search';
import type { ViewerController } from './controller';
import {
    clearPdfSearchFlight,
    commitPdfSearch,
    searchCommitScope,
    type PdfSearchFlightSlot,
} from './search-commit';
import { useReadingPlaces } from './reading-places';
import { pdfSearchBarView, type PdfSearchBarSettlement } from './search-bar-view';
import { useTextGap } from './scan-notice';
import { emptySearchNote } from './text-gap';
import { TOOLBAR_LABELS, type ToolbarLabels } from './toolbar-labels';

function returnFocusToPages(form: HTMLFormElement | null) {
    if (!form || !form.contains(document.activeElement)) return;
    form.closest('.prks-pdf-viewer')
        ?.querySelector<HTMLElement>('.prks-pdf-viewport')
        ?.focus({ preventScroll: true });
}

/**
 * First-party find bar. It overlays the page and does not mount a document.
 * Match highlights come from the search plugin's layer, not from annotations.
 */
export function PdfSearchBar({
    controller,
    ownerTabId,
    ownerGeneration,
    labels = TOOLBAR_LABELS,
    onTranscribe,
}: {
    controller: ViewerController;
    ownerTabId?: string;
    ownerGeneration?: number | string;
    labels?: ToolbarLabels;
    onTranscribe?: () => void;
}) {
    const search = useSearch();
    const places = useReadingPlaces();
    const state = useSearchState((s) => ({
        loading: s.status === 'searching',
        total: s.hitCount,
        activeResultIndex: s.activeHitIndex,
    }));
    const countId = useId();
    const inputRef = useRef<HTMLInputElement | null>(null);
    const formRef = useRef<HTMLFormElement | null>(null);
    const flight = useRef<PdfSearchFlightSlot>({ current: null });
    const seq = useRef(0);
    const dropStandaloneSearch = () => {
        clearPdfSearchFlight(flight.current);
        seq.current += 1;
    };
    const [open, setOpen] = useState(false);
    const openRef = useRef(false);
    openRef.current = open;
    const focusOnOpen = useRef(true);
    const closeRef = useRef<() => void>(() => {});
    const [draft, setDraft] = useState('');
    const [pending, setPending] = useState(false);
    const [settled, setSettled] = useState<PdfSearchBarSettlement>(null);

    useEffect(() => {
        controller.bindSearchChrome({
            open: (focus) => {
                focusOnOpen.current = focus;
                setOpen(true);
            },
            close: () => {
                dropStandaloneSearch();
                returnFocusToPages(formRef.current);
                setOpen(false);
                setDraft('');
                setPending(false);
                setSettled(null);
            },
            focus: () => {
                const input = inputRef.current;
                if (!input) return;
                input.focus();
                input.select();
            },
            setQuery: (query) => {
                setDraft(query);
                if (!query.trim()) {
                    setPending(false);
                    setSettled(null);
                    return;
                }
                setPending(true);
                setSettled(null);
            },
            applySettlement: (result) => {
                setPending(false);
                setSettled({ total: result.total, activeIndex: result.activeIndex });
            },
            isOpen: () => openRef.current,
            requestClose: () => closeRef.current(),
        });
    }, [controller]);

    useEffect(() => {
        if (!open || !focusOnOpen.current) return;
        inputRef.current?.focus();
    }, [open]);

    const close = () => {
        if (controller.hasSearchDriver()) controller.emitSearchClose();
        else {
            dropStandaloneSearch();
            search.clear();
            returnFocusToPages(formRef.current);
            setOpen(false);
            setDraft('');
        }
    };

    closeRef.current = close;

    const next = () => {
        if (controller.hasSearchDriver()) controller.emitSearchNext();
        else places.jump(() => search.nextHit(), true);
    };

    const previous = () => {
        if (controller.hasSearchDriver()) controller.emitSearchPrevious();
        else places.jump(() => search.previousHit(), true);
    };

    const onDraft = (value: string) => {
        setDraft(value);
        if (controller.hasSearchDriver()) {
            if (!value.trim()) {
                setPending(false);
                setSettled(null);
            } else {
                setPending(true);
                setSettled(null);
            }
            controller.emitSearchQuery(value);
            return;
        }
        commitPdfSearch({
            query: value,
            epoch: 0,
            scope: searchCommitScope(search, (move) => places.jump(move, true)),
            beginSeq: () => ++seq.current,
            currentSeq: () => seq.current,
            settle: () => {},
            flight: flight.current,
        });
    };

    const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (event.shiftKey) previous();
            else next();
        }
    };

    const view = pdfSearchBarView({
        draft,
        plugin: state,
        settled,
        pending,
        followRuntime: controller.hasSearchDriver(),
    });
    const gap = useTextGap(open && !!view.empty);
    const { label, note } = view.empty ? emptySearchNote(gap, labels) : { label: view.label, note: '' };
    const owner = ownerTabId ? String(ownerTabId) : '';
    const generation =
        ownerGeneration == null || ownerGeneration === '' ? '' : String(ownerGeneration);

    return (
        <form
            ref={formRef}
            className="prks-pdf-search"
            role="search"
            hidden={!open}
            data-prks-role="pdf-search"
            data-prks-owner-tab-id={owner || undefined}
            data-prks-owner-generation={generation || undefined}
            onSubmit={(event) => {
                event.preventDefault();
                next();
            }}
        >
            <input
                ref={inputRef}
                className="prks-pdf-search__query"
                type="text"
                data-prks-role="pdf-search-query"
                aria-label="Find in document"
                aria-describedby={countId}
                autoComplete="off"
                spellCheck={false}
                value={draft}
                onChange={(event) => onDraft(event.target.value)}
                onKeyDown={onKeyDown}
            />
            <span id={countId} className={`prks-pdf-search__count${note ? ' prks-pdf-search__count--note' : ''}`} aria-live="polite">
                {label}
                {label && note ? '. ' : ''}
                {note}
            </span>
            <button type="button" aria-label="Previous match" disabled={view.matchesDisabled} onClick={previous}>
                Previous
            </button>
            <button type="button" aria-label="Next match" disabled={view.matchesDisabled} onClick={next}>
                Next
            </button>
            <button type="button" aria-label="Close find" onClick={close}>
                Close
            </button>
            {note && onTranscribe ? (
                <button
                    type="button"
                    data-prks-role="pdf-search-transcribe"
                    onClick={() => {
                        close();
                        onTranscribe();
                    }}
                >
                    {labels.transcribeRegion}
                </button>
            ) : null}
        </form>
    );
}
