/** The pictures PRKS takes, with the content type each goes up under (`backend/domain/objects/media_files.py`). */
const TYPES = {
  JPEG: 'image/jpeg', PNG: 'image/png', WebP: 'image/webp', GIF: 'image/gif', BMP: 'image/bmp', TIFF: 'image/tiff', AVIF: 'image/avif', HEIC: 'image/heic',
} as const

/** What the browser itself can show from the device. */
const SHOWN = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/avif'])

/** The content type of a format, or null for one that PRKS does not take. */
export function pictureType(format: string): string | null {
  return format in TYPES ? TYPES[format as keyof typeof TYPES] : null
}

export function isPictureType(type: string): boolean {
  return (Object.values(TYPES) as string[]).includes(type)
}

export function browserShows(type: string): boolean {
  return SHOWN.has(type)
}

const ENDING = /\.(jpe?g|jpe|jfif|png|webp|gif|bmp|tiff?|avif|hei[cf])$/i

/** The name without the ending of a picture. */
export function pictureTitle(name: string): string {
  return name.replace(ENDING, '')
}

/** The name of a format of the server, such as `jpg`. */
export function pictureFormatName(format: string): string | null {
  return ({ jpg: 'JPEG', png: 'PNG', webp: 'WebP', gif: 'GIF', bmp: 'BMP', tif: 'TIFF', avif: 'AVIF', heic: 'HEIC' } as Record<string, string>)[format] ?? null
}
