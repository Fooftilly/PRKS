<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { useNoteFilter } from './filter'
import { noteHref } from './intents'
import { useNotesList } from './records'
import { noteChanged, noteName } from './view'

/** The other Notes beside the open one, where the page has room for both. */
const props = defineProps<{ noteId: string }>()

const { notes, retry } = useNotesList()
useConnected(retry)
const { filter, follow } = useNoteFilter()
const query = ref('')
follow(query)
const shown = computed(() => filter(notes.value, query.value))

const searchId = newDomId()
const list = ref<HTMLElement | null>(null)

function openSingle(): void {
  if (query.value.trim() && shown.value.length === 1) list.value?.querySelector('a')?.click()
}

const showOpen = watch(notes, async (rows) => {
  if (!rows.some((row) => row.id === props.noteId)) return
  await nextTick()
  const box = list.value
  const open = box?.querySelector<HTMLElement>('[aria-current]')
  if (box && open) box.scrollTop = open.offsetTop - box.offsetTop - box.clientHeight / 2
  showOpen()
}, { flush: 'post' })
</script>

<template>
  <nav class="notes-side" :aria-label="t('notes.detail.list')">
    <PrksNameFilter
      v-model="query"
      :input-id="searchId"
      :placeholder="t('notes.index.search')"
      :label="t('notes.index.search')"
      @submit="openSingle"
    />
    <div ref="list" class="notes-side__list">
      <PrksResearchRow
        v-for="note in shown"
        :key="note.id"
        :href="noteHref(note.id)"
        :title="noteName(note)"
        :meta="[noteChanged(note)]"
        :aria-current="note.id === noteId ? 'page' : undefined"
      />
      <p v-if="query.trim() && !shown.length" class="meta-row">{{ t('notes.index.noMatch', { query: query.trim() }) }}</p>
    </div>
  </nav>
</template>

<style scoped>
.notes-side {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
  min-width: 0;
  min-height: 0;
}
.notes-side__list {
  overflow-y: auto;
  min-height: 0;
  border-top: 1px solid var(--border);
}
.notes-side__list :deep([aria-current]) { background: var(--surface-selected); }
.notes-side__list :deep(a:focus-visible) { outline-offset: -2px; }
</style>
