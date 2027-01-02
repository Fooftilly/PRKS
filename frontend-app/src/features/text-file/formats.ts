/** The texts PRKS takes, with the content type each goes up under (`backend/domain/objects/media_files.py`). */
const TYPES = { Markdown: 'text/markdown', Text: 'text/plain' } as const

/** The content type of a format, or null for one that PRKS does not take. */
export function textType(format: string): string | null {
  return format in TYPES ? TYPES[format as keyof typeof TYPES] : null
}

export function isTextType(type: string): boolean {
  return (Object.values(TYPES) as string[]).includes(type)
}

export const textFormat = (mediaFormat: string | null | undefined): 'md' | 'txt' | null => (mediaFormat === 'md' || mediaFormat === 'txt' ? mediaFormat : null)

/** The name without the ending of a text. */
export const textTitle = (name: string) => name.replace(/\.(md|markdown|txt)$/i, '')
