/**
 * The text of a PDF as it is read: the lines of a paragraph are one line of text, and an empty line separates two
 * paragraphs. A PDF names no paragraphs, so the places of the lines decide. A wrong join cannot be seen later, so the
 * break stays when the places do not show clearly that the text goes on: verse, lists, headings, tables, code.
 */

type Point = { x: number; y: number };
export type CharQuad = { upperLeft: Point; upperRight: Point; lowerLeft: Point; lowerRight: Point };

/** One page: its characters in text order. A character can have no text (a hyphen the engine joined) or no place. */
export interface PageChars {
    charCount: number;
    charText(index: number): string;
    charQuad(index: number): CharQuad | null;
}

export type CharRange = { start: number; count: number };

/** Positions are along and across the direction of the text, so a turned page reads like an upright one. */
type Line = {
    /** The characters from `start` up to `end`, without the line break. */
    start: number;
    end: number;
    /** The first character one can see, and the place after the last one. */
    from: number;
    to: number;
    text: string;
    /** The engine took a hyphen away at the end of this line. */
    hyphen: boolean;
    along: Point;
    left: number;
    right: number;
    top: number;
    bottom: number;
    height: number;
    firstWord: number;
    /** A wide gap inside the line: cells of a table, not words. */
    cells: boolean;
};

type Column = { left: number; right: number; justified: boolean; leading: number };

type Separator = '' | '-' | ' ' | '\n' | '\n\n';

type Link =
    | { kind: 'fixed'; separator: Separator }
    /** The next word did not fit on the line. `cut`: inside a word. `edge`: at the edge where other lines end too. */
    | { kind: 'full'; separator: Separator; cut: boolean; edge: boolean; capital: boolean }
    /** A sentence ends before the edge and another one starts below. */
    | { kind: 'ended' }
    /** The line stops early. `goesOn`: in the middle of a sentence, so a break of a poem or of ragged prose. */
    | { kind: 'short'; separator: Separator; goesOn: boolean; capital: boolean };

const BULLET = /^[•‣▪◦●○■□➢✓∙·*]\s/u;
/** Also a dash, a citation, a date or initials inside a sentence. */
const LIST_MARK = /^(?:[–—-]|\[[\p{L}\d+]{1,8}\]|\(?(?:\d{1,3}|[ivxlcdm]{1,5}|\p{L})[.)])\s/iu;
const SENTENCE_END = /[.!?…][\p{Pf}\p{Pe}"'\d]*$/u;
const CLAUSE_END = /[.!?…:;][\p{Pf}\p{Pe}"'\d]*$/u;
const CAPITAL_START = /^[\p{P}\s]*\p{Lu}/u;
const LOWER_START = /^\p{Ll}/u;
const BROKEN_WORD = /\p{L}[-\u2010\u00ad]$/u;
const ADDRESS_END = /(?:https?:\/\/|www\.)\S*$/i;
/** A line of a program: a call, an assignment, an operator, or the end of a statement or block. */
const CODE_LINE = /[;{}]$|^[\w.]+\(.*\)[:,]?$|^[\w.[\]]+(?:, ?[\w.[\]]+)* ?[-+*/|&]?= ?\S|^(?:def|class|if|elif|else|for|while|with|try|except|function|switch|case)\b.*[:({]$|^(?:import|from|const|let|var|return|#include|public|private|static) .*[\w)\]>"']$|=>|[=!]=|&&|\|\|/;
/** In line heights. Cells of a table are narrower, and equal cells end at one edge like the lines of a paragraph. */
const MIN_COLUMN = 8;
/** Written without spaces between words, or from right to left: the rules below do not fit. */
const OTHER_SCRIPT = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[(sorted.length - 1) >> 1] ?? 0;
}

const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;

function lineOf(page: PageChars, start: number, end: number, hyphen: boolean): Line | null {
    const boxes: { left: number; right: number; top: number; bottom: number }[] = [];
    let text = '';
    let along: Point | null = null;
    let spaced = false;
    let words = 0;
    let firstWord = 0;
    let from = end;
    let to = start;
    for (let index = start; index < end; index += 1) {
        const char = page.charText(index);
        text += char;
        if (!char.trim()) {
            spaced ||= char !== '';
            continue;
        }
        const quad = page.charQuad(index);
        if (!quad) continue;
        from = Math.min(from, index);
        to = index + 1;
        if (!along) {
            const x = quad.upperRight.x - quad.upperLeft.x;
            const y = quad.upperRight.y - quad.upperLeft.y;
            const length = Math.hypot(x, y);
            if (!length) continue;
            along = { x: x / length, y: y / length };
        }
        const across = { x: -along.y, y: along.x };
        const corners = [quad.upperLeft, quad.upperRight, quad.lowerLeft, quad.lowerRight];
        const u = corners.map((corner) => dot(corner, along as Point));
        const v = corners.map((corner) => dot(corner, across));
        if (!boxes.length || spaced) words += 1;
        spaced = false;
        boxes.push({ left: Math.min(...u), right: Math.max(...u), top: Math.min(...v), bottom: Math.max(...v) });
        if (words === 1) firstWord = boxes[boxes.length - 1].right - boxes[0].left;
    }
    if (!along || !text.trim()) return null;
    const height = median(boxes.map((box) => box.bottom - box.top));
    return {
        start, end, from, to, text, hyphen, along, height, firstWord,
        left: Math.min(...boxes.map((box) => box.left)),
        right: Math.max(...boxes.map((box) => box.right)),
        top: median(boxes.map((box) => box.top)),
        bottom: median(boxes.map((box) => box.bottom)),
        cells: isFigures(text) || boxes.some((box, index) => index > 0 && box.left - boxes[index - 1].right > 2.2 * height),
    };
}

function linesOf(page: PageChars): Line[] {
    const lines: Line[] = [];
    let start = 0;
    const close = (end: number, next: number, hyphen: boolean) => {
        const line = lineOf(page, start, end, hyphen);
        if (line) lines.push(line);
        start = next;
    };
    for (let index = 0; index < page.charCount; index += 1) {
        const char = page.charText(index);
        if (char === '\n') close(index, index + 1, false);
        else if (char === '' && endsLine(page, index)) close(index, index + 1, true);
    }
    close(page.charCount, page.charCount, false);
    return lines;
}

/** Whether the character without text at `index` is a hyphen after which the word goes on in another line. */
function endsLine(page: PageChars, index: number): boolean {
    const next = page.charText(index + 1);
    const before = page.charQuad(index - 1);
    const after = page.charQuad(index + 1);
    if (!next.trim() || !before || !after) return false;
    const height = Math.hypot(before.lowerLeft.x - before.upperLeft.x, before.lowerLeft.y - before.upperLeft.y);
    return Math.hypot(after.upperLeft.x - before.upperRight.x, after.upperLeft.y - before.upperRight.y) > height;
}

const alike = (a: Line, b: Line) =>
    dot(a.along, b.along) > 0.99 && Math.max(a.height, b.height) < 1.2 * Math.min(a.height, b.height);

function overlaps(a: Line, b: Line): boolean {
    return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 * Math.min(a.right - a.left, b.right - b.left);
}

const isBelow = (upper: Line, lower: Line) =>
    lower.bottom - upper.bottom > 0.5 * Math.min(upper.height, lower.height) && overlaps(upper, lower);

/** The value that most of `values` share, within `tolerance`, and how many share it. */
function shared(values: readonly number[], tolerance: number): { value: number; count: number } {
    const sorted = [...values].sort((a, b) => a - b);
    let best = { value: sorted[0], count: 0 };
    let from = 0;
    let to = 0;
    for (const value of sorted) {
        while (value - sorted[from] > tolerance) from += 1;
        while (to < sorted.length && sorted[to] - value <= tolerance) to += 1;
        if (to - from > best.count) best = { value, count: to - from };
    }
    return best;
}

/** The edges and the line distance of the column that holds `line`, from all lines of the page like it. */
function columnOf(line: Line, lines: readonly Line[]): Column {
    const peers = lines.filter((other) => other === line || (alike(line, other) && overlaps(line, other)));
    const near = 0.3 * line.height;
    const edge = shared(peers.map((peer) => peer.right), near);
    const justified = edge.count >= 3 && edge.count >= 0.4 * peers.length;
    const steps = peers
        .map((peer, index) => (index ? peer.bottom - peers[index - 1].bottom : 0))
        .filter((step) => step > 0.5 * line.height && step < 2.2 * line.height);
    return {
        left: shared(peers.map((peer) => peer.left), near).value,
        right: justified ? edge.value : Math.max(...peers.map((peer) => peer.right)),
        justified,
        leading: steps.length ? median(steps) : 1.3 * line.height,
    };
}

const isFull = (line: Line, next: Line, column: Column) =>
    line.right + 0.35 * line.height + next.firstWord > column.right - 0.2 * line.height;

/** Between the two halves of a word: a hyphen that the word has of its own stays. */
function wordJoin(line: Line, next: Line, pageText: string): '' | '-' {
    const before = /[\p{L}\p{N}]+(?=[-\u2010\u00ad]?$)/u.exec(line.text)?.[0] ?? '';
    const after = /^[\p{L}\p{N}]+/u.exec(next.text)?.[0] ?? '';
    if (/^[\p{Lu}\p{N}]/u.test(after)) return '-';
    const own = new RegExp(`(?<![\\p{L}\\p{N}])${before}[-\\u2010]${after}(?![\\p{L}\\p{N}])`, 'iu');
    return before && after && own.test(pageText) ? '-' : '';
}

/** Most words of a row of figures are numbers. A date or a sum in a sentence is not enough. */
function isFigures(text: string): boolean {
    const words = text.trim().split(/\s+/);
    const numbers = words.filter((word) => /^\p{P}*[\p{Sc}+−–-]?\d[\d.,:/%\p{Sc}]*\p{P}*$/u.test(word)).length;
    return numbers >= 2 && 2 * numbers > words.length;
}

/** Prose has a semicolon at the end of a line too, so most lines must look like code. */
const isCode = (lines: readonly Line[]) =>
    lines.length > 1 && 2 * lines.filter((line) => CODE_LINE.test(line.text.trim())).length > lines.length;

/** What stands between two lines whose text goes on. */
function join(line: Line, next: Line, pageText: string): Separator {
    if (line.hyphen || BROKEN_WORD.test(line.text)) return wordJoin(line, next, pageText);
    return /\S—$/.test(line.text) ? '' : ' ';
}

const separatorOf = (link: Link | undefined) => (link && 'separator' in link ? link.separator : null);

const fixed = (separator: Separator): Link => ({ kind: 'fixed', separator });

type Page = { lines: Line[]; columns: Column[]; text: string; separators: Separator[]; prose: boolean[] };

/** How line `at` and the next one belong together, as far as the two show it. */
function linkOf(
    { lines, columns, text: pageText }: { lines: readonly Line[]; columns: readonly Column[]; text: string },
    at: number,
    { item, opens }: { item: Line | null; opens: boolean },
): Link {
    const line = lines[at];
    const next = lines[at + 1];
    const column = columns[at];
    if (line.hyphen) return { kind: 'full', separator: wordJoin(line, next, pageText), cut: true, edge: false, capital: false };
    if (!isBelow(line, next)) return fixed('\n');
    const step = next.bottom - line.bottom;
    if (!alike(line, next)) return fixed(next.top - line.bottom > 0.5 * Math.min(line.height, next.height) ? '\n\n' : '\n');
    if (step > 1.3 * column.leading) return fixed('\n\n');
    if (line.cells || next.cells || column.right - column.left < MIN_COLUMN * line.height
        || OTHER_SCRIPT.test(line.text + next.text) || ADDRESS_END.test(line.text)) return fixed('\n');

    const full = isFull(line, next, column);
    const ended = SENTENCE_END.test(line.text);
    if (BULLET.test(next.text) || (LIST_MARK.test(next.text) && (item || CLAUSE_END.test(line.text) || !full))) return fixed('\n');

    const indent = 0.7 * line.height;
    const inItem = !!item && next.left > item.left + 0.3 * line.height;
    if (!inItem && next.left > column.left + indent && next.left > line.left - 0.3 * line.height) {
        const after = lines[at + 2];
        const returns = after && isBelow(next, after) ? Math.abs(after.left - column.left) < 0.3 * line.height : ended;
        if (returns) return fixed(ended ? '\n\n' : '\n');
    }
    if (next.left > line.left + indent && !inItem) return fixed('\n');
    if (line.left > next.left + indent && !(opens && Math.abs(next.left - column.left) <= 0.3 * line.height)) return fixed('\n');

    const separator = join(line, next, pageText);
    const capital = CAPITAL_START.test(next.text);
    if (full) {
        const edge = column.justified && Math.abs(line.right - column.right) <= 0.3 * line.height;
        return { kind: 'full', separator, cut: BROKEN_WORD.test(line.text), edge, capital };
    }
    if (ended && capital) return { kind: 'ended' };
    return { kind: 'short', separator, goesOn: !ended && LOWER_START.test(next.text), capital };
}

const isSure = (link: { cut: boolean; edge: boolean }) => link.cut || link.edge;

/**
 * What stands between lines that follow each other without a gap, by how all their breaks came about. `inProse`: they
 * start at the edge where other lines of the page are certainly prose.
 */
function separatorsIn(links: readonly Link[], inProse: boolean): { separators: Separator[]; prose: boolean } {
    const full = links.filter((link) => link.kind === 'full');
    const cut = full.some((link) => link.cut);
    const sure = inProse || full.some(isSure);
    const inside = full.filter((link) => !link.capital).length;
    const early = links.filter((link) => link.kind === 'short').length;
    const certain = sure || (inside >= 3 && inside >= 2 * early);
    const goesOn = (link: Link) => link.kind === 'full' || (link.kind === 'short' && certain && link.goesOn);
    const joined = links.filter(goesOn).length;
    const stops = links.filter((link) => link.kind === 'short' && !goesOn(link)).length;
    // The longest line of a poem looks full, but no poem cuts a word, and each line of an older one starts with a capital.
    const poem = !cut && (links.length > 1 || !sure) && links.every((link) => link.kind === 'ended' || ('capital' in link && link.capital));
    const prose = joined > 0 && 3 * stops <= joined && !poem;
    const separators = links.map((link): Separator => {
        if (link.kind === 'full' && (prose || (isSure(link) && !link.capital))) return link.separator;
        if (link.kind === 'short' && prose && goesOn(link)) return link.separator;
        return prose && link.kind === 'ended' ? '\n\n' : '\n';
    });
    return { separators, prose };
}

function readPage(page: PageChars): Page {
    const lines = linesOf(page);
    const text = lines.map((line) => line.text).join('\n');
    const columns = lines.map((line) => columnOf(line, lines));
    const links: Link[] = [];
    let item: Line | null = null;
    for (let at = 0; at < lines.length - 1; at += 1) {
        const line = lines[at];
        if (BULLET.test(line.text) || (LIST_MARK.test(line.text) && separatorOf(links[at - 1]) !== ' ')) item = line;
        else if (item && line.left <= item.left + 0.3 * line.height) item = null;
        const opens = !at || separatorOf(links[at - 1]) === '\n\n' || !isBelow(lines[at - 1], line);
        links.push(linkOf({ lines, columns, text }, at, { item, opens }));
    }
    const certain = lines.filter((_line, at) => {
        const link = links[at];
        return link?.kind === 'full' && isSure(link);
    });
    const besideProse = (line: Line) =>
        certain.some((other) => alike(line, other) && Math.abs(line.left - other.left) <= 0.3 * line.height);
    const separators: Separator[] = [];
    const prose: boolean[] = [];
    for (let from = 0; from < lines.length; ) {
        let to = from;
        while (to < links.length && links[to].kind !== 'fixed') to += 1;
        const between = links.slice(from, to);
        const together = lines.slice(from, to + 1);
        const group = isCode(together) && !between.some((link) => link.kind === 'full' && link.cut)
            ? { separators: between.map((): Separator => '\n'), prose: false }
            : separatorsIn(between, together.every(besideProse));
        separators.push(...group.separators);
        for (let at = from; at <= to; at += 1) prose.push(group.prose);
        const end = links[to];
        if (end?.kind === 'fixed') separators.push(end.separator);
        from = to + 1;
    }
    const read = { lines, columns, text, separators, prose };
    for (let at = 0; at < links.length; at += 1) {
        if (separators[at] === '\n' && !isBelow(lines[at], lines[at + 1])) separators[at] = across(read, at, read, at + 1);
    }
    return read;
}

/** From the end of a column or page to the start of the next one: only a sentence that clearly goes on is joined. */
function across(from: Page, at: number, to: Page, next: number): Separator {
    const line = from.lines[at];
    const after = to.lines[next];
    const goesOn = from.prose[at] && to.prose[next] && alike(line, after) && LOWER_START.test(after.text)
        && !SENTENCE_END.test(line.text) && isFull(line, after, from.columns[at]);
    return goesOn ? join(line, after, `${from.text}\n${to.text}`) : '\n';
}

/** The text of a page in blocks that are read as one line, with the place on the page of each character. */
export function textBlocks(chars: PageChars): { text: string; at: number[] }[] {
    const { lines, separators } = readPage(chars);
    const blocks: { text: string; at: number[] }[] = [];
    let block: { text: string; at: number[] } | null = null;
    lines.forEach((line, index) => {
        const separator = index ? separators[index - 1] : '\n';
        if (!block || separator === '\n' || separator === '\n\n') {
            block = { text: '', at: [] };
            blocks.push(block);
        } else {
            const cut = separator !== ' ' && /[-\u2010\u00ad]$/.test(block.text) ? 1 : 0;
            block.text = block.text.slice(0, block.text.length - cut) + separator;
            block.at.length -= cut;
            if (separator) block.at.push(block.at[block.at.length - 1] ?? line.from);
        }
        for (let place = line.from; place < line.to; place += 1) {
            const char = chars.charText(place);
            block.text += char;
            for (let unit = 0; unit < char.length; unit += 1) block.at.push(place);
        }
    });
    return blocks;
}

/** The chosen characters of the pages, in order, as one text. */
export function readingText(parts: readonly { page: PageChars; ranges: readonly CharRange[] }[]): string {
    let out = '';
    let last: { page: Page; at: number; end: number } | null = null;
    for (const { page: chars, ranges } of parts) {
        const page = readPage(chars);
        for (const range of ranges) {
            for (let at = 0; at < page.lines.length; at += 1) {
                const line = page.lines[at];
                const start = Math.max(line.start, range.start);
                const end = Math.min(line.end, range.start + range.count);
                let text = '';
                for (let index = start; index < end; index += 1) text += chars.charText(index);
                if (!text.trim()) continue;
                if (last) {
                    const separator = separatorBetween(last, page, at, start);
                    out = out.trimEnd();
                    if (separator === '' || separator === '-') out = out.replace(/[-\u2010\u00ad]$/, '');
                    out += separator;
                    if (separator !== '\n') text = text.trimStart();
                }
                out += text;
                last = { page, at, end };
            }
        }
    }
    return out;
}

function separatorBetween(last: { page: Page; at: number; end: number }, page: Page, at: number, start: number): Separator {
    if (last.page !== page) return across(last.page, last.at, page, at);
    if (last.at === at) return ' ';
    if (last.at + 1 !== at) return '\n';
    const separator = page.separators[last.at];
    const whole = last.end >= page.lines[last.at].to && start <= page.lines[at].from;
    return whole || separator.trim() !== separator ? separator : ' ';
}
