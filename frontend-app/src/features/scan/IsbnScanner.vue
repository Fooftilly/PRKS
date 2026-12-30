<script setup lang="ts">
/** The camera as the source of an ISBN (#2345). It runs only while this component is shown. */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t, type PlainMessageKey } from '../../i18n'
import { openCamera, readIsbn, ScanError, type ScanProblem } from './reader'

const emit = defineEmits<{ scanned: [isbn: string]; close: [] }>()

const PROBLEMS: Record<ScanProblem, PlainMessageKey> = {
  denied: 'scan.denied',
  none: 'scan.noCamera',
  insecure: 'scan.insecure',
  reader: 'scan.noReader',
}

const video = ref<HTMLVideoElement | null>(null)
const stop = ref<InstanceType<typeof PrksButton> | null>(null)
const problem = ref<ScanProblem | null>(null)
const live = ref(false)
const ended = new AbortController()
let stream: MediaStream | null = null

function release(): void {
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
}

async function scan(): Promise<void> {
  try {
    const camera = await openCamera()
    if (ended.signal.aborted) {
      camera.getTracks().forEach((track) => track.stop())
      return
    }
    stream = camera
    const view = video.value
    if (!view) return
    view.srcObject = camera
    await view.play()
    live.value = true
    const isbn = await readIsbn(view, ended.signal)
    if (isbn) emit('scanned', isbn)
  } catch (error) {
    if (!ended.signal.aborted) problem.value = error instanceof ScanError ? error.problem : 'none'
  } finally {
    release()
    live.value = false
  }
}

onMounted(() => {
  stop.value?.focus()
  void scan()
})
onBeforeUnmount(() => {
  ended.abort()
  release()
})
</script>

<template>
  <div class="isbn-scanner" role="group" :aria-label="t('scan.label')" data-isbn-scanner>
    <PrksInlineMessage v-if="problem" tone="warning" status :data-scan-problem="problem">{{ t(PROBLEMS[problem]) }} {{ t('scan.typeInstead') }}</PrksInlineMessage>
    <template v-else>
      <div class="isbn-scanner__view">
        <video ref="video" playsinline muted aria-hidden="true"></video>
        <span v-if="live" class="isbn-scanner__frame" aria-hidden="true"></span>
      </div>
      <p class="prks-field__help" role="status">{{ live ? t('scan.hold') : t('scan.starting') }}</p>
    </template>
    <PrksButton ref="stop" size="sm" icon="x" @click="emit('close')">{{ problem ? t('common.action.close') : t('scan.stop') }}</PrksButton>
  </div>
</template>

<style scoped>
.isbn-scanner {
  display: grid;
  justify-items: start;
  gap: var(--space-xs);
  margin-bottom: var(--space-xs);
}
.isbn-scanner__view {
  position: relative;
  width: 100%;
  max-width: 30rem;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border: 1px solid var(--border);
  background: #000;
}
.isbn-scanner video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.isbn-scanner__frame {
  position: absolute;
  inset: 22% 12%;
  border: 2px solid #fff;
  outline: 100vmax solid rgb(0 0 0 / 35%);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .isbn-scanner > :deep(.prks-btn) { min-height: 44px; }
}
</style>
