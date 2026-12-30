<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { folderDrag, watchFolderDrags } from './folder-drag'

let stop: (() => void) | undefined
onMounted(() => { stop = watchFolderDrags() })
onBeforeUnmount(() => stop?.())
</script>

<template>
  <Teleport to="body">
    <div
      v-if="folderDrag.files"
      class="prks-drag-preview prks-files-drag"
      data-prks-role="files-drag"
      aria-hidden="true"
      :style="{ transform: `translate(${folderDrag.x + 12}px, ${folderDrag.y + 12}px)` }"
    >
      <PrksIcon :name="folderDrag.files.ids.length > 1 ? 'files' : 'file'" size="nav" />
      <div class="prks-files-drag__text">
        <div class="prks-files-drag__title" dir="auto">
          {{ folderDrag.files.ids.length > 1 ? t('bulk.files', { count: folderDrag.files.ids.length }) : folderDrag.files.title }}
        </div>
        <div v-if="folderDrag.target" class="prks-files-drag__target">
          {{ folderDrag.reason || t('folders.move.to', { name: folderDrag.target.title }) }}
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.prks-files-drag {
  gap: var(--space-sm);
  max-width: 18rem;
  padding: var(--space-sm) var(--space-md);
  pointer-events: none;
}
.prks-files-drag__text { min-width: 0; }
.prks-files-drag__title {
  overflow: hidden;
  font-weight: var(--weight-semibold);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prks-files-drag__target {
  overflow-wrap: anywhere;
  color: var(--text-secondary);
}
</style>
