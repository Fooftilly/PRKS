import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useSearch } from '@embedpdf/plugin-search/react';
import type { ViewerController } from './controller';
import { clearPdfSearchFlight, commitPdfSearch, type PdfSearchFlightSlot } from './search-commit';
import { pdfSearchBarView, type PdfSearchBarSettlement } from './search-bar-view';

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
    documentId,
    controller,
    ownerTabId,
    ownerGeneration,
}: {
    documentId: string;
    controller: ViewerController;
    ownerTabId?: string;
    ownerGeneration?: number | string;
}) {
    const { state, provides } = useSearch(documentId);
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
    const closeRef = useRef<() => void>(() => {});
    const [draft, setDraft] = useState('');
    const [pending, setPending] = useState(false);
    const [settled, setSettled] = useState<PdfSearchBarSettlement>(null);

    useEffect(() => {
        controller.bindSearchChrome({
            open: () => setOpen(true),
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
        if (!open) return;
        inputRef.current?.focus();
    }, [open]);

    const close = () => {
        if (controller.hasSearchDriver()) controller.emitSearchClose();
        else {
            dropStandaloneSearch();
            try {
                provides?.stopSearch();
            } catch {
                /* session already stopped */
            }
            returnFocusToPages(formRef.current);
            setOpen(false);
            setDraft('');
        }
    };

    closeRef.current = close;

    const next = () => {
        if (controller.hasSearchDriver()) controller.emitSearchNext();
        else controller.revealSearchResult(provides?.nextResult() ?? -1);
    };

    const previous = () => {
        if (controller.hasSearchDriver()) controller.emitSearchPrevious();
        else controller.revealSearchResult(provides?.previousResult() ?? -1);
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
            scope: provides,
            beginSeq: () => ++seq.current,
            currentSeq: () => seq.current,
            settle: (result) => {
                if (result.total > 0) controller.revealSearchResult(result.activeIndex);
            },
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
            <span id={countId} className="prks-pdf-search__count" aria-live="polite">
                {view.label}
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
        </form>
    );
}
