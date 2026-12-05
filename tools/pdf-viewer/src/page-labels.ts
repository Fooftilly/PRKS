export type PageLabels = readonly string[] | null;

export type PageQuery =
    | { kind: 'page'; page: number }
    | { kind: 'choose'; pages: number[] }
    | { kind: 'none' };

/** Labels count only when at least one page has one. */
export function usablePageLabels(labels: unknown): PageLabels {
    if (!Array.isArray(labels)) return null;
    const list = labels.map((label) => (typeof label === 'string' ? label : ''));
    return list.some((label) => label.trim()) ? list : null;
}

/** `page` is the 1-based PDF position. */
export function pageLabel(labels: PageLabels, page: number): string {
    return (labels && labels[page - 1]) || '';
}

/** In a labelled document `#n` marks a page that has only its PDF position. */
export function pageText(labels: PageLabels, page: number): string {
    if (!labels) return String(page);
    return pageLabel(labels, page).trim() || `#${page}`;
}

export function pageName(labels: PageLabels, page: number): string {
    const label = pageLabel(labels, page).trim();
    return label ? `page ${label}, PDF page ${page}` : `PDF page ${page}`;
}

const PHYSICAL = /^(?:#|pdf\s*)(\d+)$/i;

/** A label can read as a position (`#2`): the text then names both pages. */
export function resolvePageQuery(raw: string, labels: PageLabels, total: number): PageQuery {
    const text = raw.trim();
    if (!text || total < 1) return { kind: 'none' };
    const physical = PHYSICAL.exec(text);
    const position = physical ? parseInt(physical[1], 10) : 0;
    const found = new Set<number>();
    if (position >= 1 && position <= total) found.add(position);
    if (labels) {
        const pages = (match: (label: string) => boolean) => {
            const held: number[] = [];
            for (let i = 0; i < Math.min(labels.length, total); i += 1) {
                if (match(labels[i].trim())) held.push(i + 1);
            }
            return held;
        };
        let held = pages((label) => label === text);
        if (!held.length) {
            const folded = text.toLowerCase();
            held = pages((label) => label.toLowerCase() === folded);
        }
        for (const page of held) found.add(page);
    } else if (/^\d+$/.test(text)) {
        return { kind: 'page', page: Math.min(total, Math.max(1, parseInt(text, 10))) };
    }
    const named = [...found].sort((a, b) => a - b);
    if (named.length === 1) return { kind: 'page', page: named[0] };
    if (named.length > 1) return { kind: 'choose', pages: named };
    return { kind: 'none' };
}
