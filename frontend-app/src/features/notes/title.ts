import { computed, onBeforeUnmount, ref, type Ref } from 'vue'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { onAcceptedTitle, type NoteRecord } from './records'

const PAUSE_MS = 600
const AGAIN_MS = 500

interface Typed {
  value: string
  /** The title that the typing started from. */
  base: { readonly value: string; readonly revision: number }
  timer?: ReturnType<typeof setTimeout>
  saving: boolean
}

/** Titles that the queue of this device does not hold yet, by Note. They outlive the page that took them. */
const typed = new Map<string, Typed>()
/** The newest save of this page that the queue took, by Note, with the typing that it saved. */
const queued = new Map<string, { readonly opId: string; readonly entry: Typed }>()

/** What was typed after a save of this page starts from that save, never from a change of another device. */
onAcceptedTitle(({ opId, noteId, value, revision }) => {
  const own = queued.get(noteId)
  if (own?.opId !== opId) return
  queued.delete(noteId)
  for (const entry of [own.entry, typed.get(noteId)]) if (entry) entry.base = { value, revision }
})

const failed = ref<ReadonlyMap<string, string>>(new Map())

const guardKey = (id: string) => `note-title:${id}`

function setFailed(id: string, message: string): void {
  const next = new Map(failed.value)
  if (message) next.set(id, message)
  else next.delete(id)
  failed.value = next
}

async function save(id: string): Promise<void> {
  const entry = typed.get(id)
  if (!entry || entry.saving) return
  clearTimeout(entry.timer)
  entry.saving = true
  const { value } = entry
  try {
    if (!window.prksSaveNoteTitleDurably) throw new Error('Note editing is not available.')
    const op = await window.prksSaveNoteTitleDurably(id, value, entry.base)
    if (op) queued.set(id, { opId: op.op_id, entry })
    else queued.delete(id)
    setFailed(id, '')
    if (entry.value === value) {
      typed.delete(id)
      pageLeaveGuard().release(guardKey(id))
      return
    }
  } catch (error) {
    // The title before this one is on its way to the server.
    if ((error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode !== 'scope_busy') {
      setFailed(id, error instanceof Error ? error.message : String(error))
      return
    }
  } finally {
    entry.saving = false
  }
  entry.timer = setTimeout(() => void save(id), AGAIN_MS)
}

/** The title field of an open Note. It saves after a pause, on Enter, and when the page goes. */
export function useNoteTitle(note: Ref<NoteRecord | null | undefined>, title: Ref<string>) {
  const draft = ref<string | null>(null)
  /** The typing that the field shows. It keeps its base after its save, until the field shows the Note again. */
  let inField: Typed | null = null
  const id = () => note.value?.id ?? ''

  function type(value: string): void {
    const held = note.value
    if (!held) return
    draft.value = value
    const entry = typed.get(held.id) ?? inField ??
      { value, base: { value: held.title, revision: held.title_revision }, saving: false }
    inField = entry
    entry.value = value
    clearTimeout(entry.timer)
    if (!entry.saving) entry.timer = setTimeout(() => void save(held.id), PAUSE_MS)
    typed.set(held.id, entry)
    pageLeaveGuard().hold(guardKey(held.id), () => typed.has(held.id))
  }

  function finish(): void {
    void save(id())
    draft.value = null
    inField = null
  }

  const onPageHide = () => void save(id())
  window.addEventListener('pagehide', onPageHide)
  onBeforeUnmount(() => {
    window.removeEventListener('pagehide', onPageHide)
    void save(id())
  })

  return {
    /** The typed title, before its save. */
    shown: computed(() => draft.value ?? typed.get(id())?.value ?? title.value),
    error: computed(() => failed.value.get(id()) ?? ''),
    type,
    finish,
  }
}
