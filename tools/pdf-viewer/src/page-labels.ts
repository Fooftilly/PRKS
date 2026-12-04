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

export function resolvePageQuery(raw: string, labels: PageLabels, total: number): PageQuery {
    const text = raw.trim();
    if (!text || total < 1) return { kind: 'none' };
    const physical = PHYSICAL.exec(text);
    if (physical) {
        const page = parseInt(physical[1], 10);
        return page >= 1 && page <= total ? { kind: 'page', page } : { kind: 'none' };
    }
    const digits = /^\d+$/.test(text);
    if (!labels) {
        if (!digits) return { kind: 'none' };
        return { kind: 'page', page: Math.min(total, Math.max(1, parseInt(text, 10))) };
    }
    const pages = (match: (label: string) => boolean) => {
        const found: number[] = [];
        for (let i = 0; i < Math.min(labels.length, total); i += 1) {
            if (match(labels[i].trim())) found.push(i + 1);
        }
        return found;
    };
    let found = pages((label) => label === text);
    if (!found.length) {
        const folded = text.toLowerCase();
        found = pages((label) => label.toLowerCase() === folded);
    }
    if (found.length === 1) return { kind: 'page', page: found[0] };
    if (found.length > 1) return { kind: 'choose', pages: found };
    if (digits) {
        const page = parseInt(text, 10);
        if (page >= 1 && page <= total) return { kind: 'page', page };
    }
    return { kind: 'none' };
}
