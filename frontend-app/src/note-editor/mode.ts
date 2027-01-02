import type { NoteMode } from './types'

const STORAGE_KEY = 'prks.ui.notesMode'
const MODES: readonly NoteMode[] = ['live', 'source', 'preview']

/** How this device opens a note. */
export function savedMode(): NoteMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    return MODES.find((mode) => mode === saved) ?? 'live'
  } catch {
    return 'live'
  }
}

export function saveMode(mode: NoteMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    /* The choice then lasts for the open note. */
  }
}
