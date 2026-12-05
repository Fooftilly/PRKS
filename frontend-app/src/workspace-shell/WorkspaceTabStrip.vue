<script setup lang="ts">
import { computed, inject } from 'vue'
import WorkspaceTab from './WorkspaceTab.vue'
import { workspaceProjectionKey } from './projection'
import { tabActivateDomId } from './walk'
import { t } from '../i18n'

const projectionRef = inject(workspaceProjectionKey)
const tabs = computed(() => projectionRef?.value?.state.tabs || [])
const ownedTabIds = computed(() => tabs.value.map((tab) => tabActivateDomId(tab.id)).join(' '))
</script>

<template>
  <!--
    Split and Close sit beside each tab in the DOM. A tablist may own only tabs,
    so the tablist claims the activation buttons through aria-owns and the
    per-tab actions stay outside it.
  -->
  <div
    class="prks-workspace-tabs__tablist"
    role="tablist"
    :aria-label="t('components.workspace.tabs')"
    aria-orientation="horizontal"
    :aria-owns="ownedTabIds || undefined"
  ></div>
  <WorkspaceTab
    v-for="tab in tabs"
    :key="tab.id"
    :tab="tab"
  />
</template>
