import { useDocuments, type PageContextValue } from '@embedpdf/react/runtime';
import { RenderLayer } from '@embedpdf/react/render';
import { SelectionLayer } from '@embedpdf/react/selection';
import { AnnotationLayer } from '@embedpdf/react/annotation';
import { LinkLayer } from '@embedpdf/react/link';
import { markerBoxes } from './passage-selection';
import { usePassageMarkers } from './passage-markers-context';
import { PassageRegionBox } from './passage-region';
import { SearchMarks } from './search-marks';
import { SentenceFrame } from './sentence-mode';
import { AnnotationAnchor } from './annotation-menu';

/** The layers of one page, in page space. */
export function PageView({ page }: { page: PageContextValue }) {
    const documents = useDocuments();
    const size = documents.getPage(page.ref)?.size;
    const marks = markerBoxes(usePassageMarkers(), page.pageIndex, size);
    return (
        <div
            className="prks-pdf-page"
            data-prks-page-index={page.pageIndex}
            role="group"
            aria-label={`Page ${page.pageIndex + 1}`}
        >
            <RenderLayer />
            <AnnotationLayer />
            <LinkLayer />
            <SelectionLayer />
            <SearchMarks page={page} />
            <SentenceFrame page={page} size={size} />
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
            <AnnotationAnchor page={page} />
            <PassageRegionBox page={page} />
        </div>
    );
}
