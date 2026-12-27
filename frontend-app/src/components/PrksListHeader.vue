<script setup lang="ts">
import { ref } from 'vue'
import PrksIcon from './PrksIcon.vue'
import { navLinkLabel, type NavLinkItem } from '../app-shell/catalog'

/** The page takes its icon and title from its sidebar link, so the two always agree. */
defineProps<{
  link: NavLinkItem
  /** The actions need a line of their own sooner: they have words or several controls. */
  wideActions?: boolean
  searchHidden?: boolean
}>()
const title = ref<HTMLElement | null>(null)
defineExpose({ focusTitle: () => title.value?.focus() })
</script>

<template>
  <div class="prks-list-header" :class="{ 'prks-list-header--wide-actions': wideActions }">
    <div class="prks-page-header page-header prks-directory-header">
      <div class="page-header__title-row">
        <h1 ref="title" class="prks-page-title" tabindex="-1">
          <PrksIcon v-if="link.status" :status="link.status" />
          <PrksIcon v-else-if="link.role" :role="link.role" />
          <PrksIcon v-else :name="link.icon" size="nav" />
          <span>{{ navLinkLabel(link) }}</span>
        </h1>
        <slot name="count" />
      </div>
      <div v-if="$slots.search" v-show="!searchHidden" class="prks-directory-header__tools">
        <slot name="search" />
      </div>
      <div v-if="$slots.actions" class="page-header__actions">
        <slot name="actions" />
      </div>
      <slot />
    </div>
  </div>
</template>
