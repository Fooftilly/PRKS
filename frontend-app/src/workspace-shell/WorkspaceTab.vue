<script setup lang="ts">
import { computed, inject } from 'vue'
import { t } from '../i18n'
import WorkspaceIcon from './WorkspaceIcon.vue'
import { workspaceIntentsKey } from './intents'
import { vOwnedClass } from './owned-class'
import { workspaceProjectionKey } from './projection'
import type { ProjectionTab } from './types'
import { collectLeafTabIds, tabActivateDomId } from './walk'

const props = defineProps<{
  tab: ProjectionTab
}>()

const projectionRef = inject(workspaceProjectionKey)
const intents = inject(workspaceIntentsKey)

const flags = computed(() => {
  const projection = projectionRef?.value
  const state = projection?.state
  const leaves = projection?.visualTiled ? collectLeafTabIds(state?.secondaryTree) : []
  const isMain = !!state && props.tab.id === state.mainTabId
  const isTiled = !isMain && leaves.includes(props.tab.id)
  const isFocused = !!state && props.tab.id === state.focusedTabId
  return {
    isMain,
    isTiled,
    isFocused,
    isParked: !isMain && !isTiled,
  }
})

const status = computed(() => projectionRef?.value?.tabStatus?.[props.tab.id] || '')
const supportsTile = computed(() => {
  const fn = window.prksRouteSupportsTile
  return flags.value.isParked && (typeof fn === 'function' ? !!fn(props.tab.route) : false)
})

const owned = computed(() => ({
  'is-main': flags.value.isMain,
  'is-tiled': flags.value.isTiled,
  'is-focused': flags.value.isFocused,
  'is-parked': flags.value.isParked,
}))

function activate(): void {
  intents?.activate(props.tab.id)
}

function close(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  intents?.close(props.tab.id)
}

/** A middle click. The browser starts to scroll on its press, so the press is cancelled too. */
function onAuxClick(event: MouseEvent): void {
  if (event.button === 1) close(event)
}

function onMiddlePress(event: MouseEvent): void {
  if (event.button === 1) event.preventDefault()
}

function tile(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  intents?.tile(props.tab.id)
}

function onKeydown(event: KeyboardEvent): void {
  window.prksWorkspaceTabKeydown?.(event)
}

function onContextMenu(event: MouseEvent): void {
  const target = event.target
  if (
    target instanceof Element &&
    target.closest('.prks-workspace-tab__close, .prks-workspace-tab__split')
  ) {
    return
  }
  event.preventDefault()
  intents?.openTabMenu(props.tab.id, event)
}

const statusLabel = computed(() => {
  if (status.value === 'error') return t('components.workspace.saveError')
  if (status.value === 'saving') return t('components.workspace.saving')
  if (status.value === 'drafting') return t('components.workspace.drafting')
  return ''
})
</script>

<template>
  <div
    class="prks-workspace-tab"
    :data-tab-id="tab.id"
    v-owned-class="owned"
    @contextmenu="onContextMenu"
    @mousedown="onMiddlePress"
    @auxclick="onAuxClick"
  >
    <button
      :id="tabActivateDomId(tab.id)"
      type="button"
      class="prks-workspace-tab__activate"
      role="tab"
      :aria-selected="flags.isMain ? 'true' : 'false'"
      :tabindex="flags.isMain ? 0 : -1"
      :title="tab.title"
      :aria-busy="status === 'saving' ? 'true' : undefined"
      @click="activate"
      @keydown="onKeydown"
    >
      <WorkspaceIcon class="prks-workspace-tab__icon" :name="tab.icon || 'file-text'" :data-prks-color="tab.color" svg-class="prks-workspace-tab__icon-svg" />
      <span class="prks-workspace-tab__title">{{ tab.title }}</span>
      <span v-if="statusLabel" class="prks-sr-only prks-workspace-tab__status-text">, {{ statusLabel }}</span>
    </button>
    <span
      v-if="flags.isTiled"
      class="prks-workspace-tab__split-mark"
      aria-hidden="true"
    >
      <WorkspaceIcon name="columns-2" svg-class="prks-workspace-tab__icon-svg" />
    </span>
    <button
      v-if="supportsTile"
      type="button"
      class="prks-workspace-tab__split"
      :aria-label="t('components.workspace.openTabInSplit', { title: tab.title })"
      :title="t('components.workspace.openInSplit')"
      :tabindex="flags.isMain ? 0 : -1"
      @click="tile"
    >
      <WorkspaceIcon name="columns-2" svg-class="prks-workspace-tab__icon-svg" />
    </button>
    <span
      v-if="status"
      class="prks-workspace-tab__status"
      :class="'prks-workspace-tab__status--' + status"
      :title="statusLabel"
      aria-hidden="true"
    ></span>
    <button
      type="button"
      class="prks-workspace-tab__close"
      :title="t('components.workspace.close')"
      :aria-label="t('components.workspace.closeTab', { title: tab.title })"
      :tabindex="flags.isMain ? 0 : -1"
      @click="close"
    >
      <WorkspaceIcon name="x" svg-class="prks-workspace-tab__icon-svg" />
    </button>
  </div>
</template>
