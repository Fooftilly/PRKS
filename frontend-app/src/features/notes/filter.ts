import { ref, watch, type Ref } from 'vue'
import { useNoteSearch, type NoteRow } from './records'
import { matchesNote } from './view'

/** The filter of a list of Notes: what this device knows, and what the server finds in the whole texts. */
export function useNoteFilter() {
  const query = ref('')
  const { found, failed } = useNoteSearch(query)
  return {
    failed,
    filter: (notes: readonly NoteRow[], text: string) => notes.filter((note) => matchesNote(note, text, found.value)),
    follow: (text: Ref<string>) => watch(text, (value) => { query.value = value }, { immediate: true }),
  }
}
