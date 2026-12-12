<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { formatters, t } from '../../i18n'
import { inject } from 'vue'
import { personGroupIntentsKey } from './intents'
import type { GroupTreeNode } from './projection'

defineProps<{
  node: GroupTreeNode
  filtering: boolean
}>()

const emit = defineEmits<{
  toggle: [groupId: string]
}>()

const intents = inject(personGroupIntentsKey)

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
    role="treeitem"
    :aria-expanded="node.hasChildren ? (node.collapsed ? 'false' : 'true') : undefined"
    :style="{ '--depth': node.depth }"
  >
    <PrksIconButton
      v-if="node.hasChildren && !filtering"
      variant="ghost"
      :label="node.collapsed ? t('personGroups.index.expand') : t('personGroups.index.collapse')"
      class="prks-group-tree__toggle"
      :aria-expanded="node.collapsed ? 'false' : 'true'"
      :title="node.collapsed ? t('personGroups.index.expand') : t('personGroups.index.collapse')"
      @click="onToggle($event, node.id)"
    >
      <PrksIcon name="chevronRight" size="nav" />
    </PrksIconButton>
    <span v-else class="prks-group-tree__toggle-spacer" aria-hidden="true"></span>
    <a class="prks-group-tree__link" :href="href(node.id)" @click="openGroup($event, node.id)">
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
    class="prks-group-tree__branch"
    :inert="node.collapsed || undefined"
    :class="{ 'is-collapsed': node.collapsed }"
    :data-group-id="node.id"
  >
    <div class="prks-group-tree__branch-inner">
      <PersonGroupTreeNode
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :filtering="filtering"
        @toggle="emit('toggle', $event)"
      />
    </div>
  </div>
</template>
