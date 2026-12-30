import { searchHighlightsOf } from '@embedpdf/web';
import type { PageContextValue } from '@embedpdf/react/runtime';
import { useSearchHits, useSearchState } from '@embedpdf/react/search';

/**
 * The results of Find on one page. They are frames, not colored text: each
 * color of the highlighter can stand under them.
 */
export function SearchMarks({ page }: { page: PageContextValue }) {
    const hits = useSearchHits(page.ref);
    const active = useSearchState((state) => state.activeHit);
    if (!hits.length) return null;
    const pieces = searchHighlightsOf(hits, { active, page: page.transform, color: '', activeColor: '' });
    return (
        <div className="prks-pdf-search-marks">
            {pieces.map(({ key, box, points, active: current }) =>
                box ? (
                    <div
                        key={key}
                        className="prks-pdf-search-mark"
                        data-prks-current={current || undefined}
                        style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
                    />
                ) : (
                    <svg key={key}>
                        <polygon className="prks-pdf-search-mark" data-prks-current={current || undefined} points={points ?? undefined} />
                    </svg>
                ),
            )}
        </div>
    );
}
