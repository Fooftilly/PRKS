import { t, type LiveText } from '../../../i18n'

/** What a form does to a portrait when it is saved. */
export type PortraitChange = { readonly kind: 'picture'; readonly file: File } | { readonly kind: 'remove' }

export const PICTURE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const
const MAX_BYTES = 8 * 1024 * 1024

/** Why PRKS would refuse the file, or null. The server checks the picture itself. */
export function pictureRefusal(file: File): LiveText | null {
  if (!(PICTURE_TYPES as readonly string[]).includes(file.type)) return () => t('people.portrait.wrongType')
  if (file.size > MAX_BYTES) return () => t('people.portrait.tooLarge')
  return null
}

function firstPicture(data: DataTransfer | null): File | null {
  const files = [...(data?.files ?? [])]
  return files.find((file) => file.type.startsWith('image/')) ?? files[0] ?? null
}

/** The file of a paste. A copy that also carries text, as from a text editor, belongs to the field it is pasted in. */
export function pastedPicture(event: ClipboardEvent): File | null {
  const data = event.clipboardData
  return data?.types.includes('text/plain') ? null : firstPicture(data ?? null)
}

export function droppedPicture(event: DragEvent): File | null {
  return firstPicture(event.dataTransfer)
}

export function carriesFiles(event: DragEvent): boolean {
  return !!event.dataTransfer?.types.includes('Files')
}

/** Where the portrait of a Person is served. `version` changes with the picture. */
export function portraitUrl(personId: string, version: string): string {
  const base = `/api/persons/${encodeURIComponent(personId)}/profile-image`
  return version ? `${base}?v=${encodeURIComponent(version)}` : base
}
