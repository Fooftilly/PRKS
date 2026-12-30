<script setup lang="ts">
/** The window of Select mode: one kind of change for the selected files, or for the one file of a card menu. */
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import CatalogPart from './CatalogPart.vue'
import CitePart from './CitePart.vue'
import ReviewPart from './ReviewPart.vue'
import StatusPart from './StatusPart.vue'
import { filesText, selection, targetIds, type SheetKind, type SheetPart } from './selection'

const PARTS = { review: ReviewPart, status: StatusPart, folder: CatalogPart, tags: CatalogPart, cite: CitePart } satisfies Record<SheetKind, unknown>

const sheet = ref<HTMLElement | null>(null)
const heading = ref<HTMLElement | null>(null)
const applyButton = ref<InstanceType<typeof PrksButton> | null>(null)
const part = shallowRef<SheetPart | null>(null)
const kind = computed(() => selection.value.sheet)
const saving = computed(() => selection.value.submitting)
const title = computed(() => {
  if (kind.value === 'cite') return t('bulk.cite.title', { files: filesText(targetIds().length) })
  if (kind.value === 'review') return t('bulk.selectedFiles')
  if (kind.value === 'status') return t('bulk.setProgress')
  return t(kind.value === 'folder' ? 'bulk.moveToFolder' : 'bulk.tags')
})
const ready = computed(() => !!part.value?.ready && targetIds().length > 0)

watch([kind, () => selection.value.file], async ([now]) => {
  if (!now) return
  await nextTick()
  heading.value?.focus()
})

// Every control is off while the change is saved, and an alert gives the focus back to what had it.
watch(saving, (now) => { if (now && kind.value && !window.prksWorkSelectionCovered?.()) heading.value?.focus() }, { flush: 'sync' })
watch(saving, (now) => { if (!now && kind.value && !window.prksWorkSelectionCovered?.()) applyButton.value?.focus() }, { flush: 'post' })

function close(): void {
  if (!saving.value && !part.value?.busy) window.prksWorkSelectionCloseSheet?.()
}

function apply(): void {
  if (ready.value && !saving.value) void part.value?.apply?.()
}

function onKeydown(event: KeyboardEvent): void {
  if (!kind.value || !sheet.value || window.prksWorkSelectionCovered?.()) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopImmediatePropagation()
    close()
  } else if (event.key === 'Tab') {
    const controls = [...sheet.value.querySelectorAll<HTMLElement>('input:enabled, button:enabled, a[href]')]
      .filter((el) => !el.closest('[inert]') && el.getClientRects().length)
    const target = event.target as HTMLElement
    const [first, last] = [controls[0], controls.at(-1)]
    if (first && controls.includes(target) && target !== (event.shiftKey ? first : last)) return
    event.preventDefault()
    ;((event.shiftKey ? last : first) ?? heading.value)?.focus()
  }
}
useEventListener(document, 'keydown', onKeydown, { capture: true })
</script>

<template>
  <Teleport to="body">
    <div v-if="kind" id="prks-bulk-sheet" ref="sheet" class="prks-bulk-sheet" role="dialog" aria-modal="true" aria-labelledby="prks-bulk-sheet-title">
      <div class="prks-bulk-sheet__scrim" @click="close" />
      <div class="prks-bulk-sheet__panel">
        <h3 id="prks-bulk-sheet-title" ref="heading" class="prks-bulk-sheet__title" tabindex="-1">{{ title }}</h3>
        <div class="prks-bulk-sheet__body" :inert="saving">
          <component :is="PARTS[kind]" :key="`${kind} ${selection.file?.id ?? ''}`" ref="part" v-bind="kind === 'folder' || kind === 'tags' ? { kind } : {}" />
        </div>
        <p class="prks-bulk-sheet__confirm" role="status">{{ part?.confirm }}</p>
        <p class="prks-bulk-sheet__error" role="alert">{{ selection.error || part?.problem }}</p>
        <div class="prks-bulk-sheet__actions">
          <PrksButton data-bulk-cancel :disabled="saving" @click="close">{{ t(kind === 'cite' ? 'common.action.close' : 'common.action.cancel') }}</PrksButton>
          <PrksButton v-if="kind !== 'cite'" ref="applyButton" variant="primary" data-bulk-apply :disabled="!ready || saving" @click="apply">
            {{ saving ? t('common.status.working') : part?.applyLabel ?? t('bulk.apply') }}
          </PrksButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>
