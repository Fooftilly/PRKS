<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref, watch } from 'vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { GROUP_LINK, navLinkLabel } from '../../app-shell/catalog'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useTreeKeys } from '../../components/tree-keys'
import { personGroupIntentsKey } from './intents'
import { buildGroupTree } from './projection'
import type { PersonGroupsIndexProjection } from './projection'
import PersonGroupTreeNode from './PersonGroupTreeNode.vue'

const props = defineProps<{
  projection: PersonGroupsIndexProjection
}>()

const intents = inject(personGroupIntentsKey)
const chrome = intents?.indexChrome() ?? { query: '', expandedIds: [] as string[] }
const query = ref(chrome.query)
const expandedIds = ref(new Set(chrome.expandedIds))

watch([query, expandedIds], () => {
  intents?.writeIndexChrome(query.value, [...expandedIds.value])
}, { flush: 'sync' })

const unavailable = computed(() => props.projection.availability === 'unavailable')
const groups = computed(() => props.projection.groups)
const tree = computed(() => buildGroupTree(groups.value, query.value, expandedIds.value))
const filtering = computed(() => !!query.value.trim())

function openMatch(): void {
  if (tree.value.matches.length === 1) intents?.openGroup(tree.value.matches[0])
}

function onCreate(): void {
  intents?.create()
}

function onToggle(groupId: string): void {
  if (filtering.value) return
  const next = new Set(expandedIds.value)
  if (next.has(groupId)) next.delete(groupId)
  else next.add(groupId)
  expandedIds.value = next
}

const { onKeydown, onFocusin } = useTreeKeys(() => tree.value.nodes, onToggle)

function onToggleAll(): void {
  if (filtering.value) return
  expandedIds.value = tree.value.allCollapsed
    ? new Set(tree.value.collapsibleIds)
    : new Set()
}
</script>

<template>
  <div data-prks-person-groups-index-view>
    <PrksPageState v-if="unavailable" kind="offline" :reason="t('personGroups.index.unavailable')" :page="t('routes.peopleGroups.title')" />
    <div v-else class="prks-group-library">
      <PrksListHeader :link="GROUP_LINK">
        <template v-if="groups.length" #count>
          <PrksScopeLine :shown="tree.matches.length" :total="groups.length" :filter="query.trim()" />
        </template>
        <template v-if="groups.length" #search>
          <PrksNameFilter
            v-model="query"
            input-id="prks-group-library-search"
            :placeholder="t('personGroups.index.search')"
            :label="t('personGroups.index.filter')"
            :maxlength="300"
            @submit="openMatch"
          />
          <PrksIconButton
            v-if="tree.hasCollapsible"
            id="prks-group-library-expand-toggle"
            :label="tree.allCollapsed ? t('personGroups.index.expandAll') : t('personGroups.index.collapseAll')"
            :title="tree.allCollapsed ? t('personGroups.index.expandAll') : t('personGroups.index.collapseAll')"
            :hidden="filtering"
            :disabled="filtering"
            @click="onToggleAll"
          >
            <PrksIcon :name="tree.allCollapsed ? 'chevronDown' : 'chevronUp'" size="nav" />
          </PrksIconButton>
        </template>
        <template v-if="groups.length" #actions>
          <PrksButton
            icon="plus"
            variant="primary"
            :compact-label="t('personGroups.index.new')"
            data-prks-role="group-mutation-control"
            @click="onCreate"
          />
        </template>
      </PrksListHeader>
      <div v-if="!groups.length" class="prks-group-library__empty-state">
        <PrksInlineMessage class="prks-group-library__empty">{{ t('personGroups.index.empty') }}</PrksInlineMessage>
        <p class="meta-row">{{ t('personGroups.index.intro') }}</p>
        <PrksButton icon="plus" variant="primary" data-prks-role="group-mutation-control" @click="onCreate">
          {{ t('personGroups.index.newEmpty') }}
        </PrksButton>
      </div>
      <div v-else class="prks-group-library__scroll" data-prks-group-tree-host>
        <PrksInlineMessage v-if="tree.emptySearch" class="prks-group-tree__empty">{{ t('personGroups.index.noMatch') }}</PrksInlineMessage>
        <div
          v-else
          class="prks-group-tree"
          role="tree"
          :aria-label="navLinkLabel(GROUP_LINK)"
          @keydown="onKeydown"
          @focusin="onFocusin"
        >
          <PersonGroupTreeNode
            v-for="(node, index) in tree.nodes"
            :key="node.id"
            :node="node"
            :position="index + 1"
            :set-size="tree.nodes.length"
            :filtering="filtering"
            @toggle="onToggle"
          />
        </div>
      </div>
    </div>
  </div>
</template>
