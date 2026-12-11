<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksDisclosureButton from '../../components/PrksDisclosureButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import type { ResearchGraphChromeIds } from './session'

const props = defineProps<{
  owner: object
  includePeople?: boolean
  chrome?: ResearchGraphChromeIds
}>()

const rootEl = ref<HTMLElement | null>(null)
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
  <div ref="rootEl" class="research-graph" data-prks-research-graph data-prks-research-graph-page>
    <div class="prks-page-header page-header">
      <div class="page-header__title-row">
        <h2 class="prks-page-title">
          <span v-if="headerIcon" class="work-html-slot" v-html="headerIcon"></span>
          {{ t('graph.title') }}
        </h2>
      </div>
    </div>
    <div class="prks-toolbar research-graph__toolbar">
      <label
        class="research-graph__find-label"
        :for="chrome?.findId || undefined"
      >{{ t('graph.find') }}</label>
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
      <PrksButton data-prks-role="graph-fit">{{ t('graph.fit') }}</PrksButton>
      <PrksButton data-prks-role="graph-reset">{{ t('graph.reset') }}</PrksButton>
      <PrksDisclosureButton
        :expanded="false"
        :controls="chrome?.filtersPanelId"
        data-prks-role="graph-filters-toggle"
      >{{ t('graph.filters') }}</PrksDisclosureButton>
      <PrksDisclosureButton
        :expanded="false"
        :controls="chrome?.legendPanelId"
        data-prks-role="graph-legend-toggle"
      >{{ t('graph.legend') }}</PrksDisclosureButton>
    </div>
    <div
      :id="chrome?.resultsId || undefined"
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
    <div data-prks-role="graph-body">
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
