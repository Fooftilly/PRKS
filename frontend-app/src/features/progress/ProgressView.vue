<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksWorkBrowseHeader from '../../components/PrksWorkBrowseHeader.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksState from '../../components/PrksState.vue'
import { t } from '../../i18n'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardThumbOptions } from '../../components/work-card'
import { progressCardSubtitle, progressFileCountLabel, progressPageTitle, progressVisibleRows } from './rows'
import type { ProgressSnapshot } from './state'

const props = defineProps<{
  snapshot: ProgressSnapshot
}>()

const status = computed(() => props.snapshot.status)
const offlineCached = computed(() => props.snapshot.offlineCached === true)
const visible = computed(() => progressVisibleRows(props.snapshot.rows, status.value))
const title = computed(() => progressPageTitle(status.value))
const countLabel = computed(() => progressFileCountLabel(visible.value.length))
const collectionClass = computed(() => {
  // Re-read the shared preference when this owner's snapshot changes. A mode
  // click updates the DOM in place and must not be reset until the next snapshot.
  void props.snapshot.generation
  const fn = window.prksWorkBrowseCollectionClass
  return typeof fn === 'function' ? fn() : 'card-grid'
})

const collectionEl = ref<HTMLElement | null>(null)

useWorkCardCollection(collectionEl, {
  source: () =>
    workCardCollectionFingerprint(visible.value, { suppressThumbnail: offlineCached.value }),
})
</script>

<template>
  <PrksWorkBrowseHeader
    data-prks-progress-view
    mode-id="prks-work-browse-mode-progress"
    :generation="snapshot.generation"
  >
    <h2 class="prks-page-title">{{ title }}</h2>
    <PrksScopeLine :text="countLabel" />
  </PrksWorkBrowseHeader>
  <div v-if="visible.length" ref="collectionEl" :class="collectionClass">
    <PrksWorkCard
      v-for="work in visible"
      :key="String(work.id ?? '')"
      :work="work"
      :options="workCardThumbOptions(offlineCached, { subtitle: progressCardSubtitle(work) })"
    />
  </div>
  <PrksState v-else kind="empty" :heading="t('progress.empty')" />
</template>
