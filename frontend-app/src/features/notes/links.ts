import { onBeforeUnmount, shallowRef, watch, type ShallowRef } from 'vue'
import type { NoteText } from '../../note-editor/types'

/** The part of the editor that the page of a Note uses. */
export interface PaneEditor {
  value(): string
  readonly codemirror: Pick<NoteText, 'focus'> & {
    on(event: 'change', heard: () => void): void
    off(event: 'change', heard: () => void): void
  }
}

export interface NoteLink {
  readonly type: string
  readonly href: string
  readonly name: string
}

const PAUSE_MS = 400

/** The records that the text in the editor links to. It follows the typing. */
export function useNoteLinks(owner: object, editor: ShallowRef<PaneEditor | null>) {
  const links = shallowRef<readonly NoteLink[]>([])
  let timer: ReturnType<typeof setTimeout> | undefined
  const read = () => {
    const text = editor.value?.value()
    if (text !== undefined) links.value = window.prksLinksOfNoteText?.(owner, text) ?? []
  }
  const later = () => {
    clearTimeout(timer)
    timer = setTimeout(read, PAUSE_MS)
  }
  watch(editor, (now, before) => {
    before?.codemirror.off('change', later)
    now?.codemirror.on('change', later)
    read()
  }, { immediate: true })
  onBeforeUnmount(() => {
    clearTimeout(timer)
    editor.value?.codemirror.off('change', later)
  })
  /** `read` also after the editor learned of a Concept that the save made. */
  return { links, read }
}
