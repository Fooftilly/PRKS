<script setup lang="ts">
/** "On maps" on the page of a file, a person, a concept or a project: the places that lead to it. Without one there is no section. */
import { computed } from 'vue'
import { useInfiniteQuery } from '@tanstack/vue-query'
import { readPlacesOf, type PlaceLink } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { placeLinkOf } from './map-places'

const props = defineProps<{
  kind: PlaceLink['kind']
  id: string
  /** `card` fits the Work panel's cards. */
  variant?: 'section' | 'card'
}>()

// The query reads again by itself when it is enabled again.
const connected = useConnected()
const PAGE = 100
const query = useInfiniteQuery({
  queryKey: computed(() => prksQueryKeys.mapPlaces.of(`${props.kind}:${props.id}`)),
  queryFn: ({ pageParam, signal }) => readPlacesOf(props, PAGE, pageParam, signal),
  initialPageParam: 0,
  getNextPageParam: ({ places, total }, _pages, offset) => (places.length && offset + places.length < total ? offset + places.length : undefined),
  enabled: computed(() => !!props.id && connected.value),
  // Another member can have changed a map since the last read.
  staleTime: 0,
  retry: false,
}, prksQueryClient())

const places = computed(() => (!connected.value ? []
  : [...new Map((query.data.value?.pages ?? []).flatMap((page) => page.places).map((place) => [place.region_id, place])).values()]))
const total = computed(() => query.data.value?.pages.at(-1)?.total ?? 0)
const failed = computed(() => connected.value && query.isError.value)
const again = () => (query.isFetchNextPageError.value ? query.fetchNextPage() : query.refetch())
const headingId = newDomId()
</script>

<template>
  <component
    :is="variant === 'card' ? 'div' : 'section'" v-if="places.length || failed" :class="variant === 'card' ? 'doc-meta-card' : 'research-entity__section'"
    :role="variant === 'card' ? 'group' : undefined" :aria-labelledby="headingId" data-prks-on-maps
  >
    <div v-if="variant === 'card'" class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('pictures.place.onMaps') }}</h3>
      <span v-if="places.length" class="research-entity__section-count">{{ total }}</span>
    </div>
    <PrksResearchSectionHead v-else :title="t('pictures.place.onMaps')" :heading-id="headingId" :count="places.length ? total : undefined" />
    <ul v-if="places.length" class="on-maps">
      <li v-for="place in places" :key="place.region_id">
        <a class="on-maps__place" v-bind="placeLinkOf(place)">
          <PrksIcon name="map-pin" size="nav" />
          <span class="on-maps__words">
            <strong dir="auto">{{ place.name }}</strong>
            <span dir="auto">{{ t('pictures.place.onMap', { map: place.title, page: place.page }) }}</span>
            <span v-if="place.comment" class="on-maps__note" dir="auto">{{ place.comment }}</span>
          </span>
        </a>
      </li>
    </ul>
    <PrksInlineMessage v-if="failed" tone="error" status>
      {{ t('pictures.place.notRead') }}
      <PrksButton size="sm" :busy="query.isFetching.value" data-on-maps-retry @click="again">{{ t('common.action.retry') }}</PrksButton>
    </PrksInlineMessage>
    <PrksButton v-else-if="query.hasNextPage.value" class="on-maps__more" size="sm" :busy="query.isFetchingNextPage.value" @click="query.fetchNextPage()">{{ t('common.action.loadMore') }}</PrksButton>
  </component>
</template>

<style scoped>
.on-maps { margin: 0; padding: 0; list-style: none; }
li + li { border-top: 1px solid var(--border); }
.on-maps__more { margin-top: var(--space-sm); }
.on-maps__place { display: flex; align-items: flex-start; gap: var(--space-sm); padding: var(--space-sm); color: var(--text-primary); font-size: var(--text-md); line-height: 1.4; text-decoration: none; overflow-wrap: anywhere; }
.on-maps__place :deep(svg) { flex: none; margin-top: 2px; color: var(--accent-text); }
.on-maps__words { display: grid; gap: 2px; min-width: 0; }
.on-maps__words strong { color: var(--accent-text); }
.on-maps__words > span { color: var(--text-secondary); font-size: var(--text-sm); }
.on-maps__words > .on-maps__note { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.on-maps__place:is(:hover, :focus-visible) { background: var(--accent-soft); }
.on-maps__place:focus-visible { outline-offset: -2px; }
@media (max-width: 900px), (any-pointer: coarse) {
  .on-maps__place { min-height: 44px; }
}
</style>
