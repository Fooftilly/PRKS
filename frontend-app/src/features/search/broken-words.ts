/** A word that a line breaks, as the server's `asset_search_doc` joins it. */
export const BROKEN_WORD = /(\p{L}+)[-‐\u00ad][ \t\r]*\n\s*(\p{Ll}\p{L}*)/gu

export const joined = (text: string): string => text.replace(BROKEN_WORD, '$1$2')

/** The ways to read a text: with its words as they stand, and with the broken ones joined. */
export function withBrokenWords(text: string): string[] {
  const whole = joined(text)
  return whole === text ? [text] : [text, whole]
}
