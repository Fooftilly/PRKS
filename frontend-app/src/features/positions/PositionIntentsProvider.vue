<script setup lang="ts">
import { computed, provide } from 'vue'
import { detailEditOwnerKey } from '../detail-edit-leave'
import { browserPositionIntents, positionIntentsKey, type PositionIntentOwner } from './intents'

const props = defineProps<{
  owner: PositionIntentOwner
  generation: number
}>()

provide(detailEditOwnerKey, props.owner)

/** Rebuild when owner/generation props change; keep one stable provide target. */
const current = computed(() => browserPositionIntents(props.owner, props.generation))

provide(positionIntentsKey, {
  create: () => current.value.create(),
  rename: (position) => current.value.rename(position),
  editDescription: (position, ask) => current.value.editDescription(position, ask),
  remove: (position) => current.value.remove(position),
  createArgument: (position, kind) => current.value.createArgument(position, kind),
  viewGraph: (position) => current.value.viewGraph(position),
})
</script>

<template>
  <slot />
</template>
