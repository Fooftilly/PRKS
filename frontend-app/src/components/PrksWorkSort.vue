<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import PrksIcon from './PrksIcon.vue'
import PrksIconButton from './PrksIconButton.vue'
import { setWorkSort, usualSort, workSort, workSortFields, type WorkSortField, type WorkSortList } from './work-sort'

const props = defineProps<{ list: WorkSortList; count: number }>()

const sort = computed(() => workSort(props.list))
const field = computed({
  get: () => sort.value.field,
  set: (next: WorkSortField) => setWorkSort(props.list, usualSort(next)),
})

function fieldLabel(name: WorkSortField): string {
  switch (name) {
    case 'match': return t('components.fileOrder.match')
    case 'title': return t('components.fileOrder.title')
    case 'author': return t('components.fileOrder.author')
    case 'year': return t('components.fileOrder.year')
    case 'added': return t('components.fileOrder.added')
    case 'opened': return t('components.fileOrder.opened')
  }
}

const direction = computed(() => {
  const { field: name, descending } = sort.value
  if (name === 'title' || name === 'author') {
    return descending ? t('components.fileOrder.fromZ') : t('components.fileOrder.fromA')
  }
  return descending ? t('components.fileOrder.newestFirst') : t('components.fileOrder.oldestFirst')
})

function reverse(): void {
  setWorkSort(props.list, { field: sort.value.field, descending: !sort.value.descending })
}
</script>

<template>
  <div v-if="count > 1" class="prks-work-sort" data-prks-role="work-sort">
    <select v-model="field" class="prks-input prks-work-sort__field" :aria-label="t('components.fileOrder.label')" :title="t('components.fileOrder.label')">
      <option v-for="name in workSortFields(list)" :key="name" :value="name">{{ fieldLabel(name) }}</option>
    </select>
    <PrksIconButton
      v-if="field !== 'match'"
      :label="t('components.fileOrder.direction', { order: direction })"
      :title="t('components.fileOrder.direction', { order: direction })"
      @click="reverse"
    >
      <PrksIcon :name="sort.descending ? 'arrow-down' : 'arrow-up'" size="nav" />
    </PrksIconButton>
  </div>
</template>

<style scoped>
.prks-work-sort {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: var(--space-xs);
}
.prks-work-sort__field {
  width: auto;
  height: var(--control-height-md);
  padding-block: 0;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-work-sort__field { height: 44px; }
  .prks-work-sort .prks-icon-btn { width: 44px; height: 44px; }
}
</style>
