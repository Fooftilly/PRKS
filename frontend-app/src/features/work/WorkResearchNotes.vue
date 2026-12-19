<script setup lang="ts">
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import WorkNotesFind from './WorkNotesFind.vue'
import type { NoteEditor } from './note-find'
import { t } from '../../i18n'
import { computed, onMounted, ref, shallowRef, watch, type ShallowRef } from 'vue'
import { useNotesViewport } from './notes-viewport'
import EditorRecoveryNotice from '../editor-recovery/EditorRecoveryNotice.vue'
import type { RecoveryNoticeView } from '../editor-recovery/types'

const props = defineProps<{
  currentEditor: () => NoteEditor | null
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
const finding = shallowRef<NoteEditor | null>(null)
const browseFirst = ref(false)
function toggleFind(event: MouseEvent) {
  // Leave room for the outline when the user taps Find on a touch screen.
  browseFirst.value = event.detail > 0 && !!window.matchMedia?.('(any-pointer: coarse)').matches
  finding.value = finding.value ? null : props.currentEditor()
}
const findLabel = computed(() => finding.value ? t('work.notes.closeFind') : t('work.notes.find'))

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
  if (frame.value && !finding.value) cm?.scrollIntoView?.(null, 16)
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
        <PrksIconButton
          variant="ghost"
          data-notes-find-open
          :label="findLabel"
          :title="findLabel"
          :aria-expanded="!!finding"
          @click="toggleFind"
        >
          <PrksIcon :name="finding ? 'x' : 'search'" size="nav" />
        </PrksIconButton>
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
          @click="finding = null; writing = false; dismiss()"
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
    <WorkNotesFind v-if="finding" :editor="finding" :browse-first="browseFirst" @close="finding = null" />
    <div class="work-notes-editor-wrap" data-prks-role="work-notes-editor-region" :id="editorRegionId">
      <textarea
        ref="field"
        :id="notesEditorId"
        data-prks-role="research-notes-editor"
      ></textarea>
    </div>
  </div>
</template>

<style scoped>
.work-workspace--notes-collapsed [data-notes-find-open],
.work-workspace--notes-collapsed [data-notes-find] { display: none; }
.work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header {
  grid-template-columns: minmax(0, 1fr) auto auto auto auto;
}
[data-notes-find-open] { grid-area: 1 / 3; }
.work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header :is(.work-notes-focus, .work-notes-dismiss) { grid-column: 4; }
.work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header [data-prks-role="work-notes-collapse-btn"] { grid-column: 5; }
.work-notes-pane-header button:focus-visible { outline-offset: -2px; }
.document-view--work .work-notes-pane:has([data-note-outline]) .work-notes-editor-wrap { display: none; }
.document-view--work .work-notes-pane:has([data-notes-find]) :deep(.editor-toolbar) { display: none; }
.document-view--work .work-notes-pane :deep(.CodeMirror .notes-find-hit) {
  color: var(--surface);
  background: var(--accent-text);
  outline: 2px solid var(--accent-text);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header button {
    width: 44px;
    height: 44px;
  }
}
</style>
