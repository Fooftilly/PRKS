<script setup lang="ts">
import { t } from '../../i18n'
import { ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { fieldValue, setFieldValue } from './dom'
import { createPersonSaveGate } from './person-save'
import { serverRuleRefusal } from './server-rules'
import { createPersonDurably, finishPersonCreate, type PersonPayload } from './submit'
import { createSubmitKeyHandler, focusField, focusInitialField } from './keyboard'

const personBusy = ref(false)
const imageError = ref<string | null>(null)
const links = ref<HTMLDetailsElement | null>(null)
const linksFilled = ref(0)
function countLinks(): void {
  const fields = links.value?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea') ?? []
  linksFilled.value = [...fields].filter((field) => field.value.trim()).length
}
const gate = createPersonSaveGate()

interface PersonWindow {
  parsePersonBirthDeathField?: (text: string) => string | null
  PERSON_DATE_HELP?: string
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  syncPersonAliasesFromNames?: () => void
}

function runtime(): PersonWindow {
  return window as unknown as PersonWindow
}

function onNameInput(): void {
  runtime().syncPersonAliasesFromNames?.()
}

function checkImage(): void {
  imageError.value = serverRuleRefusal('CREATE_PERSON', { image_url: fieldValue('person-image-url') })
}

function onAliasesInput(): void {
  window._personAliasesManual = true
}

function readPayload(): PersonPayload | null {
  const w = runtime()
  const parse = w.parsePersonBirthDeathField
  if (typeof parse !== 'function') return null
  const birth = parse(fieldValue('person-birth-date'))
  if (birth === null) return null
  const death = parse(fieldValue('person-death-date'))
  if (death === null) return null
  const lastName = fieldValue('person-lname')
  if (!lastName) return null
  return {
    first_name: fieldValue('person-fname'),
    last_name: lastName,
    aliases: fieldValue('person-aliases'),
    about: fieldValue('person-about'),
    image_url: fieldValue('person-image-url'),
    link_wikipedia: fieldValue('person-link-wikipedia'),
    link_stanford_encyclopedia: fieldValue('person-link-stanford'),
    link_iep: fieldValue('person-link-iep'),
    links_other: fieldValue('person-links-other'),
    birth_date: birth,
    death_date: death,
  }
}

async function onSave(): Promise<void> {
  const w = runtime()
  const parse = w.parsePersonBirthDeathField
  const help = w.PERSON_DATE_HELP || ''
  if (typeof parse !== 'function') {
    await w.prksAlertMessage?.(t('createForms.person.saveFailed'), t('common.dialogTitle.couldNotSave'))
    return
  }
  const birth = parse(fieldValue('person-birth-date'))
  if (birth === null) {
    await w.prksAlertMessage?.(t('createForms.person.birthInvalid', { help }), t('common.dialogTitle.validation'))
    return
  }
  const death = parse(fieldValue('person-death-date'))
  if (death === null) {
    await w.prksAlertMessage?.(t('createForms.person.deathInvalid', { help }), t('common.dialogTitle.validation'))
    return
  }
  if (!fieldValue('person-lname')) {
    await w.prksAlertMessage?.(t('createForms.person.lastNameRequired'), t('common.dialogTitle.validation'))
    return
  }
  checkImage()
  if (imageError.value) {
    if (links.value) links.value.open = true
    focusField('person-image-url')
    document.getElementById('person-image-url')?.scrollIntoView?.({ block: 'center' })
    return
  }
  await gate.save({
    modal: () => {
      const el = document.getElementById('person-modal')
      return el instanceof HTMLElement ? el : null
    },
    isBusy: () => personBusy.value,
    setBusy: (busy) => {
      personBusy.value = busy
    },
    readPayload,
    createPerson: createPersonDurably,
    confirmCreate: async (person, stillApplies) => {
      const confirm = window.prksConfirmCreateAnotherPerson
      return typeof confirm === 'function'
        ? confirm(`${person.first_name} ${person.last_name}`.trim(), stillApplies)
        : true
    },
    alert: async (message, title) => {
      await w.prksAlertMessage?.(message, title)
    },
    afterCreate: finishPersonCreate,
  })
}

const FIELD_IDS = [
  'person-fname',
  'person-lname',
  'person-aliases',
  'person-about',
  'person-birth-date',
  'person-death-date',
  'person-image-url',
  'person-link-wikipedia',
  'person-link-stanford',
  'person-link-iep',
  'person-links-other',
] as const

/**
 * Every opening starts blank, with aliases following the names again. The
 * profile editor in the right panel is a separate form and is not touched.
 */
function resetForOpening(): void {
  if (links.value) links.value.open = false
  linksFilled.value = 0
  window._personAliasesManual = false
  for (const id of FIELD_IDS) {
    setFieldValue(id, '')
    document.getElementById(id)?.removeAttribute('aria-invalid')
  }
  // New opening: allow a fresh Save. An older in-flight create keeps its own
  // opening token and must not clear this busy flag when it settles.
  personBusy.value = false
  imageError.value = null
}

const onKeydown = createSubmitKeyHandler(['person-fname', 'person-lname'], () => void onSave())

function focusInitial(): void {
  focusInitialField('person-fname')
}

useDialogLifecycle({ opened: resetForOpening, focusInitial })
</script>

<template>
  <div class="form-pane person-create" @keydown="onKeydown">
    <div class="form-grid-2">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.firstName')" for-id="person-fname">
        <input
          id="person-fname"
          type="text"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
          @input="onNameInput"
        >
      </PrksField>
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.lastName')" for-id="person-lname">
        <input
          id="person-lname"
          type="text"
          aria-required="true"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
          @input="onNameInput"
        >
      </PrksField>
    </div>
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.aliases')" for-id="person-aliases">
      <input
        id="person-aliases"
        type="text"
        :placeholder="t('createForms.person.aliasesPlaceholder')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @input="onAliasesInput"
      >
    </PrksField>
    <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.about')" for-id="person-about">
      <textarea
        id="person-about"
        :placeholder="t('createForms.person.optional')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
      ></textarea>
    </PrksField>
    <div class="form-grid-2">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.birthDate')" for-id="person-birth-date" also-described-by="person-date-help">
        <input
          id="person-birth-date"
          type="text"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.deathDate')" for-id="person-death-date" also-described-by="person-date-help">
        <input
          id="person-death-date"
          type="text"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
      <p id="person-date-help" class="prks-field__help">{{ t('createForms.person.dateHelp') }}</p>
    </div>
    <details ref="links" class="person-links">
      <summary>
        {{ t('createForms.person.linksSummary') }}
        <span v-if="linksFilled" class="meta-row">{{ t('common.countSet', { count: linksFilled }) }}</span>
      </summary>
      <div class="person-links__fields" @input="countLinks">
        <PrksField
          v-slot="{ labelledBy, describedBy }"
          :label="t('createForms.person.portrait')"
          for-id="person-image-url"
          :error="imageError"
        >
          <input
            id="person-image-url"
            type="url"
            placeholder="https://…"
            translate="no"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
            :aria-invalid="imageError ? 'true' : undefined"
            @input="checkImage"
          >
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.wikipedia')" for-id="person-link-wikipedia">
          <input
            id="person-link-wikipedia"
            type="url"
            placeholder="https://en.wikipedia.org/wiki/…"
            translate="no"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
          >
        </PrksField>
        <PrksField
          v-slot="{ labelledBy, describedBy }"
          :label="t('createForms.person.sep')"
          for-id="person-link-stanford"
        >
          <input
            id="person-link-stanford"
            type="url"
            placeholder="https://plato.stanford.edu/entries/…"
            translate="no"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
          >
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.iep')" for-id="person-link-iep">
          <input
            id="person-link-iep"
            type="url"
            placeholder="https://iep.utm.edu/…"
            translate="no"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
          >
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.otherLinks')" for-id="person-links-other">
          <textarea
            id="person-links-other"
            :placeholder="t('createForms.person.otherLinksPlaceholder')"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
          ></textarea>
        </PrksField>
      </div>
    </details>
    <div class="person-create-actions">
      <PrksButton
        id="save-person-btn"
        variant="primary"
        icon="plus"
        :busy="personBusy"
        :busy-label="t('createForms.person.saving')"
        @click="onSave"
      >{{ t('createForms.person.save') }}</PrksButton>
    </div>
  </div>
</template>

<style scoped>
.person-links summary {
  padding: var(--space-md);
  min-height: 44px;
  background: var(--surface-muted);
  color: var(--text-primary);
  font-weight: 600;
  cursor: pointer;
}
.person-links summary:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.person-links__fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-md);
  padding-top: var(--space-sm);
}
.person-create :is(input, textarea, summary) {
  scroll-margin-bottom: 4.5rem;
}
.person-create-actions {
  position: sticky;
  bottom: 0;
  z-index: 2;
  background: var(--surface);
  padding-top: var(--space-xs);
}
.person-create-actions .prks-btn {
  width: 100%;
}
</style>
