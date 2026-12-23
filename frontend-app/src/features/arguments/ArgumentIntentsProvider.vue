<script setup lang="ts">
import { detailEditOwnerKey } from '../detail-edit-leave'
import { computed, provide } from 'vue'
import { argumentDomScope, argumentDomScopeKey } from './dom-scope'
import { argumentIntentsKey, browserArgumentIntents, type ArgumentIntentOwner } from './intents'

const props = defineProps<{
  owner: ArgumentIntentOwner
  generation: number
}>()

provide(detailEditOwnerKey, props.owner)

const current = computed(() => browserArgumentIntents(props.owner, props.generation))

provide(argumentDomScopeKey, argumentDomScope(props.owner))

provide(argumentIntentsKey, {
  create: (kind) => current.value.create(kind),
  filterKind: (kind) => current.value.filterKind(kind),
  viewGraph: (argument) => current.value.viewGraph(argument),
  enterEdit: (argumentId, shown) => current.value.enterEdit(argumentId, shown),
  cancelEdit: () => current.value.cancelEdit(),
  save: (argumentId, draft, session) => current.value.save(argumentId, draft, session),
  createResponse: (argument) => current.value.createResponse(argument),
  remove: (argument) => current.value.remove(argument),
  pickTarget: (selfId, onPick) => current.value.pickTarget(selfId, onPick),
  pickSource: (argumentId, onPick) => current.value.pickSource(argumentId, onPick),
})
</script>

<template>
  <slot />
</template>
