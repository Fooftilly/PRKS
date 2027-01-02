<script setup lang="ts">
import { t } from '../../../i18n'
import { joinFacts } from '../../../i18n/bidi'
import { roleLabel } from '../../../domain/labels'
import { computed, nextTick, onMounted, ref } from 'vue'
import { fieldValue, setFieldValue } from '../dom'
import { PEOPLE_ROLES } from '../../../domain/people-roles'
import PrksButton from '../../../components/PrksButton.vue'
import FilePickerOption from './FilePickerOption.vue'
import { newPersonFor, newPersonNamed, peopleNamed, personLabel, personOptions, type NewPerson, type PersonFields, type PersonOption } from '../person-options'
import { useInlineCombobox } from './combobox'
import { runtime, type PersonRow } from './runtime'
import { useNewFileState, type UploadRole } from './state'

/*
 * People on this file. Picking a person adds them at once (Author, or the
 * first role they do not hold yet). Each row owns its role, a "Name on file"
 * credit editor and Remove. The credit editor is the one shared `upload-role`
 * credit picker, teleported under the row being edited, so credit_name keeps
 * the picker's alias and override rules. Nothing is linked here: the roles
 * go out with the one canonical create.
 */

const PREFIX = 'upload-role'
const state = useNewFileState()

const rows = ref<PersonOption<PersonRow>[]>([])
/** Create's "never picked" error, else the add/quick-create message. */
const peopleMessage = computed(() => state.errors.people || state.peopleError.value)
const createLabel = ref('')

/** The catalogue, and the people this form will create. */
function persons(): PersonRow[] {
  const shared = runtime().allPersons
  const added = new Map(state.roles.value.flatMap(role => role.new_person ? [[role.person_id, role.new_person]] : []))
  return [...added.values(), ...(Array.isArray(shared) ? shared : state.persons.value)]
}

function render(): void {
  // A pending create owns the search until it settles: no other pick.
  if (state.personLocked.value) return
  createLabel.value = fieldValue('upload-person-search').trim()
  rows.value = personOptions(persons(), createLabel.value)
  combobox.shown()
}

// Enter picks the first real match; it creates only when nothing matches.
const combobox = useInlineCombobox('upload-person-search', 'person-results', { onOpen: render, enterCreates: true })

function roleLabels(): readonly string[] {
  // The bibliographic subset (no Mentioned) from its domain owner.
  return PEOPLE_ROLES
}

function hasRole(list: readonly UploadRole[], personId: string, roleType: string): boolean {
  const has = runtime().prksWorkHasRoleLink
  if (typeof has === 'function') return has(list as UploadRole[], personId, roleType)
  return list.some((role) => role.person_id === personId && role.role_type === roleType)
}

function profileName(personId: string, fallback: string): string {
  const w = runtime()
  const person = typeof w.prksFindPersonInCache === 'function' ? w.prksFindPersonInCache(personId) : null
  const canonical = person && typeof w.prksPersonCanonicalName === 'function' ? w.prksPersonCanonicalName(person) : ''
  return canonical || fallback.trim() || t('common.unnamedPerson')
}

function refreshPicker(person: PersonRow | null): void {
  runtime().prksRefreshRoleCreditPicker?.(PREFIX, person)
}

/** Adds the picked person. True when a row was added. */
function addPicked(newPerson?: NewPerson): boolean {
  const personId = fieldValue('upload-person-id').trim()
  const typed = fieldValue('upload-person-search')
  if (!personId) {
    state.peopleError.value = t('createForms.people.pickPerson')
    return false
  }
  const roleType = roleLabels().find((label) => !hasRole(state.roles.value, personId, label)) || ''
  if (!roleType) {
    state.peopleError.value = typed ? t('createForms.people.allRoles', { name: typed }) : t('createForms.people.allRolesUnnamed')
    return false
  }
  const w = runtime()
  const credit =
    typeof w.prksResolveRoleCreditNameForLink === 'function'
      ? w.prksResolveRoleCreditNameForLink(PREFIX, personId, 'upload-person-search')
      : ''
  const profile = profileName(personId, typed)
  state.roles.value = state.roles.value.concat([{
    person_id: personId, person_name: credit || profile, profile_name: profile, role_type: roleType, credit_name: credit,
    new_person: newPerson ?? state.roles.value.find(role => role.person_id === personId)?.new_person,
  }])
  state.peopleError.value = ''
  state.errors.people = ''
  setFieldValue('upload-person-id', '')
  setFieldValue('upload-person-search', '')
  refreshPicker(null)
  return true
}

function choose(person: PersonFields, newPerson?: NewPerson): boolean {
  setFieldValue('upload-person-search', personLabel(person))
  setFieldValue('upload-person-id', String(person.id))
  // Choosing a person IS adding them: no separate Link step.
  refreshPicker(null)
  return addPicked(newPerson)
}

/**
 * Authors a PDF or a lookup names. One known person with the name is linked,
 * a name nobody has becomes a new person, and a name of several people is
 * left for the user to choose.
 */
function addFound(names: readonly string[]): void {
  const unclear: string[] = []
  const found: UploadRole[] = []
  let kept = state.roles.value
  for (const name of names) {
    const known = peopleNamed(persons(), name)
    if (known.length > 1) {
      unclear.push(name)
      continue
    }
    const person = known[0] ?? newPersonNamed(name)
    const id = String(person.id)
    // Rows of an earlier answer that the user changed take their place among the new ones.
    const changed = kept.filter(role => role.person_id === id && role.found === false)
    if (changed.length) {
      kept = kept.filter(role => !changed.includes(role))
      found.push(...changed)
      continue
    }
    if (hasRole([...kept, ...found], id, 'Author')) continue
    const profile = personLabel(person)
    found.push({
      person_id: id, person_name: profile, profile_name: profile, role_type: 'Author', credit_name: '', found: true,
      new_person: known.length ? state.roles.value.find(role => role.person_id === id)?.new_person : person as NewPerson,
    })
  }
  state.roles.value = kept.concat(found)
  state.peopleError.value = unclear.length ? t('createForms.people.severalNamed', { names: joinFacts(unclear) }) : ''
}

/** Drops the authors that stand as an earlier answer gave them. */
function dropFound(): void {
  if (state.creditIdx.value >= 0) closeCredit({ restoreFocus: false })
  state.roles.value = state.roles.value.filter(role => !role.found)
}

function pick(row: PersonOption<PersonRow>): void {
  if (state.personLocked.value) return
  choose(row.person)
  combobox.hide()
}

function create(): void {
  const typedName = createLabel.value
  combobox.hide()
  if (!typedName || state.personLocked.value) return
  // The same-name question can wait for a read: hold the search until it is
  // answered, so a newer query is not overwritten.
  state.personLocked.value = true
  const opening = state.currentOpening()
  const stillApplies = () => state.isOpening(opening)
  const done = (async () => {
    try {
      const person = await newPersonFor(typedName, stillApplies)
      return !!person && choose(person, person)
    } finally {
      // A reopened form was already unlocked by its reset (and may hold a
      // newer create's lock): only release our own.
      if (stillApplies()) state.personLocked.value = false
    }
  })()
  // Create File waits for this, so a quick submit cannot snapshot People
  // without them.
  state.setPersonPending(opening, done)
}

function onFocus(): void {
  // The credit picker is shared: a new pick must never repaint the row being edited.
  if (state.creditIdx.value >= 0) closeCredit({ restoreFocus: false })
  render()
}

function clearSearch(): void {
  if (state.personLocked.value) return
  setFieldValue('upload-person-search', '')
  onInput()
  document.getElementById('upload-person-search')?.focus({ preventScroll: true })
}

function onInput(): void {
  setFieldValue('upload-person-id', '')
  state.peopleError.value = ''
  state.errors.people = ''
  render()
}

function changeRole(idx: number, event: Event): void {
  const select = event.target
  const row = state.roles.value[idx]
  if (!(select instanceof HTMLSelectElement) || !row) return
  const next = select.value.trim()
  if (!next || next === row.role_type) return
  const others = state.roles.value.filter((_role, i) => i !== idx)
  if (hasRole(others, row.person_id, next)) {
    select.value = row.role_type
    const name = row.profile_name || row.person_name
    state.peopleError.value = name
      ? t('createForms.people.alreadyAs', { name, role: roleLabel(next) })
      : t('createForms.people.alreadyAsUnnamed', { role: roleLabel(next) })
    return
  }
  row.role_type = next
  if (row.found) row.found = false
  state.peopleError.value = ''
}

function removeRole(idx: number): void {
  if (!(idx >= 0 && idx < state.roles.value.length)) return
  if (state.creditIdx.value >= 0) closeCredit({ restoreFocus: false })
  state.roles.value = state.roles.value.filter((_role, i) => i !== idx)
  state.peopleError.value = ''
  // Keep keyboard users in the list: the next row's Remove, else the search.
  void nextTick(() => {
    const last = state.roles.value.length - 1
    const next =
      document.querySelector<HTMLElement>(`#upload-roles-list [data-upload-role-remove="${Math.min(idx, last)}"]`) ||
      document.getElementById('upload-person-search')
    next?.focus()
  })
}

const creditTarget = computed(() =>
  state.creditIdx.value >= 0 ? `#upload-role-credit-slot-${state.creditIdx.value}` : '#upload-role-credit-parking',
)

function closeCredit(options?: { restoreFocus?: boolean }): void {
  const idx = state.creditIdx.value
  state.creditIdx.value = -1
  refreshPicker(null)
  if (idx < 0 || options?.restoreFocus === false) return
  void nextTick(() => {
    document.querySelector<HTMLElement>(`#upload-roles-list [data-upload-role-credit="${idx}"]`)?.focus()
  })
}

function toggleCredit(idx: number): void {
  const row = state.roles.value[idx]
  if (!row) return
  if (state.creditIdx.value === idx) {
    closeCredit()
    return
  }
  const w = runtime()
  const person = (typeof w.prksFindPersonInCache === 'function' && w.prksFindPersonInCache(row.person_id)) || {
    id: row.person_id,
    first_name: row.profile_name || row.person_name || '',
    last_name: '',
    aliases: '',
  }
  refreshPicker(person)
  w.prksSetRoleCreditPickerValue?.(PREFIX, row.credit_name || '')
  state.creditIdx.value = idx
  void nextTick(() => {
    const input = document.getElementById('upload-role-credit-input')
    const enable = document.getElementById('upload-role-credit-enable')
    const target = input instanceof HTMLInputElement && !input.disabled ? input : enable
    target?.focus()
  })
}

/** Mirror the shared picker into the row being edited, after its own handlers ran. */
function syncCredit(): void {
  const row = state.roles.value[state.creditIdx.value]
  if (!row) return
  const read = runtime().prksReadRoleCreditName
  const credit = typeof read === 'function' ? read(PREFIX) : ''
  row.found = row.found && credit === row.credit_name
  row.credit_name = credit
  row.person_name = credit || row.profile_name || row.person_name
}

function onCreditKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && event.target instanceof HTMLElement && event.target.id === 'upload-role-credit-input') {
    event.preventDefault()
    closeCredit()
  }
}

function userIcon(): string {
  return runtime().prksIcon?.('user', { size: 'sm' }) ?? ''
}

function optionsFor(role: UploadRole): readonly string[] {
  const labels = roleLabels()
  return labels.includes(role.role_type) ? labels : labels.concat([role.role_type])
}

onMounted(() => {
  runtime().prksBindRoleCreditPicker?.(PREFIX)
})

/** Opening reset: the picker and the search start empty. */
function reset(): void {
  setFieldValue('upload-person-id', '')
  setFieldValue('upload-person-search', '')
  refreshPicker(null)
  combobox.hideNow()
}

/** Escape's inner layer: the open "Name on file" panel, then the result list. */
function close(): boolean {
  if (state.creditIdx.value >= 0) {
    closeCredit()
    return true
  }
  return combobox.close()
}

defineExpose({ reset, close, addFound, dropFound })
</script>

<template>
  <div id="upload-people-field" class="prks-field prks-upload-people">
    <label for="upload-person-search">{{ t('createForms.people.label') }}</label>
    <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell prks-file-picker">
      <div class="tag-add-shell__field">
        <span class="tag-add-shell__icon"><i data-lucide="search" class="prks-icon" aria-hidden="true"></i></span>
        <input
          id="upload-person-search"
          type="text"
          class="tag-add-shell__input"
          :placeholder="t('createForms.people.placeholder')"
          autocomplete="off"
          aria-describedby="upload-people-help upload-people-error"
          :readonly="state.personLocked.value"
          :aria-invalid="peopleMessage ? 'true' : undefined"
          :aria-busy="state.personLocked.value ? 'true' : undefined"
          @focus="onFocus"
          @click="!combobox.open.value && onFocus()"
          @input="onInput"
          @blur="combobox.onBlur"
        >
        <PrksButton
          class="prks-file-picker__clear"
          variant="ghost"
          icon="x"
          :compact-label="t('common.clearSearch')"
          :disabled="state.personLocked.value"
          @mousedown.prevent
          @click="clearSearch"
        />
      </div>
      <input id="upload-person-id" type="hidden">
      <div
        id="person-results"
        class="combobox-results combobox-results--tag-panel"
        :class="{ hidden: combobox.hidden.value, 'is-open': combobox.open.value }"
      >
        <div v-if="rows.length === 0 && !createLabel" class="result-item no-results">{{ t('common.noResults') }}</div>
        <div
          v-for="(row, index) in rows"
          :key="row.key"
          class="result-item result-item--person-pick"
          @mousedown.left.prevent="pick(row)"
        >
          <FilePickerOption
            icon="user"
            :label="row.label || t('common.unnamed')"
            :detail="row.subtitle"
            :similar="row.similar"
            :enter="index === 0 && !!createLabel"
          />
        </div>
        <div
          v-if="createLabel"
          class="result-item result-item--create"
          @mousedown.left.prevent="create"
        >
          <FilePickerOption
            icon="user-plus"
            :label="t('createForms.roleLink.quickCreate', { name: createLabel })"
            :enter="!rows.length"
          />
        </div>
      </div>
    </div>
    <p
      id="upload-people-error"
      class="folder-field-error"
      :class="{ hidden: !peopleMessage }"
      data-prks-field-error="upload-people"
      role="alert"
    >{{ peopleMessage }}</p>
    <ul
      id="upload-roles-list"
      class="prks-upload-people-list"
      :aria-label="t('createForms.people.list')"
      :hidden="state.roles.value.length === 0"
    >
      <li
        v-for="(role, idx) in state.roles.value"
        :key="`${role.person_id}:${idx}`"
        class="prks-upload-person-row"
        :data-upload-role-idx="idx"
      >
        <span class="prks-upload-person-row__icon" aria-hidden="true" v-html="userIcon()"></span>
        <span class="prks-upload-person-row__name">
          <span class="prks-upload-person-row__profile">{{ role.profile_name || role.person_name }}</span>
          <template v-if="role.new_person"> <span class="prks-badge prks-badge--neutral" :title="t('createForms.people.isNewHint')">{{ t('createForms.people.isNew') }}</span></template>
          <template v-if="role.credit_name.trim()"> <span class="prks-upload-person-row__credit">{{ t('createForms.people.creditAs', { name: role.credit_name.trim() }) }}</span></template>
        </span>
        <label class="prks-sr-only" :for="`upload-role-row-${idx}`">{{ t('createForms.people.roleFor', { name: role.profile_name || role.person_name }) }}</label>
        <select
          :id="`upload-role-row-${idx}`"
          class="prks-select prks-upload-person-row__role"
          :data-upload-role-select="idx"
          :value="role.role_type"
          @change="changeRole(idx, $event)"
        >
          <option v-for="label in optionsFor(role)" :key="label" :value="label">{{ roleLabel(label) }}</option>
        </select>
        <button
          type="button"
          class="prks-btn prks-btn--ghost prks-btn--sm prks-upload-person-row__credit-btn"
          :data-upload-role-credit="idx"
          :aria-expanded="state.creditIdx.value === idx ? 'true' : 'false'"
          aria-controls="upload-role-credit-panel"
          :aria-label="t('createForms.people.creditFor', { name: role.profile_name || role.person_name })"
          @click="toggleCredit(idx)"
        >{{ t('createForms.people.nameOnFile') }}</button>
        <button
          type="button"
          class="prks-icon-btn prks-icon-btn--ghost prks-icon-btn--sm"
          :data-upload-role-remove="idx"
          :aria-label="t('createForms.people.remove', { name: role.profile_name || role.person_name, role: roleLabel(role.role_type) })"
          @click="removeRole(idx)"
        >&times;</button>
        <div :id="`upload-role-credit-slot-${idx}`" class="prks-upload-person-row__credit-slot"></div>
      </li>
    </ul>
    <p v-if="state.fromPdf.people && state.roles.value.some(role => role.found)" class="prks-field__help" data-from-pdf="people">{{ t(state.kind.value === 'ebook' ? 'common.fromBook' : 'common.fromPdf') }}</p>
    <p id="upload-people-help" class="meta-row meta-row--hint meta-row--compact" :hidden="state.roles.value.length > 0">
      {{ t('createForms.people.help') }}
    </p>
    <div id="upload-role-credit-parking" hidden>
      <Teleport defer :to="creditTarget" :disabled="state.creditIdx.value < 0">
        <div
          id="upload-role-credit-panel"
          class="prks-upload-credit-panel"
          @input="syncCredit"
          @change="syncCredit"
          @click="syncCredit"
          @keydown="onCreditKeydown"
        >
          <div id="upload-role-credit-wrap" class="prks-role-credit-picker" hidden>
            <label class="prks-upload-credit-toggle" for="upload-role-credit-enable">
              <span class="prks-role-credit-picker__check">
                <input id="upload-role-credit-enable" type="checkbox" class="prks-role-credit-picker__enable-input">
              </span>
              {{ t('createForms.roleLink.creditEnable') }}
            </label>
            <p id="upload-role-credit-profile" class="prks-role-credit-picker__profile meta-row meta-row--hint"></p>
            <div id="upload-role-credit-shell" class="prks-role-credit-picker__shell prks-role-credit-picker__shell--off">
              <input id="upload-role-credit-input" type="text" class="prks-role-credit-picker__input" disabled :placeholder="t('createForms.roleLink.creditPlaceholder')" autocomplete="off" :aria-label="t('createForms.roleLink.creditInput')">
            </div>
            <div id="upload-role-credit-aliases" class="prks-role-credit-picker__aliases" hidden role="group" :aria-label="t('createForms.roleLink.aliases')"></div>
          </div>
          <div class="prks-upload-credit-panel__actions">
            <button id="upload-role-credit-done" type="button" class="prks-btn prks-btn--secondary prks-btn--sm" @click="closeCredit()">{{ t('common.action.done') }}</button>
          </div>
        </div>
      </Teleport>
    </div>
  </div>
</template>
