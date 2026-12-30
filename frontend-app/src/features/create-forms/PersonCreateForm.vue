<script setup lang="ts">
import { t, type LiveText } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, nextTick, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useConnected } from '../../components/use-connected'
import { roleLabel } from '../../domain/labels'
import { useDialogLifecycle, type DialogOpening } from '../../modal/dialogs'
import { similarNames } from '../name-filter'
import PersonPortraitBox from '../people/portrait/PersonPortraitBox.vue'
import { pastedPicture, type PortraitChange } from '../people/portrait/picture'
import { storePortraitOfNewPerson } from '../people/portrait/store'
import { showMessage } from '../undo/undo'
import { fieldValue, setFieldValue } from './dom'
import { createSubmitKeyHandler, focusInvalidField, focusInitialField } from './keyboard'
import { newEntityId, personLabel, type PersonFields as PersonRow } from './person-options'
import PersonMatches from './PersonMatches.vue'
import { splitName } from './person-name'
import { createPersonSaveGate } from './person-save'
import { roleLinkFailureMessage } from './role-link/save'
import { serverRuleRefusal } from './server-rules'
import { createPersonDurably, finishPersonCreate, type PersonPayload } from './submit'

const LINK_ROLES = ['Author', 'Editor', 'Translator', 'Mentioned'] as const
const MATCHES_SHOWN = 3

interface OpenFile {
  id: string
  title: string
}

interface PersonWindow {
  parsePersonBirthDeathField?: (text: string) => string | null
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  syncPersonAliasesFromNames?: () => void
  prksOfflinePeopleFetch?: (
    signal?: AbortSignal,
    options?: { preferCacheWhenOffline?: boolean },
  ) => Promise<{ value?: PersonRow[] | null } | null>
  allPersons?: PersonRow[]
  closeModals?: () => void
}

function runtime(): PersonWindow {
  return window as unknown as PersonWindow
}

const personBusy = ref(false)
const missingLastName = ref(false)
const invalidBirth = ref(false)
const invalidDeath = ref(false)
const imageError = ref<string | null>(null)
const more = ref<HTMLDetailsElement | null>(null)
const moreFilled = ref(0)
const gate = createPersonSaveGate()
/** The opening the form is in. Work that outlives it changes nothing. */
let opening: DialogOpening | null = null

// ---- Name ----------------------------------------------------------------

const typed = ref('')
const first = ref('')
const last = ref('')
const swapped = ref(false)
const partsShown = ref(false)

watch([typed, swapped], () => {
  if (partsShown.value) return
  const parts = splitName(typed.value)
  first.value = swapped.value ? parts.last_name : parts.first_name
  last.value = swapped.value ? parts.first_name : parts.last_name
}, { flush: 'sync' })

watch([first, last], () => {
  if (missingLastName.value) missingLastName.value = !last.value.trim()
  // It reads the two name fields, so they hold the new text by now.
  runtime().syncPersonAliasesFromNames?.()
}, { flush: 'post' })

function lastNameField(): string {
  return partsShown.value ? 'person-lname' : 'person-name'
}

async function editParts(): Promise<void> {
  partsShown.value = true
  await nextTick()
  document.getElementById('person-fname')?.focus()
}

// ---- People with a similar name ------------------------------------------

const people = ref<PersonRow[]>([])
const matches = computed(() => {
  const name = personLabel({ first_name: first.value, last_name: last.value })
  if (!name || !people.value.length) return []
  return similarNames(people.value, name, (person) => [personLabel(person), ...String(person.aliases || '').split(',')])
    .slice(0, MATCHES_SHOWN)
})

async function loadPeople({ isCurrent }: DialogOpening): Promise<void> {
  const w = runtime()
  people.value = Array.isArray(w.allPersons) ? w.allPersons : []
  try {
    const read = await w.prksOfflinePeopleFetch?.(undefined, { preferCacheWhenOffline: true })
    if (isCurrent() && Array.isArray(read?.value)) people.value = read.value
  } catch {
    // The rows the pickers hold stay. Save asks about the same name again.
  }
}

async function useExisting(person: PersonRow): Promise<void> {
  const current = opening
  const file = openFile.value
  if (!current || personBusy.value) return
  if (!file || !linkFile.value) {
    await finishPersonCreate({ entity_id: String(person.id) }, () => opening === current, { fileOpen: !!file })
    return
  }
  personBusy.value = true
  try {
    const code = await link(file, person, false)
    if (!current.isCurrent()) return
    if (code !== 'saved' && code !== 'duplicate') {
      linkError.value = () => roleLinkFailureMessage(code)
      return
    }
    runtime().closeModals?.()
    // A saved link has its own message, with Undo.
    if (code === 'duplicate') {
      showMessage(t('createForms.person.alreadyLinked', { name: personLabel(person), role: roleLabel(linkRole.value) }))
    }
  } finally {
    if (current.isCurrent()) personBusy.value = false
  }
}

// ---- Link to the open file -----------------------------------------------

const openFile = ref<OpenFile | null>(null)
const linkFile = ref(false)
const linkRole = ref<(typeof LINK_ROLES)[number]>('Author')
const linkError = ref<LiveText | null>(null)

function focusedFile(): OpenFile | null {
  const work = window.prksFocusedEntity?.('work') as { id?: unknown; title?: unknown } | null | undefined
  return work?.id ? { id: String(work.id), title: String(work.title || '') } : null
}

async function link(file: OpenFile, person: PersonRow, isNew: boolean): Promise<string> {
  const current = opening
  try {
    const result = await window.prksLinkPersonToOpenFile?.({
      work_id: file.id, person, role_type: linkRole.value, isNew, stillOwns: () => !!current?.isCurrent(),
    })
    return result?.code ?? 'failed'
  } catch {
    return 'failed'
  }
}

watch([linkFile, linkRole], () => { linkError.value = null })

// ---- Portrait ------------------------------------------------------------

const connected = useConnected()
const portraitBox = ref<InstanceType<typeof PersonPortraitBox> | null>(null)
const portrait = ref<PortraitChange | null>(null)
const portraitError = ref<string | LiveText>('')
const portraitErrorText = computed(() => (typeof portraitError.value === 'function' ? portraitError.value() : portraitError.value))

function onPaste(event: ClipboardEvent): void {
  const file = pastedPicture(event)
  if (!file) return
  event.preventDefault()
  portraitBox.value?.take(file)
}

// A Person has a picture or an image URL, so the later choice takes the place of the other.
let replacedUrl = ''
watch(portrait, (change) => {
  if (!change) {
    replacedUrl = ''
    return
  }
  replacedUrl = fieldValue('person-image-url') || replacedUrl
  setFieldValue('person-image-url', '')
  imageError.value = null
  countMore()
})

function onImageUrl(): void {
  checkImage()
  if (fieldValue('person-image-url').trim()) portrait.value = null
}

// ---- More fields ---------------------------------------------------------

function countMore(): void {
  const fields = more.value?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea') ?? []
  moreFilled.value = [...fields]
    .filter((field) => field.value.trim() && (field.id !== 'person-aliases' || window._personAliasesManual)).length
}

function checkDate(field: 'birth' | 'death'): void {
  const invalid = field === 'birth' ? invalidBirth : invalidDeath
  if (invalid.value) invalid.value = runtime().parsePersonBirthDeathField?.(fieldValue(`person-${field}-date`)) === null
}

function checkImage(): void {
  imageError.value = serverRuleRefusal('CREATE_PERSON', { image_url: fieldValue('person-image-url') })
}

function onAliasesInput(): void {
  window._personAliasesManual = true
}

// ---- Save ----------------------------------------------------------------

function readPayload(): PersonPayload | null {
  const w = runtime()
  const parse = w.parsePersonBirthDeathField
  if (typeof parse !== 'function') return null
  const birth = parse(fieldValue('person-birth-date'))
  if (birth === null) return null
  const death = parse(fieldValue('person-death-date'))
  if (death === null) return null
  if (!last.value.trim()) return null
  return {
    first_name: first.value,
    last_name: last.value,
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

/** Null when the person was not made, with the reason in the form. */
async function createPerson(payload: PersonPayload): Promise<{ entity_id?: string } | null> {
  const file = linkFile.value ? openFile.value : null
  const picture = portrait.value?.kind === 'picture' ? portrait.value.file : null
  let id: string | undefined
  if (file) {
    id = newEntityId('P')
    const code = await link(file, { id, ...payload }, true)
    if (code !== 'saved') {
      linkError.value = () => roleLinkFailureMessage(code)
      return null
    }
  } else {
    id = (await createPersonDurably(payload))?.entity_id
  }
  if (!id) return null
  if (picture) void storePortraitOfNewPerson(id, personLabel(payload), picture)
  return { entity_id: id }
}

async function onSave(open: boolean): Promise<void> {
  const w = runtime()
  const parse = w.parsePersonBirthDeathField
  if (typeof parse !== 'function') {
    await w.prksAlertMessage?.(t('createForms.person.saveFailed'), t('common.dialogTitle.couldNotSave'))
    return
  }
  missingLastName.value = !last.value.trim()
  invalidBirth.value = parse(fieldValue('person-birth-date')) === null
  invalidDeath.value = parse(fieldValue('person-death-date')) === null
  checkImage()
  linkError.value = null
  if (more.value && (invalidBirth.value || invalidDeath.value || imageError.value)) more.value.open = true
  if (missingLastName.value) return focusInvalidField(lastNameField())
  if (invalidBirth.value) return focusInvalidField('person-birth-date')
  if (invalidDeath.value) return focusInvalidField('person-death-date')
  if (imageError.value) return focusInvalidField('person-image-url')
  const fileOpen = !!openFile.value
  // The rows above already offer the people with a similar name.
  const offered = people.value.length > 0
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
    createPerson,
    confirmCreate: async (person, stillApplies, openExisting) => {
      const confirm = window.prksConfirmCreateAnotherPerson
      return typeof confirm === 'function'
        ? confirm(personLabel(person), stillApplies, offered ? undefined : openExisting)
        : true
    },
    alert: async (message, title) => {
      await w.prksAlertMessage?.(message, title)
    },
    afterCreate: async (created, stillOpening) => {
      if (!created) return
      const name = personLabel({ first_name: first.value, last_name: last.value })
      const linked = !!openFile.value && linkFile.value
      await finishPersonCreate(created, stillOpening, { open, fileOpen })
      // A link has its own message, with Undo.
      if (!open && !linked) showMessage(t('createForms.person.created', { name }))
    },
  })
}

const FIELD_IDS = [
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
async function resetForOpening(current: DialogOpening): Promise<void> {
  opening = current
  if (more.value) more.value.open = false
  moreFilled.value = 0
  window._personAliasesManual = false
  for (const id of FIELD_IDS) {
    setFieldValue(id, '')
    document.getElementById(id)?.removeAttribute('aria-invalid')
  }
  partsShown.value = false
  swapped.value = false
  typed.value = ''
  first.value = ''
  last.value = ''
  portrait.value = null
  portraitError.value = ''
  openFile.value = focusedFile()
  linkFile.value = !!openFile.value
  linkRole.value = 'Author'
  linkError.value = null
  // New opening: allow a fresh Save. An older in-flight create keeps its own
  // opening token and must not clear this busy flag when it settles.
  personBusy.value = false
  missingLastName.value = false
  invalidBirth.value = false
  invalidDeath.value = false
  imageError.value = null
  void loadPeople(current)
  // The unsaved-changes baseline is taken after this, from the fields on the page.
  await nextTick()
}

const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const onKeydown = createSubmitKeyHandler(
  ['person-name', 'person-fname', 'person-lname'],
  (event) => void onSave(event.ctrlKey || event.metaKey),
)

function focusInitial(): void {
  focusInitialField('person-name')
}

useDialogLifecycle({
  opened: resetForOpening,
  focusInitial,
  // The preview of a picture is not kept after its dialog.
  closed: () => { portrait.value = null },
})
</script>

<template>
  <div class="form-pane person-create" @keydown="onKeydown" @paste="onPaste">
    <div class="person-create__top">
      <PersonPortraitBox
        ref="portraitBox"
        v-model="portrait"
        v-model:error="portraitError"
        input-id="person-portrait"
        :saving="personBusy"
        src=""
        :connected="connected"
        small
        @unreadable="setFieldValue('person-image-url', replacedUrl)"
      />
      <div class="person-create__name">
        <div v-show="!partsShown">
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.name')" required
            :required-text="t('createForms.person.lastNameMark')" for-id="person-name"
            :error="missingLastName && !partsShown ? t('createForms.person.lastNameRequired') : null">
            <input
              id="person-name"
              v-model="typed"
              type="text"
              autocomplete="off"
              :aria-labelledby="labelledBy"
              :aria-invalid="(missingLastName && !partsShown) || undefined"
              :aria-describedby="describedBy"
            >
          </PrksField>
          <p v-if="first || last" class="person-create__read" aria-live="polite">
            <I18nText keypath="createForms.person.readAs">
              <template #first><strong translate="no">{{ first || '–' }}</strong></template>
              <template #last><strong translate="no">{{ last || '–' }}</strong></template>
            </I18nText>
            <button v-if="first && last || swapped" type="button" class="person-create__link" :aria-pressed="swapped"
              :aria-label="t('createForms.person.swapLabel')" @click="swapped = !swapped">{{ t('createForms.person.swap') }}</button>
            <button type="button" class="person-create__link" @click="editParts">{{ t('createForms.person.editParts') }}</button>
          </p>
        </div>
        <div v-show="partsShown" class="form-grid-2">
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.firstName')" for-id="person-fname">
            <input
              id="person-fname"
              v-model="first"
              type="text"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
            >
          </PrksField>
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.lastName')" required for-id="person-lname"
            :error="missingLastName && partsShown ? t('createForms.person.lastNameRequired') : null">
            <input
              id="person-lname"
              v-model="last"
              type="text"
              :aria-labelledby="labelledBy"
              :aria-invalid="(missingLastName && partsShown) || undefined"
              :aria-describedby="describedBy"
            >
          </PrksField>
        </div>
      </div>
    </div>
    <PrksInlineMessage v-if="portraitErrorText" tone="error" data-prks-role="portrait-error">{{ portraitErrorText }}</PrksInlineMessage>
    <PersonMatches :people="matches" :busy="personBusy" @use="useExisting" />
    <div v-if="openFile" class="person-create__file" role="group" aria-labelledby="person-link-heading">
      <span id="person-link-heading" class="prks-field__label">{{ t('createForms.person.linkHeading') }}</span>
      <div class="person-create__file-row">
        <label class="person-create__file-name">
          <input id="person-link-file" v-model="linkFile" type="checkbox">
          <span translate="no" :title="openFile.title">{{ openFile.title }}</span>
        </label>
        <PrksChoiceGroup
          id="person-link-role"
          v-model="linkRole"
          class="person-create__roles"
          :label="t('createForms.roleLink.role')"
          :choices="LINK_ROLES"
          :label-for="roleLabel"
          :short-label-for="roleLabel"
          :disabled="!linkFile"
        />
      </div>
      <PrksInlineMessage v-if="linkError" tone="error" data-prks-role="person-link-error">{{ linkError() }}</PrksInlineMessage>
    </div>
    <details ref="more" class="person-more">
      <summary>
        {{ t('createForms.person.more') }}
        <span v-if="moreFilled" class="meta-row">{{ t('common.countSet', { count: moreFilled }) }}</span>
        <span v-else class="person-more__hint">{{ t('createForms.person.moreHint') }}</span>
      </summary>
      <div class="person-more__fields" @input="countMore">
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
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.birthDate')" for-id="person-birth-date" also-described-by="person-date-help"
            :error="invalidBirth ? t('createForms.person.birthInvalid') : null">
            <input
              id="person-birth-date"
              type="text"
              autocomplete="off"
              :aria-labelledby="labelledBy"
              :aria-invalid="invalidBirth || undefined"
              @input="checkDate('birth')"
              :aria-describedby="describedBy"
            >
          </PrksField>
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('createForms.person.deathDate')" for-id="person-death-date" also-described-by="person-date-help"
            :error="invalidDeath ? t('createForms.person.deathInvalid') : null">
            <input
              id="person-death-date"
              type="text"
              autocomplete="off"
              :aria-labelledby="labelledBy"
              :aria-invalid="invalidDeath || undefined"
              @input="checkDate('death')"
              :aria-describedby="describedBy"
            >
          </PrksField>
          <p id="person-date-help" class="prks-field__help">{{ t('createForms.person.dateHelp') }}</p>
        </div>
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
            @input="onImageUrl"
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
  </div>
  <Teleport defer to="#person-modal-footer">
    <p class="person-create__keys" aria-hidden="true">
      <span><kbd>Enter</kbd> {{ t('createForms.person.keyCreate') }}</span>
      <span><kbd>{{ mac ? '⌘' : 'Ctrl' }}</kbd><kbd>Enter</kbd> {{ t('createForms.person.keyCreateOpen') }}</span>
    </p>
    <PrksButton
      id="create-person-btn"
      :disabled="personBusy"
      @click="onSave(false)"
    >{{ t('createForms.person.create') }}</PrksButton>
    <PrksButton
      id="save-person-btn"
      variant="primary"
      :busy="personBusy"
      :busy-label="t('createForms.person.saving')"
      @click="onSave(true)"
    >{{ t('createForms.person.createOpen') }}</PrksButton>
  </Teleport>
</template>

<style scoped>
/* Paired controls share a baseline even when one label or error wraps. */
@supports (grid-template-rows: subgrid) {
  .form-grid-2 > .prks-field {
    display: grid;
    grid-row: span 3;
    grid-template-rows: subgrid;
    align-self: stretch;
  }
  .form-grid-2 :deep(.prks-field__label) {
    align-self: end;
  }
}

.person-create { display: grid; gap: var(--space-md); }
.person-create__top {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-md);
}
.person-create__name :deep(#person-name-label) {
  display: flex;
  justify-content: space-between;
}
.person-create__read {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-sm);
  margin: var(--space-xs) 0 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.person-create__read strong { color: var(--text-primary); }
.person-create__link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-primary);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}
.person-create__link:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.person-create__file { display: grid; gap: var(--space-xs); }
.person-create__file-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs) var(--space-md);
}
.person-create__file-name {
  display: flex;
  flex: 1 1 150px;
  align-items: center;
  gap: var(--space-sm);
  min-width: 0;
  min-height: 32px;
  font-weight: var(--weight-normal);
  cursor: pointer;
}
.person-create__file-name input { flex: none; width: auto; min-height: 0; }
.person-create__file-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.person-create__roles { flex: 1 1 320px; }
.person-create__roles :deep(.prks-segmented__btn) { min-height: 36px; font-size: var(--text-sm); }
.person-create__roles :deep(.prks-field__label) {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.person-more { border-top: 1px solid var(--border); }
.person-more summary {
  padding: var(--space-md) 0 var(--space-sm);
  min-height: 44px;
  color: var(--text-primary);
  font-size: var(--text-md);
  cursor: pointer;
}
.person-more__hint { margin-left: var(--space-xs); color: var(--text-secondary); font-size: var(--text-sm); }
.person-more summary:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.person-more__fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-md);
  padding-top: var(--space-sm);
}
.person-create__keys {
  display: flex;
  flex: 1 1 0;
  flex-wrap: wrap;
  gap: var(--space-xs) var(--space-md);
  order: -1;
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-xs);
}
.person-create__keys kbd {
  padding: 1px 4px;
  border: 1px solid var(--border);
  border-radius: 0;
  background: var(--surface);
  font-family: var(--font-family);
  font-size: var(--text-xs);
}
@media (max-width: 640px), (hover: none) {
  .person-create__keys { display: none; }
}
</style>
