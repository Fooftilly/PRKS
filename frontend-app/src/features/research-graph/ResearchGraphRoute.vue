<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksLinkButton from '../../components/PrksLinkButton.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { readOnly } from '../library-role/role'
import { keyIs, nameFilterKey, textsMatch } from '../name-filter'
import { browserConceptIntents, type ConceptIntentOwner } from '../concepts/intents'
import PrksButton from '../../components/PrksButton.vue'
import PrksDisclosureButton from '../../components/PrksDisclosureButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import type { ResearchGraphChromeIds } from './session'

const props = defineProps<{
  owner: ConceptIntentOwner
  focus?: string
  includePeople?: boolean
  chrome?: ResearchGraphChromeIds
}>()

const rootEl = ref<HTMLElement | null>(null)
type NodeLabel = { id: string; label: string; type?: string; kind?: string }
interface Connections {
  /** Filters that differ from this route's defaults, which a focus may change. */
  changes: number
  /** Records in the graph before the filters. */
  total: number
  nodes: NodeLabel[]
  edges: { id: string; source: string; target: string; label: string }[]
}
const projection = shallowRef<Connections | null>(null)
// Focused routes center their destination on the map, even on a phone.
const list = ref(!props.focus && !!window.matchMedia?.('(max-width: 640px)').matches)
const term = ref('')
const limit = ref(40)
const searchId = (props.chrome?.findId || useId()) + '-connections'
const rows = ref<HTMLElement | null>(null)
const filterChanges = computed(() => projection.value?.changes ?? 0)
const records = computed(() => new Map(projection.value?.nodes.map(node => [node.id, node])))

function identity(id: string) {
  const node = records.value.get(id)
  const label = node?.label ?? id
  const type = node?.type || id.split(':')[0]
  switch (type) {
    case 'concept': return { label, icon: 'network', kind: t('graph.kind.concept') }
    case 'position': return { label, icon: 'flag', kind: t('graph.kind.position') }
    case 'argument': return { label, icon: 'messages-square', kind: node?.kind === 'stance' ? t('graph.kind.stance') : t('graph.kind.argument') }
    case 'work': return { label, icon: 'file-text', kind: t('graph.kind.work') }
    case 'person': return { label, icon: 'user', kind: t('graph.kind.person') }
    case 'project': return { label, icon: 'telescope', kind: t('graph.kind.project') }
    default: return { label, icon: 'link', kind: t('graph.kind.record') }
  }
}

const query = computed(() => term.value.trim() ? nameFilterKey(term.value) : '')
const links = computed(() => {
  const edges = projection.value?.edges ?? []
  if (!query.value) return edges
  const exact: typeof edges = []
  const partial: typeof edges = []
  for (const edge of edges) {
    const fields = [records.value.get(edge.source)?.label ?? '', records.value.get(edge.target)?.label ?? '', edge.label].map(nameFilterKey)
    if (fields.some(field => keyIs(field, query.value))) exact.push(edge)
    else if (textsMatch(fields, query.value)) partial.push(edge)
  }
  return exact.concat(partial)
})

const visible = computed(() => links.value.slice(0, limit.value).map(edge => ({
  ...edge, from: identity(edge.source), to: identity(edge.target),
})))

watch([query, projection], () => {
  limit.value = 40
  if (rows.value) rows.value.scrollTop = 0
})

function updateConnections(event: Event): void {
  // The graph runtime owns the filters and publishes the updated projection.
  projection.value = (event as CustomEvent<Connections | null>).detail
  failure.value = null
}

const failure = ref<{ kind: 'too-large' | 'offline' | 'failed'; message: string } | null>(null)
function showFailure(event: Event): void {
  failure.value = (event as CustomEvent<NonNullable<typeof failure.value>>).detail
}
const empty = computed(() => projection.value?.total === 0)
const noGraph = computed(() => empty.value || failure.value !== null)

function newConcept(): void {
  void browserConceptIntents(props.owner, props.owner.generation ?? 0).create()
}

const linksStatus = computed(() => {
  if (!links.value.length) return t('graph.emptyLinks')
  return query.value || links.value.length > 40
    ? t('graph.shownLinks', { shown: visible.value.length, total: links.value.length })
    : ''
})

async function loadMore(): Promise<void> {
  const first = limit.value
  limit.value += 40
  await nextTick()
  rows.value?.querySelectorAll<HTMLButtonElement>('.graph-links__source')[first]?.focus()
}

function finishSearch(): void {
  rootEl.value?.querySelector<HTMLInputElement>('.prks-name-filter input')?.blur()
}

const graphUnavailable = ref(false)

// The lines and arrowheads that cytoscapeStyle() in research-graph.js draws.
const HEADS = {
  vee: 'M23 1L35 6L23 11L26 6Z',
  triangle: 'M24 1L35 6L24 11Z',
  tee: 'M33 0V12',
  diamond: 'M23 6L29 1L35 6L29 11Z',
  circle: 'M25 6A4.5 4.5 0 1 1 34 6A4.5 4.5 0 1 1 25 6Z',
}
const DASHES = { solid: undefined, dashed: '6 3', dotted: '1.5 3' }
const legendLines = computed<{ key: string; label: string; head: keyof typeof HEADS; dash?: keyof typeof DASHES }[]>(() => [
  { key: 'supports', label: t('graph.verdict.supports'), head: 'triangle' },
  { key: 'opposes', label: t('graph.verdict.opposes'), head: 'tee' },
  { key: 'qualifies', label: t('graph.verdict.qualifies'), head: 'diamond', dash: 'dashed' },
  { key: 'holds', label: t('graph.verdict.holds'), head: 'circle' },
  { key: 'hierarchy', label: t('graph.edge.subconceptOf'), head: 'vee' },
  { key: 'source', label: t('graph.edge.madeIn'), head: 'triangle', dash: 'dashed' },
  { key: 'mentions', label: t('graph.relation.mention'), head: 'vee', dash: 'dotted' },
  { key: 'author', label: t('graph.relation.author'), head: 'triangle', dash: 'dashed' },
  { key: 'project', label: t('graph.relation.project'), head: 'triangle', dash: 'dashed' },
])
const headerIcon = computed(() => window.prksPageHeaderIconHtml?.('share-2') ?? '')

function legendIcon(name: string): string {
  return window.prksIcon?.(name, { size: 'sm' }) ?? ''
}

onMounted(() => {
  window.prksRefreshIcons?.(rootEl.value)
  graphUnavailable.value = typeof window.renderResearchGraph !== 'function'
})

onBeforeUnmount(() => {
  window.prksReleaseResearchGraph?.(props.owner)
})
</script>

<template>
  <div ref="rootEl" class="research-graph" @prks-connections="updateConnections" @prks-graph-failure="showFailure" data-prks-research-graph data-prks-research-graph-page>
    <div class="prks-page-header page-header">
      <div class="page-header__title-row">
        <h1 class="prks-page-title">
          <span v-if="headerIcon" class="work-html-slot" v-html="headerIcon"></span>
          {{ t('graph.title') }}
        </h1>
      </div>
    </div>
    <div v-show="!noGraph" class="prks-toolbar research-graph__toolbar">
      <div class="research-graph__views">
        <div class="prks-segmented prks-segmented--normal">
          <button type="button" class="prks-segmented__btn" :aria-pressed="!list" @click="list = false">{{ t('graph.mapView') }}</button>
          <button type="button" class="prks-segmented__btn" :aria-pressed="list" @click="list = true">{{ t('graph.connections') }}</button>
        </div>
        <PrksDisclosureButton
          :expanded="false"
          :controls="chrome?.filtersPanelId"
          :title="t('graph.filters')"
          data-prks-role="graph-filters-toggle"
        >
          <PrksIcon name="sliders-horizontal" size="nav" />
          <span class="research-graph__tool-label">{{ t('graph.filters') }}</span>
          <span v-if="filterChanges" class="graph-filter-count" :title="t('graph.filterChanges', { count: filterChanges })">{{ filterChanges }}</span>
        </PrksDisclosureButton>
        <PrksDisclosureButton
          :expanded="false"
          :controls="chrome?.legendPanelId"
          :title="t('graph.legend')"
          data-prks-role="graph-legend-toggle"
        >
          <PrksIcon name="list" size="nav" />
          <span class="research-graph__tool-label">{{ t('graph.legend') }}</span>
        </PrksDisclosureButton>
      </div>
      <PrksNameFilter
        v-if="list" v-model="term" :input-id="searchId" class="graph-links__search"
        :label="t('graph.searchLinks')" :placeholder="t('graph.searchLinks')" @submit="finishSearch"
      />
      <label
        v-show="!list"
        class="research-graph__find-label"
        :for="chrome?.findId || undefined"
      >{{ t('graph.find') }}</label>
      <div v-show="!list" class="research-graph__find" data-prks-role="graph-find-box">
        <input
          :id="chrome?.findId || undefined"
          class="prks-input"
          type="search"
          autocomplete="off"
          :placeholder="t('graph.findPlaceholder')"
          data-prks-role="graph-find"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="false"
          :aria-controls="chrome?.resultsId || undefined"
        >
        <div
          :id="chrome?.resultsId || undefined"
          class="combobox-results research-graph__find-results"
          role="listbox"
          :aria-label="t('graph.find')"
          hidden
          data-prks-role="graph-find-results"
        ></div>
      </div>
      <PrksButton v-show="!list" icon="maximize" :title="t('graph.fit')" data-prks-role="graph-fit">
        <span class="research-graph__tool-label">{{ t('graph.fit') }}</span>
      </PrksButton>
      <PrksButton
        v-show="!list" icon="network" :title="t('graph.hierarchyTitle')" aria-pressed="false" data-prks-role="graph-layout"
      >
        <span class="research-graph__tool-label">{{ t('graph.hierarchy') }}</span>
      </PrksButton>
      <PrksButton v-show="!list" icon="rotate-ccw" data-prks-role="graph-reset">{{ t('graph.reset') }}</PrksButton>
    </div>
    <div
      class="research-graph__status prks-inline-message"
      role="status"
      data-prks-role="graph-status"
      hidden
    ></div>
    <div
      :id="chrome?.filtersPanelId || undefined"
      class="research-graph__aux-panel research-graph__filters-panel"
      data-prks-role="graph-filters-panel"
      hidden
    >
      <div class="research-graph__filters">
        <span class="research-graph__filter-group">{{ t('graph.nodes') }}</span>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="concepts" checked> <span>{{ t('graph.filter.concepts') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="positions" checked> <span>{{ t('graph.filter.positions') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="arguments" checked> <span>{{ t('graph.filter.arguments') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="works" checked> <span>{{ t('graph.filter.works') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="people" :checked="includePeople"> <span>{{ t('graph.filter.people') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="projects" disabled> <span>{{ t('graph.filter.projects') }}</span></label>
      </div>
      <div class="research-graph__filters">
        <span class="research-graph__filter-group">{{ t('graph.relations') }}</span>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="hierarchy" checked> <span>{{ t('graph.filter.hierarchy') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="responds" checked> <span>{{ t('graph.filter.responses') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="sources" checked> <span>{{ t('graph.filter.sources') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="mentions" checked> <span>{{ t('graph.filter.mentions') }}</span></label>
      </div>
      <PrksButton v-if="filterChanges" variant="ghost" size="sm" data-prks-role="graph-filters-reset">{{ t('graph.filtersReset') }}</PrksButton>
    </div>
    <div
      :id="chrome?.legendPanelId || undefined"
      class="research-graph__aux-panel research-graph__legend"
      data-prks-role="graph-legend-panel"
      :aria-label="t('graph.legendLabel')"
      hidden
    >
      <div class="research-graph__legend-group">
        <span class="research-graph__filter-group">{{ t('graph.nodes') }}</span>
        <ul>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--concept" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('network')"></span></span> {{ t('graph.kind.concept') }}</li>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--position" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('flag')"></span></span> {{ t('graph.kind.position') }}</li>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--argument" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('messages-square')"></span></span> {{ t('graph.kind.argument') }}</li>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--stance" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('messages-square')"></span></span> {{ t('graph.kind.stance') }}</li>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--work" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('file-text')"></span></span> {{ t('graph.kind.work') }}</li>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--person" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('user')"></span></span> {{ t('graph.kind.person') }}</li>
          <li><span class="research-graph__legend-icon research-graph__legend-icon--project" aria-hidden="true"><span class="work-html-slot" v-html="legendIcon('telescope')"></span></span> {{ t('graph.kind.project') }}</li>
        </ul>
      </div>
      <div class="research-graph__legend-group">
        <span class="research-graph__filter-group">{{ t('graph.relations') }}</span>
        <ul>
          <li v-for="line in legendLines" :key="line.key">
            <svg class="research-graph__edge" :class="`research-graph__edge--${line.key}`" viewBox="0 0 36 12" aria-hidden="true">
              <path :d="line.head === 'tee' ? 'M1 6H32' : 'M1 6H25'" :stroke-dasharray="DASHES[line.dash ?? 'solid']" />
              <path :d="HEADS[line.head]" :class="{ 'research-graph__edge-head': line.head !== 'tee' }" />
            </svg>
            {{ line.label }}
          </li>
        </ul>
      </div>
    </div>
    <PrksPictureState v-if="empty" picture="connections" :heading="t('graph.empty.heading')" :message="t(readOnly ? 'libraryRole.emptyGraph' : 'graph.empty.message')" data-prks-role="graph-empty">
      <PrksButton data-prks-edit variant="primary" @click="newConcept">{{ t('concepts.index.new') }}</PrksButton>
      <PrksLinkButton href="#/arguments">{{ t('routes.state.openPage', { page: t('routes.arguments.title') }) }}</PrksLinkButton>
    </PrksPictureState>
    <PrksInlineMessage v-else-if="failure?.kind === 'too-large'" status>{{ failure.message }}</PrksInlineMessage>
    <PrksPageState v-else-if="failure" :kind="failure.kind" level="h2" :reason="failure.message" :page="t('graph.title')" />
    <p data-prks-role="graph-summary" class="meta-row" role="status" hidden></p>
    <div v-if="list && projection?.nodes.length" ref="rows" class="graph-links">
      <p v-if="linksStatus" class="meta-row graph-links__count" aria-hidden="true">{{ linksStatus }}</p>
      <p class="prks-sr-only" role="status">{{ linksStatus }}</p>
      <div v-for="edge in visible" :key="edge.id" class="graph-links__row">
        <PrksButton
          variant="ghost" class="graph-links__source" :icon="edge.from.icon" :data-graph-open="edge.source"
          :title="t('graph.open', { kind: edge.from.kind })" :aria-label="edge.from.label + ' · ' + edge.from.kind"
        >{{ edge.from.label }}</PrksButton>
        <span class="meta-row graph-links__relation"><PrksIcon name="arrowRight" size="nav" />{{ edge.label }}</span>
        <PrksButton
          variant="ghost" :icon="edge.to.icon" :data-graph-open="edge.target"
          :title="t('graph.open', { kind: edge.to.kind })" :aria-label="edge.to.label + ' · ' + edge.to.kind"
        >{{ edge.to.label }}</PrksButton>
      </div>
      <PrksButton v-if="links.length > limit" class="graph-links__more" @click="loadMore">{{ t('common.action.loadMore') }}</PrksButton>
    </div>
    <div v-show="!noGraph" data-prks-role="graph-body" :class="{ 'graph-list-active': list && projection }">
      <PrksInlineMessage v-if="graphUnavailable" status>{{ t('graph.unavailable') }}</PrksInlineMessage>
      <template v-else>
        <div class="research-graph__stage" data-prks-role="graph-stage">
          <div class="prks-panel research-graph__canvas-wrap">
            <div
              class="research-graph__canvas"
              data-prks-role="graph-canvas"
              role="img"
              :aria-label="t('graph.canvas')"
            ></div>
          </div>
        </div>
        <p class="meta-row" role="status" data-prks-role="graph-derived-off" hidden>
          {{ t('graph.derivedOff') }}
        </p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.graph-links {
  min-height: 0;
  overflow: auto;
}
.research-graph__toolbar .prks-input { min-width: min(100%, 9rem); }
.research-graph__views { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-xs); }
.research-graph__toolbar :deep(:focus-visible), .research-graph__aux-panel :focus-visible {
  outline-offset: -2px;
}
.research-graph__toolbar { container: graph-toolbar / inline-size; }
@container graph-toolbar (max-width: 47rem) {
  .research-graph__toolbar .research-graph__find { flex-basis: 9rem; }
  [data-prks-role="graph-fit"]:has(svg) .research-graph__tool-label,
  [data-prks-role="graph-layout"]:has(svg) .research-graph__tool-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
}
/* Wait for Lucide so an unavailable icon leaves a usable text action. */
@container graph-toolbar (max-width: 36rem) {
  button:has(svg) .research-graph__tool-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .research-graph__toolbar .prks-segmented,
  .research-graph__toolbar .prks-segmented__btn { min-height: 44px; }
}

.research-graph > .graph-list-active[data-prks-role="graph-body"] {
  flex: 0 0 auto;
}
/* The classic runtime recreates the stage without Vue scope attributes after a failed load. */
.graph-list-active :deep(.research-graph__stage) {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
  width: 100%;
  height: 0;
  overflow: hidden;
}
/* Both graph views use the same row of controls in a narrow pane. */
.graph-links__search { flex: 1 1 12rem; min-width: 0; }
.graph-links__search :deep(input) { width: 100%; min-width: 0; }
.research-graph__edge { flex: none; width: 36px; height: 12px; fill: none; stroke: var(--edge, currentColor); stroke-width: 2; }
.research-graph__edge-head { fill: var(--edge, currentColor); stroke: none; }
.research-graph__edge--supports, .research-graph__edge--holds { --edge: var(--status-completed-border); }
.research-graph__edge--opposes { --edge: var(--status-paused-border); }
.research-graph__edge--qualifies { --edge: var(--status-progress-border); }
.research-graph__edge--source { --edge: var(--accent); }
.research-graph__edge--project { --edge: var(--text-primary); }
.graph-filter-count { color: var(--accent-text); font-weight: var(--weight-semibold); }
.research-graph__filters-panel { container: graph-filters / inline-size; }
.research-graph__aux-panel { flex: none; max-height: 44dvh; overflow-y: auto; }
.research-graph__filters { gap: var(--space-xs); }
.research-graph__filters .prks-filter-toggle { min-width: 0; overflow-wrap: anywhere; }
.research-graph__filters input { flex: none; }
@container graph-filters (max-width: 43rem) {
  .research-graph__filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .research-graph__filter-group { grid-column: 1 / -1; }
}
@container graph-filters (min-width: 30rem) and (max-width: 43rem) {
  .research-graph__filters:first-child { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .research-graph__filters:nth-child(2) { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@media (max-height: 32rem) {
  .research-graph .prks-page-header {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .research-graph__aux-panel { max-height: 26dvh; }
}
@container graph-toolbar (max-width: 36rem) {
  .research-graph__views { flex-basis: 100%; }
  .research-graph__toolbar .prks-segmented { flex: 1 1 auto; }
  .research-graph__toolbar .prks-segmented__btn { flex: 1 1 auto; }
  .graph-links__search { flex-basis: 100%; }
  .research-graph__toolbar .research-graph__find { flex-basis: 6rem; min-width: 6rem; }
}
.graph-links { container: links / inline-size; }
.graph-links__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(6rem, 20%) minmax(0, 1fr);
  align-items: center;
  gap: var(--space-xs);
  border-bottom: 1px solid var(--border);
  padding-block: var(--space-xs);
}
.graph-links__row :deep(.prks-btn) {
  height: auto;
  min-width: 0;
  padding: var(--space-xs) var(--space-sm);
  justify-content: flex-start;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: start;
  color: var(--accent-text);
  outline-offset: -2px;
}
.graph-links__row :deep(.prks-btn__icon) { flex-shrink: 0; color: var(--text-secondary); }
.graph-links__relation {
  display: flex;
  gap: var(--space-sm);
  align-items: center;
  overflow-wrap: anywhere;
  margin: 0;
}
.graph-links__relation > span { display: inline-flex; flex: none; }
.graph-links__more { width: 100%; margin-block: var(--space-sm); }
.graph-links__count { margin: 0; }
@container links (max-width: 34rem) {
  .graph-links__row { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .graph-links__relation { padding-inline: calc(var(--space-sm) + 1px); }
  .graph-links__relation > span { transform: rotate(90deg); }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .research-graph__filters .prks-filter-toggle, .graph-links .prks-btn { min-height: 44px; }
}
</style>
