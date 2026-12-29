<script setup lang="ts">
import { t } from '../../i18n'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksDocType from '../../components/PrksDocType.vue'
import PrksRelSummary from '../../components/PrksRelSummary.vue'
import type { RelSummaryPart } from '../../components/relSummary'
import { computed } from 'vue'
import { youtubePage, type WorkVideoSource } from './video-embed'
import WorkVideoPane from './WorkVideoPane.vue'
import AddedAnyway from '../alike/AddedAnyway.vue'

const props = defineProps<{
  showHeader: boolean
  title: string
  docType: string
  relSummaryParts: readonly RelSummaryPart[]
  workId: string
  kind: 'pdf' | 'video' | 'empty'
  hasFile: boolean
  video: WorkVideoSource | null
  /** Says that the file is on paper, and where. */
  paper: string
}>()
const original = computed(() => (props.kind === 'video' && props.video ? youtubePage(props.video) : ''))
</script>

<template>
  <div class="work-detail">
    <div v-if="showHeader" class="prks-page-header page-header page-header--work">
      <div class="card-heading-row card-heading-row--wrap">
        <h1 class="page-header--work-title">{{ title }}</h1>
        <PrksDocType data-prks-role="work-header-doc-type" :type="docType" />
        <a v-if="original" class="work-video-original" :href="original" target="_blank" rel="noopener noreferrer">{{ t('work.surface.openOnYoutube') }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
      </div>
      <PrksRelSummary :parts="relSummaryParts" />
    </div>
    <h1 v-else class="prks-sr-only">{{ title }}</h1>
    <AddedAnyway :work-id="workId" :title="title" />
    <div class="document-view document-view--work">
      <div class="work-main-column">
        <div class="work-workspace" :data-work-id="workId">
          <div v-if="kind === 'pdf' && hasFile" class="work-pdf-pane">
            <div data-prks-role="pdf-viewer"></div>
            <div data-prks-role="pdf-annotation-popup-host"></div>
          </div>
          <div v-else-if="kind === 'pdf'" class="work-pdf-pane work-pdf-pane--empty">
            <p class="work-pdf-empty"><PrksIcon v-if="paper" name="book" class="work-paper-icon" />{{ paper || t('work.surface.noPdf') }}</p>
          </div>
          <WorkVideoPane v-else-if="kind === 'video'" :source="video" />
          <div v-else class="work-pdf-pane work-pdf-pane--empty">
            <p class="work-pdf-empty"><PrksIcon v-if="paper" name="book" class="work-paper-icon" />{{ paper || t('work.surface.noFile') }}</p>
          </div>
          <div
            class="work-split-handle"
            role="separator"
            :aria-label="t('work.surface.resize')"
            tabindex="0"
          >
            <span class="work-split-handle-grip" aria-hidden="true"></span>
          </div>
          <div data-prks-role="work-research-notes-anchor"></div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.work-paper-icon { margin-inline-end: var(--space-xs); }
</style>
