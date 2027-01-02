<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { type MoreFile, readHighlights } from '../../api/more-files'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t, type LiveText } from '../../i18n'
import FileProblem from './FileProblem.vue'

const props = defineProps<{ workId: string; file: MoreFile }>()
const host = ref<HTMLElement | null>(null)
const failure = shallowRef<LiveText | null>(null)
const oldHighlights = ref(false)
type Viewer = NonNullable<Awaited<ReturnType<NonNullable<typeof window.prksMountPdfPreview>>>>
let viewer: Viewer | null = null
let closed = false

/** PRKS writes highlights into the bytes of the main file only, so a file that left that place can hold older ones. */
async function showHighlights(mounted: Viewer): Promise<void> {
  try {
    const saved = await readHighlights(props.workId, props.file.asset_id)
    if (closed || !saved.lag) return
    await window.prksReconcileViewerAnnotations!(mounted, saved.items, { knownAbsent: saved.deleted })
  } catch {
    oldHighlights.value = !closed
  }
}

async function open(): Promise<void> {
  failure.value = null
  oldHighlights.value = false
  try {
    const mounted = await window.prksMountPdfPreview!(host.value!, props.file.url, props.file.name)
    if (closed) mounted?.destroy?.()
    else {
      viewer = mounted
      if (mounted) await showHighlights(mounted)
    }
  } catch {
    failure.value = () => t('moreFiles.notRead')
  }
}
onMounted(open)
onBeforeUnmount(() => {
  closed = true
  try {
    viewer?.destroy?.()
  } catch { /* The viewer's own teardown; nothing here depends on it. */ }
})
</script>

<template>
  <FileProblem v-if="failure" :message="failure()" retry @again="open" />
  <PrksInlineMessage v-if="oldHighlights" tone="warning" status data-file-old-highlights>{{ t('moreFiles.oldHighlights') }}</PrksInlineMessage>
  <div v-show="!failure" ref="host" class="file-pdf" data-file-pdf></div>
</template>

<style scoped>
.file-pdf { position: relative; flex: 1 1 0; min-height: 0; }
</style>
