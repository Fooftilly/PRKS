/** What is known about the pages without text while they are read one after another. */
export type TextGap = {
    pages: number;
    without: number;
    /** One page with text is enough to know that the file is not a scan as a whole. */
    hasText: boolean;
    done: boolean;
};

export const isScan = (gap: TextGap | null): boolean => !!gap && gap.done && gap.pages > 0 && gap.without === gap.pages;

/**
 * Reads the pages of one document and tells `changed` when the answer changes.
 * A page that cannot be read counts as a page with text: the reader must not
 * call a file a scan because of an error.
 */
export async function readTextGap(
    pages: number,
    pageHasText: (index: number) => Promise<boolean>,
    changed: (gap: TextGap) => void,
): Promise<TextGap> {
    let without = 0;
    let hasText = false;
    for (let index = 0; index < pages; index += 1) {
        const found = await pageHasText(index).catch(() => true);
        if (!found) without += 1;
        else if (!hasText) {
            hasText = true;
            changed({ pages, without, hasText, done: false });
        }
    }
    const gap = { pages, without, hasText, done: true };
    changed(gap);
    return gap;
}
