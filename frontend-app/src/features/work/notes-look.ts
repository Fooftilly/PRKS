import { readonly, shallowRef } from 'vue'

const STORAGE_KEY = 'prks.ui.notesLook'

export const NOTES_FONTS = ['inter', 'serif', 'mono'] as const
export const NOTES_SIZES = ['small', 'normal', 'large'] as const
export const NOTES_WIDTHS = ['full', 'text'] as const

export interface NotesLook {
  readonly font: (typeof NOTES_FONTS)[number]
  readonly size: (typeof NOTES_SIZES)[number]
  readonly width: (typeof NOTES_WIDTHS)[number]
}

function known<T extends string>(choices: readonly T[], value: unknown, fallback: T): T {
  return choices.find((choice) => choice === value) ?? fallback
}

function parsed(raw: string | null): NotesLook {
  let saved: Record<string, unknown> = {}
  try {
    saved = Object(JSON.parse(raw ?? '{}'))
  } catch {
    /* Not written by PRKS: the default look. */
  }
  return {
    font: known(NOTES_FONTS, saved.font, 'inter'),
    size: known(NOTES_SIZES, saved.size, 'normal'),
    width: known(NOTES_WIDTHS, saved.width, 'full'),
  }
}

function stored(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

const look = shallowRef(parsed(stored()))

/** How every Research Notes preview on this device looks. */
export const notesLook = readonly(look)

export function setNotesLook(change: Partial<NotesLook>): void {
  look.value = { ...look.value, ...change }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(look.value))
  } catch {
    /* The choice then lasts for this page. */
  }
}

window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY) look.value = parsed(event.newValue)
})
