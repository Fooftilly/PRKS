import type { CSSProperties } from 'react';
import { PagePointerProvider } from '@embedpdf/plugin-interaction-manager/react';
import { RenderLayer } from '@embedpdf/plugin-render/react';
import { SearchLayer } from '@embedpdf/plugin-search/react';
import { SelectionLayer } from '@embedpdf/plugin-selection/react';
import { AnnotationLayer } from '@embedpdf/plugin-annotation/react';
import type { PageLayout } from '@embedpdf/plugin-scroll';
import { useDocumentState } from '@embedpdf/core/react';
import { markerBoxes, type CaptureStart, type PrksPassageSelection } from './passage-selection';
import { usePassageMarkers } from './passage-markers-context';
import { PassageRegionPicker } from './passage-region';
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
    onPassageProjectRequest,
    passageProjectLabel,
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
    onPassageCaptureRequest?: CaptureStart;
    passageCaptureLabel?: string;
    passageCaptureBusyLabel?: string;
    onPassageProjectRequest?: (selection: PrksPassageSelection) => void;
    passageProjectLabel?: string;
}) {
    const pageSize = useDocumentState(documentId)?.document?.pages[layout.pageIndex]?.size;
    const marks = markerBoxes(usePassageMarkers(), layout.pageIndex, pageSize);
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
                                      onPassageProjectRequest={onPassageProjectRequest}
                                      passageProjectLabel={passageProjectLabel}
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
            {marks.map((mark, index) => (
                <div
                    key={`${mark.id}:${index}`}
                    className="prks-pdf-passage-marker"
                    data-prks-passage-id={mark.id}
                    style={{
                        left: `${mark.left}%`,
                        top: `${mark.top}%`,
                        width: `${mark.width}%`,
                        height: `${mark.height}%`,
                    }}
                />
            ))}
            <PassageRegionPicker pageIndex={layout.pageIndex} pageSize={pageSize} />
        </div>
    );
}
