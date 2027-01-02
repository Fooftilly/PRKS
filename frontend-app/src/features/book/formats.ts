/** The e-books PRKS takes, with the content type each goes up under (`backend/domain/objects/media_files.py`). */
const TYPES = { EPUB: 'application/epub+zip' } as const

/** The content type of a format, or null for one that PRKS does not take. */
export function bookType(format: string): string | null {
  return format in TYPES ? TYPES[format as keyof typeof TYPES] : null
}

export function isBookType(type: string): boolean {
  return (Object.values(TYPES) as string[]).includes(type)
}

/** The name without the ending of an e-book. */
export function bookTitle(name: string): string {
  return name.replace(/(\.kepub)?\.epub$/i, '')
}
