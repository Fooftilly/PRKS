<script setup lang="ts">
/** The bar of Select mode. */
import { computed, nextTick, ref, watch } from 'vue'
import {
  DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger,
} from 'reka-ui'
import { formatters, t, type PlainMessageKey } from '../../i18n'
import PrksIcon from '../../components/PrksIcon.vue'
import { readOnly } from '../library-role/role'
import AddToMenu from './AddToMenu.vue'
import { filesText, selection, type SheetKind } from './selection'

interface Action {
  readonly kind: SheetKind
  readonly icon: string
  readonly label: PlainMessageKey
}

const STATUS: Action = { kind: 'status', icon: 'circle-check', label: 'bulk.status' }
const FOLDER: Action = { kind: 'folder', icon: 'folder', label: 'bulk.folder' }
const TAGS: Action = { kind: 'tags', icon: 'tags', label: 'bulk.tags' }
const CITE: Action = { kind: 'cite', icon: 'quote', label: 'bulk.citeMenu' }

const bar = ref<HTMLElement | null>(null)
const count = computed(() => selection.value.ids.length)
const label = computed(() => t('bulk.selected', { count: count.value }))
const off = computed(() => !count.value || selection.value.submitting)
const inMore = computed(() => readOnly.value ? [CITE] : [TAGS, CITE])
let pending: (() => void) | null = null

const open = (kind: SheetKind): void => { window.prksWorkSelectionOpenSheet?.(kind) }
const selectAll = (): void => { window.prksWorkSelectionSelectAllVisible?.() }
const selectNone = (): void => { window.prksWorkSelectionClear?.() }
const exit = (): void => { window.prksWorkSelectionExit?.() }

function onMoreClosed(event: Event): void {
  event.preventDefault()
  const action = pending
  pending = null
  bar.value?.querySelector<HTMLElement>('[data-bulk-more]')?.focus()
  if (action) queueMicrotask(action)
}

// The window gives the focus back to the button that opened it, or to one that can still be used.
watch(() => selection.value.sheet, async (now, before) => {
  if (now || !before) return
  await nextTick()
  if (!selection.value.active) return
  const buttons = [`[data-bulk-open="${before}"]`, '[data-bulk-select-all]', '[data-bulk-more]']
    .map((selector) => bar.value?.querySelector<HTMLButtonElement>(selector))
  buttons.find((button) => button && !button.disabled && button.getClientRects().length)?.focus()
})
</script>

<template>
  <Teleport to="body">
    <div
      id="prks-bulk-toolbar"
      ref="bar"
      class="prks-bulk-toolbar"
      :class="{ hidden: !selection.active }"
      role="toolbar"
      :aria-label="t('bulk.toolbar')"
    >
      <button
        type="button"
        class="prks-btn prks-btn--secondary prks-btn--sm prks-bulk-toolbar__count"
        data-bulk-open="review"
        aria-haspopup="dialog"
        :title="t('bulk.review', { files: filesText(count) })"
        :disabled="off"
        @click="open('review')"
      >
        <span data-bulk-count>{{ label }}</span>
        <span data-bulk-number aria-hidden="true">{{ formatters().number(count) }}</span>
        <PrksIcon name="chevron-up" size="sm" />
      </button>
      <div class="prks-bulk-toolbar__actions">
        <button
          v-for="action in [STATUS, FOLDER, TAGS, CITE]"
          :key="action.kind"
          type="button"
          class="prks-btn prks-btn--secondary prks-btn--sm"
          :class="{ 'prks-bulk-toolbar__wide': action === TAGS || action === CITE }"
          :data-bulk-open="action.kind"
          :title="t(action.label)"
          :disabled="off"
          @click="open(action.kind)"
        >
          <PrksIcon :name="action.icon" size="nav" /><span class="prks-btn__label">{{ t(action.label) }}</span>
        </button>
        <AddToMenu :disabled="off" />
      </div>
      <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm prks-bulk-toolbar__wide" data-bulk-select-all :title="t('bulk.selectAll')" :disabled="selection.submitting" @click="selectAll">{{ t('bulk.all') }}</button>
      <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm prks-bulk-toolbar__wide" data-bulk-clear :title="t('bulk.clear')" :disabled="off" @click="selectNone">{{ t('bulk.none') }}</button>
      <DropdownMenuRoot :modal="false">
        <DropdownMenuTrigger
          as="button"
          type="button"
          class="prks-btn prks-btn--secondary prks-btn--sm prks-bulk-toolbar__more"
          data-bulk-more
          :title="t('bulk.more')"
          :aria-label="t('bulk.more')"
          :disabled="selection.submitting"
        >
          <PrksIcon name="ellipsis" size="nav" />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            id="prks-bulk-more-menu"
            class="prks-workspace-menu"
            :aria-label="t('bulk.more')"
            :aria-labelledby="undefined"
            side="top"
            align="end"
            :side-offset="8"
            :collision-padding="8"
            loop
            @close-auto-focus="onMoreClosed"
          >
            <DropdownMenuItem v-for="action in inMore" :key="action.kind" as="button" type="button" class="prks-workspace-menu__item" :data-bulk-more-item="action.kind" :disabled="off" @select="pending = () => open(action.kind)">
              <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon :name="action.icon" size="sm" /></span>
              <span class="prks-workspace-menu__label">{{ t(action.label) }}</span>
            </DropdownMenuItem>
            <DropdownMenuItem as="button" type="button" class="prks-workspace-menu__item" data-bulk-more-item="all" @select="pending = selectAll">
              <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="list-checks" size="sm" /></span>
              <span class="prks-workspace-menu__label">{{ t('bulk.selectAll') }}</span>
            </DropdownMenuItem>
            <DropdownMenuItem as="button" type="button" class="prks-workspace-menu__item" data-bulk-more-item="none" :disabled="off" @select="pending = selectNone">
              <span class="prks-workspace-menu__icon" aria-hidden="true"><PrksIcon name="square-dashed" size="sm" /></span>
              <span class="prks-workspace-menu__label">{{ t('bulk.clearSelection') }}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
      <button type="button" class="prks-btn prks-btn--secondary prks-btn--sm" data-bulk-exit :title="t('bulk.exit')" @click="exit">
        <PrksIcon name="x" size="nav" /><span class="prks-btn__label">{{ t('bulk.exit') }}</span>
      </button>
      <span class="prks-sr-only" role="status" data-bulk-announce>{{ selection.active ? label : '' }}</span>
    </div>
  </Teleport>
</template>
