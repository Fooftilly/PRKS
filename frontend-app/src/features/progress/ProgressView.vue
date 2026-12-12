<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksWorkBrowseHeader from '../../components/PrksWorkBrowseHeader.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksState from '../../components/PrksState.vue'
import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, progressNavigationOrder, type WorkStatus } from '../../domain/work-status'
import { formatters, t } from '../../i18n'
import { progressCanonicalHash } from './status'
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
const shortcuts = computed(() => {
  const counts = new Map<WorkStatus, number>()
  for (const { status } of props.snapshot.rows) {
    if (typeof status === 'string' && isWorkStatus(status)) counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  return progressNavigationOrder().map((value) => {
    const count = counts.get(value) ?? 0
    const label = workStatusLabel(value)
    return { value, label, count, href: progressCanonicalHash(value), name: `${label} · ${progressFileCountLabel(count)}` }
  })
})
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
  <nav class="progress-nav prks-segmented prks-segmented--normal" :aria-label="t('shell.nav.progress')">
    <a
      v-for="item in shortcuts"
      :key="item.value"
      class="prks-segmented__btn"
      :class="{ 'prks-segmented__btn--active': item.value === status }"
      :href="item.href"
      :data-prks-route="item.href"
      data-prks-middleclick-nav="1"
      :aria-current="item.value === status ? 'page' : undefined"
      :aria-label="item.name"
      :title="item.name"
    >
      <PrksIcon :status="item.value" />
      <span class="progress-nav__label">{{ item.label }}</span>
      <span class="progress-nav__count">{{ formatters().number(item.count) }}</span>
    </a>
  </nav>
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

<style scoped>
.progress-nav.prks-segmented {
  display: flex;
  flex-wrap: wrap;
  margin-bottom: var(--space-sm);
}
.progress-nav .prks-segmented__btn {
  min-height: var(--control-height-md);
  flex: 1 1 8rem;
  flex-wrap: wrap;
  min-width: 0;
  gap: var(--space-xs);
  padding: var(--space-xs);
  text-decoration: none;
  overflow-wrap: anywhere;
  text-align: center;
}
.progress-nav [aria-current] {
  box-shadow: inset 0 -2px var(--accent);
}
.progress-nav__count {
  font-variant-numeric: tabular-nums;
}
@container prks-main (max-width: 680px) {
  .progress-nav .prks-segmented__btn:has(svg) { flex-basis: 44px; }
  .progress-nav a:has(svg) .progress-nav__label { display: none; }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .progress-nav .prks-segmented__btn { min-height: 44px; }
}
</style>
