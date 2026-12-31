<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { MoreFile } from '../../api/more-files'
import { t, type LiveText } from '../../i18n'
import FileProblem from './FileProblem.vue'

const props = defineProps<{ file: MoreFile }>()
const host = ref<HTMLElement | null>(null)
const failure = shallowRef<LiveText | null>(null)
type Viewer = Awaited<ReturnType<NonNullable<typeof window.prksMountPdfPreview>>>
let viewer: Viewer | null = null
let closed = false

async function open(): Promise<void> {
  failure.value = null
  try {
    const mounted = await window.prksMountPdfPreview!(host.value!, props.file.url, props.file.name)
    if (closed) mounted?.destroy?.()
    else viewer = mounted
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
  <div v-show="!failure" ref="host" class="file-pdf" data-file-pdf></div>
</template>

<style scoped>
.file-pdf { position: relative; flex: 1 1 0; min-height: 0; }
</style>
