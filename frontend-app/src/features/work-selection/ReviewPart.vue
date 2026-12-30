<script setup lang="ts">
import { computed, reactive, ref, useTemplateRef } from 'vue'
import { t } from '../../i18n'
import { nameFilterKey, nameMatches } from '../name-filter'
import ChoiceSearch from './ChoiceSearch.vue'
import { filesText, selection, type SheetPart } from './selection'

const known = window.prksWorkSelectionFiles?.()
const files = selection.value.ids.map((id) => {
  const file = known?.get(id)
  return {
    id,
    title: file?.title ?? id,
    meta: file?.meta ?? '',
    note: !file ? t('bulk.unavailableFile') : file.shown ? '' : t('bulk.hiddenFile'),
    key: nameFilterKey(`${file?.title ?? id} ${file?.meta ?? ''}`),
  }
})
const left = reactive(new Set<string>())
const query = ref('')
const list = useTemplateRef<HTMLElement>('list')
const found = computed(() => {
  const needle = nameFilterKey(query.value)
  return files.filter(({ key }) => nameMatches(key, needle))
})

function find(text: string): void {
  query.value = text
  if (list.value) list.value.scrollTop = 0
}

function mark(id: string, on: boolean): void {
  if (on) left.delete(id)
  else left.add(id)
}

defineExpose<SheetPart>({
  ready: true,
  get applyLabel() {
    const kept = selection.value.ids.filter((id) => !left.has(id)).length
    return kept ? t('bulk.keepFiles', { files: filesText(kept) }) : t('bulk.clearSelection')
  },
  apply() {
    window.prksWorkSelectionDrop?.([...left])
    window.prksWorkSelectionCloseSheet?.()
  },
})
</script>

<template>
  <ChoiceSearch
    v-if="files.length > 5"
    :model-value="query"
    :label="t('bulk.findFiles')"
    :found="found.length ? filesText(found.length) : t('folders.recent.noMatch')"
    @update:model-value="find"
  />
  <div ref="list" class="prks-bulk-choice-list prks-bulk-files" :class="{ 'prks-bulk-choice-list--long': files.length > 5 }">
    <label v-for="file in found" :key="file.id" class="prks-bulk-choice prks-bulk-file">
      <input
        type="checkbox"
        name="prks-bulk-file"
        :value="file.id"
        :checked="!left.has(file.id)"
        @change="mark(file.id, ($event.target as HTMLInputElement).checked)"
      >
      <span>
        <span class="prks-bulk-file__name">{{ file.title }}</span>
        <span v-if="file.meta" class="prks-bulk-file__meta">{{ file.meta }}</span>
        <span v-if="file.note" class="prks-bulk-file__note">{{ file.note }}</span>
      </span>
    </label>
  </div>
</template>
