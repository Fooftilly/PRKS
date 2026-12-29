import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useCapability } from '@embedpdf/react/runtime';
import { copySelection, useSelection } from '@embedpdf/react/selection';
import { useStage } from '@embedpdf/react/stage';
import { MenuBar, MenuButton } from './floating-menu';
import type { HighlightMeanings } from './markup';
import { Icon, ICONS, MeaningChip } from './icons';
import {
    captureSelection,
    oneCaptureAtATime,
    placeKey,
    sameSelection,
    type CaptureNotice,
    type CaptureStart,
    type PageSelection,
} from './passage-selection';
import { PrksMarkupToken } from './markup-plugin';
import { selectionScope } from './selection-model';
import { useReadingSelection } from './selection-clipboard';
import { TOOLBAR_LABELS, type ToolbarLabels } from './toolbar-labels';
import { useSentenceMode } from './sentence-mode';
import { wordToLookUp } from './look-up';
import type { PrksPdfViewerOptions } from './types';
import type { ViewerController } from './controller';

const STORES_MS = 1500;
const CARD_GAP_PX = 8;
const CARD_LEAST_PX = 120;

/** Keeps the card of a word whole: it takes the free size of the reader, and the pages move up for it. */
function keepWhole(card: HTMLElement, stage: ReturnType<typeof useStage>, covered: () => number): () => void {
    const pages = card.closest('.prks-pdf-viewport');
    if (!pages) return () => undefined;
    const height = pages.clientHeight - covered() - 2 * CARD_GAP_PX;
    const floor = () => pages.getBoundingClientRect().top + CARD_GAP_PX + height;
    const limit = (px: number) => card.style.setProperty('--prks-pdf-card-height', `${Math.max(CARD_LEAST_PX, px)}px`);
    card.style.setProperty('--prks-pdf-card-width', `${pages.clientWidth - 2 * CARD_GAP_PX}px`);
    limit(height);
    let frame = 0;
    const observer = new ResizeObserver(() => {
        const over = card.getBoundingClientRect().bottom - floor();
        if (over <= 0) return;
        stage.panBy(0, -over);
        cancelAnimationFrame(frame);
        // Near the end of the document the pages move less.
        frame = requestAnimationFrame(() => {
            const box = card.getBoundingClientRect();
            if (box.bottom > floor()) limit(floor() - box.top);
        });
    });
    observer.observe(card);
    return () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
    };
}

export function SelectionActions({
    controller,
    editing,
    meanings,
    onPassageCaptureRequest,
    passageCaptureLabel,
    passageCaptureBusyLabel,
    onPassageProjectRequest,
    passageProjectLabel,
    onLookUpRequest,
    lookUpLabels,
    readOnly,
    coveredBelow,
    labels = TOOLBAR_LABELS,
}: {
    controller: ViewerController;
    /** False while PRKS stores or loads: the menu waits, and a notice stays. */
    editing: boolean;
    meanings: HighlightMeanings;
    onPassageCaptureRequest?: CaptureStart;
    passageCaptureLabel?: string;
    passageCaptureBusyLabel?: string;
    onPassageProjectRequest?: CaptureStart;
    passageProjectLabel?: string;
    onLookUpRequest?: PrksPdfViewerOptions['onLookUpRequest'];
    lookUpLabels?: PrksPdfViewerOptions['lookUpLabels'];
    readOnly?: PrksPdfViewerOptions['readOnly'];
    coveredBelow?: PrksPdfViewerOptions['coveredBelow'];
    labels?: ToolbarLabels;
}) {
    const colors = useSyncExternalStore(meanings.subscribe, meanings.list);
    const chosen = useSyncExternalStore(meanings.subscribe, meanings.chosen);
    const markup = useCapability(PrksMarkupToken);
    const selection = useSelection();
    const reading = useReadingSelection();
    const [capturing, setCapturing] = useState(false);
    const captureOnce = useRef(oneCaptureAtATime(setCapturing)).current;
    const [noted, setNoted] = useState<{ notice: CaptureNotice; captured: readonly PageSelection[] } | null>(null);

    const sentences = useSentenceMode();
    const stage = useStage();

    const apply = (tool: 'highlight' | 'underline') => {
        if (!controller.allowsUserAnnotationMutation()) return;
        void markup.markSelection(tool, sentences.on).catch(controller.reportError);
    };

    const highlightAs = (id: string) => {
        if (!controller.allowsUserAnnotationMutation()) return;
        meanings.choose(id);
        apply('highlight');
    };

    // The button that is used can be gone or disabled when the answer comes.
    const bar = useRef<HTMLDivElement>(null);
    const held = useRef(false);
    const keepFocus = () => {
        held.current = !!bar.current?.contains(document.activeElement);
    };

    const handOver = (start: CaptureStart | undefined) => {
        if (!start) return;
        keepFocus();
        const scope = selectionScope(reading.source, reading.pageIndexOf, reading.readText);
        const captured = scope.getFormattedSelection() || [];
        captureSelection(captureOnce, scope, captured, start, (notice) => setNoted({ notice, captured }));
    };

    const current = selectionScope(reading.source, reading.pageIndexOf, reading.readText).getFormattedSelection() || [];
    const notice = noted && sameSelection(current, noted.captured) ? noted.notice : null;
    const place = placeKey(current);
    const [read, setRead] = useState({ place: '', text: '' });
    useEffect(() => {
        if (!onLookUpRequest || !place) return;
        let wanted = true;
        reading.readText().then((text) => wanted && setRead({ place, text }), () => undefined);
        return () => {
            wanted = false;
        };
    }, [reading, onLookUpRequest, place]);
    const word = lookUpLabels && read.place === place ? wordToLookUp(read.text, sentences.on) : '';
    const [asked, setAsked] = useState({ place: '', word: '' });
    const looked = place && asked.place === place ? asked.word : '';
    const card = useRef<HTMLDivElement>(null);
    const closed = useRef(false);
    const closeCard = useRef(() => {
        closed.current = true;
        setAsked({ place: '', word: '' });
    }).current;
    useEffect(() => {
        if (looked && card.current && onLookUpRequest) {
            const release = keepWhole(card.current, stage, () => coveredBelow?.read() ?? 0);
            const empty = onLookUpRequest(looked, card.current, closeCard);
            return () => {
                release();
                empty();
            };
        }
        if (closed.current) bar.current?.querySelector<HTMLElement>('[data-prks-look-up] button')?.focus();
        closed.current = false;
    }, [looked, onLookUpRequest, closeCard, stage, coveredBelow]);

    const [running, setRunning] = useState(false);
    const follow = (action: CaptureNotice['actions'][number]) => {
        if (!noted || running) return;
        const { captured } = noted;
        keepFocus();
        setRunning(true);
        Promise.resolve()
            .then(action.run)
            .then((next) => {
                if (next) setNoted((now) => (now?.captured === captured ? { notice: next, captured } : now));
            }, controller.reportError)
            .finally(() => setRunning(false));
    };

    useEffect(() => {
        if (running) return;
        if (notice && held.current && (document.activeElement ?? document.body) === document.body) {
            bar.current?.querySelector('button')?.focus();
        }
        held.current = false;
    }, [notice, running]);

    // The pages take no marks for a moment while PRKS stores one. The menu of a reader who only reads waits that out.
    const [resting, setResting] = useState(!editing);
    useEffect(() => {
        if (editing) return setResting(false);
        const timer = setTimeout(() => setResting(true), STORES_MS);
        return () => clearTimeout(timer);
    }, [editing]);
    const reads = !editing && (resting || !!readOnly?.());

    // The page can show the menu anew after each change that PRKS stores.
    const opened = sentences.menu && (editing || !!notice || (reads && !!word));
    useEffect(() => {
        const pages = bar.current?.closest('.prks-pdf-viewport');
        if (opened && (document.activeElement === document.body || document.activeElement === pages)) {
            bar.current?.querySelector('button')?.focus();
        }
    }, [opened]);

    if ((!editing && !notice && !looked && !(reads && word)) || (sentences.on && !sentences.menu)) return null;

    const captureLabel = (capturing && passageCaptureBusyLabel) || passageCaptureLabel;

    if (looked && lookUpLabels) {
        return (
            <MenuBar dialog={lookUpLabels.card(looked)} onEscape={closeCard} menuRef={bar}>
                <div ref={card} />
            </MenuBar>
        );
    }

    const lookUp = word && lookUpLabels ? (
        <span data-prks-look-up="">
            <MenuButton
                title={lookUpLabels.action(word)}
                aria-label={lookUpLabels.action(word)}
                onActivate={() => setAsked({ place, word })}
            >
                <Icon d={ICONS.lookUp} size={18} />
            </MenuButton>
        </span>
    ) : null;

    return (
        <MenuBar
            className={`prks-pdf-selection-popup${notice ? ' prks-pdf-selection-popup--notice' : ''}`}
            onEscape={() => {
                if (!sentences.on) return selection.clear();
                setNoted(null);
                sentences.mode.resume();
            }}
            menuRef={bar}
        >
            {/* A screen reader says what changes in a region that was there before. */}
            <span role="status" className="prks-pdf-capture-notice" data-empty={notice ? undefined : ''}>
                {notice?.message}
            </span>
            {notice ? (
                <div className="prks-pdf-selection-popup__actions">
                    {notice.actions.map((action) => (
                        <MenuButton
                            key={action.label}
                            title={action.label}
                            aria-label={action.label}
                            busy={running}
                            onActivate={() => follow(action)}
                        >
                            {action.label}
                        </MenuButton>
                    ))}
                </div>
            ) : null}
            {!notice && !reads && colors.length ? (
                <div className="prks-pdf-meanings" role="group" aria-label={labels.meanings}>
                    {colors.map((meaning, index) => (
                        <MenuButton
                            key={meaning.id}
                            title={`${labels.highlightAs(meaning.name)} (${index + 1})`}
                            aria-label={meaning.name}
                            pressed={meaning.id === chosen?.id}
                            keyShortcut={String(index + 1)}
                            onActivate={() => highlightAs(meaning.id)}
                        >
                            <MeaningChip meaning={meaning} />
                            <span className="prks-pdf-meanings__name">{meaning.name}</span>
                        </MenuButton>
                    ))}
                </div>
            ) : null}
            {notice ? null : (
                <div className="prks-pdf-selection-popup__actions">
                    {reads ? null : <>
                    <MenuButton
                        title={chosen ? labels.highlightAs(chosen.name) : labels.highlight}
                        aria-label={labels.highlight}
                        onActivate={() => apply('highlight')}
                    >
                        <Icon d={ICONS.highlight} size={18} />
                    </MenuButton>
                    <MenuButton title={labels.underline} aria-label={labels.underline} onActivate={() => apply('underline')}>
                        <Icon d={ICONS.underline} size={18} />
                    </MenuButton>
                    {onPassageCaptureRequest && passageCaptureLabel ? (
                        <MenuButton
                            title={captureLabel || ''}
                            aria-label={captureLabel || ''}
                            busy={capturing}
                            onActivate={() => handOver(onPassageCaptureRequest)}
                        >
                            <Icon d={ICONS.passage} size={18} />
                        </MenuButton>
                    ) : null}
                    {onPassageProjectRequest && passageProjectLabel ? (
                        <MenuButton
                            title={passageProjectLabel}
                            aria-label={passageProjectLabel}
                            busy={capturing}
                            onActivate={() => handOver(onPassageProjectRequest)}
                        >
                            <Icon d={ICONS.project} size={18} />
                        </MenuButton>
                    ) : null}
                    </>}
                    {lookUp}
                    <MenuButton
                        title={labels.copyHint}
                        aria-label={labels.copy}
                        onActivate={({ shiftKey }) => {
                            void copySelection(shiftKey ? selection : reading).catch(controller.reportError);
                            sentences.mode.resume();
                        }}
                    >
                        <Icon d={ICONS.copy} size={18} />
                    </MenuButton>
                </div>
            )}
        </MenuBar>
    );
}
