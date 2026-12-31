import { useQuery, type QueryClient } from '@tanstack/vue-query'
import { computed, readonly, ref } from 'vue'
import {
  closeNoteTemplateCreate, createNoteTemplate, deleteNoteTemplate, isNoteTemplateList, listNoteTemplates,
  NOTE_TEMPLATES_PATH, updateNoteTemplate, type NoteTemplate, type NoteTemplateInput,
} from '../../api/note-templates'
import { PrksApiError } from '../../api/http'
import { newRequestId } from '../../api/request-id'
import { requestFailureText } from '../../api/failure-text'
import { t, type LiveText } from '../../i18n'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'

const LIST_KEY = 'note-templates:index'

/** The user's templates; from this device's copy while PRKS does not answer. */
async function read(signal?: AbortSignal): Promise<NoteTemplate[]> {
  const readList = window.prksOfflineReadList
  if (!readList) return listNoteTemplates(signal)
  const answer = await readList(LIST_KEY, NOTE_TEMPLATES_PATH, {
    signal, domain: 'note-templates', preferCacheWhenOffline: true, validate: isNoteTemplateList,
  })
  if (answer.source === 'unavailable') throw new Error('No copy of the note templates.')
  return answer.value as NoteTemplate[]
}

export function useNoteTemplates(wanted: () => boolean = () => true, client: QueryClient = prksQueryClient()) {
  const query = useQuery({
    queryKey: prksQueryKeys.noteTemplates.all(), queryFn: ({ signal }) => read(signal), retry: false,
    enabled: wanted, staleTime: 60_000,
  }, client)
  return {
    templates: computed(() => query.data.value ?? []),
    failed: computed(() => query.isError.value),
    loading: computed(() => query.isPending.value),
    retry: () => query.refetch(),
  }
}

/** `change` puts the stored result into the list, which the next read can fail to bring. */
async function write<T>(
  run: () => Promise<T>, change: (list: NoteTemplate[], done: T) => NoteTemplate[], client: QueryClient,
): Promise<T> {
  const queryKey = prksQueryKeys.noteTemplates.all()
  const sent = navigator.onLine
  // The copy on this device can be older now. A read that fails must not show it again.
  const dropCopy = () => window.prksOfflineMarkNoteTemplatesChanged?.()
  try {
    const done = await run()
    dropCopy()
    await client.cancelQueries({ queryKey })
    client.setQueryData<NoteTemplate[]>(queryKey, (list) => list && change(list, done))
    return done
  } catch (error) {
    // A lost answer does not say that nothing was stored.
    const refused = error instanceof PrksApiError && error.status >= 400 && error.status < 500
    if (sent && !refused) dropCopy()
    throw error
  } finally {
    void client.invalidateQueries({ queryKey })
  }
}

/** PRKS stores a name with single spaces. */
const textOf = ({ name, body }: NoteTemplateInput) => JSON.stringify([name.trim().split(/\s+/).join(' '), body])

/**
 * Saves new templates. A create without an answer is settled before another text is sent: when it did
 * make a template, that template takes the new text. `startOver` begins a form for a further template,
 * and what an earlier form made then stays as it is.
 */
export function noteTemplateCreator(client: QueryClient = prksQueryClient()) {
  /** `input`: the create as it was sent, because its key stands for that text only. */
  let open: { input: string, key: string, earlierForm: boolean, changes: string[] } | null = null

  /** The template as this form left it, also when the answer to one of its changes was lost. */
  async function asLeft(made: NoteTemplate, changes: string[]): Promise<NoteTemplate> {
    if (!changes.length) return made
    const now = (await listNoteTemplates()).find(({ id }) => id === made.id)
    return now && changes.includes(textOf(now)) ? now : made
  }

  async function send(input: NoteTemplateInput): Promise<NoteTemplate> {
    const same = JSON.stringify([input.name, input.body])
    if (open && (open.input !== same || open.changes.length)) {
      const { key, earlierForm, changes } = open
      const made = await closeNoteTemplateCreate(key)
      if (made && !earlierForm) {
        const { revision } = await asLeft(made, changes)
        changes.push(textOf(input))
        return updateNoteTemplate(made.id, input, revision)
      }
      open = null
    }
    open ??= { input: same, key: newRequestId(), earlierForm: false, changes: [] }
    return createNoteTemplate(input, open.key)
  }

  async function create(input: NoteTemplateInput): Promise<NoteTemplate> {
    try {
      const made = await write(() => send(input),
        (list, one) => [...list.filter(({ id }) => id !== one.id), one], client)
      open = null
      return made
    } catch (error) {
      // The template was changed or deleted elsewhere: the next save makes one of its own.
      if (error instanceof PrksApiError && (error.status === 404 || error.code === 'revision_conflict')) open = null
      throw error
    }
  }
  return { create, startOver: () => { if (open) open = { ...open, earlierForm: true } } }
}

export const changeNoteTemplate = (
  held: NoteTemplate, input: NoteTemplateInput, client: QueryClient = prksQueryClient(),
) => write(() => updateNoteTemplate(held.id, input, held.revision),
  (list, changed) => list.map((one) => (one.id === changed.id ? changed : one)), client)

export const removeNoteTemplate = (id: string, client: QueryClient = prksQueryClient()) =>
  write(async () => {
    try {
      await deleteNoteTemplate(id)
    } catch (error) {
      if (!(error instanceof PrksApiError && error.status === 404)) throw error
    }
  }, (list) => list.filter((one) => one.id !== id), client)

export function templateFailure(error: unknown): LiveText {
  if (error instanceof PrksApiError && error.code === 'revision_conflict') {
    return () => t('work.notes.templates.changedElsewhere')
  }
  return requestFailureText(error, () => t('work.notes.templates.offline'))
}

const STORAGE_KEY = 'prks.ui.noteTemplates.builtIn'

function stored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

const offered = ref(stored())

/** Whether this browser offers the templates of PRKS. */
export const offersBuiltIn = readonly(offered)

export function setOffersBuiltIn(on: boolean): void {
  offered.value = on
  try {
    localStorage.setItem(STORAGE_KEY, on ? '1' : '0')
  } catch {
    /* The choice then lasts for this page. */
  }
}

window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY) offered.value = stored()
})
