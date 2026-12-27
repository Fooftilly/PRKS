import { useEffect, useMemo, type RefObject } from 'react';
import { wireSelectionClipboard } from '@embedpdf/web';
import { useCapability, useDocuments, type PageRef } from '@embedpdf/react/runtime';
import { useSelection } from '@embedpdf/react/selection';
import { selectedText, type SelectionSource } from './selection-model';
import { PrksTextToken } from './text-plugin';

/** The selection for everything that takes its text out of the reader: it reads as text, not as lines of a page. */
export function useReadingSelection() {
    const selection = useSelection();
    const documents = useDocuments();
    const text = useCapability(PrksTextToken);
    return useMemo(() => {
        const source = selection as unknown as SelectionSource;
        const pageIndexOf = (page: unknown) => documents.getPageIndex(page as PageRef);
        return {
            source,
            pageIndexOf,
            hasSelection: () => selection.hasSelection(),
            canCopy: () => selection.canCopy(),
            onChanged: (listener: () => void) => selection.onChanged(listener),
            onCommitted: (listener: () => void) => selection.onCommitted(listener),
            readText: () => selectedText(source, pageIndexOf, text.readRanges),
        };
    }, [selection, documents, text]);
}

/** The copy shortcut and the browser's own Copy, for a selection in `target`. */
export function SelectionClipboard({ target }: { target: RefObject<HTMLElement | null> }) {
    const reading = useReadingSelection();
    useEffect(() => {
        const element = target.current;
        return element ? wireSelectionClipboard(reading, { target: element }) : undefined;
    }, [reading, target]);
    return null;
}
