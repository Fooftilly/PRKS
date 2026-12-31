<script lang="ts">
// Group panes are separate Vue roots, so useId() alone would repeat IDs.
let memberPickerSequence = 0
</script>

<script setup lang="ts">
import { revealAboveStickyActions } from '../../components/stickyActions'
import { t } from '../../i18n'
import { computed, inject, nextTick, onMounted, onUpdated, ref, watch } from 'vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import type { EditStatus } from '../../components/edit-status'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { useFocusHold } from '../../components/focusHold'
import { nameFilterKey, nameMatches } from '../name-filter'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksField from '../../components/PrksField.vue'
import { useDetailEditLeave } from '../detail-edit-leave'
import { personGroupIntentsKey, type PersonGroupSaveResult } from './intents'
import PeopleTimeline from '../timeline/PeopleTimeline.vue'
import ViewSwitch from '../timeline/ViewSwitch.vue'
import { usePersonGroupPendingAction } from './pending-action'
import type { PersonGroupDetailProjection } from './projection'
import type { PersonGroupFieldDraft, PersonGroupMemberItem } from './types'

const props = defineProps<{
  projection: PersonGroupDetailProjection
}>()

const intents = inject(personGroupIntentsKey)
const { actionBusy, actionBlocked, resetPending, withBusy } = usePersonGroupPendingAction()
const rootEl = ref<HTMLElement | null>(null)
const fieldBaseline = ref<PersonGroupFieldDraft | null>(null)
const status = ref<EditStatus | null>(null)

const group = computed(() => props.projection.group)
const editing = computed(() => props.projection.editing && !!group.value)
const membersEditing = computed(() => props.projection.membersEditing && !!group.value)
const unavailable = computed(() => props.projection.availability === 'unavailable')
const notFound = computed(() => !unavailable.value && (props.projection.availability === 'not-found' || !group.value))
const description = computed(() => group.value?.description.trim() || '')

const nameMissing = ref(false)
watch([() => group.value?.id || '', editing], () => {
  resetPending()
  status.value = null
  nameMissing.value = false
})

function onNameInput(event: Event): void {
  if (nameMissing.value) nameMissing.value = !(event.target as HTMLInputElement).value.trim()
}
const parentHint = computed(() =>
  typeof window.prksHintBtnHtml === 'function'
    ? window.prksHintBtnHtml('group-edit-parent', t('personGroups.detail.parentHint'), 'group-sidebar__hint-btn')
    : '',
)

const parentSearchId = computed(() => `gd-parent-search-${encodeURIComponent(intents?.ownerTabId() ?? '')}`)
const parentSearch = ref<HTMLInputElement | null>(null)
const parentResults = ref<HTMLElement | null>(null)
const parentId = ref<HTMLInputElement | null>(null)
watch(parentSearch, (input, _, onCleanup) => {
  if (input && parentResults.value && window.prksBindComboboxKeys) {
    onCleanup(window.prksBindComboboxKeys(input, parentResults.value))
  }
}, { flush: 'post' })

function resetParentId(): void {
  if (parentId.value) parentId.value.value = ''
}

function clearParent(): void {
  const input = parentSearch.value
  if (!input) return
  resetParentId()
  input.value = ''
  syncLeave()
  if (input.matches(':focus')) input.dispatchEvent(new Event('input', { bubbles: true }))
  else input.focus()
}

function memberName(member: PersonGroupMemberItem): string {
  return `${member.firstName} ${member.lastName}`.trim() || t('people.index.person')
}

function personHref(id: string): string {
  return `#/people/${encodeURIComponent(id)}`
}

function groupHref(id: string): string {
  return `#/people/groups/${encodeURIComponent(id)}`
}

function jumpToMembers(): void {
  const toggle = rootEl.value?.querySelector<HTMLButtonElement>('[data-prks-group-members-toggle]')
  toggle?.scrollIntoView?.({ block: 'center' })
  toggle?.focus({ preventScroll: true })
}

function readDraft(root: HTMLElement): PersonGroupFieldDraft {
  const value = (selector: string) => {
    const field = root.querySelector(selector)
    return field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : ''
  }
  return {
    name: value('#gd-name').trim(),
    description: value('#gd-description'),
    parent_id: (parentId.value?.value ?? '').trim(),
    parent_name: parentSearch.value?.value ?? '',
  }
}

function fieldsChanged(): boolean {
  const baseline = fieldBaseline.value
  if (!editing.value || !rootEl.value || !baseline) return false
  const current = readDraft(rootEl.value)
  return current.name !== baseline.name.trim() || current.description !== baseline.description ||
    current.parent_id !== baseline.parent_id ||
    (!current.parent_id && current.parent_name.trim() !== baseline.parent_name.trim())
}

const leave = useDetailEditLeave('personGroupEditing', fieldsChanged,
  () => t('personGroups.detail.discardEdits', { name: group.value?.name ?? '' }))
const syncLeave = leave.sync

function viewStill(groupId: string, session: number): boolean {
  return group.value?.id === groupId && (intents?.editSession() ?? 0) === session && props.projection.editing
}

function report(result: PersonGroupSaveResult | undefined, groupId: string, session: number): void {
  if (!result || result.ok || result.quiet || !viewStill(groupId, session)) return
  status.value = { kind: result.kind ?? 'error', message: result.message || (() => t('personGroups.detail.couldNotSave')) }
}

const nameField = () => rootEl.value?.querySelector<HTMLInputElement>('#gd-name')
const editButton = () => rootEl.value?.querySelector<HTMLButtonElement>('[data-prks-group-edit]')
const hasFocus = () => document.activeElement === document.body || !!rootEl.value?.contains(document.activeElement)

// Edit group and its form replace each other, so the focus goes from one to the other.
watch(editing, async (open) => {
  if (!hasFocus() || membersEditing.value) return
  const groupId = group.value?.id
  await nextTick()
  if (editing.value !== open || group.value?.id !== groupId || !hasFocus()) return
  const target = open ? nameField() : editButton()
  target?.scrollIntoView?.({ block: 'nearest' })
  target?.focus({ preventScroll: true })
})

async function onSave(): Promise<void> {
  const root = rootEl.value
  const current = group.value
  const baseline = fieldBaseline.value
  if (!root || !current || !baseline || !intents) return
  const session = intents.editSession()
  const draft = readDraft(root)
  nameMissing.value = !draft.name
  if (nameMissing.value) {
    status.value = null
    await nextTick()
    if (!viewStill(current.id, session)) return
    const name = root.querySelector<HTMLInputElement>('#gd-name')
    name?.focus({ preventScroll: true })
    name?.closest('.prks-field')?.scrollIntoView?.({ block: 'center' })
    return
  }
  await withBusy('save', async () => {
    status.value = null
    const result = await intents.save(current.id, draft, baseline, session)
    report(result, current.id, session)
    if (!result || !result.ok || result.quiet || !viewStill(current.id, session)) return
    intents.cancelEdit()
  })
}

async function onDelete(): Promise<void> {
  const current = group.value
  if (!current || !intents) return
  const session = intents.editSession()
  status.value = null
  await withBusy('delete', async () => {
    report(await intents.remove(current.id, session), current.id, session)
  })
}

function onCancel(): void {
  intents?.cancelEdit()
}

const memberPickerId = `group-members-${++memberPickerSequence}`
const memberSearch = ref<HTMLInputElement | null>(null)
const memberResults = ref<HTMLElement | null>(null)
watch(memberSearch, (input, _, onCleanup) => {
  if (input && memberResults.value && window.prksBindComboboxKeys) {
    onCleanup(window.prksBindComboboxKeys(input, memberResults.value))
  }
}, { flush: 'post' })

// Filter the projected list only. The add picker must still exclude every member.
const memberQuery = ref('')
const memberFilterFocus = useFocusHold()
const memberKey = computed(() => nameFilterKey(memberQuery.value))
const filteredMembers = computed(() => {
  const members = group.value?.members ?? []
  if (!memberKey.value) return members
  return members.filter(member => nameMatches(memberName(member), memberKey.value))
})

const timelineChosen = ref(false)
const showTimeline = computed(() => timelineChosen.value && !membersEditing.value && !!filteredMembers.value.length)
const timelinePeople = computed(() => filteredMembers.value.map((member) => member.id))

function openOnlyMember(): void {
  if (memberKey.value && filteredMembers.value.length === 1) {
    rootEl.value?.querySelector<HTMLAnchorElement>('.group-detail__members .prks-people-list__link')?.click()
  }
}

function clearMemberFilter(): void {
  memberQuery.value = ''
  memberSearch.value?.focus()
}

// After adding or removing a member, show the updated full list.
watch([() => group.value?.id, () => group.value?.members.length], ([id], [previous]) => {
  if (id !== previous || membersEditing.value) memberQuery.value = ''
})

async function onToggleMembers(): Promise<void> {
  const opening = !membersEditing.value
  // Opening members ends the group edit.
  if (opening && leave.dirty() && !(await leave.confirmDiscard())) return
  intents?.toggleMembers()
  if (opening) {
    await nextTick()
    memberSearch.value?.focus()
  }
}

function stampEditor(): void {
  const root = rootEl.value
  const current = group.value
  if (!root || !current) return
  const editor = root.querySelector('.group-sidebar-pane--edit')
  if (editor instanceof HTMLElement && editing.value) {
    const name = editor.querySelector('#gd-name')
    const session = String(intents?.editSession() ?? 0)
    if (name instanceof HTMLInputElement && name.dataset.prksGroupDraft !== session) {
      const stored = intents?.capturedBaseline(current.id)
      const parent = current.parent
      const baseline: PersonGroupFieldDraft = stored || {
        name: current.name,
        description: current.description,
        parent_id: parent?.id || '',
        parent_name: parent?.name || '',
      }
      fieldBaseline.value = baseline
      name.value = baseline.name
      name.dataset.prksGroupDraft = session
      const descriptionField = editor.querySelector('#gd-description')
      if (descriptionField instanceof HTMLTextAreaElement) descriptionField.value = baseline.description
      if (parentId.value) parentId.value.value = baseline.parent_id
      if (parentSearch.value) parentSearch.value.value = baseline.parent_name
    } else if (!fieldBaseline.value) {
      fieldBaseline.value = intents?.capturedBaseline(current.id) || null
    }
    const save = editor.querySelector('#gd-save-btn')
    if (save instanceof HTMLButtonElement) save.onclick = () => { void onSave() }
    const remove = editor.querySelector('#gd-delete-btn')
    if (remove instanceof HTMLButtonElement) remove.onclick = () => { void onDelete() }
  }
  syncLeave()
  intents?.bindChrome()
}

onMounted(stampEditor)
onUpdated(stampEditor)
</script>

<template>
  <div ref="rootEl" data-prks-person-group-detail-view>
    <PrksPageState v-if="unavailable" kind="unsaved" :reason="t('personGroups.detail.unavailable')" />
    <PrksPageState
      v-else-if="notFound"
      kind="missing"
      :reason="t('personGroups.detail.notFound')"
      record="group"
      :list="{ label: t('routes.peopleGroups.title'), href: '#/people/groups' }"
    />
    <template v-else-if="group">
      <div class="prks-page-header page-header group-detail__header">
        <div class="group-detail__title">
          <h1 class="prks-page-title">
            <PrksIcon name="folders" size="nav" />
            <span>{{ group.name }}</span>
          </h1>
          <PrksButton
            icon="users"
            class="group-detail__jump"
            :aria-label="t('personGroups.index.members', { count: group.members.length })"
            :title="t('personGroups.detail.members')"
            @click="jumpToMembers"
          >{{ group.members.length }}</PrksButton>
          <PrksButton
            v-if="!editing"
            icon="pencil"
            data-prks-group-edit
            data-prks-role="group-mutation-control"
            @click="intents?.beginEdit()"
          >{{ t('personGroups.detail.edit') }}</PrksButton>
        </div>
      </div>
      <PrksEditStatus v-if="!editing" data-prks-role="group-edit-notice" :status="projection.editNotice" />
      <p class="group-detail__path">
        <template v-if="group.parent">
          <span>{{ t('personGroups.detail.parentGroup') }}</span>
          <a :href="groupHref(group.parent.id)" class="route-sidebar__link">{{ group.parent.name }}</a>
        </template>
        <template v-else>{{ t('personGroups.detail.topLevel') }}</template>
      </p>
      <div
        class="document-view document-view--person document-view--group-detail"
        :class="{ 'is-group-members-editing': membersEditing }"
      >
        <div class="doc-content">
          <div v-if="editing" class="group-sidebar-pane group-sidebar-pane--edit" @input="syncLeave" @change="syncLeave" @focusin="revealAboveStickyActions">
            <h2 class="group-sidebar__title">{{ t('personGroups.detail.edit') }}</h2>
            <div class="form-pane group-sidebar-form">
              <section class="group-sidebar-form__section">
                <h3>{{ t('personGroups.detail.identity') }}</h3>
                <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.name')" for-id="gd-name"
                  :error="nameMissing ? t('personGroups.save.nameRequired') : null">
                  <input id="gd-name" type="text" aria-required="true" :aria-invalid="nameMissing || undefined" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @input="onNameInput" />
                </PrksField>
              </section>
              <section class="group-sidebar-form__section">
                <h3>{{ t('personGroups.detail.hierarchy') }}</h3>
                <div class="group-sidebar__label-with-hint">
                  <label :for="parentSearchId" class="group-sidebar__label-text">{{ t('personGroups.detail.parentGroup') }}</label>
                  <span v-if="parentHint" v-html="parentHint"></span>
                </div>
                <p class="meta-row" :id="`${parentSearchId}-help`">
                  {{ t('personGroups.detail.parentHelp') }}
                </p>
                <div class="tag-add-shell combobox-container tag-add-shell--flush prks-inline-combobox-shell">
                  <div class="tag-add-shell__field">
                    <input
                      ref="parentSearch"
                      :id="parentSearchId"
                      data-gd-parent-search
                      @input="resetParentId"
                      type="text"
                      class="tag-add-shell__input"
                      :placeholder="t('personGroups.detail.parentSearch')"
                      autocomplete="off"
                      :aria-describedby="`${parentSearchId}-help`"
                      :aria-label="t('personGroups.detail.parentSearchLabel')"
                    />
                    <PrksButton icon="x" class="group-sidebar__clear" :compact-label="t('personGroups.detail.clearParent')" @click="clearParent" />
                  </div>
                  <input ref="parentId" data-gd-parent-id type="hidden" value="" />
                  <div ref="parentResults" data-gd-parent-results class="combobox-results combobox-results--tag-panel hidden"></div>
                </div>
              </section>
              <section class="group-sidebar-form__section">
                <h3>{{ t('personGroups.detail.description') }}</h3>
                <label for="gd-description" class="sr-only">{{ t('personGroups.detail.description') }}</label>
                <textarea id="gd-description" class="prks-textarea prks-textarea--short"></textarea>
              </section>
            </div>
            <div class="form-actions prks-form-actions--split group-sidebar__sticky-actions" data-prks-sticky-actions>
              <PrksButton icon="x" data-prks-group-edit-cancel @click="onCancel">{{ t('common.action.cancel') }}</PrksButton>
              <PrksButton
                id="gd-save-btn"
                icon="check"
                variant="primary"
                :busy="actionBusy('save')"
                :busy-label="t('common.status.saving')"
                :disabled="actionBlocked('save')"
              >
                {{ t('personGroups.detail.saveChanges') }}
              </PrksButton>
            </div>
            <PrksEditStatus id="gd-edit-status" data-prks-role="group-edit-status" :status="status" />
            <PrksButton
              id="gd-delete-btn"
              icon="trash"
              variant="quiet-danger"
              class="group-sidebar__delete"
              :disabled="actionBlocked('delete')"
              :busy="actionBusy('delete')"
              :busy-label="t('common.status.deleting')"
            >
              {{ t('personGroups.detail.delete') }}
            </PrksButton>
          </div>
          <section v-else class="group-detail__section" aria-labelledby="group-description-heading">
            <h2 id="group-description-heading">{{ t('personGroups.detail.description') }}</h2>
            <p class="group-detail__description">{{ description || t('personGroups.detail.noDescription') }}</p>
          </section>
          <section v-if="group.children.length" class="group-detail__section" aria-labelledby="group-hierarchy-heading">
            <h2 id="group-hierarchy-heading">{{ t('personGroups.detail.subgroups', { count: group.children.length }) }}</h2>
            <ul class="group-detail__children">
              <li v-for="child in group.children" :key="child.id">
                <a :href="groupHref(child.id)" class="route-sidebar__link">
                  <PrksIcon name="folder" size="sm" />
                  <span>{{ child.name }}</span>
                </a>
              </li>
            </ul>
          </section>
          <section class="group-detail__section group-detail__members" :aria-labelledby="`${memberPickerId}-heading`" v-on="memberFilterFocus.section">
            <div class="group-detail__section-head">
              <h2 :id="`${memberPickerId}-heading`">{{ t('personGroups.detail.members') }}</h2>
              <span class="group-detail__count">{{ group.members.length }}</span>
              <ViewSwitch v-if="group.members.length && !membersEditing" v-model="timelineChosen" />
              <PrksButton
                :icon="membersEditing ? 'check' : 'user-plus'"
                :aria-expanded="membersEditing"
                data-prks-group-members-toggle
                :data-prks-role="membersEditing ? undefined : 'group-mutation-control'"
                @click="onToggleMembers"
              >
                {{ membersEditing ? t('common.action.done') : t('personGroups.detail.manageMembers') }}
              </PrksButton>
            </div>
            <div v-if="membersEditing" class="group-detail__member-add">
              <label :for="memberPickerId" class="sr-only">{{ t('personGroups.detail.addPerson') }}</label>
              <div class="tag-add-shell combobox-container">
                <input data-group-add-member-id type="hidden" value="" />
                <div class="tag-add-shell__field">
                  <span class="tag-add-shell__icon"><PrksIcon name="search" size="sm" /></span>
                  <input
                    ref="memberSearch"
                    :id="memberPickerId"
                    data-group-add-member-search
                    type="text"
                    class="tag-add-shell__input"
                    :placeholder="t('personGroups.detail.memberSearch')"
                    maxlength="200"
                    autocomplete="off"
                    :aria-label="t('personGroups.detail.memberSearchLabel')"
                  />
                </div>
                <div ref="memberResults" data-group-add-member-results class="combobox-results combobox-results--tag-panel hidden"></div>
              </div>
              <PrksButton icon="user-plus" data-group-add-member-btn variant="primary" :aria-label="t('personGroups.detail.addToGroup')">
                {{ t('personGroups.detail.add') }}
              </PrksButton>
            </div>
            <PrksNameFilter
              v-if="!membersEditing && (group.members.length > 5 || memberQuery || memberFilterFocus.held.value)"
              v-model="memberQuery"
              v-on="memberFilterFocus.filter"
              class="group-members-filter"
              :input-id="`${memberPickerId}-filter`"
              :label="t('personGroups.detail.filterMembers')"
              :placeholder="t('personGroups.detail.filterMembers')"
              :maxlength="300"
              @submit="openOnlyMember"
            />
            <PrksButton
              v-else-if="membersEditing && memberKey"
              variant="ghost"
              icon="x"
              class="group-members-clear"
              :title="t('common.clearSearch')"
              :aria-label="t('common.clearSearch')"
              @click="clearMemberFilter"
            >{{ memberQuery }}</PrksButton>
            <PrksScopeLine v-if="memberKey" :shown="filteredMembers.length" :total="group.members.length" :filter="true" />
            <PeopleTimeline v-if="showTimeline" :people="timelinePeople" />
            <div
              v-else-if="filteredMembers.length"
              class="prks-people-library__scroll prks-people-library__scroll--embedded"
              data-prks-group-members-host
            >
              <div class="prks-people-list" role="list">
                <div
                  v-for="member in filteredMembers"
                  :key="member.id"
                  class="prks-people-list__row"
                  :class="{ 'prks-people-list__row--removable': membersEditing }"
                  role="listitem"
                  :data-person-id="member.id"
                >
                  <button
                    v-if="membersEditing"
                    type="button"
                    class="prks-people-list__remove"
                    :data-remove-member="member.id"
                    :aria-label="t('personGroups.detail.removeNamed', { name: memberName(member) })"
                    :title="t('personGroups.detail.removeFromGroup')"
                  >
                    &times;
                  </button>
                  <div class="prks-people-list__body">
                    <a class="prks-people-list__link" :href="personHref(member.id)">
                      <span class="prks-people-list__title-row">
                        <span class="prks-people-list__title">{{ memberName(member) }}</span>
                        <span v-if="member.lifespan" class="prks-people-list__lifespan">{{ member.lifespan }}</span>
                      </span>
                    </a>
                  </div>
                </div>
              </div>
            </div>
            <p v-else-if="group.members.length" class="meta-row">{{ t('people.index.noMatch') }}</p>
            <p v-else class="meta-row">{{ t('personGroups.detail.noMembers') }}</p>
          </section>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.group-detail__members :deep(.timeline) {
  --timeline-paper: var(--surface);
  margin-top: var(--space-sm);
}
.group-members-filter :deep(input) {
  width: 100%;
  min-width: 0;
}
.group-members-clear.prks-btn {
  max-width: 100%;
  justify-self: start;
  white-space: normal;
  overflow-wrap: anywhere;
}
@media (max-width: 48rem), (any-pointer: coarse) {
  .group-members-filter :deep(input), .group-members-filter :deep(button) { min-height: 44px; }
  .group-members-filter :deep(input) { font-size: max(1rem, 16px); }
}
</style>
