<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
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
const notice = ref('')
const expanded = ref(false)
const loading = ref(false)
const failed = ref(false)
const term = ref('')
const limit = ref(40)
const rows = shallowRef<Choice[]>([])
const results = computed(() => rows.value.filter((row) =>
  (row.label + ' ' + (row.detail ?? '')).toLocaleLowerCase().includes(term.value.trim().toLocaleLowerCase()),
))

async function toggle(): Promise<void> {
  expanded.value = !expanded.value
  if (!expanded.value || loading.value) return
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
  <PrksButton :aria-expanded="expanded" :aria-label="label + ' · ' + parent" @click="toggle">{{ label }}</PrksButton>
  <div v-if="expanded" class="picker-choices">
    <p v-if="loading" role="status">{{ t('common.status.loading') }}</p>
    <p v-else-if="failed" role="alert">{{ t('projects.readFailed') }}</p>
    <template v-else>
      <p v-if="notice" role="status">{{ notice }}</p>
      <input v-if="rows.length > 4" v-model="term" type="search" class="prks-input" :aria-label="label" :placeholder="t('work.notes.pickerSearch')">
      <p v-if="!results.length" role="status">{{ t('projects.noChoices') }}</p>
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
.picker-choices {
  grid-column: 1 / -1;
  container: picker-choices / inline-size;
  min-width: 0;
  padding: var(--space-sm);
  background: var(--surface-muted);
  overflow-wrap: anywhere;
}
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
  .choice-actions .prks-btn { min-height: 44px; }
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
