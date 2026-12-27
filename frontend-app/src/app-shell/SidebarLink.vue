<script setup lang="ts">
import ShellIcon from '../components/PrksIcon.vue'
import { navLinkLabel, type NavLinkItem } from './catalog'

defineProps<{ link: NavLinkItem; current: boolean; sub?: boolean }>()
</script>

<template>
  <a
    :href="link.href"
    class="nav-link"
    :class="{ active: current, 'nav-link--sub': sub, 'progress-filter': !!link.status }"
    :data-status="link.status"
    :aria-current="current ? 'page' : undefined"
    :title="navLinkLabel(link)"
  >
    <ShellIcon class="nav-link__icon" :name="link.icon || undefined" :role="link.role" :status="link.status" :size="sub ? 'navSub' : 'nav'" />
    <span class="nav-link__label">{{ navLinkLabel(link) }}</span>
    <slot />
  </a>
</template>
