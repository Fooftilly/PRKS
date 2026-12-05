<script setup lang="ts">
import { t } from '../../i18n'
import WorkMainSurface from './WorkMainSurface.vue'
import type { WorkMainSurfaceModel } from './main-surface'

defineProps<{
  availability: 'ready' | 'not-found'
  surface: WorkMainSurfaceModel | null
}>()
</script>

<template>
  <p
    v-if="availability !== 'ready' || !surface"
    class="prks-inline-message prks-inline-message--error"
  >{{ t('work.surface.notFound') }}</p>
  <WorkMainSurface
    v-else
    :show-header="surface.showHeader"
    :title="surface.title"
    :doc-type-html="surface.docTypeHtml"
    :rel-summary-parts="surface.relSummaryParts"
    :work-id="surface.workId"
    :kind="surface.kind"
    :has-file="surface.hasFile"
    :video="surface.video"
    :editor-region-id="surface.editorRegionId"
  />
</template>
