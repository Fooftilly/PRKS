/** Letters that are written from right to left. */
const RTL_LETTER = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/gu
const LETTER = /\p{L}/gu

const count = (text: string, letters: RegExp) => text.match(letters)?.length ?? 0

export function hasRightToLeft(text: string): boolean {
  return text.search(RTL_LETTER) >= 0
}

/** The direction of most letters. */
export function mainDirection(text: string): 'ltr' | 'rtl' {
  const rtl = count(text, RTL_LETTER)
  return rtl > 0 && rtl * 2 > count(text, LETTER) ? 'rtl' : 'ltr'
}

/**
 * Facts on one line, such as author and year. A fact with letters from right to left stands between
 * isolates, or a number after it would move in front of it.
 */
export function joinFacts(facts: readonly unknown[], separator = ' · '): string {
  return facts.map((fact) => String(fact ?? '')).filter((fact) => fact.trim())
    .map((fact) => hasRightToLeft(fact) ? `\u2068${fact}\u2069` : fact).join(separator)
}
