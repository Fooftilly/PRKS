<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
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
// The list does not refetch on reconnect by itself.
useConnected(retry)

const rootEl = ref<HTMLElement | null>(null)
const titleIconHost = ref<HTMLElement | null>(null)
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
  openSingleMatch,
} = useResearchIndexList<ProjectSummary>({
  icon: 'telescope',
  filter: (items, query) => items.filter((item) => matchesProject(item, query)),
  normalizeQuery: normalizeProjectQuery,
  items: projects,
  unavailable: computed(() => false),
  generation: computed(() => props.generation),
  rootEl,
  titleIconHost,
})

function onCreate(): void {
  void withBusy('create', () => props.intents.create())
}
</script>

<template>
  <div ref="rootEl" class="prks-research-directory" data-prks-projects-index-view>
    <div class="prks-page-header page-header prks-directory-header">
      <div class="page-header__title-row">
        <h2 class="prks-page-title">
          <span ref="titleIconHost" aria-hidden="true"></span>
          {{ t('projects.index.title') }}
        </h2>
        <PrksScopeLine v-if="showToolbar" v-bind="scopeLine" />
      </div>
      <div class="page-header__actions">
        <PrksButton
          icon="plus" :compact-label="t('projects.index.new')" :variant="showToolbar ? 'primary' : 'secondary'"
          id="prks-project-new"
          :busy="actionBusy('create')"
          :disabled="actionBlocked('create')"
          :busy-label="t('common.status.creating')"
          @click="onCreate"
         />
      </div>
      <div v-if="showToolbar" class="prks-directory-header__tools">
        <PrksNameFilter
          v-model="searchQuery"
          input-id="prks-project-search"
          :placeholder="t('projects.index.search')"
          :label="t('projects.index.search')"
          @submit="openSingleMatch"
        />
      </div>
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
      <div id="prks-project-rows" class="list-view prks-research-index">
        <template v-if="filtered.length">
          <PrksResearchRow
            v-for="project in filtered"
            :key="project.id"
            :href="projectHref(project.id)"
            :title="project.title"
            :icon-html="rowIconHtml"
            :meta="projectSummaryMeta(project, searchQuery)"
            data-prks-role="project-row"
          />
        </template>
        <div v-else-if="showEmptyData && !refreshFailed" class="prks-research-index__empty">
          <p class="meta-row">{{ t('projects.index.empty') }}</p>
          <p class="meta-row">{{ t('projects.index.emptyHint') }}</p>
          <p>
            <PrksButton icon="plus" id="prks-project-new-empty" :disabled="actionBlocked('create')" @click="onCreate">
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
  </div>
</template>
