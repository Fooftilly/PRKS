<script setup lang="ts">
/** A further file of a source, beside the notes, in the place of the main file. */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { MoreFile } from '../../api/more-files'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import WorkBookPane from '../book/WorkBookPane.vue'
import { detailEditOwnerKey, useEditsBelow } from '../detail-edit-leave'
import { soundOfFile } from '../sound/recordings'
import WorkSoundPane from '../sound/WorkSoundPane.vue'
import WorkVideoFilePane from '../video-file/WorkVideoFilePane.vue'
import FileMarkdown from './FileMarkdown.vue'
import FilePdf from './FilePdf.vue'
import FilePicture from './FilePicture.vue'
import FileProblem from './FileProblem.vue'
import FileTable from './FileTable.vue'
import { askBeforeLeaving, waits } from './files'
import { iconOf, madeOn, viewOf } from './kinds'

const props = defineProps<{ workId: string; file: MoreFile; title: string }>()
const emit = defineEmits<{ close: [] }>()

const edits = useEditsBelow()
const tabId = String(inject(detailEditOwnerKey, null)?.tabId ?? '')
onBeforeUnmount(askBeforeLeaving(tabId, edits))

const view = computed(() => viewOf(props.file))
const sound = computed(() => soundOfFile(props.workId, props.file))
const made = computed(() => (props.file.kind === 'pdf' ? madeOn(props.file) : ''))
const back = ref<HTMLElement | null>(null)
onMounted(async () => {
  await nextTick()
  back.value?.focus({ preventScroll: true })
})
async function close(): Promise<void> {
  if (!(await edits.confirmDiscard())) return
  const row = document.querySelector<HTMLElement>(`[data-more-files] [data-file="${props.file.asset_id}"]`)
  emit('close')
  await nextTick()
  const next = row?.checkVisibility({ visibilityProperty: true }) ? row : document.getElementById('prks-mobile-details-btn')
  next?.focus({ preventScroll: true })
}
</script>

<template>
  <section class="work-pdf-pane work-file-pane" :aria-label="file.name" :data-further-file="file.asset_id" :inert="waits(tabId, file.asset_id) || undefined">
    <header class="file-pane__head">
      <button ref="back" type="button" class="prks-btn prks-btn--ghost prks-btn--sm file-pane__back" data-file-back @click="close">
        <PrksIcon name="arrow-left" size="nav" /><span dir="auto">{{ title }}</span>
      </button>
      <p class="file-pane__name">
        <PrksIcon :name="iconOf(file)" size="nav" />
        <strong dir="auto">{{ file.name }}</strong>
      </p>
      <a class="prks-btn prks-btn--ghost prks-btn--sm" :href="file.url" :download="file.name" data-file-download><PrksIcon name="download" size="nav" /><span class="file-pane__word">{{ t('moreFiles.download') }}</span></a>
    </header>
    <p v-if="made" class="file-pane__note" data-file-highlights>{{ t('moreFiles.stay', { what: made }) }}</p>
    <FilePdf v-if="view === 'pdf'" :work-id="workId" :file="file" />
    <WorkSoundPane v-else-if="view === 'sound'" further :work-id="workId" :title="file.name" :sound="sound" dated="" permission="" />
    <WorkVideoFilePane v-else-if="view === 'video'" further :work-id="workId" :title="file.name" :sound="sound" dated="" permission="" />
    <FilePicture v-else-if="view === 'picture'" :file="file" />
    <WorkBookPane v-else-if="view === 'ebook'" further :work-id="workId" :title="file.name" :file="{ assetId: file.asset_id, url: file.url, left: null }" />
    <FileTable v-else-if="view === 'table'" :file="file" />
    <FileMarkdown v-else-if="view === 'markdown'" :file="file" />
    <FileProblem v-else :message="t('moreFiles.onlyDownload')" />
  </section>
</template>

<style scoped>
.file-pane__head { display: flex; flex: none; align-items: center; gap: var(--space-sm); padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface); }
.file-pane__back { flex: 0 1 auto; min-width: 0; }
.file-pane__back > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-pane__name { display: flex; flex: 1 1 0; align-items: center; justify-content: center; gap: var(--space-xs); min-width: 0; margin: 0; font-size: var(--text-md); }
.file-pane__name :deep(.prks-icon) { flex: none; }
.file-pane__name > strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-pane__note { flex: none; margin: 0; padding: var(--space-xs) var(--space-sm); border-bottom: 1px solid var(--border); background: var(--surface); color: var(--text-secondary); font-size: var(--text-sm); }
.work-file-pane > :deep(.work-pdf-pane) { flex: 1 1 0; min-height: 0; }
@container prks-pdf-pane (max-width: 560px) {
  .file-pane__back { max-width: 40%; }
  .file-pane__word { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .file-pane__head .prks-btn { min-height: 44px; }
}
</style>
