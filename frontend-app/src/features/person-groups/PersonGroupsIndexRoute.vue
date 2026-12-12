<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { personGroupIntentsKey } from './intents'
import { buildGroupTree, collapsibleGroupIds } from './projection'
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

function icon(name: string): string {
  return typeof window.prksIcon === 'function' ? window.prksIcon(name, { size: 'sm' }) : ''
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

function onToggleAll(): void {
  if (filtering.value) return
  expandedIds.value = tree.value.allCollapsed
    ? new Set(collapsibleGroupIds(groups.value))
    : new Set()
}
</script>

<template>
  <div data-prks-person-groups-index-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('personGroups.index.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">{{ t('common.offline.itemUnavailable') }}</PrksInlineMessage>
    </template>
    <div v-else class="prks-group-library">
      <div class="prks-page-header page-header prks-group-library__header page-header--split">
        <h2 class="prks-page-title">{{ t('personGroups.index.title') }}</h2>
        <PrksButton data-prks-role="group-mutation-control" @click="onCreate">
          <span v-html="icon('plus')"></span>
          {{ t('personGroups.index.new') }}
        </PrksButton>
      </div>
      <p class="meta-row prks-group-library__intro">
        {{ t('personGroups.index.intro') }}
      </p>
      <div v-if="groups.length" class="prks-group-library__toolbar">
        <div class="tag-add-shell tag-add-shell--flush prks-group-library__search">
          <div class="tag-add-shell__field">
            <input
              id="prks-group-library-search"
              v-model="query"
              type="text"
              class="tag-add-shell__input"
              :placeholder="t('personGroups.index.search')"
              maxlength="300"
              autocomplete="off"
              :aria-label="t('personGroups.index.filter')"
            />
            <button
              id="prks-group-library-search-clear"
              type="button"
              class="tag-add-shell__clear"
              :aria-label="t('common.clearSearch')"
              :title="t('common.clearSearch')"
              :hidden="!query.trim()"
              @click="query = ''"
            >
              &times;
            </button>
          </div>
        </div>
        <div v-if="tree.hasCollapsible" class="prks-group-library__toolbar-actions">
          <button
            id="prks-group-library-expand-toggle"
            type="button"
            class="prks-btn prks-btn--secondary prks-group-library__toolbar-btn"
            :class="{ 'is-collapse-all': !tree.allCollapsed }"
            :aria-label="tree.allCollapsed ? t('personGroups.index.expandAll') : t('personGroups.index.collapseAll')"
            :title="tree.allCollapsed ? t('personGroups.index.expandAll') : t('personGroups.index.collapseAll')"
            :hidden="filtering"
            :disabled="filtering"
            @click="onToggleAll"
          >
            <span class="ribbon-btn__icon" v-html="icon('chevronDown')"></span>
          </button>
        </div>
      </div>
      <div v-if="!groups.length" class="prks-group-library__empty-state">
        <PrksInlineMessage class="prks-group-library__empty">{{ t('personGroups.index.empty') }}</PrksInlineMessage>
        <PrksButton icon="plus" variant="primary" data-prks-role="group-mutation-control" @click="onCreate">
          {{ t('personGroups.index.newEmpty') }}
        </PrksButton>
      </div>
      <div v-else class="prks-group-library__scroll" data-prks-group-tree-host>
        <PrksInlineMessage v-if="tree.emptySearch" class="prks-group-tree__empty">{{ t('personGroups.index.noMatch') }}</PrksInlineMessage>
        <div v-else class="prks-group-tree" role="tree">
          <PersonGroupTreeNode
            v-for="node in tree.nodes"
            :key="node.id"
            :node="node"
            :filtering="filtering"
            @toggle="onToggle"
          />
        </div>
      </div>
    </div>
  </div>
</template>
