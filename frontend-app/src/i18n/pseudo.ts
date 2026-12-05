const ACCENTED: Record<string, string> = {
  a: 'á', b: 'ƀ', c: 'ç', d: 'ð', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'í', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ',
  n: 'ñ', o: 'ó', p: 'þ', q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'ú', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ý', z: 'ž',
  A: 'Á', B: 'Ɓ', C: 'Ç', D: 'Ð', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Í', J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'Ṁ',
  N: 'Ñ', O: 'Ó', P: 'Þ', Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Ú', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ý', Z: 'Ž',
}

// Placeholders and `code spans` (machine literals) stay unchanged.
const PROTECTED = /(\{\{[^}]+\}\}|`[^`]*`)/

/** One pseudo-localized message: accents and padding outside placeholders, wrapped in ⟦ ⟧. */
export function pseudoLocalize(message: string): string {
  const pieces = message.split(PROTECTED)
  const text = pieces.filter((_, index) => index % 2 === 0)
  const parts = pieces.map((part, index) => (index % 2 ? part : part.replace(/[A-Za-z]/g, (ch) => ACCENTED[ch] ?? ch)))
  const letters = text.join('').replace(/[^A-Za-z]/g, '').length
  // Padding comes in word-sized runs: one long run cannot wrap and would test nothing real.
  const padding = ('~'.repeat(Math.ceil(letters * 0.4)).match(/~{1,8}/g) ?? []).join(' ')
  return `⟦${parts.join('')}${padding ? ` ${padding}` : ''}⟧`
}

/** A catalog tree with every message pseudo-localized. */
export function pseudoCatalog(tree: CatalogTree): CatalogTree {
  const out: CatalogTree = {}
  for (const [key, value] of Object.entries(tree)) {
    out[key] = typeof value === 'string' ? pseudoLocalize(value) : pseudoCatalog(value)
  }
  return out
}

export interface CatalogTree {
  [key: string]: string | CatalogTree
}
