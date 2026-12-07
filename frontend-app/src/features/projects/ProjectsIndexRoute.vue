<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksState from '../../components/PrksState.vue'
import { t } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import type { ProjectSummary } from '../../api/projects'
import { useConnected } from './connected'
import type { ProjectIntents } from './intents'
import { useProjectsList } from './records'
import { matchesProject, normalizeProjectQuery, projectHref, projectSummaryMeta } from './view'

const props = defineProps<{
  intents: ProjectIntents
  generation: number
}>()

const { projects, loaded, loading, loadFailed, refreshFailed, retry } = useProjectsList()
const { actionBusy, actionBlocked, withBusy } = usePendingAction()
const connected = useConnected(retry)

const rootEl = ref<HTMLElement | null>(null)
const titleIconHost = ref<HTMLElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const {
  searchQuery,
  filtered,
  normalizedQuery,
  showToolbar,
  showEmptyData,
  showSearchEmpty,
  rowIconHtml,
  scopeLine,
  clearSearch,
} = useResearchIndexList<ProjectSummary>({
  icon: 'telescope',
  scopeLabel: computed(() => t('projects.index.title')),
  filter: (items, query) => items.filter((item) => matchesProject(item, query)),
  normalizeQuery: normalizeProjectQuery,
  items: projects,
  unavailable: computed(() => !connected.value),
  generation: computed(() => props.generation),
  rootEl,
  titleIconHost,
  searchInput,
})

function onCreate(): void {
  void withBusy('create', () => props.intents.create())
}
</script>

<template>
  <div ref="rootEl" data-prks-projects-index-view>
    <template v-if="!connected">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('projects.error.offline') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">{{ t('common.offline.itemUnavailable') }}</PrksInlineMessage>
    </template>
    <template v-else>
      <div class="prks-page-header page-header">
        <div class="page-header__title-row">
          <h2 class="prks-page-title">
            <span ref="titleIconHost" aria-hidden="true"></span>
            {{ t('projects.index.title') }}
          </h2>
          <div class="page-header__actions">
            <PrksButton
              id="prks-project-new"
              :busy="actionBusy('create')"
              :disabled="actionBlocked('create')"
              :busy-label="t('common.status.creating')"
              @click="onCreate"
            >
              {{ t('projects.index.new') }}
            </PrksButton>
          </div>
        </div>
        <PrksScopeLine v-if="loaded" v-bind="scopeLine" />
      </div>
      <PrksInlineMessage v-if="refreshFailed" tone="error" status data-prks-projects-refresh-error>
        {{ t('projects.error.refresh') }}
        <PrksButton variant="secondary" size="sm" data-prks-role="projects-refresh-retry" @click="retry">
          {{ t('projects.index.tryAgain') }}
        </PrksButton>
      </PrksInlineMessage>
      <PrksState v-if="loading" kind="loading" :message="t('projects.index.loading')" />
      <PrksState v-else-if="loadFailed" kind="error" :message="t('projects.error.load')" data-prks-projects-load-error>
        <PrksButton variant="secondary" size="sm" @click="retry">{{ t('projects.index.tryAgain') }}</PrksButton>
      </PrksState>
      <template v-if="loaded">
        <div v-if="showToolbar" class="prks-toolbar prks-research-index__toolbar">
          <input
            id="prks-project-search"
            ref="searchInput"
            v-model="searchQuery"
            type="search"
            class="prks-input"
            autocomplete="off"
            :placeholder="t('projects.index.search')"
            :aria-label="t('projects.index.search')"
          >
        </div>
        <div id="prks-project-rows" class="list-view prks-research-index">
          <template v-if="filtered.length">
            <PrksResearchRow
              v-for="project in filtered"
              :key="project.id"
              :href="projectHref(project.id)"
              :title="project.title"
              :icon-html="rowIconHtml"
              :meta="projectSummaryMeta(project)"
              data-prks-role="project-row"
            />
          </template>
          <div v-else-if="showEmptyData && !refreshFailed" class="prks-research-index__empty">
            <p class="meta-row">{{ t('projects.index.empty') }}</p>
            <p class="meta-row">{{ t('projects.index.emptyHint') }}</p>
            <p>
              <PrksButton id="prks-project-new-empty" :disabled="actionBlocked('create')" @click="onCreate">
                {{ t('projects.index.new') }}
              </PrksButton>
            </p>
          </div>
          <div v-else-if="showSearchEmpty" class="prks-research-index__empty">
            <p class="meta-row">{{ t('projects.index.noMatch', { query: normalizedQuery }) }}</p>
            <p>
              <PrksButton variant="ghost" size="sm" data-research-search-clear @click="clearSearch">
                {{ t('common.clearSearch') }}
              </PrksButton>
            </p>
          </div>
        </div>
      </template>
    </template>
  </div>
</template>
