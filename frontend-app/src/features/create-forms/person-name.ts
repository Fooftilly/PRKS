export interface NameParts {
  first_name: string
  last_name: string
}

function startsLower(word: string): boolean {
  const letter = word.charAt(0)
  return letter !== letter.toUpperCase()
}

/**
 * The first and last name in a name typed as one text.
 *
 * "Čolić, Ana" has the last name first. In "Ana Maria Čolić" it is the last
 * word, and in "Simone de Beauvoir" it starts at the particle. One word alone
 * is a last name, because every Person has one.
 */
export function splitName(typed: string): NameParts {
  const name = typed.trim().replace(/\s+/g, ' ')
  const comma = name.indexOf(',')
  if (comma > 0) return { first_name: name.slice(comma + 1).trim(), last_name: name.slice(0, comma).trim() }
  const words = name.replace(/^,\s*/, '').split(' ')
  const end = words.length - 1
  const particle = startsLower(words[end]) ? -1 : words.slice(0, end).findIndex(startsLower)
  const start = particle < 0 ? end : particle
  return { first_name: words.slice(0, start).join(' '), last_name: words.slice(start).join(' ') }
}
