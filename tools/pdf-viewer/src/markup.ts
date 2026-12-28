import type { EngineRecord } from './annotation-model';

/** The look of PRKS markup: the defaults of the engine's markup tools. */
export const PRKS_TOOL_DEFAULTS = {
    highlight: { color: '#ffcd45', opacity: 1, blendMode: 'multiply' },
    underline: { color: '#2563eb', opacity: 1, blendMode: 'normal' },
} as const;

/** One color of the highlighter and what it means. The host names it in the interface language. */
export type HighlightMeaning = {
    readonly id: string;
    readonly name: string;
    readonly icon: string;
    readonly color: string;
};

/** The host's highlight colors. `read` answers with the same list until `subscribe` tells of a change. */
export type HighlightChoice = {
    read: () => readonly HighlightMeaning[];
    /** The id of the color that Highlight uses: the one the reader used last. */
    chosen: () => string;
    choose: (id: string) => void;
    subscribe: (listener: () => void) => () => void;
};

export type MarkupLook = { color: string; opacity: number; blendMode: string };

const NONE: readonly HighlightMeaning[] = [];

/** What a new highlight looks like and means, for every part of the reader that makes or reads one. */
export class HighlightMeanings {
    /** The meaning of a record: the engine holds no such field. */
    meaningOf: (record: EngineRecord) => string | null = () => null;
    private readonly choice: HighlightChoice | undefined;

    constructor(choice: HighlightChoice | undefined) {
        this.choice = choice;
    }

    readonly list = () => this.choice?.read() ?? NONE;
    readonly subscribe = (listener: () => void) => this.choice?.subscribe(listener) ?? (() => {});
    readonly chosen = () => this.list().find(({ id }) => id === this.choice?.chosen()) ?? this.list()[0] ?? null;

    choose(id: string) {
        this.choice?.choose(id);
    }

    nameOf(id: string | null): string | null {
        return this.list().find((meaning) => meaning.id === id)?.name || null;
    }

    /** The meaning of a highlight the reader just made in `color`. */
    ofNew(color: string | null | undefined): string | null {
        return this.list().find((meaning) => meaning.color === (color || '').toLowerCase())?.id ?? null;
    }

    look(tool: keyof typeof PRKS_TOOL_DEFAULTS): MarkupLook {
        const look = PRKS_TOOL_DEFAULTS[tool];
        const chosen = tool === 'highlight' ? this.chosen() : null;
        return chosen ? { ...look, color: chosen.color } : look;
    }
}

/**
 * /Subj of an annotation in a saved file: the name of its meaning, so another
 * PDF program shows it. What another program or person wrote there stays.
 */
export function savedSubject(name: string | null, held: string | null, own: boolean): string | null {
    return own ? name : held || name;
}
