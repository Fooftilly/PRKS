<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../../i18n'
import { useTreeTabStop } from '../../components/tree-keys'
import PrksIcon from '../../components/PrksIcon.vue'
import { useFolderDrop } from '../folder-drag/folder-drag'
import FolderIcon from './FolderIcon.vue'
import type { FolderTreeNode } from './tree'

const props = withDefaults(
  defineProps<{
    node: FolderTreeNode
    filtering?: boolean
    role?: 'treeitem' | 'listitem'
    position?: number
    setSize?: number
  }>(),
  {
    filtering: false,
    role: 'treeitem',
    position: 1,
    setSize: 1,
  },
)

const emit = defineEmits<{
  toggle: [folderId: string]
}>()

function href(id: string): string {
  return `#/folders/${encodeURIComponent(id)}`
}

function onToggle(event: Event): void {
  event.preventDefault()
  event.stopPropagation()
  emit('toggle', props.node.id)
}

const shelfText = computed(() => {
  const { shelf } = props.node
  if (!shelf) return ''
  const files = t('folders.tree.files', { count: shelf.files })
  return t(shelf.below ? 'folders.shelf.below' : 'folders.shelf.own', { files, statuses: shelf.text })
})

const treeItem = props.role === 'treeitem'
const tabStop = useTreeTabStop()

const row = ref<HTMLElement | null>(null)
const takesFiles = useFolderDrop(row, () => ({
  id: props.node.id,
  title: props.node.title || t('folders.tree.fallbackTitle'),
  closed: treeItem && props.node.hasChildren && !!props.node.collapsed && !props.filtering,
}), () => emit('toggle', props.node.id))
</script>

<template>
  <div
    ref="row"
    class="prks-folder-tree__row"
    :class="{
      'prks-folder-tree__row--match': node.match,
      'is-selected': node.selected,
      'takes-files': takesFiles,
    }"
    :data-folder-id="node.id"
    :data-prks-color="node.color || undefined"
    :role="treeItem ? 'none' : role"
    :style="{ '--depth': node.depth }"
  >
    <button
      v-if="node.hasChildren && treeItem && !filtering"
      type="button"
      class="prks-folder-tree__toggle"
      tabindex="-1"
      aria-hidden="true"
      :title="node.collapsed ? t('folders.tree.expand') : t('folders.tree.collapse')"
      @mousedown.prevent
      @click="onToggle"
    >
      <FolderIcon name="chevron-right" :size="14" />
    </button>
    <span v-else-if="treeItem && !filtering" class="prks-folder-tree__toggle-spacer" aria-hidden="true"></span>
    <a
      class="prks-folder-tree__link"
      :href="href(node.id)"
      :aria-current="node.selected ? 'page' : undefined"
      :role="treeItem ? 'treeitem' : undefined"
      :tabindex="treeItem ? (tabStop === node.id ? 0 : -1) : undefined"
      :aria-level="treeItem ? node.depth + 1 : undefined"
      :aria-posinset="treeItem ? position : undefined"
      :aria-setsize="treeItem ? setSize : undefined"
      :aria-expanded="treeItem && node.hasChildren ? !node.collapsed : undefined"
      :data-tree-row="treeItem ? node.id : undefined"
      :data-tree-label="treeItem ? node.title || t('folders.tree.fallbackTitle') : undefined"
      :data-tree-toggle="treeItem && node.hasChildren && !filtering ? node.id : undefined"
    >
      <!-- The icon library replaces the placeholder: another symbol needs a new element. -->
      <span :key="node.symbol" class="prks-folder-tree__icon"><FolderIcon :name="node.symbol || 'folder'" /></span>
      <span class="prks-folder-tree__title">{{ node.title || t('folders.tree.fallbackTitle') }}</span>
      <!-- A narrow row hides the picture, not its numbers. -->
      <span v-if="node.shelf" class="prks-sr-only" data-shelf-text>{{ node.shelf.below ? shelfText : node.shelf.text }}</span>
      <span v-if="node.shelf" class="prks-folder-shelf" :title="shelfText">
        <svg :width="node.shelf.width" height="28" :viewBox="`0 0 ${node.shelf.width} 28`" aria-hidden="true" focusable="false">
          <path v-for="group in node.shelf.books" :key="group.status" class="prks-folder-shelf__books" :data-status="group.status" :d="group.path" />
          <path class="prks-folder-shelf__board" :d="`M0 26h${node.shelf.width}`" />
        </svg>
      </span>
      <span v-if="node.meta" class="prks-folder-tree__meta">{{ node.meta }}</span>
    </a>
    <PrksIcon v-if="takesFiles" class="prks-folder-tree__take" name="folder-plus" size="nav" />
  </div>
  <div
    v-if="node.hasChildren && role === 'treeitem'"
    role="none"
    class="prks-folder-tree__branch"
    :inert="node.collapsed || undefined"
    :class="{ 'is-collapsed': node.collapsed }"
    :data-folder-id="node.id"
  >
    <div class="prks-folder-tree__branch-inner" role="none">
      <FolderTreeNode
        v-for="(child, index) in node.children"
        :key="child.id"
        :node="child"
        :filtering="filtering"
        :role="role"
        :position="index + 1"
        :set-size="node.children.length"
        @toggle="emit('toggle', $event)"
      />
    </div>
  </div>
</template>
