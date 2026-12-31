<script setup lang="ts">
/** "On maps" on the page of a file, a person, a concept or a project: the places that lead to it. Without one there is no section. */
import { computed, ref, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import { readPlacesOf, type PlaceLink } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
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
/** The server answers no more. */
const MOST = 2000
const limit = ref(PAGE)
const target = computed(() => `${props.kind}:${props.id}`)
watch(target, () => { limit.value = PAGE }, { flush: 'sync' })
const query = useQuery({
  queryKey: computed(() => prksQueryKeys.mapPlaces.of(target.value, limit.value)),
  queryFn: ({ signal }) => readPlacesOf(props, limit.value, signal),
  enabled: computed(() => !!props.id && connected.value),
  // Another member can have changed a map since the last read.
  staleTime: 0,
  placeholderData: (shown, before) => (before?.queryKey[2] === target.value ? shown : undefined),
  retry: false,
}, prksQueryClient())

const places = computed(() => (!connected.value || query.isError.value ? [] : query.data.value?.places ?? []))
const total = computed(() => query.data.value?.total ?? 0)
const headingId = newDomId()
</script>

<template>
  <component
    :is="variant === 'card' ? 'div' : 'section'" v-if="places.length" :class="variant === 'card' ? 'doc-meta-card' : 'research-entity__section'"
    :role="variant === 'card' ? 'group' : undefined" :aria-labelledby="headingId" data-prks-on-maps
  >
    <div v-if="variant === 'card'" class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('pictures.place.onMaps') }}</h3>
      <span class="research-entity__section-count">{{ total }}</span>
    </div>
    <PrksResearchSectionHead v-else :title="t('pictures.place.onMaps')" :heading-id="headingId" :count="total" />
    <ul class="on-maps">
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
    <PrksButton v-if="places.length < total && limit < MOST" class="on-maps__more" size="sm" :busy="query.isPlaceholderData.value" @click="limit += PAGE">{{ t('common.action.loadMore') }}</PrksButton>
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
