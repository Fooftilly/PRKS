/** The videos PRKS takes, with the content type each goes up under (`backend/domain/objects/media_files.py`). */
const TYPES = { MP4: 'video/mp4', '3GP': 'video/mp4', WebM: 'video/webm', MOV: 'video/quicktime', MKV: 'video/x-matroska' } as const

/** Not every browser plays them. */
const RARE: readonly string[] = [TYPES.MOV, TYPES.MKV]

/** The content type of a format, or null for one that PRKS does not take. */
export function videoType(format: string): string | null {
  return format in TYPES ? TYPES[format as keyof typeof TYPES] : null
}

export function isVideoType(type: string): boolean {
  return (Object.values(TYPES) as string[]).includes(type)
}

export function playsSomewhere(type: string): boolean {
  return RARE.includes(type)
}

/** The name of a format of the server, such as `mp4`. */
export function videoFormatName(format: string): string | null {
  return ({ mp4: 'MP4', webm: 'WebM', mov: 'MOV', mkv: 'MKV' } as Record<string, string>)[format] ?? null
}

/** The name without the ending of a video. */
export function videoTitle(name: string): string {
  return name.replace(/\.(mp4|m4v|3gp|3g2|webm|mov|mkv)$/i, '')
}
