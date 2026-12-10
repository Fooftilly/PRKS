import { createContext, useContext } from 'react';
import { annotationId, type EngineRecord } from './annotation-model';

function refKey(ref: unknown) {
    return JSON.stringify(ref);
}

/**
 * The PRKS id of each annotation in the open document. An id never changes
 * while the document is open: the engine names a nameless create a moment
 * after its created event, and PRKS already holds the first id.
 *
 * Undo and redo bring a deleted annotation back under its old object number.
 * After a delete the host heard of, it gets a new id: PRKS never takes a
 * deleted id again. After a delete PRKS made, it keeps its id, so the next
 * projection removes or keeps it by the canonical state.
 */
export class AnnotationIds {
    private readonly byRef = new Map<string, string>();
    private readonly known = new Set<string>();
    private readonly gone = new Map<string, { id: string; told: boolean }>();

    keep(record: Pick<EngineRecord, 'nm' | 'ref'>): string {
        const key = refKey(record.ref);
        const held = this.byRef.get(key);
        if (held) return held;
        const gone = this.gone.get(key);
        let id = annotationId(record);
        if (gone) id = !gone.told && !this.live(gone.id) ? gone.id : crypto.randomUUID();
        this.byRef.set(key, id);
        return id;
    }

    /** Keeps the id of an annotation the host knows of: loaded with the document or announced. */
    show(record: Pick<EngineRecord, 'nm' | 'ref'>): string {
        const key = refKey(record.ref);
        const id = this.keep(record);
        this.known.add(key);
        this.gone.delete(key);
        return id;
    }

    shown(ref: unknown): boolean {
        return this.known.has(refKey(ref));
    }

    held(ref: unknown): string | null {
        return this.byRef.get(refKey(ref)) || null;
    }

    /** `told`: the host heard of the delete, so it must hear of a restore. */
    forget(ref: unknown, told: boolean) {
        const key = refKey(ref);
        const id = this.byRef.get(key);
        this.byRef.delete(key);
        this.known.delete(key);
        if (id) this.gone.set(key, { id, told });
    }

    /** The id the annotation had before its delete, while it is gone. */
    goneAs(ref: unknown): { id: string; told: boolean } | null {
        return this.gone.get(refKey(ref)) || null;
    }

    private live(id: string): boolean {
        for (const held of this.byRef.values()) if (held === id) return true;
        return false;
    }
}

export const AnnotationIdsContext = createContext<AnnotationIds>(new AnnotationIds());

export function useAnnotationIds(): AnnotationIds {
    return useContext(AnnotationIdsContext);
}
