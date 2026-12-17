<script setup lang="ts">
import { t } from '../../i18n'
import { useEventListener } from '@vueuse/core'
import { computed, inject, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardThumbOptions, type PrksWorkCardOptions } from '../../components/work-card'
import { folderLibraryIntentsKey } from './intents'
import {
  effectiveRecentlyAddedRows,
  recentlyAddedDateLabel,
  recentlyAddedMatchesQuery,
} from './recently-added'
import type { FolderRow, RecentlyAddedWork } from './types'

const props = defineProps<{
  folders: readonly FolderRow[]
  filterQuery: string
  works: RecentlyAddedWork[] | null
  offlineCached: boolean
  unavailable: boolean
  loading: boolean
  generation: number
  /** Bumped when pending work-metadata overlay changes while mounted. */
  overlayRevision: number
}>()

const intents = inject(folderLibraryIntentsKey)
const collectionEl = ref<HTMLElement | null>(null)

const effectiveRows = computed(() => {
  void props.overlayRevision
  if (!props.works) return []
  return effectiveRecentlyAddedRows([...props.works])
})

const filtered = computed(() => {
  const q = props.filterQuery.trim()
  if (!q) return effectiveRows.value
  return effectiveRows.value.filter((w) => recentlyAddedMatchesQuery(w, q, props.folders))
})

const collectionClass = computed(() => {
  void props.generation
  const fn = window.prksWorkBrowseCollectionClass
  return typeof fn === 'function'
    ? fn('prks-folder-library__grid')
    : 'prks-folder-library__grid card-grid' // i18n-exempt: CSS classes
})

const waitingFirstFetch = computed(() => props.loading && !props.works)

function cardContext(work: RecentlyAddedWork): PrksWorkCardOptions {
  const date = recentlyAddedDateLabel(work.created_at)
  if (!date) return {}
  return { subtitle: t('folders.recent.added', { date }), timestamp: { icon: 'calendar-plus', text: date } }
}

const { release } = useWorkCardCollection(collectionEl, {
  source: () =>
    workCardCollectionFingerprint(filtered.value, { suppressThumbnail: props.offlineCached }),
})

// Generic click listener with VueUse scope cleanup (#233). Preview ownership
// stays in work-thumb-lifecycle / legacy helpers.
useEventListener(collectionEl, 'click', (event: MouseEvent) => {
  const btn = (event.target as HTMLElement | null)?.closest(
    '[data-prks-role="new-work-from-recently-added"]',
  )
  if (btn instanceof HTMLElement) {
    event.preventDefault()
    intents?.openWorkModal(btn)
  }
})

defineExpose({ releaseThumbs: () => release() })
</script>

<template>
  <div class="prks-folder-library__scroll prks-folder-library__scroll--added">
    <div
      id="prks-folder-library-recently-added"
      ref="collectionEl"
      :class="collectionClass"
    >
      <PrksInlineMessage v-if="unavailable">{{ t('folders.recent.unavailable') }}</PrksInlineMessage>
      <template v-else-if="!waitingFirstFetch">
        <PrksWorkCard
          v-for="work in filtered"
          :key="String(work.id ?? '')"
          :work="work"
          :options="workCardThumbOptions(offlineCached, cardContext(work))"
        />
        <PrksInlineMessage v-if="!filtered.length && filterQuery.trim()">
          {{ t('folders.recent.noMatch') }}
        </PrksInlineMessage>
        <div v-else-if="!filtered.length" class="prks-folder-tree__empty-state">
          <PrksInlineMessage>{{ t('folders.recent.empty') }}</PrksInlineMessage>
          <p class="prks-folder-tree__empty-hint">
            {{ t('folders.recent.hint') }}
          </p>
          <PrksButton
            variant="primary"
            class="prks-folder-tree__create-btn"
            data-prks-role="new-work-from-recently-added"
          >
            {{ t('folders.recent.newFile') }}
          </PrksButton>
        </div>
      </template>
    </div>
  </div>
</template>
