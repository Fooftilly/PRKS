<script setup lang="ts">
/**
 * The Edit Profile Using Template dialog body (#1036).
 *
 * ModalHost renders it as the body of the `#person-template-modal`
 * ModalDialog. The opener (`openPersonProfileTemplateModal`, the Person sidebar's "Edit using
 * template") is installed while this form is mounted. Apply opens the
 * focused person's profile editor and fills it; the editor's Save is the
 * only write, so this dialog has no unsaved-changes confirm.
 */
import { t } from '../../i18n'
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import PrksField from '../../components/PrksField.vue'
import { focusField } from './keyboard'
import {
  copyText,
  fillProfileEditor,
  formatPersonTemplate,
  parsePersonTemplate,
  personTemplateHelpText,
  personTemplateRules,
  templateFromPerson,
  type PersonTemplateKey,
} from './person-template/template'

const MODAL_ID = 'person-template-modal'
const TEXTAREA_ID = 'person-template-json'
const FLASH_MS = 1500

type CopyKind = 'guide' | 'both'

interface PersonTemplateWindow {
  openModal?: (id: string) => void
  closeModals?: () => void
  prksFocusedEntity?: (type: string) => Partial<Record<PersonTemplateKey, unknown>> | null
  personDateToDisplayFormat?: (value: string) => string
  openPersonProfileEdit?: () => unknown
  prksAutosizeTextarea?: (el: HTMLTextAreaElement) => void
  prksIcon?: (name: string, opts?: { size?: string }) => string
  prksRefreshIcons?: (root?: ParentNode) => void
  openPersonProfileTemplateModal?: () => void
}

function runtime(): PersonTemplateWindow {
  return window as unknown as PersonTemplateWindow
}

const text = ref('')
const feedback = ref('')
const feedbackError = ref(false)
const applying = ref(false)
/** The copy button showing its Copied / Copy failed state, and whether it failed. */
const flashed = ref<{ kind: CopyKind; ok: boolean } | null>(null)
let flashTimer: ReturnType<typeof setTimeout> | null = null
const textareaEl = ref<HTMLTextAreaElement | null>(null)
const guideIconEl = ref<HTMLElement | null>(null)
const bothIconEl = ref<HTMLElement | null>(null)

function say(message: string, isError = false): void {
  feedback.value = message
  feedbackError.value = isError
}

function currentTemplate(): string {
  const w = runtime()
  const person = typeof w.prksFocusedEntity === 'function' ? w.prksFocusedEntity('person') : null
  const display = typeof w.personDateToDisplayFormat === 'function' ? w.personDateToDisplayFormat : undefined
  return formatPersonTemplate(templateFromPerson(person, display))
}

async function autosize(): Promise<void> {
  await nextTick()
  const el = textareaEl.value
  if (el) runtime().prksAutosizeTextarea?.(el)
}

/** Fills the template from the focused person and clears any message. */
function prepare(): void {
  text.value = currentTemplate()
  say('')
  clearFlash()
  void autosize()
}

function open(): void {
  prepare()
  runtime().openModal?.(MODAL_ID)
}

function reload(): void {
  text.value = currentTemplate()
  say(t('createForms.template.loaded'))
  void autosize()
}

function clearFlash(): void {
  if (flashTimer) clearTimeout(flashTimer)
  flashTimer = null
  flashed.value = null
}

async function paintIcons(): Promise<void> {
  await nextTick()
  const w = runtime()
  for (const el of [guideIconEl.value, bothIconEl.value]) if (el) w.prksRefreshIcons?.(el)
}

function iconHtml(kind: CopyKind): string {
  const w = runtime()
  const icon = (name: string, size?: string) =>
    typeof w.prksIcon === 'function' ? w.prksIcon(name, size ? { size } : undefined) : ''
  const state = flashed.value
  if (state && state.kind === kind) return icon(state.ok ? 'check' : 'x', 'sm')
  return kind === 'guide' ? icon('copy') : icon('copy') + icon('plus', 'sm')
}

function copyLabel(kind: CopyKind): string {
  const state = flashed.value
  if (state && state.kind === kind) return state.ok ? t('common.status.copied') : t('common.status.copyFailed')
  return kind === 'guide' ? t('createForms.template.copyGuide') : t('createForms.template.copyBoth')
}

async function copy(kind: CopyKind): Promise<void> {
  const template = text.value.trim() || currentTemplate()
  const help = personTemplateHelpText()
  const payload = kind === 'guide' ? help : `${template}\n\n${help}`
  const ok = await copyText(payload)
  if (kind === 'guide') say(ok ? t('createForms.template.guideCopied') : t('createForms.template.guideCopyFailed'), !ok)
  else say(ok ? t('createForms.template.bothCopied') : t('createForms.template.bothCopyFailed'), !ok)
  clearFlash()
  flashed.value = { kind, ok }
  flashTimer = setTimeout(() => {
    flashed.value = null
    flashTimer = null
    void paintIcons()
  }, FLASH_MS)
  void paintIcons()
}

async function apply(): Promise<void> {
  if (applying.value) return
  const parsed = parsePersonTemplate(text.value)
  if (!parsed.ok) {
    say(parsed.error, true)
    return
  }
  applying.value = true
  try {
    const w = runtime()
    await w.openPersonProfileEdit?.()
    // The profile editor is the Vue Person route; let it render its fields.
    await nextTick()
    const filled = fillProfileEditor(parsed.values)
    if (!filled.ok) {
      say(filled.error, true)
      return
    }
    for (const id of ['pd-about', 'pd-links-other']) {
      const el = document.getElementById(id)
      if (el instanceof HTMLTextAreaElement) w.prksAutosizeTextarea?.(el)
    }
    w.closeModals?.()
  } finally {
    applying.value = false
  }
}

function focusInitial(): void {
  focusField(TEXTAREA_ID)
}

useDialogLifecycle({ focusInitial })

defineExpose({ focusInitial })

onMounted(() => {
  runtime().openPersonProfileTemplateModal = open
  void paintIcons()
})

onBeforeUnmount(() => {
  clearFlash()
  const w = runtime()
  if (w.openPersonProfileTemplateModal === open) delete w.openPersonProfileTemplateModal
})
</script>

<template>
  <div class="form-pane">
    <p class="modal-helper">{{ t('createForms.template.intro') }}</p>
    <div class="prks-inline-message">
      <p class="meta-row meta-row--compact prks-cluster">
        <strong>{{ t('createForms.template.howTo') }}</strong>
        <button
          type="button"
          class="prks-btn prks-btn--ghost prks-btn--sm inline-action-btn"
          :class="{
            'inline-action-btn--copied': flashed?.kind === 'guide' && flashed.ok,
            'inline-action-btn--error': flashed?.kind === 'guide' && !flashed.ok,
          }"
          data-prks-copy="guide"
          :title="copyLabel('guide')"
          :aria-label="copyLabel('guide')"
          @click="copy('guide')"
        ><span ref="guideIconEl" style="display: contents" v-html="iconHtml('guide')"></span></button>
        <button
          type="button"
          class="prks-btn prks-btn--ghost prks-btn--sm inline-action-btn"
          :class="{
            'inline-action-btn--copied': flashed?.kind === 'both' && flashed.ok,
            'inline-action-btn--error': flashed?.kind === 'both' && !flashed.ok,
          }"
          data-prks-copy="both"
          :title="copyLabel('both')"
          :aria-label="copyLabel('both')"
          @click="copy('both')"
        ><span ref="bothIconEl" style="display: contents" v-html="iconHtml('both')"></span></button>
      </p>
        <p>{{ t('createForms.template.guideIntro') }}</p>
        <ul class="prks-guide-list">
          <li v-for="(rule, index) in personTemplateRules()" :key="index"><template v-for="(part, at) in rule.split('`')" :key="at"><code v-if="at % 2">{{ part }}</code><template v-else>{{ part }}</template></template></li>
        </ul>
    </div>
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.template.field')" :for-id="TEXTAREA_ID">
      <textarea
        :id="TEXTAREA_ID"
        ref="textareaEl"
        v-model="text"
        class="textarea-sm"
        :placeholder="t('createForms.template.placeholder')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
      ></textarea>
    </PrksField>
    <div class="prks-form-actions prks-form-actions--split form-actions">
      <PrksButton variant="secondary" @click="reload">{{ t('createForms.template.reload') }}</PrksButton>
      <PrksButton variant="primary" :busy="applying" :busy-label="t('createForms.template.applying')" @click="apply">{{ t('createForms.template.apply') }}</PrksButton>
    </div>
    <p
      id="person-template-feedback"
      class="prks-inline-message"
      :class="{ 'prks-inline-message--error': feedbackError }"
      :role="feedbackError ? 'alert' : 'status'"
    >{{ feedback }}</p>
  </div>
</template>
