<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksState from '../../components/PrksState.vue'
import { t } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import { PROJECT_STATES, type ProjectState, type ProjectSummary } from '../../api/projects'
import { useConnected } from '../../components/use-connected'
import type { ProjectIntents } from './intents'
import { useProjectsList } from './records'
import { projectHref } from '../../routing/route-model'
import { matchesProject, projectEditorDomId, rankProjects, projectStateLabel, projectSummaryMeta } from './view'

const props = defineProps<{
  intents: ProjectIntents
  generation: number
}>()

const { projects, loaded, loading, loadFailed, refreshFailed, retry } = useProjectsList()
const { actionBusy, actionBlocked, withBusy } = usePendingAction()
// The list does not refetch on reconnect by itself.
const connected = useConnected(retry)
const unavailable = computed(() => loadFailed.value && !connected.value)

type StateChoice = ProjectState | 'all'
const stateGroupId = projectEditorDomId('state-filter')
const selectedState = ref<StateChoice>('all')
function stateLabel(state: StateChoice): string {
  return state === 'all' ? t('common.filterAll') : projectStateLabel(state)
}

// Derive the choices from the entire list so typing never removes a filter.
const availableStates = computed(() => PROJECT_STATES.filter(state => projects.value.some(item => item.state === state)))
const choices = computed<StateChoice[]>(() => ['all', ...availableStates.value])
watch(availableStates, (states) => {
  const stale = selectedState.value !== 'all' && !states.includes(selectedState.value)
  if (states.length >= 2 && !stale) return
  selectedState.value = 'all'
  // The focused choice can leave with its state, or the whole group can.
  const group = document.getElementById(stateGroupId)
  if (!group?.contains(document.activeElement)) return
  void nextTick(() => {
    const target = document.getElementById(stateGroupId)?.querySelector<HTMLInputElement>('input[value="all"]')
      ?? document.getElementById('prks-project-search')
    target?.focus()
  })
})

const rootEl = ref<HTMLElement | null>(null)
const titleIconHost = ref<HTMLElement | null>(null)
// Back waits for the rows before it returns to its place in the list.
watch(loaded, (ready) => {
  if (ready) rootEl.value?.dispatchEvent(new Event('prks-rows-ready', { bubbles: true }))
}, { flush: 'post' })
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
  filter: (items, query) => rankProjects(items.filter((item) =>
    (selectedState.value === 'all' || item.state === selectedState.value) && matchesProject(item, query),
  ), query),
  items: projects,
  unavailable,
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
        <h1 class="prks-page-title">
          <span ref="titleIconHost" aria-hidden="true"></span>
          {{ t('projects.index.title') }}
        </h1>
        <PrksScopeLine v-if="showToolbar" v-bind="scopeLine" :filter="selectedState !== 'all' || scopeLine.filter" />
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
      <!-- In the page before the Projects are read, so that Back can restore its text. -->
      <div v-show="showToolbar" class="prks-directory-header__tools">
        <PrksNameFilter
          v-model="searchQuery"
          input-id="prks-project-search"
          :placeholder="t('projects.index.search')"
          :label="t('projects.index.search')"
          @submit="openSingleMatch"
        />
      </div>
      <PrksChoiceGroup
        v-if="showToolbar && availableStates.length > 1"
        :id="stateGroupId"
        v-model="selectedState"
        class="project-states"
        :label="t('projects.detail.state')"
        :choices="choices"
        :label-for="stateLabel"
        :short-label-for="stateLabel"
        :disabled="false"
      />
    </div>
    <PrksInlineMessage v-if="refreshFailed" tone="error" status data-prks-projects-refresh-error>
      {{ t('projects.error.refresh') }}
      <PrksButton variant="secondary" size="sm" data-prks-role="projects-refresh-retry" @click="retry">
        {{ t('projects.index.tryAgain') }}
      </PrksButton>
    </PrksInlineMessage>
    <PrksState v-if="loading" data-prks-rows-loading kind="loading" :message="t('projects.index.loading')" />
    <PrksPageState
      v-else-if="loadFailed"
      :kind="unavailable ? 'offline' : 'failed'"
      level="h2"
      :reason="t(unavailable ? 'projects.index.unavailable' : 'projects.error.load')"
      :page="t('projects.index.title')"
      :on-retry="retry"
    />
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

<style scoped>
.project-states { grid-column: 1 / -1; }
.project-states :deep(.prks-field__label) {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.project-states :deep(.prks-choice-group) {
  display: inline-flex;
  flex-wrap: wrap;
  justify-self: start;
  align-self: start;
  max-width: 100%;
}
.project-states :deep(.prks-segmented__btn) {
  flex: 1 1 auto;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .project-states :deep(.prks-segmented__btn) { min-width: 44px; }
}
@container prks-directory (max-width: 40rem) {
  .project-states :deep(.prks-choice-group) { width: 100%; }
}
</style>
