import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useCapability, useDocuments, type PageRef } from '@embedpdf/react/runtime';
import { useAnnotation, useAnnotationState } from '@embedpdf/react/annotation';
import { useSearch, useSearchState } from '@embedpdf/react/search';
import { useStage, useStageState } from '@embedpdf/react/stage';
import { subtypeCode, type EngineRecord } from './annotation-model';
import { firstLine, takesComment } from './comment-places';
import { chapterAt, chaptersOf, joinMarks, MAP_MIN_PAGES, MARK_PX, markAt, markColors, pageAt, RESULT_PX, VIEW_PX, type Joined } from './document-map';
import { chapterLevel } from './outline';
import { pageText } from './page-labels';
import { usePageLabels } from './page-labels-context';
import { useReadingPlaces } from './reading-places';
import { PrksTextToken } from './text-plugin';
import type { ToolbarLabels } from './toolbar-labels';
import type { DocumentMapChoice } from './types';
import { useOutlineNodes } from './use-outline';

type Rect = { x: number; y: number; width: number; height: number };
type Mark = { at: number; pageIndex: number; line: Rect; color: string; record: EngineRecord };
type Result = { at: number; pageIndex: number; index: number };
type Aim = {
    y: number;
    pageIndex: number;
    place: number;
    mark: Joined<Mark> | null;
    result: Joined<Result> | null;
};

const PHONE = '(max-width: 640px), (max-height: 500px) and (max-width: 900px)';
/** In a narrower tile the pages need the room. */
const TILE_PX = 360;

const NO_CHANGE = () => () => {};
const NO = () => false;

export type DocumentMapState = { offered: boolean; shown: boolean; toggle: () => void };

/** `offered` says whether this reader has room for the map and the file is long enough for one. */
export function useDocumentMap(choice: DocumentMapChoice | undefined, host: HTMLElement | null): DocumentMapState {
    const pages = useStageState((state) => state.pageCount);
    const chosen = useSyncExternalStore(choice?.subscribe ?? NO_CHANGE, choice?.read ?? NO);
    const roomy = () => !!host && host.clientWidth >= TILE_PX && !window.matchMedia(PHONE).matches;
    const [room, setRoom] = useState(roomy);
    useEffect(() => {
        if (!host) return;
        const look = () => setRoom(roomy());
        const observer = new ResizeObserver(look);
        observer.observe(host);
        const phone = window.matchMedia(PHONE);
        phone.addEventListener('change', look);
        return () => {
            observer.disconnect();
            phone.removeEventListener('change', look);
        };
    }, [host]);
    const offered = !!choice && room && pages >= MAP_MIN_PAGES;
    return { offered, shown: offered && chosen, toggle: () => choice?.write(!chosen) };
}

/** Where each page stands in the file as it is laid out, from 0 to 1. */
function usePlaces() {
    const stage = useStage();
    const pages = useStageState((state) => state.pageCount);
    const [layout, changed] = useReducer((count: number) => count + 1, 0);
    useEffect(() => {
        changed();
        return stage.onSettingsChanged(changed);
    }, [stage]);
    const places = useMemo(() => {
        const boxes = Array.from({ length: pages }, (_, index) => stage.getPageBox(index));
        const placed = boxes.filter((box) => box !== null);
        const top = Math.min(...placed.map(({ y }) => y));
        const height = Math.max(...placed.map((box) => box.y + box.height)) - top;
        return {
            ready: placed.length === pages && height > 0,
            /** The place of a point in page space. */
            of: (pageIndex: number, x: number, y: number): number | null => {
                const box = boxes[pageIndex];
                if (!box) return null;
                const down = box.transform.pageToView({ x, y }).y / box.transform.viewHeight;
                return (box.y + Math.min(1, Math.max(0, down)) * box.height - top) / height;
            },
            /** The page at a place, and how far down it the place is. */
            at: (place: number) => {
                const y = top + place * height;
                const pageIndex = pageAt(boxes, y);
                const box = boxes[pageIndex];
                return { pageIndex, down: box ? Math.min(1, (y - box.y) / box.height) : 0 };
            },
            /** What the reader sees now. */
            view: () => {
                const { y, zoom } = stage.getCamera();
                const from = Math.max(0, (y - top) / height);
                return { from, to: Math.min(1, (y - top + stage.getViewportSize().height / zoom) / height) };
            },
        };
    }, [stage, pages, layout]);
    // The pages have no places before the reader has a size. A new size does not move them.
    useEffect(() => (places.ready ? undefined : stage.onViewportChanged(changed)), [stage, places]);
    return places;
}

function useMarks(places: ReturnType<typeof usePlaces>): Mark[] {
    const annotation = useAnnotation();
    const documents = useDocuments();
    const status = useAnnotationState((state) => state.status);
    const [version, changed] = useReducer((count: number) => count + 1, 0);
    useEffect(() => {
        const stops = [
            annotation.onCreated(changed),
            annotation.onUpdated(changed),
            annotation.onDeleted(changed),
            annotation.onResynced(changed),
        ];
        changed();
        return () => stops.forEach((stop) => stop());
    }, [annotation]);
    return useMemo(() => {
        const records = annotation.list() as unknown as (EngineRecord & { page: PageRef })[];
        return records.flatMap((record) => {
            if (!takesComment(subtypeCode(record.subtype)) || record.hidden) return [];
            const pageIndex = documents.getPageIndex(record.page);
            const line = firstLine(record);
            const at = places.of(pageIndex, line.x, line.y);
            return at === null ? [] : [{ at, pageIndex, line, color: record.color || '#64748b', record }];
        });
    }, [annotation, documents, places, status, version]);
}

function useResults(places: ReturnType<typeof usePlaces>): { results: Result[]; active: number } {
    const search = useSearch();
    const { count, active } = useSearchState((state) => ({ count: state.hitCount, active: state.activeHitIndex }));
    const hits = search.listHits();
    const results = useMemo(() => hits.flatMap(({ pageIndex, bounds }, index) => {
        const at = bounds ? places.of(pageIndex, bounds.x, bounds.y) : null;
        return at === null ? [] : [{ at, pageIndex, index }];
    }), [hits, count, places]);
    return { results, active };
}

/** The whole file as a strip beside the pages. The outline, the list of annotations and Find say the same to a screen reader. */
export function DocumentMap({ labels }: { labels: ToolbarLabels['map'] }) {
    const stage = useStage();
    const search = useSearch();
    const text = useCapability(PrksTextToken);
    const jumps = useReadingPlaces();
    const pageLabels = usePageLabels();
    const strip = useRef<HTMLDivElement | null>(null);
    const frame = useRef<HTMLDivElement | null>(null);
    const [height, setHeight] = useState(0);
    const [aim, setAim] = useState<Aim | null>(null);
    const [read, setRead] = useState<{ of: unknown; text: string } | null>(null);
    const places = usePlaces();
    const outline = useOutlineNodes(true);
    const marks = useMarks(places);
    const { results, active } = useResults(places);

    const chapters = useMemo(
        () => (outline.status === 'ready' && places.ready ? chaptersOf(chapterLevel(outline.nodes), (page, top) => places.of(page, 0, top)) : []),
        [outline, places],
    );
    const shownMarks = useMemo(() => joinMarks(marks, height, MARK_PX), [marks, height]);
    const shownResults = useMemo(() => joinMarks(results, height, RESULT_PX), [results, height]);

    useEffect(() => {
        const element = strip.current;
        if (!element) return;
        const observer = new ResizeObserver(() => setHeight(element.clientHeight));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const follow = () => {
            if (!frame.current || !places.ready) return;
            const { from, to } = places.view();
            const last = height ? Math.max(0, 1 - VIEW_PX / height) : 1;
            frame.current.style.top = `${Math.min(from, last) * 100}%`;
            frame.current.style.height = `${Math.max(0, to - from) * 100}%`;
        };
        follow();
        const stops = [stage.onCameraChanged(follow), stage.onViewportChanged(follow)];
        return () => stops.forEach((stop) => stop());
    }, [stage, places, height]);

    const aimAt = (event: ReactMouseEvent): Aim | null => {
        if (!strip.current || !height || !places.ready) return null;
        const y = Math.min(height, Math.max(0, event.clientY - strip.current.getBoundingClientRect().top));
        const result = markAt(shownResults, y, RESULT_PX);
        const mark = markAt(shownMarks, y, MARK_PX);
        const nearest = result && mark && Math.abs(mark.at + MARK_PX / 2 - y) < Math.abs(result.at + RESULT_PX / 2 - y) ? null : result;
        const item = nearest?.items[0] ?? mark?.items[0];
        const place = item?.at ?? y / height;
        return { y, place, pageIndex: item?.pageIndex ?? places.at(place).pageIndex, mark: nearest ? null : mark, result: nearest };
    };

    const point = (event: ReactPointerEvent) => {
        if (event.pointerType === 'touch') return;
        const next = aimAt(event);
        setAim(next);
        const first = next?.mark?.items[0];
        if (!first || read?.of === first.record) return;
        const { record, pageIndex, line } = first;
        const said = record.contents?.trim() || '';
        setRead({ of: record, text: said });
        const quads = record.quadPoints ?? [];
        const rects = quads.length ? quads.map((quad) => firstLine({ rect: line, quadPoints: [quad] })) : [];
        if (!rects.length) return;
        void text.readTextUnder(pageIndex, rects.map(({ x, y, width, height: high }) => [x, y, x + width, y + high])).then(
            (marked) => setRead((now) => (now?.of === record && marked.trim() ? { of: record, text: marked.trim() } : now)),
            () => undefined,
        );
    };

    const go = (event: ReactMouseEvent) => {
        const to = aimAt(event);
        if (!to) return;
        setAim(null);
        event.currentTarget.closest('.prks-pdf-stage')?.querySelector<HTMLElement>('.prks-pdf-viewport')?.focus({ preventScroll: true });
        const result = to.result?.items[0];
        if (result) {
            jumps.jump(() => search.goToHit(result.index), true);
            return;
        }
        const mark = to.mark?.items[0];
        jumps.jump(() => {
            const view = { behavior: 'instant', zoom: 'keep' } as const;
            if (mark) stage.reveal(mark.pageIndex, { ...view, rect: mark.line, align: { x: 0.5, y: 0.22 } });
            else {
                const { pageIndex, down } = places.at(to.place);
                const box = stage.getPageBox(pageIndex);
                if (!box) return;
                const { x, y } = box.transform.viewToPage({ x: 0, y: down * box.transform.viewHeight });
                stage.reveal(pageIndex, { ...view, rect: { x, y, width: 0, height: 0 }, align: { x: 'keep', y: 0.22 } });
            }
        });
    };

    const chapter = aim && chapterAt(chapters, aim.place);
    const hit = aim?.result ? search.listHits()[aim.result.items[0].index]?.snippet : undefined;
    const start = aim?.mark && read?.of === aim.mark.items[0].record ? read.text : '';
    const joined = aim?.mark?.items.length ?? aim?.result?.items.length ?? 0;
    return (
        <div className="prks-pdf-map" aria-hidden="true">
            <div
                ref={strip}
                className="prks-pdf-map__strip"
                data-prks-role="pdf-map"
                onPointerMove={point}
                onPointerLeave={() => setAim(null)}
                // The pages have the focus after a click, and with it their keys.
                onMouseDown={(event) => event.preventDefault()}
                // Not on pointerup: a text selection can end over the strip.
                onClick={go}
            >
                {chapters.map(({ from, to }, index) => (
                    <div key={index} className="prks-pdf-map__chapter" style={{ top: `${from * 100}%`, height: `${(to - from) * 100}%` }} />
                ))}
                {shownMarks.map(({ at, items }) => (
                    <div
                        key={at}
                        className="prks-pdf-map__mark"
                        data-prks-aimed={aim?.mark?.at === at || undefined}
                        style={{ top: at, background: markColors(items.map(({ color }) => color)) }}
                    />
                ))}
                {shownResults.map(({ at, items }) => (
                    <div
                        key={at}
                        className="prks-pdf-map__result"
                        data-prks-current={items.some(({ index }) => index === active) || undefined}
                        style={{ top: at }}
                    />
                ))}
                <div ref={frame} className="prks-pdf-map__view" />
            </div>
            {aim ? (
                <div
                    className="prks-pdf-map__card"
                    style={aim.y < height / 2 ? { top: Math.max(4, aim.y - 20) } : { bottom: Math.max(4, height - aim.y - 20) }}
                >
                    {chapter ? <strong>{chapter.title}</strong> : null}
                    <span>{labels.page(pageText(pageLabels, aim.pageIndex + 1))}</span>
                    {hit ? <q>{hit.before}<b>{hit.match}</b>{hit.after}</q> : start ? <q>{start}</q> : null}
                    {joined > 1 ? <span>{aim.mark ? labels.marks(joined) : labels.results(joined)}</span> : null}
                </div>
            ) : null}
        </div>
    );
}
