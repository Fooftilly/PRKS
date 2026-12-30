import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useCapability } from '@embedpdf/react/runtime';
import { copySelection, useSelection } from '@embedpdf/react/selection';
import { MenuBar, MenuButton } from './floating-menu';
import type { HighlightMeanings } from './markup';
import { Icon, ICONS, MeaningChip } from './icons';
import {
    captureSelection,
    oneCaptureAtATime,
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
import type { ViewerController } from './controller';
import type { SelectionUse } from './types';

/** Enter during the sentence mode asks for the menu: the focus goes into it. */
function useFocusWhenAsked(bar: RefObject<HTMLDivElement | null>, asked: boolean) {
    useEffect(() => {
        const pages = bar.current?.closest('.prks-pdf-viewport');
        if (asked && (document.activeElement === document.body || document.activeElement === pages)) {
            bar.current?.querySelector('button')?.focus();
        }
    }, [bar, asked]);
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

    // The page can show the menu anew after each change that PRKS stores.
    useFocusWhenAsked(bar, sentences.menu && (editing || !!notice));

    if ((!editing && !notice) || (sentences.on && !sentences.menu)) return null;

    const captureLabel = (capturing && passageCaptureBusyLabel) || passageCaptureLabel;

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
            {!notice && colors.length ? (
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

/** What the host can do with the selected text of a preview, one control each. */
export function SelectionUses({ uses, controller }: { uses: SelectionUse[]; controller: ViewerController }) {
    const selection = useSelection();
    const reading = useReadingSelection();
    const sentences = useSentenceMode();
    const bar = useRef<HTMLDivElement>(null);
    useFocusWhenAsked(bar, sentences.menu);

    const take = async (use: SelectionUse) => {
        const text = (await reading.readText()).replace(/\s+/g, ' ').trim();
        if (!text) return;
        use.take(text);
        if (sentences.on) sentences.mode.resume();
        else selection.clear();
    };

    if (sentences.on && !sentences.menu) return null;

    return (
        <MenuBar
            className="prks-pdf-selection-popup"
            menuRef={bar}
            onEscape={() => (sentences.on ? sentences.mode.resume() : selection.clear())}
        >
            {uses.map((use) => (
                <MenuButton
                    key={use.label}
                    title={use.label}
                    aria-label={use.label}
                    onActivate={() => void take(use).catch(controller.reportError)}
                >
                    {use.label}
                </MenuButton>
            ))}
        </MenuBar>
    );
}
