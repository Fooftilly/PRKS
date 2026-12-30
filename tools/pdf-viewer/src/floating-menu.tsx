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

/**
 * The buttons of a menu that EmbedPDF places beside the selection. A press
 * on the menu never reaches the page under it.
 */
export function MenuBar({
    className,
    children,
    onEscape,
    menuRef,
}: {
    className?: string;
    children: ReactNode;
    onEscape?: () => void;
    menuRef?: Ref<HTMLDivElement>;
}) {
    useEffect(() => {
        if (!onEscape) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            onEscape();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
    }, [onEscape]);

    return (
        <div
            ref={menuRef}
            className={['prks-pdf-floating-menu', className].filter(Boolean).join(' ')}
            role="toolbar"
            data-no-interaction=""
            onPointerDown={stopMenuEvent}
            onPointerUp={stopMenuEvent}
            onMouseDown={stopMenuEvent}
            onMouseUp={stopMenuEvent}
        >
            {children}
        </div>
    );
}
