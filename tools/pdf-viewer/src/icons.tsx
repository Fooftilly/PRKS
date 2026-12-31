type IconProps = {
    d: string;
    size?: number;
    title?: string;
};

/** A color of the highlighter with the icon of its meaning. The name beside it is the text. */
export function MeaningChip({ meaning, size = 18 }: { meaning: { color: string; icon: string }; size?: number }) {
    return (
        <span className="prks-pdf-meaning-chip" style={{ background: meaning.color }} aria-hidden="true">
            <Icon d={MEANING_ICONS[meaning.icon] ?? ''} size={size} />
        </span>
    );
}

export function Icon({ d, size = 16, title }: IconProps) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            overflow="visible"
            aria-hidden={title ? undefined : true}
        >
            {title ? <title>{title}</title> : null}
            <path d={d} />
        </svg>
    );
}

export const ICONS = {
    pointer: 'M4 4l7 16 2.5-6.5L20 11z',
    pan: 'M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8a6 6 0 0 0 6 6h2a6 6 0 0 0 6-6v-3.5a2 2 0 0 0-4 0',
    back: 'M19 12H5M11 6l-6 6 6 6',
    prev: 'M15 18l-6-6 6-6',
    next: 'M9 18l6-6-6-6',
    minus: 'M5 12h14',
    plus: 'M12 5v14M5 12h14',
    undo: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5A5.5 5.5 0 0 1 14.5 20H11',
    redo: 'M15 14l5-5-5-5M20 9H9.5A5.5 5.5 0 0 0 4 14.5 5.5 5.5 0 0 0 9.5 20H13',
    download: 'M12 4v11M7 10l5 5 5-5M4 20h16',
    chevronDown: 'M6 9l6 6 6-6',
    highlight: 'M15 5l4 4-9.5 9.5H5.5v-4L15 5zM13.2 6.8l4 4M4 20h8',
    underline: 'M6 4v7a6 6 0 0 0 12 0V4M4 20h16',
    passage: 'M10 7H6v5h4v1a3 3 0 0 1-3 3M19 7h-4v5h4v1a3 3 0 0 1-3 3',
    project: 'M3 6h6l2 2h10v11H3zM12 11v5M9.5 13.5h5',
    copy: 'M8 8h12v12H8zM4 16V4h12',
    lookUp: 'M4 19.5V5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1 0-4h14M9.5 13l3-7 3 7M10.6 10.5h3.8',
    search: 'M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.3-4.3',
    sentence: 'M4 5h16M4 19h9M9 9H4v6h5M15 9h5v6h-5',
    list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    outline: 'M3 5h12M7 10h14M7 15h14M11 20h10',
    map: 'M4 4h11v16H4zM19 4v3M19 10v4M19 17v3',
    close: 'M6 6l12 12M18 6L6 18',
} as const;

/** The icons of the highlight colors, by their Lucide names. */
export const MEANING_ICONS: Readonly<Record<string, string>> = {
    flag: 'M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528',
    check: 'M20 6 9 17l-5-5',
    'align-left': 'M21 5H3M15 12H3M17 19H3',
    'circle-help': 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0M9 9.5a3 2.5 0 0 1 6 0c0 2-2 2-3 3.5M12 17h.01',
    lightbulb: 'M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4',
    star: 'M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16z',
    'triangle-alert': 'M21.73 18l-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01',
    quote: 'M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2zM5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z',
    bookmark: 'M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z',
    'message-square': 'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z',
    link: 'M11 6l1.5-1.5a5 5 0 0 1 8.415 3.51A5 5 0 0 1 19.5 11.5L18 13M13 18l-1.5 1.5a5 5 0 0 1-8.415-3.51A5 5 0 0 1 4.5 12.5L6 11M9 15l6-6',
    x: 'M18 6 6 18M6 6l12 12',
};
