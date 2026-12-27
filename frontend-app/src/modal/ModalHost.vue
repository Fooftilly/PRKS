<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { t } from '../i18n'
import { pageLeaveGuard } from '../lifecycle/page-leave-guard'
import PrksButton from '../components/PrksButton.vue'
import PrksIconButton from '../components/PrksIconButton.vue'
import {
  beginOpening,
  captureDialogBaseline,
  dialogsClosed,
  dialogState,
  dismissDialogInnerLayer,
  hideDialogs,
  isDialogDirty,
  ownsDialog,
  resetDialogBaselines,
  restoreDialog,
  showDialog,
} from './dialogs'
import { restoreConfirmFocus, tabbableIn, takeWaitingOpener } from './focus'
import type {
  ModalConfirmOptions,
  ModalPromptOptions,
  ModalUnsavedHideOptions,
  PrksModalHostApi,
} from './types'

interface ConfirmSession {
  mode: 'confirm' | 'prompt'
  title: string
  message: string
  messageHtml: string
  confirmLabel: string
  cancelLabel: string
  alternativeLabel: string
  onAlternative: (() => void) | null
  danger: boolean
  alertOnly: boolean
  multiline: boolean
  rows: number
  requiredField: string
}

const session = ref<ConfirmSession | null>(null)
const promptValue = ref('')
const promptError = ref('')
const unsavedOpen = ref(false)
/** The unsaved prompt asks about the open text prompt, so it is the top layer. */
const unsavedOverPrompt = ref(false)
const confirmPanel = ref<HTMLElement | null>(null)
const unsavedPanel = ref<HTMLElement | null>(null)
const promptField = ref<HTMLInputElement | HTMLTextAreaElement | null>(null)

let confirmResolve: ((value: boolean) => void) | null = null
let promptResolve: ((value: string | null) => void) | null = null
let confirmOpener: HTMLElement | null = null
let confirmOwnerTabId = ''
/** The text a prompt opened with; null when that text was unsaved already. */
let promptBaseline: string | null = null
let unsavedOpener: HTMLElement | null = null
let unsavedDiscard: (() => void) | null = null

const confirmOpen = computed(() => session.value != null)
const promptMode = computed(() => session.value?.mode === 'prompt')
const alertOnly = computed(() => session.value?.alertOnly === true)
const danger = computed(() => session.value?.danger === true)
const titleText = computed(() => session.value?.title ?? 'Confirm')
const messageText = computed(() => (promptMode.value ? '' : (session.value?.message ?? '')))
const messageHtml = computed(() => {
  if (promptMode.value) return ''
  return session.value?.messageHtml ?? ''
})
const promptHint = computed(() => (promptMode.value ? (session.value?.message ?? '') : ''))
const confirmLabel = computed(() => session.value?.confirmLabel ?? 'OK')
const cancelLabel = computed(() => session.value?.cancelLabel ?? 'Cancel')
const alternativeLabel = computed(() => session.value?.alternativeLabel ?? '')
const promptRows = computed(() => session.value?.rows ?? 8)
const descClass = computed(() => ({
  'prks-modal-confirm__desc--rich': messageHtml.value !== '',
  'prks-modal-confirm__desc--prompt': promptMode.value,
}))

function text(value: unknown, fallback: string): string {
  return value != null ? String(value) : fallback
}

function rememberConfirmOpener(): void {
  const active = document.activeElement
  const owed = takeWaitingOpener()
  confirmOpener = active instanceof HTMLElement && active !== document.body ? active : owed
  confirmOwnerTabId = ''
  const drawer = confirmOpener?.closest('[data-prks-role="pdf-annotation-drawer"]')
  const ownerTabId = drawer?.getAttribute('data-prks-owner-tab-id')
  if (ownerTabId) confirmOwnerTabId = ownerTabId
}

function displace(): void {
  if (unsavedOverPrompt.value) hideUnsavedConfirm({ restoreFocus: false })
  const confirm = confirmResolve
  const prompt = promptResolve
  confirmResolve = null
  promptResolve = null
  confirmOpener = null
  confirmOwnerTabId = ''
  session.value = null
  promptValue.value = ''
  if (confirm) confirm(false)
  if (prompt) prompt(null)
}

function queueFocus(pick: () => HTMLElement | null, selectText = false): void {
  void nextTick(() => {
    requestAnimationFrame(() => {
      const el = pick()
      if (!el) return
      el.focus()
      if (selectText && el instanceof HTMLInputElement) el.select()
    })
  })
}

function confirmFocusTarget(): HTMLElement | null {
  if (promptMode.value) return promptField.value
  const id = alertOnly.value || !danger.value
    ? 'prks-modal-confirm-ok'
    : 'prks-modal-confirm-cancel'
  const el = document.getElementById(id)
  return el instanceof HTMLElement ? el : null
}

/** Alerts that wait for the open dialog: they need no answer, and it may hold typed text. */
const waitingAlerts: (() => void)[] = []

function showWaitingAlert(): void {
  if (!session.value) waitingAlerts.shift()?.()
}

function confirm(options: ModalConfirmOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (options.alertOnly === true && session.value) {
      waitingAlerts.push(() => void confirm(options).then(resolve))
      return
    }
    displace()
    rememberConfirmOpener()
    session.value = {
      mode: 'confirm',
      title: text(options.title, 'Confirm'),
      message: text(options.message, ''),
      messageHtml: text(options.messageHtml, ''),
      confirmLabel: text(options.confirmLabel, 'OK'),
      cancelLabel: text(options.cancelLabel, 'Cancel'),
      alternativeLabel: text(options.alternativeLabel, ''),
      onAlternative: options.onAlternative ?? null,
      danger: options.danger === true,
      alertOnly: options.alertOnly === true,
      multiline: false,
      rows: 8,
      requiredField: '',
    }
    confirmResolve = resolve
    queueFocus(confirmFocusTarget)
  })
}

function prompt(options: ModalPromptOptions = {}): Promise<string | null> {
  return new Promise((resolve) => {
    displace()
    rememberConfirmOpener()
    const rows = options.rows != null ? Number(options.rows) || 8 : 8
    promptValue.value = text(options.defaultValue, '')
    promptError.value = ''
    promptBaseline = options.unsaved === true ? null : promptValue.value.trim()
    session.value = {
      mode: 'prompt',
      title: text(options.title, 'Edit'),
      message: text(options.message, ''),
      messageHtml: '',
      confirmLabel: text(options.okLabel, 'Save'),
      cancelLabel: text(options.cancelLabel, 'Cancel'),
      alternativeLabel: '',
      onAlternative: null,
      danger: false,
      alertOnly: false,
      multiline: options.multiline === true,
      rows,
      requiredField: text(options.requiredField, ''),
    }
    promptResolve = resolve
    queueFocus(confirmFocusTarget, options.multiline !== true)
  })
}

function finish(confirmed: boolean): void {
  const mode = session.value?.mode
  const textValue = confirmed ? promptValue.value.trim() : null
  const opener = confirmOpener
  const ownerTabId = confirmOwnerTabId
  const confirmDone = confirmResolve
  const promptDone = promptResolve
  confirmResolve = null
  promptResolve = null
  confirmOpener = null
  confirmOwnerTabId = ''
  session.value = null
  promptValue.value = ''
  restoreConfirmFocus(opener, ownerTabId)
  void nextTick(showWaitingAlert)
  if (mode === 'prompt') {
    if (promptDone) promptDone(confirmed ? textValue : null)
    return
  }
  if (confirmDone) confirmDone(confirmed)
}

// The second click of a double-click that opened a confirm must not answer it.
function acceptConfirm(event: MouseEvent): void {
  if (danger.value && event.detail > 1) return
  submit()
}

function submit(): void {
  const field = session.value?.requiredField
  if (field && !promptValue.value.trim()) {
    promptError.value = t('dialogs.fieldRequired', { field })
    promptField.value?.focus()
    return
  }
  finish(true)
}

function chooseAlternative(event: MouseEvent): void {
  // The second click of the double-click that opened this dialog is not a choice.
  if (event.detail > 1) return
  session.value?.onAlternative?.()
  finish(false)
}

/** Whether the open prompt holds text that a dismissal would lose. */
function promptUnsaved(): boolean {
  return !!(session.value?.multiline || session.value?.requiredField) && promptValue.value.trim() !== promptBaseline
}

watch(promptUnsaved, (unsaved) => pageLeaveGuard().sync('modal-prompt', unsaved, promptUnsaved), { flush: 'sync' })

function dismissConfirm(): void {
  if (promptUnsaved()) {
    openUnsavedConfirm(() => finish(false))
    unsavedOverPrompt.value = true
    return
  }
  finish(session.value?.alertOnly === true)
}

function onConfirmScrim(event: MouseEvent): void {
  if (event.detail > 1) return
  dismissConfirm()
}

function onPromptKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  if (session.value?.multiline && !event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  submit()
}

function openUnsavedConfirm(onDiscard: (() => void) | null): void {
  unsavedDiscard = typeof onDiscard === 'function' ? onDiscard : null
  const active = document.activeElement
  unsavedOpener = active instanceof HTMLElement && active !== document.body ? active : null
  unsavedOpen.value = true
  queueFocus(() => {
    const el = document.getElementById('prks-modal-unsaved-confirm-cancel')
    return el instanceof HTMLElement ? el : null
  })
}

function hideUnsavedConfirm(options?: ModalUnsavedHideOptions): void {
  const restore = !options || options.restoreFocus !== false
  const opener = unsavedOverPrompt.value ? promptField.value : unsavedOpener
  unsavedOpener = null
  unsavedDiscard = null
  unsavedOpen.value = false
  unsavedOverPrompt.value = false
  if (!restore || !opener || opener === document.body || !document.contains(opener)) return
  const root = document.getElementById('prks-modal-unsaved-confirm')
  if (root?.contains(opener)) return
  try {
    opener.focus({ preventScroll: true })
  } catch {
    /* A detached opener can reject focus. */
  }
}

function onUnsavedScrim(event: MouseEvent): void {
  if (event.detail > 1) return
  hideUnsavedConfirm()
}

function discardUnsaved(event: MouseEvent): void {
  if (event.detail > 1) return
  const fn = unsavedDiscard
  hideUnsavedConfirm({ restoreFocus: false })
  if (fn) fn()
}

function stopKey(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
  event.stopImmediatePropagation()
}

function topLayer(): HTMLElement | null {
  if (session.value && confirmPanel.value && !unsavedOverPrompt.value) return confirmPanel.value
  if (unsavedOpen.value && unsavedPanel.value) return unsavedPanel.value
  const modal = document.querySelector('.modal:not(.hidden)')
  return modal instanceof HTMLElement ? modal : null
}

function trapTab(event: KeyboardEvent): void {
  const layer = topLayer()
  if (!layer) return
  const items = tabbableIn(layer)
  if (!items.length) {
    stopKey(event)
    return
  }
  const first = items[0]
  const last = items[items.length - 1]
  if (!first || !last) return
  const active = document.activeElement
  const outside = !(active instanceof Node) || !layer.contains(active)
  if (event.shiftKey) {
    if (outside || active === first) {
      stopKey(event)
      last.focus()
    }
    return
  }
  if (outside || active === last) {
    stopKey(event)
    first.focus()
  }
}

/**
 * Topmost layer wins. Confirm and the unsaved prompt consume Escape and leave
 * the feature modal open. An inner menu, then a standalone page dialog, then
 * the classic dirty-close policy.
 */
function handleEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing) return
  if (document.body.classList.contains('prks-workspace-dragging')) return
  if (session.value && !unsavedOverPrompt.value) {
    stopKey(event)
    dismissConfirm()
    return
  }
  if (unsavedOpen.value) {
    stopKey(event)
    hideUnsavedConfirm()
    return
  }
  // An open list in a feature dialog (a Folder or Group parent, a New File
  // picker) is its own layer: Escape closes it and the dialog stays.
  const openDialog = dialogState.active
  if (openDialog && dismissDialogInnerLayer(openDialog)) {
    stopKey(event)
    return
  }
  const dismissInner = window.prksDismissModalInnerEscapeLayer
  if (typeof dismissInner === 'function' && dismissInner()) {
    stopKey(event)
    return
  }
  const active = document.querySelector('.modal:not(.hidden)')
  if (!(active instanceof HTMLElement)) return
  stopKey(event)
  const closeStandalone = window.prksCloseStandalonePageModal
  if (typeof closeStandalone === 'function' && closeStandalone(active)) return
  window.requestModalClose?.('escape')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Tab') {
    trapTab(event)
    return
  }
  handleEscape(event)
}

const api: PrksModalHostApi = {
  confirm,
  prompt,
  openUnsavedConfirm,
  hideUnsavedConfirm,
  isConfirmOpen: () => session.value != null,
  isUnsavedConfirmOpen: () => unsavedOpen.value,
  handleEscape,
  ownsDialog,
  showDialog,
  beginOpening,
  restoreDialog,
  hideDialogs,
  dialogsClosed,
  isDialogDirty,
  captureDialogBaseline,
  resetDialogBaselines,
}

onMounted(() => {
  window.prksModalHost = api
  document.addEventListener('keydown', onKeydown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true)
  if (window.prksModalHost === api) delete window.prksModalHost
})
</script>

<template>
  <Teleport to="body">
    <!-- Feature dialogs (the create forms, #1036), each a ModalDialog. -->
    <slot />
    <div
      id="prks-modal-unsaved-confirm"
      class="prks-modal-unsaved-confirm"
      :class="{ hidden: !unsavedOpen, 'prks-modal-unsaved-confirm--over-prompt': unsavedOverPrompt }"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="prks-modal-unsaved-confirm-title"
      aria-describedby="prks-modal-unsaved-confirm-desc"
      :aria-hidden="unsavedOpen ? 'false' : 'true'"
    >
      <div
        id="prks-modal-unsaved-confirm-scrim"
        class="prks-modal-unsaved-confirm__scrim"
        aria-hidden="true"
        @click="onUnsavedScrim"
      ></div>
      <div ref="unsavedPanel" class="prks-modal-unsaved-confirm__panel">
        <h3 id="prks-modal-unsaved-confirm-title" class="prks-modal-unsaved-confirm__title">{{ t('dialogs.discard.title') }}</h3>
        <p id="prks-modal-unsaved-confirm-desc" class="prks-modal-unsaved-confirm__desc">
          {{ t('dialogs.discard.message') }}
        </p>
        <div class="prks-modal-unsaved-confirm__actions">
          <PrksButton id="prks-modal-unsaved-confirm-cancel" variant="secondary" @click="hideUnsavedConfirm()">
            {{ t('dialogs.discard.keep') }}
          </PrksButton>
          <PrksButton id="prks-modal-unsaved-confirm-discard" variant="danger" @click="discardUnsaved">
            {{ t('dialogs.discard.confirm') }}
          </PrksButton>
        </div>
      </div>
    </div>

    <div
      id="prks-modal-confirm"
      class="prks-modal-confirm"
      :class="{ hidden: !confirmOpen }"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="prks-modal-confirm-title"
      aria-describedby="prks-modal-confirm-desc"
      :aria-hidden="confirmOpen ? 'false' : 'true'"
    >
      <div
        id="prks-modal-confirm-scrim"
        class="prks-modal-confirm__scrim"
        aria-hidden="true"
        @click="onConfirmScrim"
      ></div>
      <div ref="confirmPanel" class="prks-modal-confirm__panel" :class="{ 'prks-modal-confirm__panel--prompt': promptMode }">
        <h3 id="prks-modal-confirm-title" class="prks-modal-confirm__title">{{ titleText }}</h3>
        <PrksIconButton v-if="promptMode" class="close-btn prks-modal-confirm__close" :label="t('components.dialog.close')" @click="dismissConfirm">&times;</PrksIconButton>
        <p id="prks-modal-confirm-desc" class="prks-modal-confirm__desc" :class="descClass">
          <template v-if="promptMode">
            <span v-if="promptHint" class="prks-modal-prompt__hint">{{ promptHint }}</span>
            <label v-if="session?.requiredField" class="prks-field__label" for="prks-modal-prompt-field">
              {{ session.requiredField }}
              <span class="prks-field__required" aria-hidden="true">{{ t('common.required') }}</span>
            </label>
            <textarea
              v-if="session?.multiline"
              ref="promptField"
              v-model="promptValue"
              class="prks-modal-prompt__input prks-modal-prompt__input--multiline"
              :rows="promptRows"
              :aria-label="titleText"
              autocomplete="off"
              @keydown="onPromptKeydown"
            ></textarea>
            <input
              v-else
              id="prks-modal-prompt-field"
              ref="promptField"
              v-model="promptValue"
              type="text"
              class="prks-modal-prompt__input"
              :aria-label="session?.requiredField ? undefined : titleText"
              :aria-required="session?.requiredField ? 'true' : undefined"
              :aria-invalid="promptError ? 'true' : undefined"
              :aria-describedby="session?.requiredField ? 'prks-modal-prompt-error' : undefined"
              autocomplete="off"
              @input="promptError = ''"
              @keydown="onPromptKeydown"
            />
            <span v-if="session?.requiredField" id="prks-modal-prompt-error" class="prks-field__error field-error" aria-live="polite">{{ promptError }}</span>
          </template>
          <span v-else-if="messageHtml" v-html="messageHtml"></span>
          <template v-else>{{ messageText }}</template>
        </p>
        <div
          class="prks-modal-confirm__actions"
          :class="{ 'prks-modal-confirm__actions--alertOnly': alertOnly }"
        >
          <PrksButton
            id="prks-modal-confirm-cancel"
            variant="secondary"
            :class="{ hidden: alertOnly }"
            :aria-hidden="alertOnly ? 'true' : 'false'"
            @click="dismissConfirm"
          >
            {{ cancelLabel }}
          </PrksButton>
          <PrksButton
            v-if="alternativeLabel"
            id="prks-modal-confirm-alternative"
            variant="secondary"
            @click="chooseAlternative"
          >
            {{ alternativeLabel }}
          </PrksButton>
          <PrksButton
            id="prks-modal-confirm-ok"
            :variant="danger ? 'danger' : 'primary'"
            @click="acceptConfirm"
          >
            {{ confirmLabel }}
          </PrksButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>
