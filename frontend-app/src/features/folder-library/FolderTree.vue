<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, onUpdated, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEmptyLibrary from '../../components/PrksEmptyLibrary.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useLibraryEmpty } from '../../components/use-library-empty'
import { animationsReduced } from '../../motion'
import { useTreeKeys } from '../../components/tree-keys'
import { useFolderDragScroll } from '../folder-drag/folder-drag'
import FolderTreeNode from './FolderTreeNode.vue'
import { buildFolderTree } from './tree'
import { FOLDERS_LINK, navLinkLabel } from '../../app-shell/catalog'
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
  clear: []
}>()

const iconRoot = ref<HTMLElement | null>(null)

function paintIcons(): void {
  refreshFolderIcons(folderTreeIconHost(iconRoot.value))
}

onMounted(paintIcons)
onMounted(() => {
  if (animationsReduced.value) return
  const rows = [...iconRoot.value?.querySelectorAll('.prks-folder-tree__row') ?? []].filter((row) => !row.closest('[inert]'))
  for (const row of rows.slice(0, 40)) {
    row.querySelectorAll('.prks-folder-shelf__books').forEach((books, place) => {
      books.animate?.([{ transform: 'scaleY(0)' }, { transform: 'none' }], { duration: 450, delay: place * 120, easing: 'ease-out', fill: 'backwards' })
    })
  }
})
useFolderDragScroll(iconRoot)
onUpdated(paintIcons)

const tree = computed(() =>
  buildFolderTree(props.folders, props.filterQuery, props.expandedIds, {
    selectedId: props.selectedId,
    shelves: props.variant === 'library',
  }),
)

const libraryEmpty = useLibraryEmpty(() => tree.value.empty && props.variant === 'library', () => props.folders)

const { onKeydown, onFocusin } = useTreeKeys(() => tree.value.nodes, (id) => emit('toggle', id))

const filtering = computed(() => props.filterQuery.trim() !== '')
const createQuery = computed(() => props.filterQuery.trim())

function onCreate(event: MouseEvent): void {
  // A pointer click does not focus buttons in WebKit.
  if (event.currentTarget instanceof HTMLElement) emit('create', createQuery.value, event.currentTarget)
}
</script>

<template>
  <div ref="iconRoot" style="display: contents">
  <PrksEmptyLibrary v-if="libraryEmpty" />
  <div v-else-if="tree.empty" class="prks-folder-tree__empty-state">
    <PrksInlineMessage v-if="variant === 'detail' || libraryEmpty === false" class="prks-folder-tree__empty">{{ t('folders.tree.empty') }}</PrksInlineMessage>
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
    :aria-label="variant === 'detail' ? t('folders.tree.hierarchy') : navLinkLabel(FOLDERS_LINK)"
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
