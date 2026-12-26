<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import { ARGUMENT_INDEX_FILTER_KEY } from '../stored-filter'
import { argumentDomScopeKey } from './dom-scope'
import { argumentIntentsKey } from './intents'
import { useArgumentPendingAction } from './pending-action'
import { argumentKindUi, filterArgumentIndexItems } from './match'
import ArgumentRow from './ArgumentRow.vue'
import type { ArgumentIndexProjection } from './projection'
import type { ArgumentKind } from './types'

const MUTATION_ROLE = 'argument-mutation-control'

const props = defineProps<{
  projection: ArgumentIndexProjection
}>()

const intents = inject(argumentIntentsKey)
const unavailable = computed(() => props.projection.availability === 'unavailable')
const kindUi = computed(() => argumentKindUi(props.projection.kind))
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
} = useResearchIndexList({
  filterKey: ARGUMENT_INDEX_FILTER_KEY,
  icon: 'messages-square',
  filter: filterArgumentIndexItems,
  items: computed(() => props.projection.items),
  unavailable,
  generation: computed(() => props.projection.generation),
  rootEl,
  titleIconHost,
})
const { actionBusy, actionBlocked, withBusy } = useArgumentPendingAction()

/** Header keeps both creates. An empty state exposes one. */
const emptyActionKind = computed((): ArgumentKind => {
  const kinds = kindUi.value.creationKinds
  if (kinds.length === 1 && kinds[0]) return kinds[0]
  return 'argument'
})

const KIND_FILTERS = ['all', 'argument', 'stance'] as const
const domScope = inject(argumentDomScopeKey, 'prks-arg-pane')
const rowsId = `${domScope}-rows`

function kindTabId(kind: (typeof KIND_FILTERS)[number]): string {
  return `${domScope}-kind-${kind}`
}

function tabSelected(kind: 'all' | ArgumentKind): boolean {
  return props.projection.kind === kind
}

function isKindFilter(value: string | null): value is (typeof KIND_FILTERS)[number] {
  return value === 'all' || value === 'argument' || value === 'stance'
}

const activeTabId = computed(() => kindTabId(props.projection.kind))

function onFilter(kind: 'all' | ArgumentKind): void {
  intents?.filterKind(kind)
}

/** Horizontal tabs: Left/Right wrap, Home/End jump, and the selected kind follows focus. */
function onTabKeydown(event: KeyboardEvent): void {
  if (!(event.target instanceof Element)) return
  const currentKind = event.target.getAttribute('data-arg-filter')
  if (!isKindFilter(currentKind)) return
  const current = KIND_FILTERS.indexOf(currentKind)
  let next = current
  if (event.key === 'ArrowRight') next = (current + 1) % KIND_FILTERS.length
  else if (event.key === 'ArrowLeft') next = (current + KIND_FILTERS.length - 1) % KIND_FILTERS.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = KIND_FILTERS.length - 1
  else return
  event.preventDefault()
  const kind = KIND_FILTERS[next]!
  if (!tabSelected(kind)) onFilter(kind)
  rootEl.value?.querySelector<HTMLButtonElement>(`[data-arg-filter="${kind}"]`)?.focus()
}

function onCreate(kind: ArgumentKind): void {
  void withBusy(`create:${kind}`, () => intents?.create(kind) ?? Promise.resolve())
}
</script>

<template>
  <div ref="rootEl" class="prks-research-directory" data-prks-arguments-index-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('arguments.index.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.listNotCached') }}
      </PrksInlineMessage>
    </template>
    <template v-else>
      <div class="prks-page-header page-header prks-directory-header">
        <div class="page-header__title-row">
          <h2 class="prks-page-title">
            <span ref="titleIconHost" aria-hidden="true"></span>
            {{ t('arguments.index.title') }}
          </h2>
          <PrksScopeLine v-if="showToolbar" v-bind="scopeLine" />
        </div>
        <div class="page-header__actions">
          <PrksButton
            icon="plus"
            id="prks-argument-new"
            :aria-label="actionBusy('create:argument') ? undefined : t('arguments.index.newArgument')"
            :data-prks-role="MUTATION_ROLE"
            :busy="actionBusy('create:argument')"
            :disabled="actionBlocked('create:argument')"
            :busy-label="t('common.status.creating')"
            @click="onCreate('argument')"
          >
            {{ t('arguments.kind.argument') }}
          </PrksButton>
          <PrksButton
            icon="plus"
            id="prks-stance-new"
            :aria-label="actionBusy('create:stance') ? undefined : t('arguments.index.newStance')"
            :data-prks-role="MUTATION_ROLE"
            :busy="actionBusy('create:stance')"
            :disabled="actionBlocked('create:stance')"
            :busy-label="t('common.status.creating')"
            @click="onCreate('stance')"
          >
            {{ t('arguments.kind.stance') }}
          </PrksButton>
        </div>
        <div v-if="showToolbar" class="prks-directory-header__tools">
          <PrksNameFilter
            v-model="searchQuery"
            input-id="prks-argument-search"
            :placeholder="t('arguments.index.search')"
            :label="t('arguments.index.search')"
            @submit="openSingleMatch"
          />
        </div>
      </div>
      <div
        class="prks-tabs"
        role="tablist"
        aria-orientation="horizontal"
        :aria-label="t('arguments.index.kindTabs')"
        @keydown="onTabKeydown"
      >
        <button
          :id="kindTabId('all')"
          type="button"
          class="prks-tab"
          :class="{ 'is-active': tabSelected('all') }"
          role="tab"
          :aria-selected="tabSelected('all') ? 'true' : 'false'"
          :aria-controls="rowsId"
          :tabindex="tabSelected('all') ? 0 : -1"
          data-arg-filter="all"
          @click="onFilter('all')"
        >
          {{ t('common.filterAll') }}
        </button>
        <button
          :id="kindTabId('argument')"
          type="button"
          class="prks-tab"
          :class="{ 'is-active': tabSelected('argument') }"
          role="tab"
          :aria-selected="tabSelected('argument') ? 'true' : 'false'"
          :aria-controls="rowsId"
          :tabindex="tabSelected('argument') ? 0 : -1"
          data-arg-filter="argument"
          @click="onFilter('argument')"
        >
          {{ t('arguments.index.tabArguments') }}
        </button>
        <button
          :id="kindTabId('stance')"
          type="button"
          class="prks-tab"
          :class="{ 'is-active': tabSelected('stance') }"
          role="tab"
          :aria-selected="tabSelected('stance') ? 'true' : 'false'"
          :aria-controls="rowsId"
          :tabindex="tabSelected('stance') ? 0 : -1"
          data-arg-filter="stance"
          @click="onFilter('stance')"
        >
          {{ t('arguments.index.tabStances') }}
        </button>
      </div>
      <div
        :id="rowsId"
        data-prks-argument-rows
        class="list-view prks-research-index"
        role="tabpanel"
        :aria-labelledby="activeTabId"
      >
        <template v-if="filtered.length">
          <ArgumentRow
            v-for="item in filtered"
            :key="item.id"
            :item="item"
            :query="searchQuery"
            :icon-html="rowIconHtml"
          />
        </template>
        <div v-else-if="showEmptyData" class="prks-research-index__empty">
          <p class="meta-row">{{ kindUi.empty }}</p>
          <p>
            <PrksButton
              icon="plus"
              v-if="emptyActionKind === 'argument'"
              id="prks-argument-new-empty"
              :data-prks-role="MUTATION_ROLE"
              :busy="actionBusy('create:argument')"
              :disabled="actionBlocked('create:argument')"
              :busy-label="t('common.status.creating')"
              @click="onCreate('argument')"
            >
              {{ t('arguments.index.newArgument') }}
            </PrksButton>
            <PrksButton
              icon="plus"
              v-else
              id="prks-stance-new-empty"
              :data-prks-role="MUTATION_ROLE"
              :busy="actionBusy('create:stance')"
              :disabled="actionBlocked('create:stance')"
              :busy-label="t('common.status.creating')"
              @click="onCreate('stance')"
            >
              {{ t('arguments.index.newStance') }}
            </PrksButton>
          </p>
        </div>
        <div v-else-if="showSearchEmpty" class="prks-research-index__empty">
          <p class="meta-row">{{ kindUi.noMatch(normalizedQuery) }}</p>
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
