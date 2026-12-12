<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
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
const shown = computed(() => {
  const term = query.value.trim().toLowerCase()
  return term ? items.value.filter(item => playlistTitleText(item.title).toLowerCase().includes(term)) : items.value
})

function openMatch(): void {
  if (query.value.trim() && shown.value.length === 1) intents?.openPlaylist(shown.value[0].id)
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
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('playlists.index.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.itemUnavailable') }}
      </PrksInlineMessage>
    </template>
    <div v-else class="playlists-page">
      <div class="prks-page-header page-header prks-directory-header">
        <div class="page-header__title-row">
          <h2 class="prks-page-title"><PrksIcon name="clapperboard" size="nav" />{{ t('playlists.index.title') }}</h2>
          <PrksScopeLine v-if="items.length" :shown="shown.length" :total="items.length" :filter="query.trim()" />
        </div>
        <PrksButton
          icon="plus"
          id="prks-playlists-header-new"
          :compact-label="t('playlists.index.new')"
          :variant="items.length ? 'primary' : 'secondary'"
          @click="onCreate"
        />
        <div v-if="items.length" class="prks-directory-header__tools">
          <PrksNameFilter
            v-model="query"
            input-id="prks-playlists-search"
            :label="t('playlists.index.search')"
            :placeholder="t('playlists.index.search')"
            :maxlength="300"
            @submit="openMatch"
          />
        </div>
      </div>
      <div class="list-view playlists-page__list">
        <template v-if="shown.length">
          <div
            v-for="item in shown"
            :key="item.id"
            class="playlists-page__list-item"
            role="link"
            tabindex="0"
            :data-prks-route="rowHref(item.id)"
            data-prks-middleclick-nav="1"
            @keydown.enter.prevent="activateRouteLink"
          >
            <PrksIcon name="clapperboard" size="nav" />
            <span class="playlists-page__name">{{ playlistTitleText(item.title) }}</span>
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
