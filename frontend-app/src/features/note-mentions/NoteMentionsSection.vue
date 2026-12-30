<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import PrksButton from '../../components/PrksButton.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { useConnected } from '../../components/use-connected'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { noteName } from '../notes/view'
import { writtenHref, type NotePlace } from './jump'
import { onNoteMentionsChanged, readNoteMentions, type MentionedType } from './records'
import { snippetParts } from './snippet'

/**
 * "Mentioned in notes" on the page of a file, a person or a free Note: the
 * notes that link to it. Nothing links to it: no section.
 */
const props = defineProps<{
  type: MentionedType
  id: string
  name: string
  /** `card` fits the Work panel's cards. */
  variant?: 'section' | 'card'
}>()

const FIRST = 5
/** The index of a note that was just saved follows within a moment. */
const ASK_AGAIN_MS = 1500
const ASK_AGAIN_FOR_MS = 30_000

const client = prksQueryClient()
const queryKey = computed(() => prksQueryKeys.noteMentions.of(`${props.type}:${props.id}`))
let since = Date.now()

const query = useQuery(
  {
    queryKey,
    queryFn: ({ signal }) => readNoteMentions(props.type, props.id, signal),
    enabled: computed(() => !!props.id),
    // Another page can have changed a note since the last read.
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state }) =>
      state.data?.pending && Date.now() - since < ASK_AGAIN_FOR_MS ? ASK_AGAIN_MS : false,
  },
  client,
)

function readAgain(): void {
  since = Date.now()
  void client.cancelQueries({ queryKey: queryKey.value, exact: true }).then(() => query.refetch())
}
useConnected(readAgain)

let stop: (() => void) | undefined
onMounted(() => { stop = onNoteMentionsChanged(readAgain) })
onBeforeUnmount(() => stop?.())

const all = ref(false)
const list = ref<HTMLElement>()
async function showAll() {
  all.value = true
  await nextTick()
  list.value?.children[FIRST]?.querySelector('a')?.focus()
}
watch(() => props.id, () => { all.value = false })

const PAGES = { work: 'works', person: 'people', note: 'notes' } as const
const href = computed(() => `#/${PAGES[props.type]}/${encodeURIComponent(props.id)}`)
// The query keeps its last rows after a failed read, and they can be out of date.
const mentions = computed(() => (query.isError.value || !query.data.value ? [] : [
  ...query.data.value.notes.map((row) => ({ ...row, id: row.note_id, page: 'notes', title: noteName(row) })),
  ...query.data.value.mentions.map((row) => ({ ...row, id: row.work_id, page: 'works', title: row.title || row.work_id })),
]))
const notes = computed(() => (all.value ? mentions.value : mentions.value.slice(0, FIRST)).map((note) => {
  const seen = new Map<string, number>()
  return {
    id: note.id,
    title: note.title,
    href: `#/${note.page}/${encodeURIComponent(note.id)}`,
    places: note.occurrences.map((row) => {
      const parts = snippetParts(row, props.name)
      const link = writtenHref(parts?.marker ?? '', href.value)
      const nth = seen.get(link) ?? 0
      seen.set(link, nth + 1)
      const place: NotePlace | null = parts && { ownerId: note.id, marker: parts.marker, start: row.start, href: link, nth }
      return { start: row.start, parts, place: place ? JSON.stringify(place) : undefined }
    }),
  }
}))
const headingId = newDomId()
</script>

<template>
  <component
    :is="variant === 'card' ? 'div' : 'section'"
    v-if="mentions.length"
    :class="variant === 'card' ? 'doc-meta-card' : 'research-entity__section'"
    :role="variant === 'card' ? 'group' : undefined"
    :aria-labelledby="headingId"
    data-prks-note-mentions
  >
    <div v-if="variant === 'card'" class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('work.noteMentions.title') }}</h3>
      <span class="research-entity__section-count">{{ mentions.length }}</span>
    </div>
    <PrksResearchSectionHead v-else :title="t('work.noteMentions.title')" :heading-id="headingId" :count="mentions.length" />
    <ul ref="list" class="mentions">
      <li v-for="note in notes" :key="note.id">
        <a
          v-for="(place, index) in note.places"
          :key="place.start"
          class="mention"
          :href="note.href"
          :data-prks-note-place="place.place"
        >
          <strong v-if="index === 0">{{ note.title }}</strong>
          <span v-if="place.parts" class="mention-text">{{ place.parts.before }}<mark>{{ place.parts.link }}</mark>{{ place.parts.after }}</span>
        </a>
      </li>
    </ul>
    <PrksButton v-if="!all && mentions.length > FIRST" variant="ghost" size="sm" @click="showAll">
      {{ t('work.noteMentions.showAll', { count: mentions.length }) }}
    </PrksButton>
  </component>
</template>

<style scoped>
.mentions { margin: 0; padding: 0; list-style: none; }
li + li { border-top: 1px solid var(--border); }
.mention {
  display: grid;
  gap: var(--space-xs);
  padding: var(--space-sm);
  color: var(--text-primary);
  font-size: var(--text-md);
  line-height: 1.4;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.mention strong { color: var(--accent-text); }
.mention-text { color: var(--text-secondary); font-size: var(--text-sm); }
mark {
  color: var(--text-primary);
  background: var(--surface-selected);
  font-weight: var(--weight-semibold);
}
.mention:is(:hover, :focus-visible) { background: var(--accent-soft); }
.mention:focus-visible { outline-offset: -2px; }
@media (max-width: 900px), (any-pointer: coarse) {
  .mention { min-height: 44px; }
}
</style>
