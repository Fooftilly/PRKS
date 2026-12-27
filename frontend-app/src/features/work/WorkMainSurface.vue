<script setup lang="ts">
import { t } from '../../i18n'
import { computed, shallowRef } from 'vue'
import PrksRelSummary from '../../components/PrksRelSummary.vue'
import type { RelSummaryPart } from '../../components/relSummary'
import type { WorkVideoSource } from './video-embed'
import WorkPdfEmpty from './pdf-file/WorkPdfEmpty.vue'
import WorkPdfProblem, { type PdfProblem } from './pdf-file/WorkPdfProblem.vue'
import WorkVideoPane from './WorkVideoPane.vue'

const props = defineProps<{
  showHeader: boolean
  title: string
  docTypeHtml: string
  relSummaryParts: readonly RelSummaryPart[]
  workId: string
  kind: 'pdf' | 'video' | 'empty'
  hasFile: boolean
  video: WorkVideoSource | null
  editorRegionId: string
}>()

const notesEditorId = computed(() => `${props.editorRegionId}-field`)

const problem = shallowRef<PdfProblem | null>(null)
/** The PDF reader (`works-pdf.js`) says what stands in place of the PDF. */
function showProblem(event: Event): void {
  problem.value = (event as CustomEvent<PdfProblem | null>).detail
}
</script>

<template>
  <div class="work-detail">
    <div v-if="showHeader" class="prks-page-header page-header page-header--work">
      <div class="card-heading-row card-heading-row--wrap">
        <h1 class="page-header--work-title">{{ title }}</h1>
        <span data-prks-role="work-header-doc-type-slot" v-html="docTypeHtml"></span>
      </div>
      <PrksRelSummary :parts="relSummaryParts" />
    </div>
    <h1 v-else class="prks-sr-only">{{ title }}</h1>
    <div class="document-view document-view--work">
      <div class="work-main-column">
        <div class="work-workspace" :data-work-id="workId">
          <div v-if="kind === 'pdf' && hasFile" class="work-pdf-pane" @prks-pdf-problem="showProblem">
            <div data-prks-role="pdf-viewer"></div>
            <WorkPdfProblem v-if="problem" :key="problem.kind" :work-id="workId" :problem="problem" />
            <div data-prks-role="pdf-annotation-popup-host"></div>
          </div>
          <WorkVideoPane v-else-if="kind === 'video'" :source="video" />
          <div v-else class="work-pdf-pane work-pdf-pane--empty">
            <WorkPdfEmpty :work-id="workId" />
          </div>
          <div
            class="work-split-handle"
            role="separator"
            :aria-label="t('work.surface.resize')"
            tabindex="0"
          >
            <span class="work-split-handle-grip" aria-hidden="true"></span>
          </div>
          <div data-prks-role="work-research-notes-anchor">
            <div class="work-notes-pane">
              <div class="work-notes-pane-header">
                <h2 class="work-notes-title">
                  <label :for="notesEditorId">{{ t('work.surface.researchNotes') }}</label>
                </h2>
                <div class="work-notes-pane-header-actions">
                  <button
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
              <div class="work-notes-editor-wrap" data-prks-role="work-notes-editor-region" :id="editorRegionId">
                <textarea
                  :id="notesEditorId"
                  data-prks-role="research-notes-editor"
                  :aria-label="t('work.surface.researchNotes')"
                ></textarea>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
