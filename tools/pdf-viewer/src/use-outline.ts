import { useEffect, useState } from 'react';
import { useDocuments, type PageRef } from '@embedpdf/react/runtime';
import { useOutline } from '@embedpdf/react/outline';
import { buildOutline, type OutlineNode } from './outline';

export type OutlineLoad =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'error' }
    | { status: 'ready'; nodes: OutlineNode[] };

/** The outline of the open file. It is read once somebody wants it, and stays. */
export function useOutlineNodes(wantedNow: boolean): OutlineLoad {
    const outline = useOutline();
    const documents = useDocuments();
    const [load, setLoad] = useState<OutlineLoad>({ status: 'idle' });
    const wanted = wantedNow || load.status !== 'idle';

    useEffect(() => {
        if (!wanted) return;
        let alive = true;
        setLoad({ status: 'loading' });
        outline.ensureLoaded().then(
            () => {
                if (!alive) return;
                const nodes = buildOutline(
                    outline.getChildren(null),
                    (item) => outline.getChildren(item.ref),
                    (page) => documents.getPageIndex(page as PageRef),
                );
                setLoad({ status: 'ready', nodes });
            },
            () => {
                if (alive) setLoad({ status: 'error' });
            },
        );
        return () => {
            alive = false;
        };
    }, [wanted, outline, documents]);
    return load;
}
