<script lang="ts">
// Each pane can be its own Vue root.
let filterSequence = 0
</script>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { keyHas, nameFilterKey } from '../name-filter'
import PrksState from '../../components/PrksState.vue'
import { t, type LiveText } from '../../i18n'
import { usePendingAction } from '../../route-surface/pending-action'
import type { SavedViewIntents } from './intents'
import { SAVED_VIEWS_EMPTY, SAVED_VIEWS_EMPTY_HINT } from './projection'
import { useSavedViewsList } from './useSavedViewsList'

const props = defineProps<{
  intents: SavedViewIntents
}>()

const { rows, loaded, loading, loadError, refreshError, retry } = useSavedViewsList()

const { actionBusy, actionBlocked, withBusy } = usePendingAction()
const rootEl = ref<HTMLElement | null>(null)
const rowErrors = ref<Record<string, LiveText>>({})
const headerIcon = computed(() => window.prksPageHeaderIconHtml?.('bookmark') ?? '')
const openIcon = computed(() => window.prksIcon?.('chevronRight', { size: 'nav' }) ?? '')

const filterId = `saved-views-filter-${++filterSequence}`
const filter = ref('')
const matches = computed(() => {
  if (!filter.value.trim()) return rows.value
  const needle = nameFilterKey(filter.value.trim())
  return rows.value.filter(row =>
    keyHas(nameFilterKey(row.name), needle) || keyHas(nameFilterKey(row.summary), needle),
  )
})

function openMatch(): void {
  if (filter.value.trim() && matches.value.length === 1) {
    rootEl.value?.querySelector<HTMLAnchorElement>('.saved-views-page__list-main')?.click()
  }
}

function deleteKey(viewId: string): string {
  return `delete:${viewId}`
}

function editKey(viewId: string): string {
  return `edit:${viewId}`
}

function showRowError(viewId: string, message: LiveText): void {
  rowErrors.value = { ...rowErrors.value, [viewId]: message }
}

function thrown(err: unknown): LiveText | null {
  const said = err instanceof Error ? err.message.trim() : ''
  return said ? () => said : null
}

function clearRowError(viewId: string): void {
  if (!rowErrors.value[viewId]) return
  const next = { ...rowErrors.value }
  delete next[viewId]
  rowErrors.value = next
}

function edit(viewId: string, event?: MouseEvent): void {
  // The button is disabled while the record loads, which takes focus off it.
  const opener = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null
  void withBusy(editKey(viewId), async () => {
    try {
      const outcome = await props.intents.editById(viewId, opener)
      if (outcome.status === 'error') showRowError(viewId, outcome.message)
      else if (outcome.status === 'success') clearRowError(viewId)
    } catch (err) {
      showRowError(viewId, thrown(err) ?? (() => t('savedViews.error.edit')))
    }
  })
}

function remove(viewId: string): void {
  void withBusy(deleteKey(viewId), async () => {
    try {
      const outcome = await props.intents.removeFromIndex(viewId)
      if (outcome.status === 'error') showRowError(viewId, outcome.message)
      else if (outcome.status === 'success') clearRowError(viewId)
    } catch (err) {
      showRowError(viewId, thrown(err) ?? (() => t('savedViews.error.delete')))
    }
  })
}

function refreshIcons(): void {
  window.prksRefreshIcons?.(rootEl.value)
}

// The header icon paints on mount, whatever the first read does; row icons
// follow the rows after each read and write.
onMounted(refreshIcons)
watch(matches, refreshIcons, { flush: 'post' })
</script>

<template>
  <div ref="rootEl" class="saved-views-page">
    <div class="prks-page-header page-header saved-views-page__header">
      <div class="page-header__title-row">
        <h1 class="prks-page-title">
          <span class="work-html-slot" v-html="headerIcon"></span>
          {{ t('savedViews.title') }}
        </h1>
        <PrksScopeLine v-if="rows.length" :total="rows.length" :shown="matches.length" :filter="filter" />
      </div>
      <PrksNameFilter
        v-if="rows.length > 1 || filter"
        v-model="filter"
        :input-id="filterId"
        :label="t('savedViews.filter')"
        :placeholder="t('savedViews.filter')"
        @submit="openMatch"
      />
    </div>
    <PrksInlineMessage v-if="refreshError" tone="error" status data-saved-views-refresh-error>
      {{ refreshError }}
    </PrksInlineMessage>
    <PrksState v-if="loading" kind="loading" :message="t('savedViews.loading')" data-saved-views-loading />
    <PrksPageState
      v-else-if="loadError"
      kind="failed"
      level="h2"
      :reason="loadError"
      :page="t('routes.savedViews.title')"
      :on-retry="retry"
      data-saved-views-load-error
    />
    <div v-if="loaded" class="list-view saved-views-page__list">
      <template v-if="rows.length">
        <p v-if="!matches.length" class="meta-row">{{ t('savedViews.noMatch') }}</p>
        <div v-for="row in matches" :key="row.id" class="project-card saved-views-page__list-item">
          <a class="saved-views-page__list-main" :href="row.href" :title="t('savedViews.open')">
            <span class="saved-views-page__label">
              <span class="saved-views-page__name">{{ row.name }}</span>
              <span class="meta-row saved-views-page__summary">{{ row.summary }}</span>
            </span>
            <span class="work-html-slot" aria-hidden="true" v-html="openIcon"></span>
          </a>
          <div class="saved-views-page__row-actions" role="group" :aria-label="row.name">
            <PrksButton
              icon="pencil"
              :compact-label="t('common.action.edit')"
              variant="secondary"
              size="sm"
              :data-sv-index-edit="row.id"
              :busy="actionBusy(editKey(row.id))"
              :disabled="actionBlocked(editKey(row.id))"
              :busy-label="t('savedViews.opening')"
              @click="edit(row.id, $event)"
            />
            <PrksButton
              icon="trash"
              :compact-label="t('common.action.delete')"
              variant="quiet-danger"
              size="sm"
              :data-sv-index-delete="row.id"
              :busy="actionBusy(deleteKey(row.id))"
              :disabled="actionBlocked(deleteKey(row.id))"
              :busy-label="t('common.status.deleting')"
              @click="remove(row.id)"
            />
          </div>
          <PrksInlineMessage
            v-if="rowErrors[row.id]"
            tone="error"
            status
            class="saved-views-page__row-error"
            :data-sv-index-error="row.id"
          >
            {{ rowErrors[row.id]?.() }}
          </PrksInlineMessage>
        </div>
      </template>
      <template v-else-if="!refreshError">
        <p class="meta-row saved-views-page__empty">{{ SAVED_VIEWS_EMPTY() }}</p>
        <p class="meta-row">{{ SAVED_VIEWS_EMPTY_HINT() }}</p>
        <p>
          <PrksButton id="prks-saved-views-empty-search" icon="search" @click="intents.openSearch()">
            {{ t('savedViews.searchOrJump') }}
          </PrksButton>
        </p>
      </template>
    </div>
  </div>
</template>
