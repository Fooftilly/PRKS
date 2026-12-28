<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksIcon from '../components/PrksIcon.vue'
import { useAppChrome, type WorkLayout } from './chrome'
import { dialogOpen } from '../features/shortcuts/shortcuts'
import { t } from '../i18n'

const chrome = useAppChrome()
const current = computed(() => chrome.value.workLayout)
const announced = ref('')

const choices = computed<{ layout: WorkLayout; icon: string; label: string; title: string }[]>(() => [
  { layout: 'read', icon: 'file-text', label: t('shell.layout.read'), title: t('shell.layout.readTitle') },
  { layout: 'notes', icon: 'panel-right', label: t('shell.layout.notes'), title: t('shell.layout.notesTitle') },
  { layout: 'all', icon: 'columns-3', label: t('shell.layout.all'), title: t('shell.layout.allTitle') },
])

function choose(layout: WorkLayout): void {
  window.prksSetWorkLayout?.(layout)
}

function onKey(event: KeyboardEvent): void {
  if (event.key !== 'F8' || event.ctrlKey || event.metaKey || event.altKey) return
  if (event.defaultPrevented || event.repeat || dialogOpen()) return
  const layout = window.prksStepWorkLayout?.(event.shiftKey ? -1 : 1)
  if (!layout) return
  event.preventDefault()
  announced.value = choices.value.find((choice) => choice.layout === layout)?.label ?? ''
}

onMounted(() => document.addEventListener('keydown', onKey))
onBeforeUnmount(() => document.removeEventListener('keydown', onKey))
</script>

<template>
  <div
    v-if="current"
    id="prks-work-layout"
    class="prks-segmented prks-segmented--normal prks-work-layout"
    role="group"
    :aria-label="t('shell.layout.label')"
  >
    <button
      v-for="choice in choices"
      :key="choice.layout"
      type="button"
      class="prks-segmented__btn"
      :class="{ 'prks-segmented__btn--active': current === choice.layout }"
      :data-prks-layout="choice.layout"
      :aria-pressed="current === choice.layout"
      :aria-label="choice.label"
      :title="choice.title"
      @click="choose(choice.layout)"
    >
      <PrksIcon :name="choice.icon" size="sm" />
      <span class="prks-work-layout__label" aria-hidden="true">{{ choice.label }}</span>
    </button>
  </div>
  <span class="prks-sr-only" role="status">{{ announced }}</span>
</template>

<style scoped>
.prks-work-layout {
  flex: none;
  align-self: center;
  margin: 0 var(--space-xs);
}
.prks-work-layout .prks-segmented__btn {
  gap: var(--space-xs);
  padding: 0 var(--space-sm);
  white-space: nowrap;
}
@container prks-main (max-width: 1000px) {
  .prks-work-layout__label { display: none; }
}
@media (any-pointer: coarse) {
  .prks-work-layout .prks-segmented__btn { min-width: 44px; min-height: 44px; }
}
/* The menu of the tab strip has the layouts here. */
@media (max-width: 720px) {
  .prks-work-layout { display: none; }
}
</style>
