<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref } from 'vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { PLAYLISTS_LINK } from '../../app-shell/catalog'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import { filterNames, indexName, nameRank } from '../name-filter'
import { playlistItemCountLabel, playlistTitleText } from './format'
import { playlistIntentsKey } from './intents'
import type { PlaylistIndexProjection } from './projection'

const props = defineProps<{
  projection: PlaylistIndexProjection
}>()

const intents = inject(playlistIntentsKey)
const unavailable = computed(() => props.projection.availability === 'unavailable')
const items = computed(() => props.projection.items)

const query = ref('')
const rows = computed(() => items.value.map(item => {
  const title = playlistTitleText(item.title)
  const aliases = item.description.trim() ? [item.description] : []
  return { ...item, title, aliases, ...indexName(title, aliases) }
}))
const results = computed(() => {
  const { matches, needle } = filterNames(rows.value, query.value)
  if (!needle) return { matches, needle }
  return { needle, matches: matches.sort((a, b) => nameRank(a.row.nameKey, needle) - nameRank(b.row.nameKey, needle)) }
})

function openMatch(): void {
  const { needle, matches } = results.value
  if (needle && matches.length === 1) intents?.openPlaylist(matches[0].row.id)
}

function rowHref(id: string): string {
  return `#/playlists/${encodeURIComponent(id)}`
}

function onCreate(): void {
  intents?.create()
}

function activateRouteLink(event: KeyboardEvent): void {
  const target = event.currentTarget
  if (target instanceof HTMLElement) target.click()
}
</script>

<template>
  <div data-prks-playlists-index-view>
    <div class="playlists-page">
      <PrksListHeader :link="PLAYLISTS_LINK">
        <template #count>
          <button
            type="button"
            class="prks-hint-btn playlists-page__hint"
            data-prks-hint-type="playlists"
            :aria-label="t('playlists.index.about')"
            aria-expanded="false"
            aria-controls="prks-hint-popover"
          >?</button>
          <PrksScopeLine v-if="items.length" :shown="results.matches.length" :total="items.length" :filter="results.needle" />
        </template>
        <template v-if="items.length" #search>
          <PrksNameFilter
            v-model="query"
            input-id="prks-playlists-search"
            :label="t('playlists.index.search')"
            :placeholder="t('playlists.index.search')"
            :maxlength="300"
            @submit="openMatch"
          />
        </template>
        <template #actions>
          <PrksButton
            icon="plus"
            id="prks-playlists-header-new"
            :compact-label="t('playlists.index.new')"
            :variant="items.length || unavailable ? 'primary' : 'secondary'"
            @click="onCreate"
          />
        </template>
      </PrksListHeader>
      <PrksPageState v-if="unavailable" level="h2" kind="offline" :reason="t('playlists.index.unavailable')" :page="t('routes.playlists.title')" />
      <div v-else class="list-view playlists-page__list">
        <template v-if="results.matches.length">
          <div
            v-for="{ row: item, matchedAlias } in results.matches"
            :key="item.id"
            class="playlists-page__list-item"
            role="link"
            tabindex="0"
            :data-prks-route="rowHref(item.id)"
            data-prks-middleclick-nav="1"
            @keydown.enter.prevent="activateRouteLink"
          >
            <PrksIcon name="clapperboard" size="nav" />
            <span class="playlist-summary">
              <span class="playlists-page__name">{{ item.title }}</span>
              <span v-if="matchedAlias" class="meta-row">{{ matchingExcerpt(matchedAlias, query) }}</span>
              <span v-else-if="item.description.trim()" class="meta-row playlist-preview">{{ item.description }}</span>
            </span>
            <span class="meta-row playlists-page__list-stats">{{ playlistItemCountLabel(item.itemCount) }}</span>
            <PrksIcon name="chevronRight" size="sm" />
          </div>
        </template>
        <p v-else-if="items.length" class="meta-row">{{ t('playlists.index.noMatch') }}</p>
        <div v-else class="playlists-page__empty">
          <p class="meta-row">{{ t('playlists.index.empty') }}</p>
          <p>
            <PrksButton icon="plus" id="prks-playlists-empty-new" variant="primary" @click="onCreate">
              {{ t('playlists.index.new') }}
            </PrksButton>
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.playlists-page__hint {
  align-self: center;
  width: 1.5rem;
  height: 1.5rem;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .playlists-page__hint {
    width: 44px;
    height: 44px;
  }
}
.playlist-summary {
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-xs);
}
.playlist-summary .meta-row {
  margin: 0;
  overflow-wrap: anywhere;
}
.playlist-preview {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
