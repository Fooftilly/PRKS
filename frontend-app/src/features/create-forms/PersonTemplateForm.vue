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
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksButton from '../../components/PrksButton.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import PrksField from '../../components/PrksField.vue'
import { focusInitialField } from './keyboard'
import {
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

const copyKinds = ['guide', 'both'] as const
type CopyKind = (typeof copyKinds)[number]

interface PersonTemplateWindow {
  openModal?: (id: string) => void
  closeModals?: () => void
  prksFocusedEntity?: (type: string) => Partial<Record<PersonTemplateKey, unknown>> | null
  personDateToDisplayFormat?: (value: string) => string
  openPersonProfileEdit?: () => unknown
  prksAutosizeTextarea?: (el: HTMLTextAreaElement) => void
  openPersonProfileTemplateModal?: () => void
  prksCopyTextToClipboard: (text: string) => Promise<void>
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
const views = ['editor', 'guide'] as const
type View = (typeof views)[number]
const view = ref<View>('editor')
let copyGeneration = 0

function viewLabel(choice: View): string {
  return choice === 'editor' ? t('createForms.template.editor') : t('createForms.template.guide')
}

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

function loadTemplate(): void {
  clearFlash()
  text.value = currentTemplate()
  void nextTick(() => {
    const el = textareaEl.value
    if (el) {
      el.setSelectionRange(0, 0)
      el.scrollTop = 0
    }
  })
}

function open(): void {
  view.value = 'editor'
  loadTemplate()
  say('')
  runtime().openModal?.(MODAL_ID)
}

function reload(): void {
  loadTemplate()
  say(t('createForms.template.loaded'))
}

function edited(): void {
  clearFlash()
  say('')
}

function clearFlash(): void {
  copyGeneration++
  if (flashTimer) clearTimeout(flashTimer)
  flashTimer = null
  flashed.value = null
}

function copyIcon(kind: CopyKind): string {
  const state = flashed.value
  if (state?.kind !== kind) return 'copy'
  return state.ok ? 'check' : 'x'
}

async function copy(kind: CopyKind): Promise<void> {
  clearFlash()
  const generation = copyGeneration
  const template = text.value.trim() || currentTemplate()
  const help = personTemplateHelpText()
  const payload = kind === 'guide' ? help : `${template}\n\n${help}`
  const ok = await runtime().prksCopyTextToClipboard(payload).then(() => true, () => false)
  if (generation !== copyGeneration) return
  if (kind === 'guide') say(ok ? t('createForms.template.guideCopied') : t('createForms.template.guideCopyFailed'), !ok)
  else say(ok ? t('createForms.template.bothCopied') : t('createForms.template.bothCopyFailed'), !ok)
  flashed.value = { kind, ok }
  flashTimer = setTimeout(() => {
    flashed.value = null
    flashTimer = null
  }, FLASH_MS)
}

async function apply(): Promise<void> {
  if (applying.value) return
  clearFlash()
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
  focusInitialField(TEXTAREA_ID)
}

async function returnToEditor(): Promise<void> {
  view.value = 'editor'
  await nextTick()
  focusInitial()
}

// On reopen the previous view can still be hiding the field until Vue patches it.
useDialogLifecycle({ opened: () => nextTick(), focusInitial })

defineExpose({ focusInitial })

onMounted(() => {
  runtime().openPersonProfileTemplateModal = open
})

onBeforeUnmount(() => {
  clearFlash()
  const w = runtime()
  if (w.openPersonProfileTemplateModal === open) delete w.openPersonProfileTemplateModal
})
</script>

<template>
  <div class="form-pane profile-template">
    <PrksChoiceGroup
      id="person-template-view"
      v-model="view"
      :label="t('createForms.template.view')"
      :choices="views"
      :icons="{ editor: 'file-pen', guide: 'book-open' }"
      :label-for="viewLabel"
      :disabled="applying"
    />
    <PrksField
      v-show="view === 'editor'"
      v-slot="{ labelledBy, describedBy }"
      :label="t('createForms.template.field')"
      :for-id="TEXTAREA_ID"
      also-described-by="person-template-hint"
    >
      <textarea
        :id="TEXTAREA_ID"
        ref="textareaEl"
        v-model="text"
        spellcheck="false"
        autocapitalize="off"
        :placeholder="t('createForms.template.placeholder')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        :readonly="applying"
        @input="edited"
      ></textarea>
    </PrksField>
    <div
      v-if="view === 'guide'"
      class="profile-template__guide prks-inline-message"
      role="region"
      :aria-label="t('createForms.template.guide')"
      tabindex="0"
    >
      <p>{{ t('createForms.template.guideIntro') }}</p>
      <ul class="prks-guide-list">
        <li v-for="(rule, index) in personTemplateRules()" :key="index">
          <template v-for="(part, at) in rule.split('`')" :key="at"><code v-if="at % 2">{{ part }}</code><template v-else>{{ part }}</template></template>
        </li>
      </ul>
    </div>
    <p id="person-template-hint" class="prks-field__help">{{ t('createForms.template.intro') }}</p>
    <div class="profile-template__buttons">
      <PrksButton
        v-for="kind in copyKinds"
        :key="kind"
        :icon="copyIcon(kind)"
        :data-prks-copy="kind"
        :disabled="applying"
        @click="copy(kind)"
      >{{ kind === 'guide' ? t('createForms.template.copyGuide') : t('createForms.template.copyBoth') }}</PrksButton>
    </div>
    <p
      id="person-template-feedback"
      class="prks-inline-message"
      :class="{ 'prks-inline-message--error': feedbackError }"
      :role="feedbackError ? 'alert' : 'status'"
    >{{ feedback }}</p>
    <div v-if="view === 'editor'" class="profile-template__buttons">
      <PrksButton icon="refresh-cw" :title="t('createForms.template.reloadHint')" :disabled="applying" @click="reload">
        {{ t('createForms.template.reload') }}
      </PrksButton>
      <PrksButton icon="check" variant="primary" :busy="applying" :busy-label="t('createForms.template.applying')" @click="apply">
        {{ t('createForms.template.apply') }}
      </PrksButton>
    </div>
    <PrksButton v-else variant="primary" icon="arrow-left" @click="returnToEditor">
      {{ t('createForms.template.back') }}
    </PrksButton>
  </div>
</template>

<style scoped>
/* The visible segments already identify each view. Keep both naming references. */
.profile-template :deep(.prks-field__label),
#person-template-feedback:empty { display: none; }
.profile-template :deep(.prks-segmented__btn) {
  min-height: 44px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.profile-template textarea,
.profile-template__guide {
  height: clamp(9rem, 38dvh, 24rem);
  overflow: auto;
}
.profile-template textarea {
  display: block;
  width: 100%;
  font-family: ui-monospace, monospace;
}
.profile-template__guide,
#person-template-feedback { overflow-wrap: anywhere; }
.profile-template__guide code { white-space: normal; }
.profile-template__guide li { margin-top: var(--space-sm); }
.profile-template__buttons {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
  gap: var(--space-sm);
}
.profile-template__buttons .prks-btn {
  min-height: 44px;
  min-width: 0;
  padding-inline: var(--space-xs);
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
