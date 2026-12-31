/** An outline entry. `page` and `top` say where it goes; an entry that goes nowhere in the document has neither. */
export type OutlineNode = {
    id: string;
    title: string;
    level: number;
    page: unknown;
    pageIndex: number | null;
    /** Destination y in page space (points from the page top); null means the page top. */
    top: number | null;
    children: OutlineNode[];
};

type Destination = { kind: string; page: unknown; y?: number | null };
type Item = { title?: string | null; target?: { kind: string; destination?: Destination } | null };

function topOf(dest: Destination): number | null {
    if (dest.kind !== 'xyz' && dest.kind !== 'fitH' && dest.kind !== 'fitBH' && dest.kind !== 'fitR') return null;
    return typeof dest.y === 'number' && Number.isFinite(dest.y) && dest.y > 0 ? dest.y : null;
}

/** Entries without an in-document page stay, unlinked. */
export function buildOutline<I extends Item>(
    top: readonly I[],
    childrenOf: (item: I) => readonly I[],
    pageIndexOf: (page: unknown) => number,
): OutlineNode[] {
    const walk = (items: readonly I[], level: number, prefix: string): OutlineNode[] =>
        items.map((item, index) => {
            const id = prefix ? `${prefix}.${index}` : String(index);
            const dest = item.target && item.target.kind === 'goto' ? item.target.destination : undefined;
            const pageIndex = dest ? pageIndexOf(dest.page) : -1;
            const linked = !!dest && pageIndex >= 0;
            return {
                id,
                title: (item.title || '').trim() || 'Untitled',
                level,
                page: linked && dest ? dest.page : null,
                pageIndex: linked ? pageIndex : null,
                top: linked && dest ? topOf(dest) : null,
                children: walk(childrenOf(item), level + 1, id),
            };
        });
    return walk(top, 1, '');
}

type OutlineSource<I> = { ensureLoaded(): Promise<unknown>; getChildren(parent: unknown): readonly I[] };
type OutlineItem = Item & { ref: unknown };

export async function readOutline<I extends OutlineItem>(
    outline: OutlineSource<I>,
    documents: { getPageIndex(page: never): number },
): Promise<OutlineNode[]> {
    await outline.ensureLoaded();
    return buildOutline(
        outline.getChildren(null),
        (item) => outline.getChildren(item.ref),
        (page) => documents.getPageIndex(page as never),
    );
}

export type OutlineChapter = { title: string; pageIndex: number | null };

/** The first level with more than one entry: some files put the whole outline under one entry, the title. */
export function chapterLevel(nodes: readonly OutlineNode[]): readonly OutlineNode[] {
    let level = nodes;
    while (level.length === 1 && level[0].children.length) level = level[0].children;
    return level;
}

export function outlineChapters(nodes: readonly OutlineNode[]): OutlineChapter[] {
    return chapterLevel(nodes).map(({ title, pageIndex }) => ({ title, pageIndex }));
}

type VisibleEntry = { node: OutlineNode; parentId: string | null };

export function visibleOutline(nodes: readonly OutlineNode[], expanded: ReadonlySet<string>): VisibleEntry[] {
    const out: VisibleEntry[] = [];
    const walk = (items: readonly OutlineNode[], parentId: string | null) => {
        for (const node of items) {
            out.push({ node, parentId });
            if (node.children.length && expanded.has(node.id)) walk(node.children, node.id);
        }
    };
    walk(nodes, null);
    return out;
}

export type OutlineKeyResult = {
    focusId: string;
    expanded: ReadonlySet<string>;
    activate: boolean;
};

/** Null for keys the tree does not own, so they reach the page. */
export function outlineKey(
    nodes: readonly OutlineNode[],
    expanded: ReadonlySet<string>,
    focusId: string,
    key: string,
): OutlineKeyResult | null {
    const rows = visibleOutline(nodes, expanded);
    if (!rows.length) return null;
    let index = rows.findIndex((row) => row.node.id === focusId);
    if (index < 0) index = 0;
    const row = rows[index];
    const stay = (next: ReadonlySet<string> = expanded, activate = false): OutlineKeyResult => ({
        focusId: row.node.id,
        expanded: next,
        activate,
    });
    const move = (to: number): OutlineKeyResult => ({ focusId: rows[to].node.id, expanded, activate: false });
    switch (key) {
        case 'ArrowDown':
            return move(Math.min(rows.length - 1, index + 1));
        case 'ArrowUp':
            return move(Math.max(0, index - 1));
        case 'Home':
            return move(0);
        case 'End':
            return move(rows.length - 1);
        case 'ArrowRight': {
            if (!row.node.children.length) return stay();
            if (!expanded.has(row.node.id)) return stay(new Set(expanded).add(row.node.id));
            return move(index + 1);
        }
        case 'ArrowLeft': {
            if (row.node.children.length && expanded.has(row.node.id)) {
                const next = new Set(expanded);
                next.delete(row.node.id);
                return stay(next);
            }
            if (row.parentId == null) return stay();
            return { focusId: row.parentId, expanded, activate: false };
        }
        case 'Enter':
        case ' ':
            return stay(expanded, true);
        default:
            return null;
    }
}

/** The ids of the entries above `id`, the outermost first. */
export function outlineParents(id: string): string[] {
    const parts = id.split('.');
    return parts.slice(1).map((_part, index) => parts.slice(0, index + 1).join('.'));
}

/**
 * The entry whose part of the file holds the line at `y` of a page. Entries
 * can go back in the file, as a list of figures at the end does, so the
 * nearest start before the line wins and not the last entry of the outline.
 */
export function outlineAt(nodes: readonly OutlineNode[], pageIndex: number, y: number): string {
    let found = '';
    let foundPage = -1;
    let foundTop = -1;
    const walk = (items: readonly OutlineNode[]) => {
        for (const node of items) {
            const top = node.top ?? 0;
            if (node.pageIndex !== null) {
                const before = node.pageIndex < pageIndex || (node.pageIndex === pageIndex && top <= y);
                const nearer = node.pageIndex > foundPage || (node.pageIndex === foundPage && top >= foundTop);
                if (before && nearer) {
                    found = node.id;
                    foundPage = node.pageIndex;
                    foundTop = top;
                }
            }
            walk(node.children);
        }
    };
    walk(nodes);
    return found;
}

/** Where the mark of the current entry shows: on the entry, or on the closed branch that hides it. */
export function markedEntry(id: string, expanded: ReadonlySet<string>): string {
    return outlineParents(id).find((parent) => !expanded.has(parent)) ?? id;
}
