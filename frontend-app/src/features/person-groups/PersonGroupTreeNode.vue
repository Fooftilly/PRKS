<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { useTreeTabStop } from '../../components/tree-keys'
import { formatters, t } from '../../i18n'
import { inject } from 'vue'
import { personGroupIntentsKey } from './intents'
import type { GroupTreeNode } from './projection'

defineProps<{
  node: GroupTreeNode
  filtering: boolean
  position: number
  setSize: number
}>()

const emit = defineEmits<{
  toggle: [groupId: string]
}>()

const intents = inject(personGroupIntentsKey)
const tabStop = useTreeTabStop()

function href(id: string): string {
  return `#/people/groups/${encodeURIComponent(id)}`
}

function onToggle(event: Event, id: string): void {
  event.preventDefault()
  event.stopPropagation()
  emit('toggle', id)
}

function openGroup(event: MouseEvent, id: string): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
  event.preventDefault()
  intents?.openGroup(id)
}
</script>

<template>
  <div
    class="prks-group-tree__row"
    :class="{ 'prks-group-tree__row--match': node.match }"
    :data-group-id="node.id"
    role="none"
    :style="{ '--depth': node.depth }"
  >
    <PrksIconButton
      v-if="node.hasChildren && !filtering"
      variant="ghost"
      :label="node.collapsed ? t('personGroups.index.expand') : t('personGroups.index.collapse')"
      class="prks-group-tree__toggle"
      tabindex="-1"
      aria-hidden="true"
      :title="node.collapsed ? t('personGroups.index.expand') : t('personGroups.index.collapse')"
      @mousedown.prevent
      @click="onToggle($event, node.id)"
    >
      <PrksIcon name="chevronRight" size="nav" />
    </PrksIconButton>
    <span v-else class="prks-group-tree__toggle-spacer" aria-hidden="true"></span>
    <a
      class="prks-group-tree__link"
      :href="href(node.id)"
      role="treeitem"
      :tabindex="tabStop === node.id ? 0 : -1"
      :aria-level="node.depth + 1"
      :aria-posinset="position"
      :aria-setsize="setSize"
      :aria-expanded="node.hasChildren ? !node.collapsed : undefined"
      :data-tree-row="node.id"
      :data-tree-label="node.name || t('personGroups.index.fallbackName')"
      :data-tree-toggle="node.hasChildren && !filtering ? node.id : undefined"
      @click="openGroup($event, node.id)"
    >
      <span class="prks-group-tree__title">{{ node.name || t('personGroups.index.fallbackName') }}</span>
      <span v-if="node.meta" class="prks-group-tree__meta" :title="node.meta" aria-hidden="true">
        <span v-if="node.memberCount"><PrksIcon name="users" size="sm" />{{ formatters().number(node.memberCount) }}</span>
        <span v-if="node.childCount"><PrksIcon name="folders" size="sm" />{{ formatters().number(node.childCount) }}</span>
      </span>
      <span v-if="node.meta" class="prks-sr-only">{{ node.meta }}</span>
    </a>
  </div>
  <div
    v-if="node.hasChildren"
    role="none"
    class="prks-group-tree__branch"
    :inert="node.collapsed || undefined"
    :class="{ 'is-collapsed': node.collapsed }"
    :data-group-id="node.id"
  >
    <div class="prks-group-tree__branch-inner" role="none">
      <PersonGroupTreeNode
        v-for="(child, index) in node.children"
        :key="child.id"
        :node="child"
        :position="index + 1"
        :set-size="node.children.length"
        :filtering="filtering"
        @toggle="emit('toggle', $event)"
      />
    </div>
  </div>
</template>
