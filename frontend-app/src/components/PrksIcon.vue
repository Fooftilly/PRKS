<script lang="ts">
// The classic renderer scans the document. Share one refresh across the icons
// inserted by a Vue render, even on a project with thousands of records.
let refreshQueued = false

function queueIconRefresh(): void {
  if (refreshQueued) return
  refreshQueued = true
  queueMicrotask(() => {
    refreshQueued = false
    window.prksRefreshIcons?.(document)
  })
}
</script>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'

const props = defineProps<{
  name?: string
  role?: string
  status?: string
  size?: 'sm' | 'nav' | 'navSub' | 'ribbon'
  extraClass?: string
}>()

const el = ref<HTMLElement | null>(null)

function paint(): void {
  const node = el.value
  if (!node) return
  let html = ''
  if (props.status) {
    html = window.prksProgressStatusIconHtml?.(props.status, { className: 'prks-status-icon' }) ?? ''
  } else if (props.role) {
    html = window.prksRoleTypeIconHtml?.(props.role, { size: 'navSub' }) ?? ''
  } else if (props.name && typeof window.prksIcon === 'function') {
    html = window.prksIcon(props.name, {
      size: props.size,
      className: props.extraClass || '',
    })
  }
  node.innerHTML = html
  if (html) queueIconRefresh()
}

onMounted(paint)
watch(() => [props.name, props.role, props.status, props.size, props.extraClass], paint)
</script>

<template>
  <span ref="el" aria-hidden="true"></span>
</template>
