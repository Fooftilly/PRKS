import { createContext, useContext } from 'react';
import { annotationId, type EngineRecord } from './annotation-model';

function refKey(ref: unknown) {
    return JSON.stringify(ref);
}

/**
 * The PRKS id of each annotation in the open document. An id never changes
 * while the document is open: the engine names a nameless create a moment
 * after its created event, and PRKS already holds the first id.
 */
export class AnnotationIds {
    private readonly byRef = new Map<string, string>();

    keep(record: Pick<EngineRecord, 'nm' | 'ref'>): string {
        const key = refKey(record.ref);
        const held = this.byRef.get(key);
        if (held) return held;
        const id = annotationId(record);
        this.byRef.set(key, id);
        return id;
    }

    held(ref: unknown): string | null {
        return this.byRef.get(refKey(ref)) || null;
    }

    forget(ref: unknown) {
        this.byRef.delete(refKey(ref));
    }
}

export const AnnotationIdsContext = createContext<AnnotationIds>(new AnnotationIds());

export function useAnnotationIds(): AnnotationIds {
    return useContext(AnnotationIdsContext);
}
