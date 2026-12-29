<script setup lang="ts">
/** Places that other paper copies have, to pick instead of typing. */
import { useQuery } from '@tanstack/vue-query'
import { computed } from 'vue'
import { readCopyPlaces } from '../../api/copy-places'
import { t } from '../../i18n'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { keyHas, nameFilterKey } from '../name-filter'

const SHOWN = 4
const props = defineProps<{ typed: string; disabled?: boolean }>()
const emit = defineEmits<{ pick: [place: string] }>()

const { data } = useQuery({
  queryKey: prksQueryKeys.copyPlaces.list(),
  queryFn: ({ signal }) => readCopyPlaces(signal),
  retry: false,
  // Queued metadata, new, deleted and restored files change the places, in any tab: read at each opening.
  staleTime: 0,
}, prksQueryClient())
const shown = computed(() => {
  const key = nameFilterKey(props.typed)
  return (data.value ?? [])
    .filter((place) => place !== props.typed.trim() && keyHas(nameFilterKey(place), key))
    .slice(0, SHOWN)
})
</script>

<template>
  <div v-if="shown.length" class="place-suggestions" role="group" :aria-label="t('work.paper.places')">
    <button
      v-for="place in shown" :key="place" type="button" class="prks-btn prks-btn--ghost prks-btn--sm"
      :disabled="disabled" data-place-suggestion @click="emit('pick', place)"
    >{{ place }}</button>
  </div>
</template>

<style scoped>
.place-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.place-suggestions > button {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .place-suggestions > button { min-height: 44px; }
}
</style>
