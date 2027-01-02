<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { addQueuedPdf, addWorkPdf } from '../../../api/work-pdf'
import { navLinkLabel, PROCESSING_LINK } from '../../../app-shell/catalog'
import PrksButton from '../../../components/PrksButton.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import PrksPictureState from '../../../components/PrksPictureState.vue'
import { t } from '../../../i18n'
import LibraryAddress from '../../pictures/LibraryAddress.vue'
import { triedManifests } from '../../pictures/tried-manifests'
import QueuedPdfPicker from './QueuedPdfPicker.vue'
import { managedPdfChanged } from '../managed-pdf-changed'
import SaveCopy from './SaveCopy.vue'
import { pickedFile, usePdfFile } from './use-pdf-file'

/** The reading area of a Work without a file: add its PDF here. */
const props = defineProps<{
  workId: string
  /** Says that the file is on paper, and where. */
  paper: string
  webPage?: string
}>()

const root = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)
const queueButton = ref<InstanceType<typeof PrksButton> | null>(null)
const queue = ref<InstanceType<typeof QueuedPdfPicker> | null>(null)
const copy = ref<InstanceType<typeof SaveCopy> | null>(null)
const choosing = ref(false)
const fromLibrary = ref(triedManifests.has(props.workId))
const dragging = ref(false)
let dragDepth = 0
const { blocked, working, failure, change, reload } = usePdfFile(() => props.workId, root, () => '')

async function add(file: File | null): Promise<void> {
  if (file && await change('add', () => addWorkPdf(props.workId, file))) reload()
}

async function addQueued(itemId: string, revision: number): Promise<void> {
  const added = await change('queue', () => addQueuedPdf(props.workId, itemId, revision))
  void window.prksRefreshProcessingNavBadge?.()
  if (added) reload()
  else void queue.value?.load()
}

function added(workId: string): void {
  managedPdfChanged(workId)
  if (workId === props.workId) reload()
}

function closeQueue(): void {
  choosing.value = false
  void nextTick(() => queueButton.value?.focus())
}

function dragEnter(event: DragEvent): void {
  if (blocked.value || !event.dataTransfer?.types.includes('Files')) return
  dragDepth += 1
  dragging.value = true
}

function dragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragging.value = false
}

function dropped(event: DragEvent): void {
  dragDepth = 0
  dragging.value = false
  const file = event.dataTransfer?.files?.[0] ?? null
  if (!copy.value?.take(file)) void add(file)
}
</script>

<template>
  <div
    ref="root"
    class="work-pdf-state"
    :class="{ 'work-pdf-state--drop': dragging }"
    data-prks-work-pdf-empty
    @dragenter.prevent="dragEnter"
    @dragover.prevent
    @dragleave="dragLeave"
    @drop.prevent="dropped"
  >
    <PrksPictureState picture="page-place" :heading="paper || t('work.pdfFile.none')" :message="blocked || t('work.pdfFile.noneHint')">
      <template v-if="!blocked">
        <PrksButton
          variant="primary" :busy="working === 'add'" :busy-label="t('common.status.uploading')" :disabled="!!working"
          data-prks-add-pdf @click="picker?.click()"
        >{{ t('work.pdfFile.add') }}</PrksButton>
        <PrksButton
          ref="queueButton" :busy="working === 'queue'" :busy-label="t('work.pdfFile.adding')" :disabled="!!working"
          :aria-expanded="choosing" data-prks-queued-pdf @click="choosing = !choosing"
        >{{ navLinkLabel(PROCESSING_LINK) }}</PrksButton>
        <PrksButton :aria-expanded="fromLibrary" :disabled="!!working" data-prks-from-library @click="fromLibrary = !fromLibrary">{{ t('pictures.library.address') }}</PrksButton>
      </template>
      <a v-if="webPage" class="prks-btn prks-btn--secondary" :href="webPage" target="_blank" rel="noopener noreferrer" data-prks-web-page>{{ t('work.pdfFile.openWebPage') }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
    </PrksPictureState>
    <SaveCopy v-if="webPage" ref="copy" :work-id="workId" :address="webPage" />
    <PrksInlineMessage v-if="failure()" class="work-pdf-state__below" tone="error" status data-prks-pdf-file-error>{{ failure() }}</PrksInlineMessage>
    <LibraryAddress v-if="fromLibrary" v-show="!blocked" class="work-pdf-state__below" :work-id="workId" :added="added" />
    <QueuedPdfPicker
      v-if="choosing && !blocked" ref="queue" class="work-pdf-state__below" :disabled="!!working"
      @choose="addQueued" @close="closeQueue"
    />
    <input ref="picker" class="hidden" type="file" accept="application/pdf,.pdf" :aria-label="t('work.pdfFile.add')" @change="add(pickedFile($event))">
  </div>
</template>
