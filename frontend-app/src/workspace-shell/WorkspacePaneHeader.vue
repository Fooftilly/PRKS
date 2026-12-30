<script setup lang="ts">
import { computed, inject } from 'vue'
import { t } from '../i18n'
import PrksIconButton from '../components/PrksIconButton.vue'
import WorkspaceIcon from './WorkspaceIcon.vue'
import { workspaceIntentsKey } from './intents'
import { workspaceProjectionKey } from './projection'

const props = defineProps<{
  tabId: string
}>()

const projectionRef = inject(workspaceProjectionKey)
const intents = inject(workspaceIntentsKey)

const tab = computed(() => projectionRef?.value?.state.tabs.find((item) => item.id === props.tabId) ?? null)
const isMain = computed(() => projectionRef?.value?.state.mainTabId === props.tabId)
const visualTiled = computed(() => !!projectionRef?.value?.visualTiled)
const title = computed(() => tab.value?.title || 'Page')
const icon = computed(() => tab.value?.icon || 'file-text')
const mainLabel = computed(() => t('components.workspace.mainPane', { title: title.value }))

function onMenu(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  const anchor = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  intents?.openTabMenu(props.tabId, event, anchor)
}

function onClose(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  intents?.close(props.tabId)
}
</script>

<template>
  <header
    class="prks-tile-header"
    :hidden="visualTiled ? undefined : true"
    :aria-label="visualTiled && isMain ? mainLabel : undefined"
  >
    <template v-if="visualTiled">
      <button
        v-if="!isMain"
        type="button"
        class="prks-tile-header__grip"
        tabindex="-1"
        aria-hidden="true"
        :title="t('components.workspace.dragPane')"
      >
        <WorkspaceIcon name="grip-vertical" svg-class="prks-tile-header__icon-svg" />
      </button>
      <WorkspaceIcon class="prks-tile-header__icon" :name="icon" :data-prks-color="tab?.color" svg-class="prks-tile-header__icon-svg" />
      <span class="prks-tile-header__title">{{ title }}</span>
      <span v-if="!isMain" class="prks-tile-header__actions">
        <PrksIconButton
          variant="ghost"
          class="prks-tile-header__menu"
          :label="t('components.workspace.paneActions')"
          :title="t('components.workspace.paneActions')"
          aria-haspopup="menu"
          aria-expanded="false"
          @click="onMenu"
        >
          <WorkspaceIcon name="ellipsis" svg-class="prks-tile-header__icon-svg" />
        </PrksIconButton>
        <PrksIconButton
          variant="ghost"
          class="prks-tile-header__close"
          :label="t('components.workspace.close')"
          :title="t('components.workspace.close')"
          @click="onClose"
        >
          <WorkspaceIcon name="x" svg-class="prks-tile-header__icon-svg" />
        </PrksIconButton>
      </span>
    </template>
  </header>
</template>
