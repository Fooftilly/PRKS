<script setup lang="ts">
import { computed, provide } from 'vue'
import { detailEditOwnerKey } from '../detail-edit-leave'
import {
  browserFolderDetailIntents,
  folderDetailIntentsKey,
  type FolderDetailIntentOwner,
} from './intents'

const props = defineProps<{
  owner: FolderDetailIntentOwner
  generation: number
}>()

const current = computed(() => browserFolderDetailIntents(props.owner, props.generation))

provide(detailEditOwnerKey, props.owner)
provide(folderDetailIntentsKey, {
  owner: () => current.value.owner(),
  remove: (folderId) => current.value.remove(folderId),
  createChild: (folder, opener) => current.value.createChild(folder, opener),
  readExpanded: () => current.value.readExpanded(),
  writeExpanded: (ids) => current.value.writeExpanded(ids),
})
</script>

<template>
  <slot />
</template>
