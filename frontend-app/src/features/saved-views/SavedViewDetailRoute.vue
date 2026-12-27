<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksLinkButton from '../../components/PrksLinkButton.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksWorkSort from '../../components/PrksWorkSort.vue'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import type { KeptFilter } from '../../route-surface/kept-filter'
import SearchResultsCollection from '../search/SearchResultsCollection.vue'
import { searchResultCount } from '../search/projection'
import type { SavedViewIntents } from './intents'
import { savedViewSummary, type SavedViewDetailProjection } from './projection'

const props = defineProps<{
  projection: SavedViewDetailProjection
  intents: SavedViewIntents
  kept?: KeptFilter
}>()

const { actionBusy, withBusy } = usePendingAction()
const rootEl = ref<HTMLElement | null>(null)
const modeHost = ref<HTMLElement | null>(null)
const deleteError = shallowRef<LiveText>(NO_TEXT)
const view = computed(() => props.projection.view)
const total = computed(() => searchResultCount(props.projection.results))

function retry(): void {
  void withBusy('retry', () => props.intents.retryDetail(props.projection.viewId))
}

function edit(): void {
  if (view.value) props.intents.edit(view.value)
}

function remove(): void {
  const current = view.value
  if (!current) return
  void withBusy('delete', async () => {
    const outcome = await props.intents.remove(current.id)
    if (outcome.status === 'error') deleteError.value = outcome.message
    else if (outcome.status === 'success') deleteError.value = NO_TEXT
  })
}

function paintMode(): void {
  const host = modeHost.value
  if (!host) return
  host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-saved-view') ?? ''
  window.prksBindWorkBrowseMode?.(rootEl.value)
  window.prksRefreshIcons?.(rootEl.value)
}

onMounted(paintMode)
watch(() => props.projection.generation, paintMode, { flush: 'post' })
</script>

<template>
  <div v-if="view" ref="rootEl" class="saved-view-detail">
    <div class="prks-page-header page-header">
      <div class="page-header__title-row">
        <div class="saved-view-detail__heading">
          <h2 class="prks-page-title">{{ view.name }}</h2>
          <p class="meta-row saved-view-detail__summary">{{ savedViewSummary(view.search) }}</p>
          <PrksScopeLine v-if="!projection.results.failure" :total="total" :label="t('search.result', { count: total })" />
        </div>
        <div class="page-header__actions">
          <PrksWorkSort list="savedView" :count="projection.results.rows.length" />
          <div ref="modeHost" class="work-html-slot" data-prks-saved-view-mode-host></div>
          <PrksLinkButton
            class="prks-btn--compact"
            :href="projection.searchHash"
            :title="t('savedViews.openAsSearch')"
          >
            <PrksIcon class="prks-btn__icon" name="search" size="nav" />
            <span class="prks-btn__label">{{ t('savedViews.openAsSearch') }}</span>
          </PrksLinkButton>
          <div data-prks-work-selection-host></div>
          <PrksButton icon="pencil" :compact-label="t('common.action.edit')" id="prks-saved-view-edit" @click="edit" />
          <PrksButton
            icon="trash"
            :compact-label="t('savedViews.deleteView')"
            id="prks-saved-view-delete"
            variant="danger"
            :data-sv-delete="view.id"
            :busy="actionBusy('delete')"
            :busy-label="t('common.status.deleting')"
            @click="remove"
          />
        </div>
      </div>
    </div>
    <PrksInlineMessage v-if="deleteError()" tone="error" status data-sv-delete-error>
      {{ deleteError() }}
    </PrksInlineMessage>
    <SearchResultsCollection
      :projection="projection.results"
      sort-list="savedView"
      :filter-scope="view.id"
      :kept="kept"
      :retrying="actionBusy('retry')"
      @retry="retry"
    />
  </div>
  <div v-else-if="projection.availability === 'error'" data-prks-saved-view-load-error>
    <div class="prks-page-header page-header">
      <h2 class="prks-page-title">{{ t('savedViews.loadFailed') }}</h2>
    </div>
    <div class="saved-view-recovery">
      <PrksButton
        variant="primary"
        icon="rotate-ccw"
        :busy="actionBusy('retry')"
        :busy-label="t('common.status.loading')"
        @click="retry"
      >{{ t('savedViews.tryAgain') }}</PrksButton>
      <PrksLinkButton href="#/views">{{ t('savedViews.back') }}</PrksLinkButton>
    </div>
  </div>
  <div v-else data-prks-saved-view-not-found>
    <div class="prks-page-header page-header">
      <h2 class="prks-page-title">{{ t('savedViews.notFound') }}</h2>
    </div>
    <div class="saved-view-recovery"><PrksLinkButton href="#/views">{{ t('savedViews.back') }}</PrksLinkButton></div>
  </div>
</template>
