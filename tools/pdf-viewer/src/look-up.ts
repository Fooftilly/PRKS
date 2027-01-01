const MOST_WORDS = 4;
const MOST_LETTERS = 100;

/**
 * The word or short phrase of a selection that a dictionary can hold, or ''. Text that is selected by sentence
 * grows from the start of the sentence, so there it is the last word.
 */
export function wordToLookUp(text: string, bySentence: boolean): string {
    const words = text.trim().split(/\s+/);
    const asked = bySentence ? words[words.length - 1] : words.length > MOST_WORDS ? '' : words.join(' ');
    const word = asked.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
    return word.length <= MOST_LETTERS && /\p{L}/u.test(word) ? word : '';
}
