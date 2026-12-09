import type { CSSProperties } from 'react';
import { PagePointerProvider } from '@embedpdf/plugin-interaction-manager/react';
import { RenderLayer } from '@embedpdf/plugin-render/react';
import { SearchLayer } from '@embedpdf/plugin-search/react';
import { SelectionLayer } from '@embedpdf/plugin-selection/react';
import { AnnotationLayer } from '@embedpdf/plugin-annotation/react';
import type { PageLayout } from '@embedpdf/plugin-scroll';
import type { CaptureAnswer, PrksPassageSelection } from './passage-selection';
import { SelectionMenu } from './selection-menu';
import { AnnotationMenu } from './annotation-menu';

export function PageView({
    documentId,
    layout,
    workMode,
    onCommentRequest,
    onCommentDismiss,
    onDeleteRequest,
    onPassageCaptureRequest,
    passageCaptureLabel,
    passageCaptureBusyLabel,
}: {
    documentId: string;
    layout: PageLayout;
    workMode: boolean;
    onCommentRequest?: (info: {
        annotationId: string;
        pageIndex: number;
        deletable: boolean;
    }) => void;
    onCommentDismiss?: (info: { annotationId: string }) => void;
    onDeleteRequest?: (info: { annotationId: string; pageIndex: number }) => void;
    onPassageCaptureRequest?: (selection: PrksPassageSelection | null) => CaptureAnswer;
    passageCaptureLabel?: string;
    passageCaptureBusyLabel?: string;
}) {
    const box: CSSProperties = {
        width: layout.width,
        height: layout.height,
        position: 'relative',
    };

    return (
        <div
            className="prks-pdf-page"
            style={box}
            onDragStartCapture={(event) => {
                event.preventDefault();
            }}
        >
            <PagePointerProvider documentId={documentId} pageIndex={layout.pageIndex}>
                <RenderLayer
                    documentId={documentId}
                    pageIndex={layout.pageIndex}
                    draggable={false}
                    className="prks-pdf-render-image"
                    {...{ alt: `Page ${layout.pageIndex + 1}` }}
                />
                <AnnotationLayer
                    documentId={documentId}
                    pageIndex={layout.pageIndex}
                    selectionMenu={
                        workMode
                            ? (props) => (
                                  <AnnotationMenu
                                      {...props}
                                      documentId={documentId}
                                      onCommentRequest={onCommentRequest}
                                      onCommentDismiss={onCommentDismiss}
                                      onDeleteRequest={onDeleteRequest}
                                  />
                              )
                            : undefined
                    }
                />
                <SelectionLayer
                    documentId={documentId}
                    pageIndex={layout.pageIndex}
                    selectionMenu={
                        workMode
                            ? (props) => (
                                  <SelectionMenu
                                      {...props}
                                      documentId={documentId}
                                      onPassageCaptureRequest={onPassageCaptureRequest}
                                      passageCaptureLabel={passageCaptureLabel}
                                      passageCaptureBusyLabel={passageCaptureBusyLabel}
                                  />
                              )
                            : undefined
                    }
                />
                <SearchLayer
                    documentId={documentId}
                    pageIndex={layout.pageIndex}
                    highlightColor="rgba(250, 204, 21, 0.45)"
                    activeHighlightColor="rgba(234, 88, 12, 0.55)"
                    style={{ pointerEvents: 'none' }}
                />
            </PagePointerProvider>
        </div>
    );
}
