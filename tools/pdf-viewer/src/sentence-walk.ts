import type { Sentence } from './sentences';

type Step = { page: number; sentence: number };
export type WalkRange = { start: { page: number; index: number }; end: { page: number; index: number } };
export type WalkMove = 'next' | 'previous' | 'more' | 'less' | 'longer' | 'shorter';

type KeyPress = { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean };

/** What a key does while text is selected by sentence. Null for any other key. */
export function sentenceMove(press: KeyPress): WalkMove | null {
    if (press.ctrlKey || press.altKey || press.metaKey) return null;
    if (press.key === 'ArrowDown') return press.shiftKey ? 'more' : 'next';
    if (press.key === 'ArrowUp') return press.shiftKey ? 'less' : 'previous';
    if (press.shiftKey) return null;
    if (press.key === 'ArrowRight') return 'longer';
    return press.key === 'ArrowLeft' ? 'shorter' : null;
}

/** The selected sentences: whole ones from `first`, and the last one up to its word `word`. */
export class SentenceWalk {
    private first: Step | null = null;
    private last: Step = { page: 0, sentence: 0 };
    private word = 0;
    private readonly pageCount: () => number;
    private readonly read: (page: number) => Promise<readonly Sentence[]>;

    constructor(pageCount: () => number, read: (page: number) => Promise<readonly Sentence[]>) {
        this.pageCount = pageCount;
        this.read = read;
    }

    private async sentence({ page, sentence }: Step): Promise<Sentence> {
        return (await this.read(page))[sentence];
    }

    /** The next sentence in `direction`; pages without text are passed over. */
    private async beside({ page, sentence }: Step, direction: 1 | -1): Promise<Step | null> {
        const at = sentence + direction;
        if (at >= 0 && at < (await this.read(page)).length) return { page, sentence: at };
        for (let other = page + direction; other >= 0 && other < this.pageCount(); other += direction) {
            const { length } = await this.read(other);
            if (length) return { page: other, sentence: direction === 1 ? 0 : length - 1 };
        }
        return null;
    }

    async startAt(step: Step): Promise<void> {
        this.first = step;
        await this.endWith(step);
    }

    private async endWith(step: Step, word = Infinity): Promise<void> {
        this.word = Math.min(word, (await this.sentence(step)).words.length - 1);
        this.last = step;
    }

    /** Whether the selection changed. */
    async move(move: WalkMove): Promise<boolean> {
        if (!this.first) return false;
        const { words } = await this.sentence(this.last);
        const whole = this.word === words.length - 1;
        const one = this.first.page === this.last.page && this.first.sentence === this.last.sentence;
        if (move === 'next' || move === 'previous') {
            const to = move === 'next' ? await this.beside(this.last, 1) : await this.beside(this.first, -1);
            if (to) await this.startAt(to);
            return !!to;
        }
        if (move === 'more' && !whole) {
            this.word = words.length - 1;
            return true;
        }
        if (move === 'longer' && !whole) {
            this.word += 1;
            return true;
        }
        if (move === 'shorter' && this.word > 0) {
            this.word -= 1;
            return true;
        }
        const back = move === 'less' || move === 'shorter';
        if (back && one) return false;
        const to = await this.beside(this.last, back ? -1 : 1);
        if (to) await this.endWith(to, move === 'longer' ? 0 : Infinity);
        return !!to;
    }

    async range(): Promise<WalkRange | null> {
        if (!this.first) return null;
        const [first, last] = await Promise.all([this.sentence(this.first), this.sentence(this.last)]);
        return {
            start: { page: this.first.page, index: first.start },
            end: { page: this.last.page, index: last.words[this.word].end },
        };
    }

    /** The last sentence of the selection and its last selected word. */
    async ending(): Promise<{ page: number; sentence: Sentence; word: string }> {
        const sentence = await this.sentence(this.last);
        return { page: this.last.page, sentence, word: sentence.words[this.word].text };
    }
}
