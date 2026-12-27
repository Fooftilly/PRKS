<script lang="ts">
// Split panes mount separate Vue roots.
let progressFilterSequence = 0
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksWorkBrowseHeader from '../../components/PrksWorkBrowseHeader.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import { useWorkSort } from '../../components/work-sort'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksState from '../../components/PrksState.vue'
import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, progressNavigationOrder, type WorkStatus } from '../../domain/work-status'
import { formatters, t } from '../../i18n'
import { progressCanonicalHash } from './status'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardId, workCardMatchesFilter, workCardThumbOptions } from '../../components/work-card'
import { nameFilterKey } from '../name-filter'
import { progressCardSubtitle, progressFileCountLabel, progressPageTitle, progressVisibleRows } from './rows'
import type { ProgressSnapshot } from './state'

const props = defineProps<{
  snapshot: ProgressSnapshot
}>()

const status = computed(() => props.snapshot.status)
const offlineCached = computed(() => props.snapshot.offlineCached === true)
const visible = computed(() => progressVisibleRows(props.snapshot.rows, status.value))
const sorted = useWorkSort('progress', visible)
const title = computed(() => progressPageTitle(status.value))
const countLabel = computed(() => progressFileCountLabel(visible.value.length))
const filterId = `progress-filter-${++progressFilterSequence}`
const filter = ref('')
watch(status, () => { filter.value = '' })
const matching = computed(() => {
  const needle = nameFilterKey(filter.value)
  if (!needle) return null
  return new Set(visible.value.filter(work => workCardMatchesFilter(work, needle)))
})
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
    sort-list="progress"
    :count="visible.length"
    :generation="snapshot.generation"
  >
    <h1 class="prks-page-title">{{ title }}</h1>
    <PrksScopeLine v-if="matching" :shown="matching.size" :total="visible.length" :filter="filter" />
    <PrksScopeLine v-else :text="countLabel" />
  </PrksWorkBrowseHeader>
  <div class="progress-tools">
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
    <PrksNameFilter
      v-if="visible.length > 1 || filter"
      v-model="filter"
      :input-id="filterId"
      :label="t('progress.filter')"
      :placeholder="t('progress.filter')"
    />
  </div>
  <PrksInlineMessage v-if="visible.length && matching?.size === 0" status>
    {{ t('folders.recent.noMatch') }}
  </PrksInlineMessage>
  <div v-if="visible.length" ref="collectionEl" :class="collectionClass">
    <PrksWorkList v-slot="{ row: work }" :rows="sorted" :matching="matching" :scope="`${status} ${filter}`" :row-key="workCardId" :suppress-thumbs="offlineCached">
      <PrksWorkCard :work="work" :options="workCardThumbOptions(offlineCached, { subtitle: progressCardSubtitle(work) })" />
    </PrksWorkList>
  </div>
  <PrksState v-else kind="empty" :heading="t('progress.empty')" />
</template>

<style scoped>
.progress-tools {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-sm);
  margin-bottom: var(--space-sm);
}
.progress-tools .prks-name-filter {
  flex: 1 1 14rem;
  min-width: 0;
}
.progress-tools :deep(.prks-name-filter :focus-visible) {
  outline-offset: -2px;
}
.progress-nav.prks-segmented {
  display: flex;
  flex-wrap: wrap;
  flex: 3 1 44rem;
  min-width: 0;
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
.progress-nav__count {
  font-variant-numeric: tabular-nums;
}
/* Follow the nearest tile body, even when the workspace contains multiple panes. */
@container (max-width: 680px) {
  .progress-nav .prks-segmented__btn:has(svg) { flex-basis: 44px; }
  .progress-nav a:has(svg) .progress-nav__label { display: none; }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .progress-tools :deep(.prks-icon-btn) { min-width: 44px; }
  .progress-tools :deep(.prks-icon-btn),
  .progress-tools :deep(.prks-input),
  .progress-nav .prks-segmented__btn { min-height: 44px; }
}
</style>
