import { useEffect, useRef } from 'react';
import type {
    ReactNode,
    Ref,
    PointerEvent as ReactPointerEvent,
    MouseEvent as ReactMouseEvent,
} from 'react';

export function stopMenuEvent(e: ReactPointerEvent | ReactMouseEvent) {
    e.preventDefault();
    e.stopPropagation();
}

export function MenuButton({
    onActivate,
    className,
    title,
    'aria-label': ariaLabel,
    busy = false,
    pressed,
    keyShortcut,
    children,
}: {
    onActivate: (event: { shiftKey: boolean }) => void;
    className?: string;
    title: string;
    'aria-label': string;
    busy?: boolean;
    pressed?: boolean;
    keyShortcut?: string;
    children: ReactNode;
}) {
    const skipClick = useRef(false);
    const activateRef = useRef(onActivate);
    activateRef.current = onActivate;

    return (
        <button
            type="button"
            className={className}
            title={title}
            aria-label={ariaLabel}
            disabled={busy}
            aria-busy={busy || undefined}
            aria-pressed={pressed}
            aria-keyshortcuts={keyShortcut}
            onPointerDownCapture={(event) => {
                skipClick.current = false;
                event.preventDefault();
                event.stopPropagation();
            }}
            onPointerUpCapture={(event) => {
                event.preventDefault();
                event.stopPropagation();
                skipClick.current = true;
                activateRef.current(event);
            }}
            onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (skipClick.current) {
                    skipClick.current = false;
                    return;
                }
                activateRef.current(event);
            }}
        >
            {children}
        </button>
    );
}

export function inMenu(target: Element): boolean {
    return !!target.closest('.prks-pdf-floating-menu, .prks-pdf-floating-card');
}

/** A dialog that a menu opened closes itself first. */
function inOtherDialog(target: EventTarget | null): boolean {
    const dialog = target instanceof Element ? target.closest('[role="dialog"], [role="alertdialog"]') : null;
    return !!dialog && !dialog.classList.contains('prks-pdf-floating-card');
}

/**
 * The buttons of a menu that EmbedPDF places beside the selection. A press
 * on the menu never reaches the page under it.
 */
export function MenuBar({
    className,
    children,
    onEscape,
    menuRef,
    dialog,
}: {
    className?: string;
    children: ReactNode;
    onEscape?: () => void;
    menuRef?: Ref<HTMLDivElement>;
    /** The name of a card with text, which is no toolbar. */
    dialog?: string;
}) {
    useEffect(() => {
        if (!onEscape) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || inOtherDialog(event.target)) return;
            event.preventDefault();
            event.stopPropagation();
            onEscape();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [onEscape]);

    // The text of a card can be selected, so its pointer events keep their default action.
    const stopPointer = dialog ? (event: ReactPointerEvent | ReactMouseEvent) => event.stopPropagation() : stopMenuEvent;
    return (
        <div
            ref={menuRef}
            className={[dialog ? 'prks-pdf-floating-card' : 'prks-pdf-floating-menu', className].filter(Boolean).join(' ')}
            role={dialog ? 'dialog' : 'toolbar'}
            aria-label={dialog}
            data-no-interaction=""
            // The arrow keys scroll a card, and a copy takes its text, not the selection of the page.
            onKeyDown={dialog ? (event) => event.stopPropagation() : undefined}
            onCopy={dialog ? (event) => event.stopPropagation() : undefined}
            onPointerDown={stopPointer}
            onPointerUp={stopPointer}
            onMouseDown={stopPointer}
            onMouseUp={stopPointer}
        >
            {children}
        </div>
    );
}
