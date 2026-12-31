<script setup lang="ts">
import { provide } from 'vue'
import { t } from '../../i18n'
import PrksPageState from '../../components/PrksPageState.vue'
import { detailEditOwnerKey, type EditOwner } from '../detail-edit-leave'
import WorkMainSurface from './WorkMainSurface.vue'
import type { SourcePlace } from '../places/place'
import type { WorkMainSurfaceModel } from './main-surface'

const props = defineProps<{
  /** The pane that shows the Work. An editor in it asks before the pane drops its text. */
  owner?: EditOwner
  availability: 'ready' | 'not-found'
  surface: WorkMainSurfaceModel | null
  /** The place that a followed link names, for a video or a recording. */
  place?: SourcePlace | null
  /** The texts that the search found in the transcript of a recording, in the transcription of pictures, or in an e-book. */
  found?: readonly string[] | null
}>()
if (props.owner) provide(detailEditOwnerKey, props.owner)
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
    :sound="surface.sound"
    :pictures="surface.pictures"
    :book="surface.book"
    :dated="surface.dated"
    :permission="surface.permission"
    :paper="surface.paper"
    :web-page="surface.webPage"
    :place="place"
    :found="found"
  />
</template>
