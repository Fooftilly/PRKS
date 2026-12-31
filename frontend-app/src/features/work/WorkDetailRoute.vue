<script setup lang="ts">
import { t } from '../../i18n'
import PrksPageState from '../../components/PrksPageState.vue'
import WorkMainSurface from './WorkMainSurface.vue'
import type { SourcePlace } from '../places/place'
import type { WorkMainSurfaceModel } from './main-surface'

defineProps<{
  availability: 'ready' | 'not-found'
  surface: WorkMainSurfaceModel | null
  /** The place that a followed link names, for a video. */
  place?: SourcePlace | null
}>()
</script>

<template>
  <PrksPageState
    v-if="availability !== 'ready' || !surface"
    kind="missing"
    :reason="t('work.surface.notFound')"
    record="file"
  />
  <WorkMainSurface
    v-else
    :show-header="surface.showHeader"
    :title="surface.title"
    :doc-type="surface.docType"
    :rel-summary-parts="surface.relSummaryParts"
    :work-id="surface.workId"
    :kind="surface.kind"
    :has-file="surface.hasFile"
    :video="surface.video"
    :paper="surface.paper"
    :web-page="surface.webPage"
    :place="place"
  />
</template>
