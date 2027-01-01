<script setup lang="ts">
/** The same place on other maps, as rows of the list that it stands in. A page names the first ones only; the rest comes on request. */
import { computed, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { readPlacesOf, type PictureRegion, type PlaceElsewhere } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t, type LiveText } from '../../i18n'
import { placeLinkOf } from './map-places'

const props = defineProps<{ region: PictureRegion }>()
const more = shallowRef<readonly PlaceElsewhere[]>([])
const busy = ref(false)
const problem = shallowRef<LiveText | null>(null)
const others = computed(() => [...new Map([...props.region.same, ...more.value].map((one) => [one.region_id, one])).values()])
const left = computed(() => props.region.same_total - props.region.same.length - more.value.length)
watch(() => props.region.same, () => { more.value = []; problem.value = null })

async function load(): Promise<void> {
  const { id, same } = props.region
  busy.value = true
  problem.value = null
  try {
    const { places } = await readPlacesOf({ kind: 'place', id }, 100, same.length + more.value.length)
    if (same === props.region.same) more.value = [...more.value, ...places]
  } catch (error) {
    problem.value = requestFailureText(error, () => t('pictures.place.notRead'))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <li v-for="other in others" :key="other.region_id">
    <a class="page-regions__link" v-bind="placeLinkOf(other)" data-place-other><PrksIcon name="map-pin" size="sm" /><span dir="auto">{{ t('pictures.place.alsoOn', { map: other.title, place: other.name }) }}</span></a>
  </li>
  <li v-if="left > 0">
    <PrksButton size="sm" variant="ghost" :busy="busy" data-places-more @click="load">{{ t('pictures.place.more', { count: left }) }}</PrksButton>
    <span v-if="problem" class="prks-status prks-status--danger" role="alert">{{ problem() }}</span>
  </li>
</template>
