<script setup lang="ts">
import { computed, provide } from 'vue'
import { detailEditOwnerKey } from '../detail-edit-leave'
import { browserConceptIntents, conceptIntentsKey, type ConceptIntentOwner } from './intents'

const props = defineProps<{
  owner: ConceptIntentOwner
  generation: number
}>()

provide(detailEditOwnerKey, props.owner)

/** Rebuild when owner/generation props change; keep one stable provide target. */
const current = computed(() => browserConceptIntents(props.owner, props.generation))

provide(conceptIntentsKey, {
  create: (initialName) => current.value.create(initialName),
  rename: (concept) => current.value.rename(concept),
  remove: (concept) => current.value.remove(concept),
  editDefinition: (concept, ask) => current.value.editDefinition(concept, ask),
  editAliases: (concept) => current.value.editAliases(concept),
  addParent: (concept) => current.value.addParent(concept),
  removeParent: (concept, parentId) => current.value.removeParent(concept, parentId),
  viewGraph: (concept) => current.value.viewGraph(concept),
})
</script>

<template>
  <slot />
</template>
