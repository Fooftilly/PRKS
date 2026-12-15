<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'

const props = defineProps<{ modeId: string; generation: number }>()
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
  <div class="prks-page-header page-header prks-work-browse-header">
    <slot name="context" />
    <div class="page-header__title-row">
      <div class="prks-work-browse-header__heading">
        <slot />
      </div>
      <div class="page-header__actions">
        <div ref="modeHost" class="work-html-slot"></div>
        <div data-prks-work-selection-host></div>
      </div>
    </div>
  </div>
</template>
