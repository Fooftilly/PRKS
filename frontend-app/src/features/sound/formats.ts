/** The sound files PRKS takes, with the content type each goes up under (`backend/domain/objects/media_files.py`). */
const TYPES = { MP3: 'audio/mpeg', M4A: 'audio/mp4', Ogg: 'audio/ogg', FLAC: 'audio/flac', WAV: 'audio/wav' } as const

export type SoundFormat = keyof typeof TYPES

const ENDINGS: Readonly<Record<string, SoundFormat>> = {
  mp3: 'MP3', m4a: 'M4A', m4b: 'M4A', ogg: 'Ogg', oga: 'Ogg', opus: 'Ogg', flac: 'FLAC', wav: 'WAV',
}

/** The name of a format of the server, such as `mp3`. */
export function formatName(format: string): string {
  return Object.keys(TYPES).find((name) => name.toLowerCase() === format) ?? format
}

/** The content type of a format, or null for one that PRKS does not take. */
export function soundType(format: string): string | null {
  return format in TYPES ? TYPES[format as SoundFormat] : null
}

export function isSoundType(type: string): boolean {
  return (Object.values(TYPES) as string[]).includes(type)
}

const ending = (name: string) => /\.([a-z\d]+)$/i.exec(name)?.[1].toLowerCase() ?? ''

export function soundOfName(name: string): SoundFormat | null {
  return ENDINGS[ending(name)] ?? null
}

/** The name without the ending of a sound file. */
export function soundTitle(name: string): string {
  return soundOfName(name) ? name.slice(0, -ending(name).length - 1) : name
}

/** The MP4 brands that the server takes as sound. */
export const M4A_BRAND = /^(M4[ABV] |mp4[12]|iso[m2-9]|MSNV|dash|3g[p2].)$/
