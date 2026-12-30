<script setup lang="ts">
/**
 * Files dragged from the device over a library page (#2228): the pane shows
 * what a drop does. Everywhere else a drop does nothing, so that the browser
 * never leaves PRKS to open the file.
 */
import { useEventListener } from '@vueuse/core'
import { computed, shallowRef } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { startNewFileWithFiles } from '../add-by-identifier/start'
import { sendToProcessing } from '../add-source/to-processing'
import { picturesOf } from '../pictures/add'
import { readOnly } from '../library-role/role'
import { dropTarget, draggedFiles, type DraggedFiles, type DropTarget } from './target'

interface Shown {
  readonly target: DropTarget
  readonly files: DraggedFiles
}

const connected = useConnected()
const shown = shallowRef<Shown | null>(null)
/** A picture of this page counts as a file in some browsers. */
let ownDrag = false
let drops = 0

function targetOf(event: DragEvent): DropTarget | null {
  if (readOnly.value || ownDrag || !(event.target instanceof Element)) return null
  return dropTarget(event.target)
}

function holdsFiles(event: DragEvent): boolean {
  return !!event.dataTransfer?.types.includes('Files')
}

function onDragOver(event: DragEvent): void {
  if (!holdsFiles(event) || event.defaultPrevented) {
    shown.value = null
    return
  }
  event.preventDefault()
  const target = targetOf(event)
  const transfer = event.dataTransfer!
  transfer.dropEffect = target && connected.value ? 'copy' : 'none'
  if (!target) {
    shown.value = null
    return
  }
  shown.value = { target, files: draggedFiles(transfer) }
}

async function onDrop(event: DragEvent): Promise<void> {
  shown.value = null
  if (!holdsFiles(event) || event.defaultPrevented) return
  event.preventDefault()
  const target = targetOf(event)
  const files = [...event.dataTransfer?.files ?? []]
  if (!target || !files.length || !connected.value) return
  const mine = ++drops
  if (!target.queue && files.length > 1) {
    // Several pictures are the pages of one source.
    const { others } = await picturesOf(files)
    // The user went on: a second New File would empty the first.
    if (mine !== drops || window.prksAnyModalOpen?.()) return
    if (others.length) return void sendToProcessing(files, target.folderId, target.tabId)
  } else if (target.queue) return void sendToProcessing(files, target.folderId, target.tabId)
  startNewFileWithFiles(files, target.folderId)
  window.openModal?.('work-modal')
}

useEventListener(document, 'dragstart', () => { ownDrag = true }, { capture: true })
useEventListener(document, 'dragend', () => { ownDrag = false }, { capture: true })
useEventListener(window, 'dragover', onDragOver)
useEventListener(window, 'drop', onDrop)
useEventListener(document, 'dragleave', (event) => { if (!event.relatedTarget) shown.value = null })

const place = computed(() => Object.fromEntries(
  Object.entries(shown.value?.target.box ?? {}).map(([side, value]) => [side, `${value}px`]),
))
const heading = computed(() => {
  const { count = 0, pdf = false, pictures = false } = shown.value?.files ?? {}
  if (!connected.value) return t('addSource.drag.offline')
  if (!count) return t('addSource.drag.any')
  if (pictures && count > 1 && !shown.value?.target.queue) return t('addSource.drag.pictures', { count })
  return pdf ? t('addSource.drag.pdf', { count }) : t('addSource.drag.file', { count })
})
const hint = computed(() => {
  if (!shown.value) return ''
  if (!connected.value) return t('addSource.drag.offlineHint')
  const { target: { folder, queue }, files: { count, pictures } } = shown.value
  if ((count === 1 || pictures) && !queue) return folder ? t('addSource.drag.formFolder', { folder }) : t('addSource.drag.form')
  if (!count && !queue) return ''
  return folder ? t('addSource.drag.queueFolder', { folder }) : t('addSource.drag.queue')
})
</script>

<template>
  <Teleport to="body">
    <div v-if="shown" class="drop-files" :class="{ 'drop-files--off': !connected }" :style="place" data-drop-files>
      <PrksIcon :name="connected ? 'upload' : 'cloud-off'" size="ribbon" />
      <p class="drop-files__heading">{{ heading }}</p>
      <p v-if="hint" class="drop-files__hint">{{ hint }}</p>
    </div>
  </Teleport>
</template>

<style scoped>
.drop-files {
  position: fixed;
  z-index: var(--z-overlay);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-sm);
  padding: var(--space-lg);
  outline: 2px dashed var(--accent);
  outline-offset: -2px;
  background: color-mix(in srgb, var(--accent) 10%, color-mix(in srgb, var(--surface) 95%, transparent));
  color: var(--accent-text);
  text-align: center;
  overflow-wrap: anywhere;
  pointer-events: none;
}
.drop-files :deep(.prks-icon) { --prks-icon-size: 36px; }
.drop-files--off { outline-color: var(--border-strong); color: var(--text-secondary); }
.drop-files__heading {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
}
.drop-files__hint { max-width: 40rem; margin: 0; color: var(--text-secondary); }
</style>
