<script setup lang="ts">
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import WorkNotesFind from './WorkNotesFind.vue'
import type { NoteEditor } from './note-find'
import { t } from '../../i18n'
import { computed, onMounted, ref, shallowRef, type ShallowRef } from 'vue'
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

const finding = shallowRef<NoteEditor | null>(null)
const browseFirst = ref(false)
function toggleFind(event: MouseEvent) {
  // Leave room for the outline when the user taps Find on a touch screen.
  browseFirst.value = event.detail > 0 && !!window.matchMedia?.('(any-pointer: coarse)').matches
  finding.value = finding.value ? null : props.currentEditor()
}
const findLabel = computed(() => finding.value ? t('work.notes.closeFind') : t('work.notes.find'))

const field = ref<HTMLTextAreaElement | null>(null)
const notesEditorId = computed(() => `${props.editorRegionId}-field`)

onMounted(() => {
  if (field.value) field.value.value = props.initialText
})
</script>

<template>
  <div class="work-notes-pane">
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
          type="button"
          class="work-notes-toggle-btn"
          data-prks-role="work-notes-collapse-btn"
          @click="finding = null"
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
        <div data-prks-role="editor-status" class="work-editor-status"></div>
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
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto auto;
  height: auto;
  padding-inline-end: var(--space-xs);
  gap: 0 var(--space-xs);
  overflow-wrap: anywhere;
}
.work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane-header-actions { display: contents; }
[data-notes-find-open] { grid-area: 1 / 3; }
.work-notes-toggle-btn { grid-area: 1 / 4; }
.work-annotation-sync-status--saved { grid-area: 1 / 2; }
.work-workspace:not(.work-workspace--notes-collapsed) .work-editor-status:empty { display: none; }
.work-workspace:not(.work-workspace--notes-collapsed) .work-editor-status:not(:empty),
.work-workspace:not(.work-workspace--notes-collapsed) .work-annotation-sync-status:not(.work-annotation-sync-status--saved) {
  grid-column: 1 / -1;
  max-width: 100%;
  padding-bottom: var(--space-xs);
}
.work-notes-pane-header :deep(.work-annotation-sync-status__label) { white-space: normal; }
.work-notes-pane-header button:focus-visible { outline-offset: -2px; }
.document-view--work .work-notes-pane:has([data-note-outline]) .work-notes-editor-wrap { display: none; }
.document-view--work .work-notes-pane:has([data-notes-find]) :deep(.editor-toolbar) { display: none; }
:global(.prks-tile:has([data-find-keyboard])) { position: relative; z-index: var(--z-overlay); }
.document-view--work .work-workspace:not(.work-workspace--notes-collapsed) .work-notes-pane[data-find-keyboard] {
  position: fixed;
  inset: var(--find-top) 0 auto;
  height: var(--find-height);
  z-index: var(--z-overlay);
  max-height: none;
  min-height: 0;
  width: auto;
}
.work-notes-pane[data-find-keyboard] :deep(.editor-statusbar) { display: none; }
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
