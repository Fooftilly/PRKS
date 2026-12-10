import type { ViewerController } from './controller';
import type { PrksAnnotationEvent } from './types';

/** An annotation plugin event, including the PRKS patch's `loadFailed`. */
export interface PluginAnnotationEvent {
    type: string;
    documentId: string;
    annotation?: { id: string };
    committed?: boolean;
}

const MUTATIONS = new Set<string>(['create', 'update', 'delete']);

export function applyAnnotationLoadEvent(controller: ViewerController, evt: PluginAnnotationEvent): void {
    if (evt.type === 'loaded') controller.markAnnotationsLoaded();
    else if (evt.type === 'loadFailed') controller.failAnnotationsLoaded();
}

/** Forwards a create, update or delete to the host; other events are not changes. */
export function forwardAnnotationMutation(
    controller: ViewerController,
    evt: PluginAnnotationEvent,
): PrksAnnotationEvent | null {
    if (!MUTATIONS.has(evt.type) || !evt.annotation) return null;
    const mutation: PrksAnnotationEvent = {
        kind: evt.type as PrksAnnotationEvent['kind'],
        annotationId: evt.annotation.id,
        documentId: evt.documentId,
        committed: evt.committed === true,
    };
    controller.emitAnnotation(mutation);
    return mutation;
}
