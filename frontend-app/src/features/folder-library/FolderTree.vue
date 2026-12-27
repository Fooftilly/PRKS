<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, onUpdated, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useTreeKeys } from '../../components/tree-keys'
import FolderTreeNode from './FolderTreeNode.vue'
import { buildFolderTree } from './tree'
import { folderTreeIconHost, refreshFolderIcons } from './tree-icons'
import type { FolderRow } from './types'

const props = withDefaults(
  defineProps<{
    folders: readonly FolderRow[]
    filterQuery?: string
    expandedIds?: ReadonlySet<string>
    selectedId?: string | null
    /** Detail hierarchy uses the nav label and has no create action. */
    variant?: 'library' | 'detail'
  }>(),
  {
    filterQuery: '',
    expandedIds: () => new Set<string>(),
    selectedId: null,
    variant: 'library',
  },
)

const emit = defineEmits<{
  toggle: [folderId: string]
  create: [query: string, opener: HTMLElement]
  newFile: [opener: HTMLElement]
  clear: []
}>()

const iconRoot = ref<HTMLElement | null>(null)

function paintIcons(): void {
  refreshFolderIcons(folderTreeIconHost(iconRoot.value))
}

onMounted(paintIcons)
onUpdated(paintIcons)

const tree = computed(() =>
  buildFolderTree(props.folders, props.filterQuery, props.expandedIds, {
    selectedId: props.selectedId,
  }),
)

const { onKeydown, onFocusin } = useTreeKeys(() => tree.value.nodes, (id) => emit('toggle', id))

const filtering = computed(() => props.filterQuery.trim() !== '')
const createQuery = computed(() => props.filterQuery.trim())

function onNewFile(event: MouseEvent): void {
  // A pointer click does not focus buttons in WebKit.
  if (event.currentTarget instanceof HTMLElement) emit('newFile', event.currentTarget)
}

function onCreate(event: MouseEvent): void {
  if (event.currentTarget instanceof HTMLElement) emit('create', createQuery.value, event.currentTarget)
}
</script>

<template>
  <div ref="iconRoot" style="display: contents">
  <div
    v-if="tree.empty && variant === 'library'"
    class="prks-folder-tree__empty-state"
  >
    <PrksInlineMessage class="prks-folder-tree__empty">{{ t('folders.tree.empty') }}</PrksInlineMessage>
    <p class="prks-folder-tree__empty-hint">{{ t('folders.tree.firstFile') }}</p>
    <PrksButton variant="primary" @click="onNewFile">{{ t('folders.recent.newFile') }}</PrksButton>
  </div>
  <div v-else-if="tree.empty" class="prks-folder-tree__empty-state">
    <PrksInlineMessage class="prks-folder-tree__empty">{{ t('folders.tree.empty') }}</PrksInlineMessage>
  </div>
  <div
    v-else-if="tree.emptySearch && variant === 'library'"
    class="prks-folder-tree__empty-state"
  >
    <PrksInlineMessage class="prks-folder-tree__empty">{{ t('folders.tree.noMatch') }}</PrksInlineMessage>
    <PrksButton
      variant="primary"
      class="prks-folder-tree__create-btn"
      icon="folder-plus"
      :data-prks-create-folder-query="createQuery"
      @click="onCreate"
    >
      {{ t('folders.tree.create', { name: createQuery }) }}
    </PrksButton>
    <PrksButton icon="x" data-prks-role="folder-tree-clear" @click="emit('clear')">{{ t('common.clearSearch') }}</PrksButton>
  </div>
  <PrksInlineMessage v-else-if="tree.emptySearch" class="prks-folder-tree__empty">
    {{ t('folders.tree.noMatch') }}
  </PrksInlineMessage>
  <template v-else>
  <PrksInlineMessage v-if="tree.similar" class="prks-folder-tree__similar" data-prks-role="folder-tree-similar">{{ t('folders.tree.similar') }}</PrksInlineMessage>
  <div
    class="prks-folder-tree"
    :class="{ 'prks-folder-tree--detail-nav': variant === 'detail', 'prks-folder-tree--filtered': filtering }"
    role="tree"
    :aria-label="variant === 'detail' ? t('folders.tree.hierarchy') : t('folders.library.title')"
    @keydown="onKeydown"
    @focusin="onFocusin"
  >
    <FolderTreeNode
      v-for="(node, index) in tree.nodes"
      :key="node.id"
      :node="node"
      :position="index + 1"
      :set-size="tree.nodes.length"
      :filtering="filtering"
      @toggle="emit('toggle', $event)"
    />
  </div>
  <PrksButton
    v-if="tree.similar && variant === 'library'"
    data-prks-edit
    class="prks-folder-tree__create-btn"
    icon="folder-plus"
    :data-prks-create-folder-query="createQuery"
    @click="onCreate"
  >
    {{ t('folders.tree.create', { name: createQuery }) }}
  </PrksButton>
  </template>
  </div>
</template>
