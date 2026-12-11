<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { t } from '../../i18n'

export interface Choice {
  label: string
  detail?: string
  actions: { label: string; select: () => void }[]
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
        <div class="prks-toolbar">
          <PrksButton v-for="action in row.actions" :key="action.label" @click="action.select">{{ action.label }}</PrksButton>
        </div>
      </div>
      <PrksButton v-if="results.length > limit" @click="limit += 40">{{ t('common.action.loadMore') }}</PrksButton>
    </template>
  </div>
</template>

<style scoped>
.picker-choices {
  grid-column: 1 / -1;
  padding: var(--space-md);
  background: var(--surface-muted);
  overflow-wrap: anywhere;
}
.choice-row { padding-block: var(--space-sm); border-bottom: 1px solid var(--border); }
.choice-row > p { max-height: 8em; overflow: auto; }
</style>
