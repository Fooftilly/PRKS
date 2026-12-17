<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksDisclosureButton from '../../components/PrksDisclosureButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import type { ResearchGraphChromeIds } from './session'

const props = defineProps<{
  owner: object
  focus?: string
  includePeople?: boolean
  chrome?: ResearchGraphChromeIds
}>()

const rootEl = ref<HTMLElement | null>(null)
type NodeLabel = { id: string; label: string }
interface Connections {
  nodes: NodeLabel[]
  edges: { id: string; source: string; target: string; label: string }[]
}
const projection = shallowRef<Connections | null>(null)
// Focused routes center their destination on the map, even on a phone.
const list = ref(!props.focus && !!window.matchMedia?.('(max-width: 640px)').matches)
const term = ref('')
const limit = ref(40)
const labels = computed(() => new Map(projection.value?.nodes.map((node) => [node.id, node.label])))
const links = computed(() => {
  const query = term.value.trim().toLocaleLowerCase()
  return projection.value?.edges.filter((edge) => !query ||
    [edge.label, labels.value.get(edge.source), labels.value.get(edge.target)]
      .some((value) => value?.toLocaleLowerCase().includes(query))) ?? []
})

function updateConnections(event: Event): void {
  projection.value = (event as CustomEvent<Connections | null>).detail
  limit.value = 40
}

const graphUnavailable = ref(false)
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
  <div ref="rootEl" class="research-graph" @prks-connections="updateConnections" data-prks-research-graph data-prks-research-graph-page>
    <div class="prks-page-header page-header">
      <div class="page-header__title-row">
        <h2 class="prks-page-title">
          <span v-if="headerIcon" class="work-html-slot" v-html="headerIcon"></span>
          {{ t('graph.title') }}
        </h2>
      </div>
    </div>
    <div class="prks-toolbar research-graph__toolbar">
      <div class="prks-segmented prks-segmented--normal">
        <button type="button" class="prks-segmented__btn" :aria-pressed="!list" @click="list = false">{{ t('graph.mapView') }}</button>
        <button type="button" class="prks-segmented__btn" :aria-pressed="list" @click="list = true">{{ t('graph.connections') }}</button>
      </div>
      <input v-if="list" v-model="term" class="prks-input" type="search" :placeholder="t('graph.searchLinks')" :aria-label="t('graph.searchLinks')" @input="limit = 40">
      <PrksButton v-show="!list" icon="maximize" :title="t('graph.fit')" data-prks-role="graph-fit">
        <span class="research-graph__tool-label">{{ t('graph.fit') }}</span>
      </PrksButton>
      <PrksButton v-show="!list" icon="rotate-ccw" data-prks-role="graph-reset">{{ t('graph.reset') }}</PrksButton>
      <label
        v-show="!list"
        class="research-graph__find-label"
        :for="chrome?.findId || undefined"
      >{{ t('graph.find') }}</label>
      <input
        v-show="!list"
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
      <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="people" :checked="includePeople"> <span>{{ t('graph.filter.people') }}</span></label>
      <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="projects" disabled> <span>{{ t('graph.filter.projects') }}</span></label>
      <PrksDisclosureButton
        :expanded="false"
        :controls="chrome?.filtersPanelId"
        :title="t('graph.filters')"
        data-prks-role="graph-filters-toggle"
      >
        <PrksIcon name="sliders-horizontal" size="nav" />
        <span class="research-graph__tool-label">{{ t('graph.filters') }}</span>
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
    <div
      :id="chrome?.resultsId || undefined"
      v-show="!list"
      class="research-graph__find-results"
      role="listbox"
      hidden
      data-prks-role="graph-find-results"
    ></div>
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
      </div>
      <div class="research-graph__filters">
        <span class="research-graph__filter-group">{{ t('graph.relations') }}</span>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="hierarchy" checked> <span>{{ t('graph.filter.hierarchy') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="responds" checked> <span>{{ t('graph.filter.responses') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="sources" checked> <span>{{ t('graph.filter.sources') }}</span></label>
        <label class="prks-filter-toggle"><input type="checkbox" data-graph-filter="mentions" checked> <span>{{ t('graph.filter.mentions') }}</span></label>
      </div>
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
          <li><span class="research-graph__line research-graph__line--hierarchy"></span> {{ t('graph.relation.hierarchy') }}</li>
          <li><span class="research-graph__line research-graph__line--responds"></span> {{ t('graph.relation.response') }}</li>
          <li><span class="research-graph__line research-graph__line--source"></span> {{ t('graph.relation.source') }}</li>
          <li><span class="research-graph__line research-graph__line--mentions"></span> {{ t('graph.relation.mention') }}</li>
          <li><span class="research-graph__line research-graph__line--author"></span> {{ t('graph.relation.author') }}</li>
          <li><span class="research-graph__line research-graph__line--project"></span> {{ t('graph.relation.project') }}</li>
        </ul>
      </div>
    </div>
    <div data-prks-role="graph-empty" class="prks-inline-message" hidden>
      {{ t('graph.emptyHelp') }} <a href="#/concepts">{{ t('graph.openConcepts') }}</a>
    </div>
    <p data-prks-role="graph-summary" class="meta-row" role="status" hidden></p>
    <div v-if="list && projection?.nodes.length" class="graph-links">
      <p v-if="!links.length" role="status">{{ t('graph.emptyLinks') }}</p>
      <div v-for="edge in links.slice(0, limit)" :key="edge.id" class="graph-links__row">
        <PrksButton variant="ghost" :data-graph-open="edge.source">{{ labels.get(edge.source) }}</PrksButton>
        <span class="meta-row">{{ edge.label }}</span>
        <PrksButton variant="ghost" :data-graph-open="edge.target">{{ labels.get(edge.target) }}</PrksButton>
      </div>
      <PrksButton v-if="links.length > limit" @click="limit += 40">{{ t('common.action.loadMore') }}</PrksButton>
    </div>
    <div data-prks-role="graph-body" :class="{ 'graph-list-active': list && projection }">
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
.research-graph__toolbar { container: graph-toolbar / inline-size; }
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
@media (max-width: 900px) {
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
.graph-links__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(5rem, 20%) minmax(0, 1fr);
  align-items: center;
  gap: var(--space-sm);
  border-bottom: 1px solid var(--border);
  padding-block: var(--space-sm);
  text-align: center;
}
.graph-links__row :deep(.prks-btn) {
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
  color: var(--accent-strong-hover);
}
</style>
