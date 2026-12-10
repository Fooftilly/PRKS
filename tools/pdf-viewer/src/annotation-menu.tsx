import { useDocuments, type PageContextValue } from '@embedpdf/react/runtime';
import { useAnnotation, useAnnotationState } from '@embedpdf/react/annotation';
import { prksAnnotationActions } from './annotation-actions';
import { subtypeCode, type EngineRecord } from './annotation-model';
import { useAnnotationIds } from './annotation-ids';
import { MenuBar, MenuButton } from './floating-menu';

export function annotationActionsOf(record: EngineRecord & { locked?: boolean; lockedContents?: boolean }) {
    return prksAnnotationActions({
        type: subtypeCode(record.subtype),
        structurallyLocked: !!record.locked,
        contentLocked: !!record.lockedContents,
    });
}

function sameRef(a: unknown, b: unknown) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The box of the selected annotation on its page. The PRKS comment popup
 * anchors to it; it takes no pointer input and stores nothing.
 */
export function AnnotationAnchor({ page }: { page: PageContextValue }) {
    const ids = useAnnotationIds();
    const selected = useAnnotationState((state) => state.selected);
    const record = selected.length === 1 ? (selected[0] as unknown as EngineRecord & { page: unknown }) : null;
    if (!record || !sameRef(record.page, page.ref) || !annotationActionsOf(record).commentable) return null;
    const topLeft = page.transform.toPixels({ x: record.rect.x, y: record.rect.y });
    const bottomRight = page.transform.toPixels({
        x: record.rect.x + record.rect.width,
        y: record.rect.y + record.rect.height,
    });
    return (
        <div
            data-prks-role="pdf-annotation-anchor"
            data-prks-annotation-id={ids.keep(record)}
            data-no-interaction=""
            style={{
                position: 'absolute',
                left: Math.min(topLeft.x, bottomRight.x),
                top: Math.min(topLeft.y, bottomRight.y),
                width: Math.max(1, Math.abs(bottomRight.x - topLeft.x)),
                height: Math.max(1, Math.abs(bottomRight.y - topLeft.y)),
                pointerEvents: 'none',
            }}
        />
    );
}

/** Delete for a selected annotation that cannot take a comment. The host confirms and deletes. */
export function AnnotationActions({
    onDeleteRequest,
}: {
    onDeleteRequest?: (info: { annotationId: string; pageIndex: number }) => void;
}) {
    const annotation = useAnnotation();
    const documents = useDocuments();
    const ids = useAnnotationIds();
    const selected = useAnnotationState((state) => state.selected);
    const record = selected.length === 1 ? (selected[0] as unknown as EngineRecord & { page: unknown }) : null;
    if (!record || !onDeleteRequest) return null;
    const actions = annotationActionsOf(record);
    if (actions.commentable || !actions.deletable) return null;
    const pageIndex = documents.getPageIndex(record.page as never);
    return (
        <MenuBar className="prks-pdf-annotation-menu" onEscape={() => annotation.selection.clear()}>
            <MenuButton
                className="prks-pdf-floating-menu__danger"
                title="Delete"
                aria-label="Delete"
                onActivate={() => onDeleteRequest({ annotationId: ids.keep(record), pageIndex })}
            >
                Delete
            </MenuButton>
        </MenuBar>
    );
}
