import type { AnnotationPatch, AnnotationRef, ChangeOp } from '@embedpdf/engine-core';
import { createCapabilityToken, definePlugin } from '@embedpdf/react/runtime';

export interface PrksSyncCapability {
    /** Writes PRKS's own update of one annotation. Undo never takes it back. */
    update(ref: AnnotationRef, patch: AnnotationPatch): Promise<void>;
    /** Deletes one annotation for PRKS. Undo never brings it back. */
    delete(ref: AnnotationRef): Promise<void>;
}

export const PrksSyncToken = createCapabilityToken<PrksSyncCapability>('prks-sync', {
    promises: { update: true, delete: true },
});

/**
 * PRKS's own annotation writes: what the canonical state already holds. They
 * go on the document's change queue, in order with the reader's changes, but
 * not into its undo history. An undo of the reader's own step leaves alone
 * what PRKS changed since: the engine skips that part.
 */
export const prksSyncPlugin = definePlugin({
    id: 'prks-sync',
    token: PrksSyncToken,
    scope: 'document',
    create: (ctx) => {
        const write = (ops: ChangeOp[]) =>
            ctx.changes
                .stage({
                    label: { key: 'annotation.change', count: ops.length },
                    send: (doc, { opId }) => doc.apply({ ops }, { opId }),
                    history: false,
                })
                .result.then(() => undefined);
        return {
            api: {
                update: (ref, patch) => write([{ type: 'annotations.update', ref, patch }]),
                delete: (ref) => write([{ type: 'annotations.delete', ref }]),
            },
        };
    },
});
