import { useEffect, useState } from 'react';
import { useDocuments } from '@embedpdf/react/runtime';
import { useOutline } from '@embedpdf/react/outline';
import { readOutline, type OutlineNode } from './outline';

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
        readOutline(outline, documents).then(
            (nodes) => {
                if (alive) setLoad({ status: 'ready', nodes });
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
