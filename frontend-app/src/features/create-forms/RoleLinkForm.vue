<script setup lang="ts">
/**
 * Link Person to Work (#1036). ModalHost renders it as the body of the
 * `#role-modal` ModalDialog.
 *
 * Vue owns the pickers, the role choice, the busy state and the messages.
 * The shared role-credit picker (`role-link` prefix) and the opener checks
 * plus durable write (`prksLinkPersonFromRoleModal`) stay classic. The hidden ids hold the picked Person and File, as before.
 */
import { effectiveWorkBrowseRows } from '../../domain/effective-work-rows'
import { t } from '../../i18n'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { roleLabel } from '../../domain/labels'
import { nextTick, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { nameFilterKey, sameSpelling } from '../name-filter'
import { parseRoute } from '../../routing/route-model'
import { fieldValue, setFieldValue } from './dom'
import { newPersonFor, personLabel, personOptions, type NewPerson, type PersonFields as PersonRow, type PersonOption } from './person-options'
import { focusInitialField } from './keyboard'
import { inCatalogue, useHeldChoice } from './held-choice'
import { useInlineCombobox } from './new-file/combobox'
import { LINK_ROLES, roleLinkInputReady, submitRoleLink, type RoleLinkResult } from './role-link/save'

const PREFIX = 'role-link'

interface WorkRow {
  id: string | number
  title?: string
  year?: string | number
}

interface ListResult<T> {
  value?: T[] | null
}

interface RoleLinkWindow {
  allPersons?: PersonRow[]
  prksSetPersonCatalogue?: (persons: PersonRow[]) => void
  prksOfflinePeopleFetch?: () => Promise<ListResult<PersonRow> | null>
  prksOfflineWorksBrowseFetch?: () => Promise<ListResult<WorkRow> | null>
  fetchPersons?: () => Promise<PersonRow[] | null>
  fetchWorks?: () => Promise<WorkRow[] | null>
  personDisplayName?: (person: PersonRow) => string
  prksFocusedEntity?: (type: string) => (WorkRow & { roles?: unknown[] }) | null
  prksBindRoleCreditPicker?: (prefix: string) => void
  prksRefreshRoleCreditPicker?: (prefix: string, person: PersonRow | null) => void
  prksSetRoleCreditPickerValue?: (prefix: string, credit: string) => void
  prksResolveRoleCreditNameForLink?: (prefix: string, personId: string, searchInputId: string) => string
  prksLinkPersonFromRoleModal?: (input: {
    person_id: string
    work_id: string
    role_type: string
    credit_name: string
    new_person?: NewPerson | null
  }) => Promise<RoleLinkResult>
  prksShowDuplicateRoleLinkAlert?: (roleType: string) => Promise<void> | void
  prksAlertDialog?: (opts: { title: string; message: string }) => Promise<void>
  prksRoleTypeIconHtml?: (role: string, opts?: { size?: string }) => string
  closeModals?: () => void
}

function runtime(): RoleLinkWindow {
  return window as unknown as RoleLinkWindow
}

const role = ref<string>('Author')
const error = ref('')
const busy = ref(false)
const personLocked = ref(false)
const works = ref<WorkRow[]>([])
/** Each opening's number. Work that outlives its opening changes nothing. */
let opening = 0
/** The current opening's dialog is still the one shown: a dismiss does not change `opening`. */
let dialogShown: () => boolean = () => false
let quietFocus = false

// ---- People --------------------------------------------------------------

const personRows = ref<PersonOption<PersonRow>[]>([])
/** The picked person, while they exist in this form only. */
const newPerson = ref<NewPerson | null>(null)
const createLabel = ref('')
const shownPerson = ref('')

function persons(): PersonRow[] {
  const shared = runtime().allPersons
  return Array.isArray(shared) ? shared : []
}

// Enter takes the first real row. Keep catalogue order within equal matches.
function exactFirst<T extends { label: string }>(rows: T[], query: string): T[] {
  const needle = nameFilterKey(query)
  if (!needle) return rows
  const tiers: T[][] = [[], [], []]
  for (const row of rows) {
    if (nameFilterKey(row.label) !== needle) tiers[2].push(row)
    else tiers[sameSpelling(row.label, query) ? 0 : 1].push(row)
  }
  return tiers.flat()
}

function currentFirst<T>(rows: T[], isCurrent: (row: T) => boolean): T[] {
  const current = rows.find(isCurrent)
  return current ? [current, ...rows.filter((row) => row !== current)] : rows
}

function renderPeople(): void {
  // A pending create owns the search until it settles: no other pick.
  if (personLocked.value) return
  shownPerson.value = fieldValue('role-person-id')
  createLabel.value = shownPerson.value ? '' : fieldValue('role-person-search').trim()
  const draft = newPerson.value
  const known = draft ? [draft, ...persons()] : persons()
  const query = inCatalogue(known, shownPerson.value) ? '' : fieldValue('role-person-search').trim()
  personRows.value = currentFirst(personOptions(known, query), (row) => String(row.person.id) === shownPerson.value)
  people.shown()
}

// Enter picks the first real match; it creates only when nothing matches.
const people = useInlineCombobox('role-person-search', 'role-person-results', { onOpen: renderPeople, onEscape: () => heldPerson.putBack(), enterCreates: true })

const heldPerson = useHeldChoice('role-person-search', {
  read: () => {
    const id = fieldValue('role-person-id')
    const person = id ? newPerson.value ?? persons().find((row) => String(row.id) === id) : undefined
    return person ? { person, created: newPerson.value, credit: fieldValue(`${PREFIX}-credit-input`) } : null
  },
  restore: (choice) => {
    choosePerson(choice.person, choice.created)
    runtime().prksSetRoleCreditPickerValue?.(PREFIX, choice.credit)
  },
})

function refreshPicker(person: PersonRow | null): void {
  runtime().prksRefreshRoleCreditPicker?.(PREFIX, person)
}

function choosePerson(person: PersonRow, created: NewPerson | null = null): void {
  setFieldValue('role-person-search', personLabel(person))
  setFieldValue('role-person-id', String(person.id))
  newPerson.value = created
  refreshPicker(person)
  error.value = ''
}

function pickPerson(row: PersonOption<PersonRow>): void {
  if (personLocked.value) return
  if (String(row.person.id) !== fieldValue('role-person-id')) choosePerson(row.person)
  heldPerson.picked()
  people.hide()
}

async function createPerson(): Promise<void> {
  const typedName = createLabel.value
  people.hide()
  if (!typedName || personLocked.value) return
  heldPerson.drop()
  const mine = opening
  const shown = dialogShown
  const stillApplies = () => mine === opening && shown()
  personLocked.value = true
  try {
    const person = await newPersonFor(typedName, stillApplies)
    if (person) {
      choosePerson(person, person)
      heldPerson.picked()
    }
  } finally {
    if (stillApplies()) personLocked.value = false
  }
}

function onPersonFocus(): void {
  heldPerson.onFocus()
  if (quietFocus) return
  renderPeople()
}

function onPersonInput(): void {
  if (fieldValue('role-person-id')) refreshPicker(null)
  setFieldValue('role-person-id', '')
  newPerson.value = null
  error.value = ''
  renderPeople()
}

// ---- Files ---------------------------------------------------------------

interface WorkOption {
  key: string
  work: WorkRow
  label: string
}

const workRows = ref<WorkOption[]>([])

const shownWork = ref('')

function renderWorks(): void {
  shownWork.value = fieldValue('role-work-id')
  const query = inCatalogue(works.value, shownWork.value) ? '' : fieldValue('role-work-search')
  const needle = nameFilterKey(query)
  const rows = works.value
    .filter((work) => nameFilterKey(String(work.title || '')).includes(needle))
    .map((work) => ({ key: String(work.id), work, label: String(work.title || '') }))
  workRows.value = currentFirst(exactFirst(rows, query), (row) => String(row.work.id) === shownWork.value)
  files.shown()
}

const heldWork = useHeldChoice('role-work-search', {
  read: () => {
    const id = fieldValue('role-work-id')
    return id ? { id, label: fieldValue('role-work-search') } : null
  },
  restore: chooseWork,
})

const files = useInlineCombobox('role-work-search', 'role-work-results', { onOpen: renderWorks, onEscape: heldWork.putBack })

function chooseWork(choice: { id: string; label: string }): void {
  setFieldValue('role-work-search', choice.label)
  setFieldValue('role-work-id', choice.id)
  error.value = ''
}

function pickWork(row: WorkOption): void {
  chooseWork({ id: String(row.work.id), label: row.label })
  heldWork.picked()
  files.hide()
}

function onWorkFocus(): void {
  heldWork.onFocus()
  if (!quietFocus) renderWorks()
}

function onWorkInput(): void {
  setFieldValue('role-work-id', '')
  error.value = ''
  renderWorks()
}

function onPersonBlur(): void {
  people.onBlur()
  heldPerson.onBlur(() => {})
}

function onWorkBlur(): void {
  files.onBlur()
  heldWork.onBlur(() => {})
}

function clearSearch(kind: 'person' | 'work'): void {
  if (kind === 'person' && personLocked.value) return
  const id = `role-${kind}-search`
  setFieldValue(id, '')
  if (kind === 'person') {
    onPersonInput()
    heldPerson.drop()
  } else {
    onWorkInput()
    heldWork.drop()
  }
  document.getElementById(id)?.focus()
}

// ---- Role ----------------------------------------------------------------

function roleIcon(label: string): string {
  return runtime().prksRoleTypeIconHtml?.(label, { size: 'sm' }) ?? ''
}

function onRoleKeydown(event: KeyboardEvent): void {
  const step: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }
  const labels: readonly string[] = LINK_ROLES
  const at = Math.max(0, labels.indexOf(role.value))
  let next: string | undefined
  if (event.key in step) next = labels[(at + step[event.key] + labels.length) % labels.length]
  else if (event.key === 'Home') next = labels[0]
  else if (event.key === 'End') next = labels[labels.length - 1]
  if (!next) return
  event.preventDefault()
  role.value = next
  const group = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  void nextTick(() => {
    group?.querySelector<HTMLElement>(`.prks-segmented__btn[data-value="${next}"]`)?.focus()
  })
}

// ---- Opening -------------------------------------------------------------

async function listOf<T>(
  projected: (() => Promise<ListResult<T> | null>) | undefined,
  fallback: (() => Promise<T[] | null>) | undefined,
): Promise<T[]> {
  try {
    const result = typeof projected === 'function' ? await projected() : null
    if (result && Array.isArray(result.value)) return result.value
  } catch {
    /* Fall back to the plain read below. */
  }
  if (typeof fallback !== 'function') return []
  try {
    const rows = await fallback()
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

function resetFields(): void {
  opening += 1
  heldPerson.drop()
  heldWork.drop()
  setFieldValue('role-person-search', '')
  setFieldValue('role-person-id', '')
  setFieldValue('role-work-search', '')
  setFieldValue('role-work-id', '')
  refreshPicker(null)
  role.value = 'Author'
  error.value = ''
  busy.value = false
  personLocked.value = false
  people.hideNow()
  files.hideNow()
  newPerson.value = null
}

/**
 * A blank form, both catalogues, and the opener's Person or File. People and
 * Files load together: linking an existing Person works offline, so each
 * reads the offline projection first and its plain fetch only as a fallback.
 */
async function prepare(stillOpening: () => boolean): Promise<void> {
  resetFields()
  dialogShown = stillOpening
  const mine = opening
  const route = parseRoute(window.location.hash || '')
  const w = runtime()
  const profileId = window.__prksRoleModalOrigin?.personId
  const [peopleList, workList] = await Promise.all([
    listOf<PersonRow>(w.prksOfflinePeopleFetch, w.fetchPersons),
    listOf<WorkRow>(w.prksOfflineWorksBrowseFetch, w.fetchWorks).then(effectiveWorkBrowseRows),
  ])
  if (mine !== opening || !stillOpening()) return
  if (typeof w.prksSetPersonCatalogue === 'function') w.prksSetPersonCatalogue(peopleList)
  else w.allPersons = peopleList
  works.value = workList

  // The URL describes Main, even when a different profile opened this dialog.
  if (profileId || route.name === 'person') {
    const personId = profileId ?? String((route.params as { personId?: string }).personId || '')
    const person = peopleList.find((row) => String(row.id) === personId)
    if (person) {
      setFieldValue('role-person-id', String(person.id))
      setFieldValue('role-person-search', w.personDisplayName ? w.personDisplayName(person) : personLabel(person))
      refreshPicker(person)
    }
  }
  let workId = route.name === 'work' ? String((route.params as { workId?: string }).workId || '') : ''
  const focused = typeof w.prksFocusedEntity === 'function' ? w.prksFocusedEntity('work') : null
  if (!workId && focused && focused.id != null) workId = String(focused.id)
  if (!profileId && workId) {
    // The focused Work is the fallback, not only the catalogue: the dialog was
    // opened from that file, so a list that could not be read must not hide it.
    const work =
      workList.find((row) => String(row.id) === workId) ||
      (focused && String(focused.id) === workId ? focused : null)
    if (work) {
      setFieldValue('role-work-id', String(work.id))
      setFieldValue('role-work-search', String(work.title || ''))
    }
  }
  await nextTick()
}

// Start in the missing field, without covering the role choices with a list.
function focusInitial(): void {
  const needsFile = fieldValue('role-person-id') && !fieldValue('role-work-id')
  quietFocus = true
  try {
    focusInitialField(needsFile ? 'role-work-search' : 'role-person-search')
  } finally {
    quietFocus = false
  }
}

/** Escape's inner layer: an open result list. */
function closeOpenList(): boolean {
  return people.close() || files.close()
}

// ---- Create Link ---------------------------------------------------------

async function onSave(): Promise<void> {
  if (busy.value) return
  const w = runtime()
  const personId = fieldValue('role-person-id').trim()
  const input = {
    person_id: personId,
    work_id: fieldValue('role-work-id').trim(),
    role_type: role.value,
    credit_name: '',
    new_person: newPerson.value,
  }
  if (!roleLinkInputReady(input)) {
    error.value = t('createForms.roleLink.needsBoth')
    return
  }
  error.value = ''
  input.credit_name =
    typeof w.prksResolveRoleCreditNameForLink === 'function'
      ? String(w.prksResolveRoleCreditNameForLink(PREFIX, personId, 'role-person-search') || '').trim()
      : ''
  const mine = opening
  busy.value = true
  try {
    await submitRoleLink(input, {
      link: (next) => {
        const link = w.prksLinkPersonFromRoleModal
        return typeof link === 'function' ? link(next) : Promise.resolve({ code: 'failed' })
      },
      duplicateAlert: async (roleType) => {
        await w.prksShowDuplicateRoleLinkAlert?.(roleType)
      },
      failureAlert: async (message) => {
        await w.prksAlertDialog?.({ title: t('createForms.roleLink.failedTitle'), message })
      },
      close: () => {
        // The busy state belongs to this opening, which is closing.
        busy.value = false
        w.closeModals?.()
      },
      current: () => mine === opening,
    })
  } finally {
    // A newer opening owns the button now; an older Save leaves it alone.
    if (mine === opening) busy.value = false
  }
}

onMounted(() => {
  runtime().prksBindRoleCreditPicker?.(PREFIX)
})

// The dialog stays inert until both catalogues and the opener's Person or
// File load.
useDialogLifecycle({
  opened: (opening) => prepare(opening.isCurrent),
  focusInitial,
  dismissInnerLayer: closeOpenList,
})

defineExpose({ prepare, focusInitial, closeOpenList })
</script>

<template>
  <div class="role-link-form">
    <div class="form-pane">
      <p
        id="role-link-error"
        class="folder-field-error"
        :class="{ hidden: !error }"
        role="alert"
      >{{ error }}</p>
      <label for="role-person-search">{{ t('createForms.roleLink.person') }} <span class="prks-field__required" aria-hidden="true">{{ t('common.required') }}</span></label>
      <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
        <div class="tag-add-shell__field">
          <span class="tag-add-shell__icon"><PrksIcon name="user" size="sm" /></span>
          <input
            id="role-person-search"
            aria-required="true"
            type="text"
            class="tag-add-shell__input"
            :placeholder="t('createForms.roleLink.personPlaceholder')"
            autocomplete="off"
            :readonly="personLocked"
            :aria-busy="personLocked ? 'true' : undefined"
            @focus="onPersonFocus"
            @click="!people.open.value && onPersonFocus()"
            @input="onPersonInput"
            @blur="onPersonBlur"
          >
          <PrksIconButton
            class="role-link-clear"
            variant="ghost"
            :label="t('createForms.roleLink.clearField', { field: t('createForms.roleLink.person') })"
            :title="t('common.clearSearch')"
            :disabled="personLocked"
            @mousedown.prevent
            @click="clearSearch('person')"
          >
            <PrksIcon name="x" size="sm" />
          </PrksIconButton>
        </div>
        <input id="role-person-id" type="hidden">
        <div
          id="role-person-results"
          class="combobox-results combobox-results--tag-panel"
          :class="{ hidden: people.hidden.value, 'is-open': people.open.value }"
        >
          <div v-if="personRows.length === 0 && !createLabel" class="result-item no-results">{{ t('common.noResults') }}</div>
          <div
            v-for="row in personRows"
            :key="row.key"
            class="result-item result-item--person-pick"
            :aria-current="shownPerson && String(row.person.id) === shownPerson ? 'true' : undefined"
            @mousedown.left.prevent="pickPerson(row)"
          >
            <div class="result-item__primary">
              {{ row.label || t('common.unnamed') }}
              <span v-if="row.similar" class="result-item__note">{{ t('components.similarName') }}</span>
              <PrksIcon v-if="shownPerson && String(row.person.id) === shownPerson" class="prks-current-option" name="check" size="nav" />
            </div>
            <div v-if="row.subtitle" class="result-item__secondary">{{ row.subtitle }}</div>
          </div>
          <div
            v-if="createLabel"
            class="result-item result-item--create"
            @mousedown.left.prevent="createPerson"
          >{{ t('createForms.roleLink.quickCreate', { name: createLabel }) }}</div>
        </div>
      </div>
      <p id="role-person-new" class="prks-field__help" role="status">{{ newPerson ? t('createForms.roleLink.newPerson') : '' }}</p>
      <label for="role-work-search">{{ t('createForms.roleLink.file') }} <span class="prks-field__required" aria-hidden="true">{{ t('common.required') }}</span></label>
      <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
        <div class="tag-add-shell__field">
          <span class="tag-add-shell__icon"><PrksIcon name="file-text" size="sm" /></span>
          <input
            id="role-work-search"
            aria-required="true"
            type="text"
            class="tag-add-shell__input"
            :placeholder="t('createForms.roleLink.filePlaceholder')"
            autocomplete="off"
            @focus="onWorkFocus"
            @click="!files.open.value && onWorkFocus()"
            @input="onWorkInput"
            @blur="onWorkBlur"
          >
          <PrksIconButton
            class="role-link-clear"
            variant="ghost"
            :label="t('createForms.roleLink.clearField', { field: t('createForms.roleLink.file') })"
            :title="t('common.clearSearch')"
            @mousedown.prevent
            @click="clearSearch('work')"
          >
            <PrksIcon name="x" size="sm" />
          </PrksIconButton>
        </div>
        <input id="role-work-id" type="hidden">
        <div
          id="role-work-results"
          class="combobox-results combobox-results--tag-panel"
          :class="{ hidden: files.hidden.value, 'is-open': files.open.value }"
        >
          <div v-if="workRows.length === 0" class="result-item no-results">{{ t('common.noResults') }}</div>
          <div
            v-for="row in workRows"
            :key="row.key"
            class="result-item role-link-file"
            :aria-current="shownWork && row.key === shownWork ? 'true' : undefined"
            @mousedown.left.prevent="pickWork(row)"
          >
            <span>{{ row.label || t('common.untitled') }}</span>
            <span v-if="row.work.year" class="role-link-year">{{ row.work.year }}</span>
            <PrksIcon v-if="shownWork && row.key === shownWork" class="prks-current-option" name="check" size="nav" />
          </div>
        </div>
      </div>
      <span id="role-type-label" class="prks-field__label">{{ t('createForms.roleLink.role') }}</span>
      <div class="prks-upload-person-stack__roles prks-upload-person-stack__roles--tiles prks-upload-person-stack__roles--tiles-2row prks-upload-person-stack__roles--tiles-link">
        <div id="role-role-seg-mount" class="prks-upload-role-seg">
          <div class="prks-segmented-wrap prks-segmented-wrap--compact">
            <input id="role-type" type="hidden" :value="role">
            <div
              class="prks-segmented prks-segmented--roles prks-segmented--roles-icons prks-segmented--compact"
              role="radiogroup"
              aria-labelledby="role-type-label"
              @keydown="onRoleKeydown"
            >
              <button
                v-for="label in LINK_ROLES"
                :key="label"
                type="button"
                class="prks-segmented__btn"
                :class="{ 'prks-segmented__btn--active': role === label }"
                :data-value="label"
                role="radio"
                :aria-checked="role === label ? 'true' : 'false'"
                :aria-label="roleLabel(label)"
                :tabindex="role === label ? 0 : -1"
                @click="role = label"
              >
                <span class="prks-segmented__btn-icon" v-html="roleIcon(label)"></span>
                <span class="prks-segmented__btn-label">{{ roleLabel(label) }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      <div id="role-link-credit-wrap" class="prks-role-credit-picker" hidden>
        <label class="role-link-form__alternate" for="role-link-credit-enable">
          <span class="prks-role-credit-picker__check">
            <input id="role-link-credit-enable" type="checkbox" class="prks-role-credit-picker__enable-input">
          </span>
          {{ t('createForms.roleLink.creditEnable') }}
        </label>
        <p id="role-link-credit-profile" class="prks-role-credit-picker__profile meta-row meta-row--hint"></p>
        <div id="role-link-credit-shell" class="prks-role-credit-picker__shell prks-role-credit-picker__shell--off">
          <input
            id="role-link-credit-input"
            type="text"
            class="prks-role-credit-picker__input"
            disabled
            :placeholder="t('createForms.roleLink.creditPlaceholder')"
            autocomplete="off"
            :aria-label="t('createForms.roleLink.creditInput')"
          >
        </div>
        <div id="role-link-credit-aliases" class="prks-role-credit-picker__aliases" hidden role="group" :aria-label="t('createForms.roleLink.aliases')"></div>
      </div>
    </div>
  </div>
  <Teleport defer to="#role-modal-footer">
    <PrksButton
      id="save-role-btn"
      icon="link"
      variant="primary"
      :busy="busy"
      :busy-label="t('createForms.roleLink.linking')"
      @click="onSave"
    >{{ t('createForms.roleLink.save') }}</PrksButton>
  </Teleport>
</template>

<style scoped>
.role-link-form .tag-add-shell__field {
  padding-inline-end: var(--space-xs);
}
.role-link-clear {
  flex: none;
  width: 44px;
  height: 44px;
}
.role-link-clear:focus-visible {
  outline-offset: -3px;
}
.tag-add-shell__input:placeholder-shown + .role-link-clear {
  display: none;
}
.role-link-form .result-item {
  min-height: 44px;
  white-space: normal;
  overflow-wrap: anywhere;
  align-content: center;
}
.role-link-file {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
}
.role-link-year {
  flex: none;
  max-width: 30%;
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}
</style>
