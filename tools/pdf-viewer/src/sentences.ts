/**
 * The sentences of a page, for selecting text without a pointer. A block is text that is read as one line: a
 * paragraph, a heading, or a line of its own such as a verse. A block without sentences is one step as a whole.
 */

/** `at` holds the place on the page of each character of `text`; a joined line break has the place before it. */
export type Block = { text: string; at: readonly number[] };

/** `end` is the place after the last character of the word, with the signs that follow it. */
export type Word = { text: string; end: number };

export type Sentence = { text: string; start: number; end: number; words: readonly Word[] };

const END = /(?:[.!?…]+[\p{Pf}\p{Pe}"'’”]*(?:(?<=[\p{L}\p{Pf}\p{Pe}"'’”][.!?…]+[\p{Pf}\p{Pe}"'’”]*)\[?\d{1,3}\]?)?(?=\s)|[。！？]+[\p{Pf}\p{Pe}]*)/gu;
/** Before a period that ends no sentence: one letter, as in initials, or one of these. */
const SHORT = new RegExp(
    '(?:^|[^\\p{L}])(?:\\p{L}|'
        + 'pp|cf|vgl|eds?|vols?|nr|nos?|figs?|chaps?|ch|secs?|dr|prof|mrs?|ms|st|bd|hrsg|al|op|cit|ca|trans|transl|repr|rev|univ'
        + '|jan|feb|mar|apr|aug|sept?|oct|okt|nov|dec|str|npr|tj|tzv|sv|stol|гг|стр|др|проф|вв|см|напр|нпр|тј|св'
        + ')$',
    'iu',
);
/** Written without spaces, so each character is a word. */
const SPACELESS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

function goesOn(text: string, end: number, mark: string): boolean {
    const rest = text.slice(end + mark.length);
    if (/^\s*[\p{Pi}\p{Ps}"'„]*\p{Ll}/u.test(rest)) return true;
    return mark === '.' && SHORT.test(text.slice(0, end));
}

function wordsOf(text: string, at: readonly number[], from: number, to: number): Word[] {
    const words: Word[] = [];
    for (const { 0: run, index } of text.slice(from, to).matchAll(/\S+/g)) {
        const parts = SPACELESS.test(run) ? [...run] : [run];
        let end = from + index;
        for (const part of parts) {
            end += part.length;
            words.push({ text: part, end: at[end - 1] + 1 });
        }
    }
    return words;
}

type Box = { x: number; y: number; width: number; height: number };

/** The first sentence with a character in the view. A box around a whole sentence also has what is between two columns. */
export function sentenceInView(
    sentences: readonly Pick<Sentence, 'start' | 'end'>[], box: (start: number, end: number) => Box | null, view: Box,
): number {
    return sentences.findIndex(({ start, end }) => {
        for (let at = start; at < end; at += 1) {
            const sign = box(at, at + 1);
            if (sign && sign.y + sign.height > view.y && sign.y < view.y + view.height
                && sign.x + sign.width > view.x && sign.x < view.x + view.width) return true;
        }
        return false;
    });
}

export function sentencesOf(blocks: readonly Block[]): Sentence[] {
    const out: Sentence[] = [];
    for (const { text, at } of blocks) {
        const stops = [...text.matchAll(END)]
            .filter((stop) => !goesOn(text, stop.index, stop[0]))
            .map((stop) => stop.index + stop[0].length);
        let from = 0;
        for (const to of [...stops, text.length]) {
            const piece = text.slice(from, to);
            // A page number or a line of dots is nothing to quote.
            if (/\p{L}/u.test(piece)) {
                const words = wordsOf(text, at, from, to);
                out.push({
                    text: piece.trim(),
                    start: at[from + piece.length - piece.trimStart().length],
                    end: words[words.length - 1].end,
                    words,
                });
            }
            from = to;
        }
    }
    return out;
}
