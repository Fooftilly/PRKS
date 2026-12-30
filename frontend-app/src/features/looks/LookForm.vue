<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksTileChoice from '../../components/PrksTileChoice.vue'
import { t } from '../../i18n'
import { captureDialogBaseline, isDialogOpen, useDialogLifecycle } from '../../modal/dialogs'
import LookIcon from './LookIcon.vue'
import { LOOK_MODAL, lookRequest } from './look-request'
import { COLOR_CHOICES, SYMBOL_CHOICES, type Look } from './looks'

const root = ref<HTMLElement | null>(null)
const color = ref<Look['color']>('')
const symbol = ref<Look['symbol']>('')
const saved = ref<Look>({ color: '', symbol: '' })
const withSubfolders = ref(false)
const term = ref('')
const busy = ref(false)
const failure = ref('')

const colors = [
  { value: '' as const, label: () => t('looks.none'), icon: 'ban' },
  ...COLOR_CHOICES.map((choice) => ({ ...choice, swatch: `var(--look-${choice.value})` })),
]
const symbols = computed(() => {
  const query = term.value.trim()
  const found = SYMBOL_CHOICES.filter(({ label }) => !query || window.prksNameMatches?.(label(), query))
    .map((choice) => ({ ...choice, icon: choice.value }))
  return query ? found : [{ value: '' as const, label: () => t('looks.none'), icon: lookRequest.value?.icon ?? 'folder' }, ...found]
})
const changed = computed(() => withSubfolders.value || saved.value.color !== color.value || saved.value.symbol !== symbol.value)

// Only the choice is work that a close loses, not the search.
watch([term, changed], () => {
  if (!changed.value && isDialogOpen(LOOK_MODAL)) captureDialogBaseline(LOOK_MODAL)
}, { flush: 'post' })

/** The saved choice, painted before the window takes its baseline and its first focus. */
function reset(): Promise<void> {
  saved.value = lookRequest.value?.look ?? { color: '', symbol: '' }
  color.value = saved.value.color
  symbol.value = saved.value.symbol
  withSubfolders.value = busy.value = false
  term.value = failure.value = ''
  return nextTick()
}

async function save(): Promise<void> {
  const request = lookRequest.value
  if (!request || busy.value) return
  if (!changed.value) return window.closeModals?.()
  const focused = document.activeElement
  busy.value = true
  failure.value = ''
  const { reason, look } = await request.save({ color: color.value, symbol: symbol.value }, withSubfolders.value)
    .catch(() => ({ reason: t('looks.saveFailed'), look: undefined }))
  if (lookRequest.value !== request) return
  busy.value = false
  if (look) saved.value = look
  if (!reason) return window.closeModals?.()
  failure.value = reason
  await nextTick()
  // The browser takes the focus out of an inert form.
  if (document.activeElement === document.body && focused instanceof HTMLElement) focused.focus()
}

function onKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.isComposing) return
  event.preventDefault()
  // Enter in the search takes the first symbol it found.
  if ((event.target as HTMLElement).matches('[type="search"]') && !event.ctrlKey && !event.metaKey) {
    if (term.value.trim() && symbols.value[0]) symbol.value = symbols.value[0].value
  } else void save()
}

useDialogLifecycle({
  opened: reset,
  focusInitial: () => root.value?.querySelector<HTMLElement>('input:checked')?.focus(),
  closed: () => { lookRequest.value = null },
  dismissInnerLayer: () => {
    if (!term.value) return false
    term.value = ''
    return true
  },
})
</script>

<template>
  <form ref="root" class="look-form" :inert="busy || undefined" :data-prks-color="color || undefined" @submit.prevent @keydown="onKey">
    <p class="look-form__name">
      <LookIcon v-if="lookRequest" :color="color" :symbol="symbol" :fallback="lookRequest.icon" />
      <span>{{ lookRequest?.name }}</span>
    </p>
    <PrksTileChoice v-model="color" :label="t('looks.color')" :options="colors" />
    <PrksTileChoice v-model="symbol" class="look-form__symbols" :label="t('looks.symbol')" :options="symbols">
      <input
        v-model="term"
        type="search"
        class="prks-input"
        autocomplete="off"
        maxlength="100"
        :aria-label="t('looks.searchSymbols')"
        :placeholder="t('looks.searchSymbols')"
      >
    </PrksTileChoice>
    <p v-if="!symbols.length" class="modal-helper" role="status">{{ t('looks.noSymbols') }}</p>
    <label v-if="lookRequest?.subfolders" class="look-form__subfolders">
      <input v-model="withSubfolders" type="checkbox">
      {{ t('looks.subfolders', { count: lookRequest.subfolders }) }}
    </label>
    <PrksInlineMessage v-if="failure" tone="error" status>{{ failure }}</PrksInlineMessage>
  </form>
  <Teleport defer :to="`#${LOOK_MODAL}-footer`">
    <PrksButton variant="primary" :busy="busy" :busy-label="t('common.status.saving')" data-prks-role="look-save" @click="save">
      {{ t('common.action.save') }}
    </PrksButton>
  </Teleport>
</template>

<style scoped>
.look-form { display: grid; gap: var(--space-md); }
.look-form__name { display: flex; align-items: center; gap: var(--space-sm); margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.look-form__symbols { color: var(--own-color, var(--text-primary)); }
.look-form__subfolders { display: flex; align-items: center; gap: var(--space-sm); min-height: 44px; }
</style>
