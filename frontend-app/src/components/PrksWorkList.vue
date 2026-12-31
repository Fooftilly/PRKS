<script setup lang="ts" generic="Row extends object">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatters, t } from '../i18n'
import { animationsReduced } from '../motion'
import PrksButton from './PrksButton.vue'
import { workCardId, type PrksWorkCardWork } from './work-card'
import { listedWork, registerWorkList } from './work-lists'

const STEP = 60
/** Draws the next cards this far before the end of the drawn ones. */
const AHEAD = '800px 0px'

const props = defineProps<{
  rows: readonly Row[]
  /** The rows that the filter keeps, or null without a filter. */
  matching?: ReadonlySet<Row> | null
  /** What the list shows, such as a folder and its filter text. A new value starts at the first cards. */
  scope?: string
  rowKey: (row: Row) => string
  workOf?: (row: Row) => PrksWorkCardWork
  suppressThumbs?: boolean
}>()
defineSlots<{ default(props: { row: Row }): unknown }>()

const end = ref<HTMLElement | null>(null)
const limit = ref(STEP)
const shown = computed(() => {
  const matching = props.matching
  return matching ? props.rows.filter((row) => matching.has(row)) : props.rows
})
const drawn = computed(() => shown.value.slice(0, limit.value))
const more = computed(() => shown.value.length > drawn.value.length)
const progress = computed(() => t('components.fileList.drawn', {
  drawn: formatters().number(drawn.value.length),
  count: shown.value.length,
}))

watch(() => props.scope, () => { limit.value = STEP })

const workOf = (row: Row): PrksWorkCardWork => props.workOf?.(row) ?? row

watch([drawn, () => props.rows], ([cards, rows], [cardsBefore, rowsBefore]) => {
  const list = end.value?.parentElement
  if (!list) return
  window.prksWorkSelectionDecorate?.()
  // The collection prepares the cards of files that are new in its source (useWorkCardCollection).
  const known = rows === rowsBefore ? null : new Set(rowsBefore.map(props.rowKey))
  const before = new Set(cardsBefore.map(props.rowKey))
  if (!cards.map(props.rowKey).some((key) => !before.has(key) && (!known || known.has(key)))) return
  window.prksRefreshIcons?.(list)
  if (!props.suppressThumbs) window.prksInitLazyWorkThumbs?.(list)
}, { flush: 'post' })

async function drawMore(): Promise<void> {
  const first = drawn.value.length
  limit.value = first + STEP
  await nextTick()
  const card = end.value?.parentElement?.querySelectorAll<HTMLElement>('.project-card--work-card')[first]
  card?.querySelector<HTMLElement>('.work-card__checkbox, .work-card__link')?.focus()
}

/** The covers that rise into place. A choice to stop animations ends that at once. */
let rising: Animation[] = []
watch(animationsReduced, (reduced) => {
  if (!reduced) return
  for (const cover of rising) cover.finish()
  rising = []
}, { flush: 'sync' })

let observer: IntersectionObserver | null = null
let unregister = (): void => {}
onMounted(() => {
  const el = end.value
  if (!el) return
  if (!animationsReduced.value) {
    rising = [...el.parentElement?.querySelectorAll('.work-card__thumb--empty .drawn-cover') ?? []].flatMap((cover, place) =>
      cover.animate?.([{ transform: 'translateY(16px)', opacity: 0 }, {}], { duration: 500, delay: Math.min(place, 12) * 70, easing: 'ease-out', fill: 'backwards' }) ?? [])
  }
  const draw = (count: number): void => { limit.value = Math.max(limit.value, count) }
  unregister = registerWorkList({
    el,
    works: () => props.rows.map((row) => listedWork(workOf(row), !props.matching || props.matching.has(row))),
    drawn: () => drawn.value.length,
    draw,
    drawFile: (id) => { draw(shown.value.findIndex((row) => workCardId(workOf(row)) === id) + 1) },
  })
  if (!('IntersectionObserver' in window)) return
  // scrollMargin also reaches past the edge of the box that scrolls. Without it the cards come at the end itself.
  const margins: IntersectionObserverInit & { scrollMargin: string } = { rootMargin: AHEAD, scrollMargin: AHEAD }
  observer = new IntersectionObserver((entries) => {
    if (!more.value || !entries.some((entry) => entry.isIntersecting)) return
    limit.value = drawn.value.length + STEP
  }, margins)
  observer.observe(el)
})
// The observer reports changes only. Observe again in case the new cards still end in view.
watch([drawn, more], () => {
  if (!observer || !end.value) return
  observer.unobserve(end.value)
  if (more.value) observer.observe(end.value)
}, { flush: 'post' })
onBeforeUnmount(() => {
  observer?.disconnect()
  unregister()
})
</script>

<template>
  <template v-for="row in drawn" :key="rowKey(row)"><slot :row="row"></slot></template>
  <div ref="end" class="prks-work-list-end" :hidden="!more">
    <p role="status">{{ more ? progress : '' }}</p>
    <PrksButton v-if="more" size="sm" @click="drawMore">{{ t('components.fileList.more') }}</PrksButton>
  </div>
</template>

<style scoped>
.prks-work-list-end {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: var(--space-sm);
  padding-block: var(--space-md);
}
.prks-work-list-end[hidden] { display: none; }
.prks-work-list-end p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-work-list-end .prks-btn { min-height: 44px; }
}
</style>
