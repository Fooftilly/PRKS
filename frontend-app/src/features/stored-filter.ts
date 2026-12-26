import { ref, watch, type Ref } from 'vue'

export const PEOPLE_LIBRARY_FILTER_KEY = 'prks-people-library-filter'
export const CONCEPT_INDEX_FILTER_KEY = 'prks-concept-index-filter'
export const POSITION_INDEX_FILTER_KEY = 'prks-position-index-filter'
export const ARGUMENT_INDEX_FILTER_KEY = 'prks-argument-index-filter'
export const PROJECT_INDEX_FILTER_KEY = 'prks-project-index-filter'

/** The filter text of a list. The browser tab keeps it, so that the list has it again after another page. */
export function useStoredFilter(key: string): Ref<string> {
  const query = ref('')
  try {
    query.value = sessionStorage.getItem(key) || ''
  } catch {
    /* The browser blocks storage: the filter lasts as long as the list. */
  }
  watch(query, (value) => {
    try {
      sessionStorage.setItem(key, value)
    } catch {
      /* As above. */
    }
  })
  return query
}
