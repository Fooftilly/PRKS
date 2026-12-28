<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query'
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksState from '../../components/PrksState.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { effectiveProjectReferences, projectOperations, PROJECTS_READ_META, readProjectReferences, watchProjects } from '../projects/records'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { highlightMeanings } from '../work/highlight-meanings'
import HighlightCard from './HighlightCard.vue'
import {
  isLinked, linkedHighlights, noteMarkup, plainTextMarkup, scopeKey, type Highlight, type HighlightScope, type HighlightsRecord,
} from './model'
import type { HighlightQuery } from './records'
import { useHighlights } from './use-highlights'

/** One panel serves the page: for the note of a file, or for one text field of another record. */
const props = defineProps<{
  record: HighlightsRecord
  folderId: string
  visible: boolean
  note: string
  /** The name of the text field; empty for a note. */
  field: string
  plain: boolean
  /** Puts the text at the cursor. Answers why it could not, else nothing. */
  insert: (markup: string) => string
  open: (row: Highlight, event: MouseEvent) => void
  close: () => void
}>()

const domId = newDomId()
const active = computed(() => props.visible)
const words = ref('')
const meaning = ref('')

/* Each record starts at its project, else at its folder. A choice stays while the page is open. */
const workId = computed(() => (props.record.type === 'work' ? props.record.id : ''))
const recordKey = computed(() => `${props.record.type}:${props.record.id}`)
const chosen = reactive(new Map<string, string>())
watchProjects()
const waiting = projectOperations()
const referencesKey = computed(() => prksQueryKeys.projects.references(recordKey.value))
const takesLinks = computed(() => props.record.type !== 'project')
const references = useQuery({
  queryKey: referencesKey,
  queryFn: ({ signal }) => {
    const { type, id } = props.record
    return type === 'project' ? [] : readProjectReferences(type, id, signal)
  },
  enabled: computed(() => active.value && takesLinks.value),
  retry: false,
  staleTime: 0,
  // An old answer would first show the highlights of another scope.
  gcTime: 0,
  meta: PROJECTS_READ_META,
}, prksQueryClient())
const projects = computed(() => {
  const named = new Map<string, string>()
  const { type, id, name = '' } = props.record
  if (type === 'project') return named.set(id, name)
  for (const row of effectiveProjectReferences(references.data.value ?? [], type, id, waiting.value)) {
    named.set(row.project_id, row.project_title)
  }
  return named
})
const scopes = computed<{ scope: HighlightScope; name: string }[]>(() => [
  ...(workId.value ? [{ scope: { kind: 'work' as const, id: workId.value }, name: t('highlights.panel.scopeFile') }] : []),
  ...Array.from(projects.value, ([id, name]) => ({
    scope: { kind: 'project' as const, id },
    name: t('highlights.panel.scopeProject', { name }),
  })),
  ...(props.folderId ? [{ scope: { kind: 'folder' as const, id: props.folderId }, name: t('highlights.panel.scopeFolder') }] : []),
  { scope: { kind: 'library' }, name: t('highlights.panel.scopeLibrary') },
])
const scope = computed(() => {
  const picked = scopes.value.find(({ scope }) => scopeKey(scope) === chosen.get(recordKey.value))
  const start = scopes.value.find(({ scope }) => scope.kind === 'project')
    ?? scopes.value.find(({ scope }) => scope.kind === 'folder') ?? scopes.value[0]!
  return (picked ?? start).scope
})
const scopeChoice = computed({
  get: () => scopeKey(scope.value),
  set: (key: string) => { chosen.set(recordKey.value, key) },
})

const query = shallowRef<HighlightQuery | null>(null)
watch(() => [takesLinks.value && references.isPending.value, scopeKey(scope.value), words.value.trim(), meaning.value] as const, ([unknown, , typed, id]) => {
  if (unknown) {
    query.value = null
    return
  }
  const next = { scope: scope.value, words: typed, meaning: id }
  const now = query.value
  if (now && scopeKey(now.scope) === scopeKey(next.scope) && now.words === next.words && now.meaning === next.meaning) return
  query.value = next
}, { immediate: true })

const { phase, visible: rows, works, count, stored, unsent, hasMore, more, showMore, read } = useHighlights(query, active)
useConnected(() => {
  if (active.value && takesLinks.value) void references.refetch()
  void read()
})

const used = computed(() => linkedHighlights(props.note))
const searched = computed(() => !!words.value.trim() || !!meaning.value)
const onItsWay = computed(() => (searched.value ? 0 : (unsent.value.created.get(workId.value) ?? 0)))
const summary = computed(() => {
  if (phase.value !== 'ready') return ''
  return count.value ? t('highlights.panel.count', { count: count.value }) : ''
})
const empty = computed(() => {
  if (searched.value) return t('highlights.panel.noMatch')
  return t(scope.value.kind === 'work' ? 'highlights.panel.emptyFile' : 'highlights.panel.empty')
})

const list = ref<InstanceType<typeof HighlightCard>[]>([])
const root = ref<HTMLElement | null>(null)
const at = ref(0)
watch(rows, (now) => { at.value = Math.min(at.value, Math.max(0, now.length - 1)) })

function searchField(): HTMLInputElement | null {
  return root.value?.querySelector('input') ?? null
}
function card(index: number): InstanceType<typeof HighlightCard> | undefined {
  const row = rows.value[index]
  const element = row && root.value?.querySelectorAll('.highlight-card')[index]
  return list.value.find((each) => each.$el === element)
}
function goTo(index: number): void {
  at.value = index
  void nextTick(() => card(index)?.focus())
}
/** The list of a field is a layer of its own: Escape and Back close it before the form. */
function onEscape(event: KeyboardEvent): void {
  if (!props.field || event.defaultPrevented || event.isComposing) return
  event.preventDefault()
  props.close()
}
function onSearchKey(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' || event.isComposing || !rows.value.length) return
  event.preventDefault()
  goTo(0)
}
function onListKey(event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const last = rows.value.length - 1
  if (event.key === 'ArrowDown') goTo(Math.min(last, at.value + 1))
  else if (event.key === 'ArrowUp' && at.value === 0) searchField()?.focus()
  else if (event.key === 'ArrowUp') goTo(at.value - 1)
  else if (event.key === 'Home') goTo(0)
  else if (event.key === 'End') goTo(last)
  else return
  event.preventDefault()
}
async function onMore(): Promise<void> {
  const next = rows.value.length
  await showMore()
  if (rows.value.length > next) goTo(next)
}

const refused = ref({ key: '', reason: '' })
function onInsert(row: Highlight, withComment: boolean): void {
  const markup = props.plain ? plainTextMarkup : noteMarkup
  refused.value = { key: keyOf(row), reason: props.insert(markup(row, works.value.get(row.work_id), withComment)) }
}
watch(() => [recordKey.value, props.field], () => { refused.value = { key: '', reason: '' } })
function keyOf(row: Highlight): string {
  return `${row.work_id}\n${row.id}`
}

defineExpose({ focusSearch: () => searchField()?.focus() })
</script>

<template>
  <section
    ref="root"
    class="highlights-panel"
    :class="{ 'highlights-panel--field': field }"
    :aria-label="t('highlights.panel.title')"
    @keydown.esc="onEscape"
  >
    <div v-if="field" class="highlights-panel__head">
      <h2>{{ t('highlights.panel.forField', { field }) }}</h2>
      <PrksButton icon="x" variant="ghost" :compact-label="t('highlights.panel.close')" data-prks-role="highlights-close" @click="close" />
    </div>
    <div class="highlights-panel__find">
      <PrksNameFilter
        v-model="words"
        :input-id="`${domId}-search`"
        :label="t('highlights.panel.searchLabel')"
        :placeholder="t('highlights.panel.search')"
        :maxlength="200"
        @keydown="onSearchKey"
        @submit="rows.length === 1 && goTo(0)"
      />
      <div class="highlights-panel__menus">
        <select v-model="scopeChoice" class="prks-input" data-prks-role="highlights-scope" :aria-label="t('highlights.panel.scope')">
          <option v-for="each in scopes" :key="scopeKey(each.scope)" :value="scopeKey(each.scope)">{{ each.name }}</option>
        </select>
        <select v-model="meaning" class="prks-input" data-prks-role="highlights-meaning" :aria-label="t('highlights.panel.meaning')">
          <option value="">{{ t('highlights.panel.allMeanings') }}</option>
          <option v-for="each in highlightMeanings" :key="each.id" :value="each.id">{{ each.name }}</option>
        </select>
      </div>
    </div>
    <p class="meta-row highlights-panel__count" role="status">{{ summary }}</p>
    <PrksInlineMessage v-if="phase === 'ready' && stored">
      {{ t(stored === 'part' ? 'highlights.panel.storedPart' : 'highlights.panel.stored') }}
    </PrksInlineMessage>
    <PrksInlineMessage v-if="onItsWay" data-prks-role="highlights-waiting">
      {{ t('highlights.panel.waiting', { count: onItsWay }) }}
    </PrksInlineMessage>
    <PrksState v-if="phase === 'loading'" kind="loading" :message="t('common.status.loading')" />
    <PrksState v-else-if="phase === 'unavailable'" kind="empty" :message="t('highlights.panel.unavailable')" />
    <PrksState v-else-if="phase === 'failed'" kind="error" :message="t('highlights.panel.loadFailed')">
      <PrksButton size="sm" @click="read">{{ t('common.action.retry') }}</PrksButton>
    </PrksState>
    <PrksState v-else-if="!rows.length" kind="empty" :message="empty" />
    <template v-else>
      <ul class="highlights-panel__list" :aria-label="t('highlights.panel.list')" @keydown="onListKey">
        <HighlightCard
          v-for="(row, index) in rows"
          :key="keyOf(row)"
          ref="list"
          :row="row"
          :work="works.get(row.work_id)"
          :used="isLinked(used, row)"
          :current="index === at"
          :used-label="t(field ? 'highlights.panel.usedInText' : 'highlights.panel.used')"
          :failure="refused.key === keyOf(row) ? refused.reason : ''"
          @focusin="at = index"
          @open="open(row, $event)"
          @insert="onInsert(row, $event)"
        />
      </ul>
      <div v-if="hasMore" class="highlights-panel__more">
        <PrksButton size="sm" :busy="more === 'busy'" :busy-label="t('common.status.loading')" data-prks-role="highlights-more" @click="onMore">
          {{ t('highlights.panel.more') }}
        </PrksButton>
        <PrksInlineMessage v-if="more === 'failed'" tone="error" status>{{ t('highlights.panel.moreFailed') }}</PrksInlineMessage>
      </div>
    </template>
  </section>
</template>

<style scoped>
.highlights-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
}
.highlights-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
  min-height: var(--control-height-lg);
  padding: var(--space-xs) var(--space-xs) 0 var(--space-md);
}
.highlights-panel__head h2 { margin: 0; font-size: var(--text-md); overflow-wrap: anywhere; }
/* A drawer has its own close button in this corner. */
:global(.prks-right-panel-open .highlights-panel__head .prks-btn) { visibility: hidden; }
.highlights-panel__head + .highlights-panel__find { padding-top: var(--space-xs); }
.highlights-panel__find {
  position: sticky;
  z-index: 1;
  top: 0;
  display: grid;
  gap: var(--space-sm);
  padding: var(--space-md) var(--space-md) var(--space-sm);
  border-bottom: 1px solid var(--border);
  background: var(--panel-bg);
}
.highlights-panel__menus {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-sm);
}
.highlights-panel__menus select { width: 100%; min-width: 0; text-overflow: ellipsis; }
.highlights-panel__count { margin: 0; padding: 0 var(--space-md); }
.highlights-panel__count:empty { position: absolute; }
.highlights-panel > .prks-inline-message { margin: 0 var(--space-md); }
.highlights-panel__list {
  margin: 0;
  padding: 0;
  border-top: 1px solid var(--border);
  list-style: none;
}
.highlights-panel__more { padding: 0 var(--space-md) var(--space-lg); }
</style>
