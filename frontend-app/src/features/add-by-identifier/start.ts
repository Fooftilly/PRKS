/** The DOI or ISBN that the next opening of New File starts with. */
let next = ''

export function startNewFileWith(identifier: string): void {
  next = identifier
}

export function takeStart(): string {
  const identifier = next
  next = ''
  return identifier
}
