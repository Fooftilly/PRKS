import { useRef, useState } from 'react';
import { useAnnotation } from '@embedpdf/react/annotation';
import { copySelection, useSelection } from '@embedpdf/react/selection';
import { MenuBar, MenuButton } from './floating-menu';
import { Icon, ICONS } from './icons';
import { captureSelection, oneCaptureAtATime, type CaptureStart } from './passage-selection';
import { selectionScope } from './selection-model';
import { useReadingSelection } from './selection-clipboard';
import type { ViewerController } from './controller';

export function SelectionActions({
    controller,
    onPassageCaptureRequest,
    passageCaptureLabel,
    passageCaptureBusyLabel,
    onPassageProjectRequest,
    passageProjectLabel,
}: {
    controller: ViewerController;
    onPassageCaptureRequest?: CaptureStart;
    passageCaptureLabel?: string;
    passageCaptureBusyLabel?: string;
    onPassageProjectRequest?: CaptureStart;
    passageProjectLabel?: string;
}) {
    const annotation = useAnnotation();
    const selection = useSelection();
    const reading = useReadingSelection();
    const [capturing, setCapturing] = useState(false);
    const captureOnce = useRef(oneCaptureAtATime(setCapturing)).current;

    const apply = (tool: 'highlight' | 'underline') => {
        if (!controller.allowsUserAnnotationMutation()) return;
        void annotation.createFromSelection(tool, { clear: true }).then(({ annotations }) => {
            const last = annotations[annotations.length - 1];
            if (last) annotation.selection.select([last.ref]);
        }, controller.reportError);
    };

    const handOver = (start: CaptureStart | undefined) => {
        if (!start) return;
        const scope = selectionScope(reading.source, reading.pageIndexOf, reading.readText);
        captureSelection(captureOnce, scope, scope.getFormattedSelection() || [], start);
    };

    const captureLabel = (capturing && passageCaptureBusyLabel) || passageCaptureLabel;

    return (
        <MenuBar className="prks-pdf-selection-popup" onEscape={() => selection.clear()}>
            <MenuButton title="Highlight" aria-label="Highlight" onActivate={() => apply('highlight')}>
                <Icon d={ICONS.highlight} size={18} />
            </MenuButton>
            <MenuButton title="Underline" aria-label="Underline" onActivate={() => apply('underline')}>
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
                title="Copy (with Shift: the lines as they are on the page)"
                aria-label="Copy"
                onActivate={({ shiftKey }) =>
                    void copySelection(shiftKey ? selection : reading).catch(controller.reportError)
                }
            >
                <Icon d={ICONS.copy} size={18} />
            </MenuButton>
        </MenuBar>
    );
}
