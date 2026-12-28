<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksState from '../../components/PrksState.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import { usePendingAction } from '../../route-surface/pending-action'
import { useNoteFilter } from './filter'
import { noteHref, type NoteIntents } from './intents'
import { useNotesList, type NoteRow } from './records'
import { noteMeta, noteName } from './view'

const props = defineProps<{ intents: NoteIntents; generation: number }>()

const { notes, loaded, loading, loadFailed, refreshFailed, retry } = useNotesList()
const { actionBusy, actionBlocked, withBusy } = usePendingAction()
// The list does not read again on a reconnect by itself.
const connected = useConnected(retry)
const unavailable = computed(() => loadFailed.value && !connected.value)

const searchId = newDomId()
const rootEl = ref<HTMLElement | null>(null)
const titleIconHost = ref<HTMLElement | null>(null)
const { filter, follow, failed: searchFailed } = useNoteFilter()
const {
  searchQuery, filtered, normalizedQuery, showToolbar, showEmptyData, showSearchEmpty, rowIconHtml, scopeLine,
  clearSearch, openSingleMatch,
} = useResearchIndexList<NoteRow>({
  icon: 'notebook-pen',
  items: notes,
  filter,
  unavailable,
  generation: computed(() => props.generation),
  rootEl,
  titleIconHost,
})
follow(searchQuery)

function onCreate(): void {
  void withBusy('create', () => props.intents.create())
}
</script>

<template>
  <div ref="rootEl" class="prks-research-directory" data-prks-notes-index>
    <div class="prks-page-header page-header prks-directory-header">
      <div class="page-header__title-row">
        <h1 class="prks-page-title">
          <span ref="titleIconHost" aria-hidden="true"></span>
          {{ t('notes.index.title') }}
        </h1>
        <PrksScopeLine v-if="showToolbar" v-bind="scopeLine" />
      </div>
      <div class="page-header__actions">
        <PrksButton
          icon="plus"
          :compact-label="t('notes.index.new')"
          :variant="showToolbar ? 'primary' : 'secondary'"
          data-prks-edit
          data-prks-role="note-new"
          :busy="actionBusy('create')"
          :disabled="actionBlocked('create')"
          :busy-label="t('common.status.creating')"
          @click="onCreate"
        />
      </div>
      <!-- In the page before the Notes are read, so that Back can restore its text. -->
      <div v-show="showToolbar" class="prks-directory-header__tools">
        <PrksNameFilter
          v-model="searchQuery"
          :input-id="searchId"
          :placeholder="t('notes.index.search')"
          :label="t('notes.index.search')"
          @submit="openSingleMatch"
        />
      </div>
    </div>
    <PrksInlineMessage v-if="refreshFailed" tone="error" status>
      {{ t('notes.index.refreshFailed') }}
      <PrksButton variant="secondary" size="sm" @click="retry">{{ t('common.action.retry') }}</PrksButton>
    </PrksInlineMessage>
    <p v-if="searchFailed" class="meta-row" role="status">{{ t('notes.index.searchPart') }}</p>
    <PrksState v-if="loading" kind="loading" :message="t('notes.index.loading')" />
    <PrksPageState
      v-else-if="loadFailed"
      :kind="unavailable ? 'offline' : 'failed'"
      level="h2"
      :reason="t(unavailable ? 'notes.index.unavailable' : 'notes.index.loadFailed')"
      :page="t('notes.index.title')"
      :on-retry="retry"
    />
    <div v-if="loaded" class="list-view prks-research-index">
      <PrksResearchRow
        v-for="note in filtered"
        :key="note.id"
        :href="noteHref(note.id)"
        :title="noteName(note)"
        :icon-html="rowIconHtml"
        :meta="noteMeta(note)"
        data-prks-role="note-row"
      />
      <div v-if="showEmptyData && !refreshFailed" class="prks-research-index__empty">
        <p class="meta-row">{{ t('notes.index.empty') }}</p>
        <p class="meta-row">{{ t('notes.index.emptyHint') }}</p>
        <p data-prks-edit>
          <PrksButton icon="plus" :disabled="actionBlocked('create')" @click="onCreate">
            {{ t('notes.index.new') }}
          </PrksButton>
        </p>
      </div>
      <div v-else-if="showSearchEmpty" class="prks-research-index__empty">
        <p class="meta-row">{{ t('notes.index.noMatch', { query: normalizedQuery }) }}</p>
        <p>
          <PrksButton variant="ghost" size="sm" data-research-search-clear @click="clearSearch">
            {{ t('common.clearSearch') }}
          </PrksButton>
        </p>
      </div>
    </div>
  </div>
</template>
