<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, ref, watch, type ShallowRef } from 'vue'
import { useNotesViewport } from './notes-viewport'
import PrksIcon from '../../components/PrksIcon.vue'
import EditorRecoveryNotice from '../editor-recovery/EditorRecoveryNotice.vue'
import type { RecoveryNoticeView } from '../editor-recovery/types'

const props = defineProps<{
  initialText: string
  editorRegionId: string
  /** Unsaved drafts left for review and the unprotected warning (#466). */
  recovery?: ShallowRef<RecoveryNoticeView | null> | null
}>()

const emit = defineEmits<{
  reviewRecovery: [opener: HTMLElement | null]
}>()

const recoveryView = computed(() => (props.recovery ? props.recovery.value : null))

const pane = ref<HTMLElement | null>(null)
const { frame, focusEditor, schedule, dismiss } = useNotesViewport(pane)
const hasPdf = ref(false)
const writing = ref(false)
const writingLabel = computed(() => writing.value ? t('work.surface.restorePdf') : t('work.surface.notesOnly'))
// Seed once on mount. A reactive value binding would overwrite edits on layout changes.
const field = ref<HTMLTextAreaElement | null>(null)
const notesEditorId = computed(() => `${props.editorRegionId}-field`)

// The workspace size stays the same when the editor covers the PDF, so
// its resize observer cannot invalidate CodeMirror's cached line widths.
watch([writing, () => frame.value?.height], () => {
  const wrap = field.value?.closest('.work-notes-editor-wrap')
  const cm = wrap?.querySelector<HTMLElement & {
    CodeMirror?: { refresh(): void; scrollIntoView?(position: null, margin: number): void }
  }>('.CodeMirror')?.CodeMirror
  cm?.refresh()
  if (frame.value) cm?.scrollIntoView?.(null, 16)
}, { flush: 'post' })

onMounted(() => {
  hasPdf.value = !!field.value?.closest('.work-workspace')?.querySelector('[data-prks-role="pdf-viewer"]')
  if (field.value) field.value.value = props.initialText
})
</script>

<template>
  <div
    ref="pane"
    class="work-notes-pane"
    :data-notes-keyboard="frame ? '' : undefined"
    :style="frame ? { '--notes-top': frame.top + 'px', '--notes-height': frame.height + 'px' } : undefined"
    @focusin="focusEditor"
    @focusout="schedule"
  >
    <div class="work-notes-pane-header">
      <h3 class="work-notes-title">
        <label :for="notesEditorId">{{ t('work.surface.researchNotes') }}</label>
      </h3>
      <div class="work-notes-pane-header-actions">
        <button
          v-if="frame"
          type="button"
          class="work-notes-toggle-btn work-notes-dismiss"
          :aria-label="t('work.surface.hideKeyboard')"
          :title="t('work.surface.hideKeyboard')"
          @mousedown.prevent
          @click="dismiss"
        >
          <PrksIcon name="keyboard-off" size="nav" />
        </button>
        <button
          v-show="!frame"
          v-if="hasPdf"
          type="button"
          class="work-notes-toggle-btn work-notes-focus"
          data-prks-role="work-notes-focus"
          :aria-label="writingLabel"
          :title="writingLabel"
          :data-writing="writing"
          @click="writing = !writing"
        >
          <PrksIcon :name="writing ? 'minimize-2' : 'maximize-2'" size="nav" />
        </button>
        <button
          @click="writing = false; dismiss()"
          type="button"
          class="work-notes-toggle-btn"
          data-prks-role="work-notes-collapse-btn"
          aria-expanded="true"
          :aria-controls="editorRegionId"
          :aria-label="t('work.surface.collapse')"
          :title="t('work.surface.collapseTitle')"
        >
          <span class="work-notes-toggle-btn__icon" aria-hidden="true">
            <svg class="work-notes-toggle-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.65" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="6.5 13 12 19 17.5 13" />
              <polyline points="6.5 6 12 12 17.5 6" />
            </svg>
          </span>
        </button>
        <div data-prks-role="annotation-sync-status" class="work-annotation-sync-status work-annotation-sync-status--hidden" aria-live="polite"></div>
        <div data-prks-role="editor-status" class="work-editor-status" role="status" aria-atomic="true"></div>
      </div>
    </div>
    <EditorRecoveryNotice
      :view="recoveryView"
      subject="researchNotes"
      @review="(opener) => emit('reviewRecovery', opener)"
    />
    <div class="work-notes-editor-wrap" data-prks-role="work-notes-editor-region" :id="editorRegionId">
      <textarea
        ref="field"
        :id="notesEditorId"
        data-prks-role="research-notes-editor"
      ></textarea>
    </div>
  </div>
</template>
