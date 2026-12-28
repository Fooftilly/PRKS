<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import PrksWorkSort from './PrksWorkSort.vue'
import type { WorkSortList } from './work-sort'

const props = defineProps<{ modeId: string; generation: number; sortList: WorkSortList; count: number }>()
const modeHost = ref<HTMLElement | null>(null)

// The shared preference updates mounted collections in place. Only rebuild the
// toggle on a new snapshot, leaving the selection controller's button intact.
function paintMode(): void {
  const host = modeHost.value
  if (!host) return
  host.innerHTML = window.prksWorkBrowseModeToggleHtml?.(props.modeId) ?? ''
  window.prksBindWorkBrowseMode?.(host)
}

onMounted(paintMode)
watch(() => props.generation, paintMode, { flush: 'post' })
</script>

<template>
  <PrksWorkSort :list="sortList" :count="count" />
  <div ref="modeHost" class="work-html-slot"></div>
  <div data-prks-work-selection-host></div>
</template>
