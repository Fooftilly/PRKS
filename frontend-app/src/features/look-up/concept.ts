import type { ConceptIndexItem } from '../concepts/types'

type Named = Pick<ConceptIndexItem, 'id' | 'name'> & { aliases?: readonly string[] }

/** As the server compares names: case and spacing do not count, accents do. */
const nameKey = (name: string): string => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()

/** The Concept that one of `words` names. The first word wins: it is the basic form. */
export async function conceptNamed(words: readonly string[]): Promise<Named | null> {
  const read = window.fetchConcepts as (() => Promise<unknown>) | undefined
  const rows = typeof read === 'function' ? await read().catch(() => []) : []
  const concepts = Array.isArray(rows) ? (rows as Named[]) : []
  for (const word of words) {
    const key = nameKey(word)
    const found = concepts.find(({ name, aliases }) => [name, ...(aliases ?? [])].some((each) => nameKey(each) === key))
    if (found) return found
  }
  return null
}
