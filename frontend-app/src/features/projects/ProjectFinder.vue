<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { t } from '../../i18n'
import { nameFilterKey } from '../name-filter'
import type { ProjectMatch } from './find'
import { projectEditorDomId } from './view'

const props = defineProps<{ results: ProjectMatch[]; returnIndex: number }>()
const query = defineModel<string>({ required: true })
const emit = defineEmits<{ choose: [key: string]; close: [] }>()
const panel = ref<HTMLElement>()
const inputId = projectEditorDomId('find')
const pageSize = 20
const limit = ref(Math.max(pageSize, props.returnIndex + 1))
watch(query, () => { limit.value = pageSize })

onMounted(() => {
  const from = panel.value?.querySelectorAll<HTMLElement>('[data-project-find-result]')[props.returnIndex]
  if (from) {
    from.focus({ preventScroll: true })
    from.scrollIntoView?.({ block: 'center' })
    return
  }
  panel.value?.querySelector('input')?.focus({ preventScroll: true })
  panel.value?.scrollIntoView?.({ block: 'start' })
})

function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (query.value) {
      query.value = ''
      panel.value?.querySelector('input')?.focus()
    } else {
      emit('close')
    }
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const rows = Array.from(panel.value!.querySelectorAll<HTMLElement>('input, [data-project-find-result], [data-find-more]'))
  const index = rows.indexOf(event.target as HTMLElement)
  if (index < 0) return
  event.preventDefault()
  rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
}

async function showMore() {
  const next = limit.value
  limit.value += pageSize
  await nextTick()
  panel.value?.querySelectorAll<HTMLElement>('[data-project-find-result]')[next]?.focus()
}

// A folded match can cover part of an expanded character (ß → ss).
// Map both ends to whole characters in the displayed spelling.
function highlight(text: string) {
  const key = nameFilterKey(text)
  const needle = nameFilterKey(query.value)
  const at = key.indexOf(needle)
  if (!needle || at < 0) return [text]
  let start = at
  let end = at + needle.length
  if (key.length !== text.length) {
    let offset = 0
    start = end = 0
    for (const char of text) {
      offset += char === ' ' ? 1 : nameFilterKey(char).length
      end += char.length
      if (offset <= at) start = end
      if (offset >= at + needle.length) break
    }
  }
  return [text.slice(0, start), text.slice(start, end), text.slice(end)]
}

function first() {
  if (props.results.length) emit('choose', props.results[0].key)
}
</script>

<template>
  <div ref="panel" data-project-find role="search" :aria-label="t('projects.find.open')" @keydown="navigate">
    <div class="find-controls">
      <PrksIconButton :title="t('common.action.close')" :label="t('common.action.close')" @click="emit('close')">
        <PrksIcon name="chevron-left" size="nav" />
      </PrksIconButton>
      <PrksNameFilter
        v-model="query"
        :input-id="inputId"
        :label="t('projects.find.open')"
        :placeholder="t('projects.find.placeholder')"
        @submit="first"
      />
    </div>
    <div role="status" class="meta-row">
      <template v-if="query.trim()">
        {{ results.length ? t('projects.find.count', { count: results.length }) : t('common.noResults') }}
      </template>
    </div>
    <PrksButton
      v-for="result in results.slice(0, limit)"
      :key="result.key"
      data-project-find-result
      variant="ghost"
      @click="emit('choose', result.key)"
    >
      <PrksIcon :name="result.icon" size="nav" />
      <span class="find-text">
        <span class="find-context">{{ result.context }}</span>
        <span v-for="(line, index) in [result.title, result.excerpt].filter(Boolean)" :key="index" :class="{ 'find-title': !index }">
          <template v-for="(part, i) in highlight(line)" :key="i"><mark v-if="i === 1">{{ part }}</mark><template v-else>{{ part }}</template></template>
        </span>
      </span>
      <PrksIcon name="arrow-down" size="nav" />
    </PrksButton>
    <PrksButton v-if="results.length > limit" data-find-more @click="showMore">
      {{ t('projects.find.more') }}
    </PrksButton>
  </div>
</template>

<style scoped>
[data-project-find] {
  margin-bottom: var(--space-md);
  scroll-margin-top: 7rem;
  border-bottom: 1px solid var(--border);
  padding-inline: var(--space-xs);
}
.find-controls {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: var(--space-sm);
}
.find-controls :deep(input) { width: 100%; min-width: 0; }
.meta-row { margin-block: var(--space-sm); }
.prks-btn[data-project-find-result] {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  width: 100%;
  padding: var(--space-sm);
  gap: var(--space-sm);
  text-align: start;
  font-weight: normal;
  line-height: 1.4;
  white-space: normal;
  border-top: 1px solid var(--border);
  scroll-margin-block: 7rem;
}
.find-text { display: grid; gap: var(--space-xs); overflow-wrap: anywhere; }
.find-title { font-weight: var(--weight-semibold); }
mark { color: var(--accent-text); background: var(--accent-soft); font-weight: var(--weight-semibold); }
.find-context {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
[data-project-find-result] :deep(svg) { color: var(--accent-text); }
@media (pointer: coarse), (max-width: 900px) {
  .find-controls :deep(input) { min-height: 44px; font-size: max(1rem, 16px); }
  .find-controls :deep(button) { width: 44px; height: 44px; }
}
</style>
