<script setup lang="ts">
import { t } from '../../i18n'
import { useEventListener } from '@vueuse/core'
import { computed, inject, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import { useWorkSort } from '../../components/work-sort'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardId, workCardThumbOptions, type PrksWorkCardOptions } from '../../components/work-card'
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

const emit = defineEmits<{ retry: []; clear: [] }>()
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

const sorted = useWorkSort('added', filtered)
const collectionClass = computed(() => {
  void props.generation
  const fn = window.prksWorkBrowseCollectionClass
  return typeof fn === 'function'
    ? fn('prks-folder-library__grid')
    : 'prks-folder-library__grid card-grid' // i18n-exempt: CSS classes
})

const waitingFirstFetch = computed(() => props.loading && !props.works)

const retryButton = ref<InstanceType<typeof PrksButton> | null>(null)
let retried = false
function retry(): void {
  retried = true
  emit('retry')
}
// Retry hides while it loads; put keyboard focus back on it, or on the list once it loads.
watch(
  () => props.loading,
  (loading) => {
    if (loading || !retried) return
    retried = false
    if (document.activeElement && document.activeElement !== document.body) return
    if (retryButton.value) retryButton.value.focus()
    else collectionEl.value?.focus()
  },
  { flush: 'post' },
)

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
      tabindex="-1"
    >
      <div v-if="unavailable || waitingFirstFetch" class="added-feedback">
        <PrksInlineMessage status>{{ loading ? t('common.status.loading') : t('folders.recent.unavailable') }}</PrksInlineMessage>
        <PrksButton
          v-if="unavailable && !loading"
          ref="retryButton"
          icon="rotate-ccw"
          data-prks-role="added-retry"
          @click="retry"
        >{{ t('common.action.retry') }}</PrksButton>
      </div>
      <template v-else>
        <PrksWorkList v-slot="{ row: work }" :rows="sorted" :scope="filterQuery" :row-key="workCardId" :suppress-thumbs="offlineCached">
          <PrksWorkCard :work="work" :options="workCardThumbOptions(offlineCached, cardContext(work))" />
        </PrksWorkList>
        <div v-if="!filtered.length && filterQuery.trim()" class="added-feedback">
          <PrksInlineMessage status>{{ t('folders.recent.noMatch') }}</PrksInlineMessage>
          <PrksButton icon="x" data-prks-role="added-clear" @click="emit('clear')">
            {{ t('common.clearSearch') }}
          </PrksButton>
        </div>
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

<style scoped>
.added-feedback {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  align-content: center;
  gap: var(--space-sm);
  min-height: 5rem;
  padding-block: var(--space-sm);
}
.added-feedback .prks-inline-message { margin: 0; }
@media (max-width: 900px), (any-pointer: coarse) {
  .added-feedback .prks-btn { min-height: 44px; }
}
</style>
