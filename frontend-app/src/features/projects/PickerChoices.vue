<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { keyHas, nameFilterKey, spelledFirst } from '../name-filter'
import { projectEditorDomId } from './view'
import { t } from '../../i18n'

export interface Choice {
  label: string
  detail?: string
  actions: { label: string; icon?: string; select: () => void }[]
}

export interface ChoiceList {
  rows: Choice[]
  notice?: string
}

const props = defineProps<{ label: string; parent: string; load: () => Promise<ChoiceList> }>()
const trigger = ref<InstanceType<typeof PrksButton> | null>(null)
const filterId = projectEditorDomId('choice-search')
const notice = ref('')
const expanded = ref(false)
const loading = ref(false)
const failed = ref(false)
const term = ref('')
const limit = ref(40)
const rows = shallowRef<Choice[]>([])
const results = computed(() => {
  if (!term.value.trim()) return rows.value
  const needle = nameFilterKey(term.value)
  const matches = rows.value.filter((row) => keyHas(nameFilterKey(row.label + ' ' + (row.detail ?? '')), needle))
  return spelledFirst(matches, term.value, (row) => row.label)
})
// One live region stays mounted while the list is open: a region inserted
// together with its text is not announced by every screen reader.
const status = computed(() => {
  if (loading.value) return t('common.status.loading')
  if (failed.value) return ''
  const empty = results.value.length ? '' : rows.value.length ? t('common.noResults') : t('projects.noChoices')
  return [notice.value, empty].filter(Boolean).join(' ')
})

function toggle(): void {
  expanded.value = !expanded.value
  term.value = ''
  limit.value = 40
  if (expanded.value) void loadChoices()
  void nextTick(() => trigger.value?.focus())
}

function escape(event: KeyboardEvent): void {
  if (!expanded.value || event.isComposing || event.defaultPrevented) return
  event.preventDefault()
  event.stopPropagation()
  toggle()
}

async function loadChoices(): Promise<void> {
  if (loading.value) return
  if (failed.value) trigger.value?.focus()
  loading.value = true
  failed.value = false
  try {
    const result = await props.load()
    rows.value = result.rows
    notice.value = result.notice ?? ''
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <PrksButton
    ref="trigger"
    class="choice-toggle"
    :icon="expanded ? 'arrow-left' : undefined"
    :aria-expanded="expanded"
    :aria-label="(expanded ? t('common.action.back') : label) + ' · ' + parent"
    @keydown.esc="escape"
    @click="toggle"
  >
    {{ expanded ? t('common.action.back') : label }}
  </PrksButton>
  <strong v-if="expanded" class="choice-parent">{{ parent }}</strong>
  <div v-if="expanded" class="picker-choices" @keydown.esc="escape">
    <p class="choice-status" role="status">{{ status }}</p>
    <div v-if="failed" class="choice-retry">
      <span role="alert">{{ t('projects.readFailed') }}</span>
      <PrksButton icon="refresh-cw" @click="loadChoices">{{ t('common.action.retry') }}</PrksButton>
    </div>
    <template v-else-if="!loading">
      <PrksNameFilter
        v-if="rows.length > 4"
        v-model="term"
        :input-id="filterId"
        :label="label"
        :placeholder="t('work.notes.pickerSearch')"
      />
      <div v-for="(row, i) in results.slice(0, limit)" :key="i" class="choice-row">
        <strong>{{ row.label }}</strong>
        <p v-if="row.detail">{{ row.detail }}</p>
        <div class="choice-actions" :class="{ 'choice-actions--grid': row.actions.length > 1 }" role="group" :aria-label="row.label">
          <PrksButton v-for="action in row.actions" :key="action.label" :icon="action.icon" @click="action.select">
            {{ action.label }}
          </PrksButton>
        </div>
      </div>
      <PrksButton v-if="results.length > limit" @click="limit += 40">{{ t('common.action.loadMore') }}</PrksButton>
    </template>
  </div>
</template>

<style scoped>
.choice-toggle {
  white-space: normal;
  overflow-wrap: anywhere;
}
.choice-toggle:focus-visible { outline-offset: -2px; }
.choice-parent { overflow-wrap: anywhere; }
.choice-retry {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--space-sm);
}
.picker-choices :deep(.prks-input) {
  width: 100%;
  background: var(--surface);
}
.picker-choices {
  grid-column: 1 / -1;
  container: picker-choices / inline-size;
  overflow: auto;
  overscroll-behavior: contain;
  min-width: 0;
  padding: var(--space-sm);
  background: var(--surface-muted);
  overflow-wrap: anywhere;
}
.picker-choices > p { margin-block: var(--space-sm); }
.picker-choices > .choice-status:empty { margin: 0; }
.choice-row {
  display: grid;
  gap: var(--space-sm);
  padding-block: var(--space-md);
  border-bottom: 1px solid var(--border);
}
.choice-row:last-child { border-bottom: 0; }
.choice-actions { display: flex; }
.choice-actions--grid {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: var(--space-xs);
}
.choice-actions .prks-btn {
  min-width: 0;
  padding-inline: var(--space-xs);
  white-space: normal;
  overflow-wrap: anywhere;
  background: var(--surface);
}
.choice-actions .prks-btn:hover { background: var(--hover-overlay); }
@media (max-width: 900px), (any-pointer: coarse) {
  .choice-toggle,
  .choice-retry .prks-btn,
  .choice-actions .prks-btn { min-height: 44px; }
  .picker-choices :deep(.prks-input) {
    min-height: 44px;
    font-size: max(1rem, 16px);
  }
  .picker-choices :deep(.prks-icon-btn) {
    width: 44px;
    height: 44px;
  }
}
@container picker-choices (max-width: 27rem) {
  .choice-actions--grid .prks-btn {
    flex-direction: column;
    gap: var(--space-xs);
    font-size: var(--text-xs);
    padding-block: var(--space-xs);
  }
}
@container picker-choices (max-width: 16rem) {
  .choice-actions--grid {
    grid-auto-flow: row;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.choice-row > p { max-height: 8em; overflow: auto; }
</style>
