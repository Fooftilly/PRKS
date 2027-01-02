<script setup lang="ts">
import { joinFacts } from '../../i18n/bidi'
import { computed, inject, reactive, toRefs, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksEditStatus from '../../components/PrksEditStatus.vue'
import PrksField from '../../components/PrksField.vue'
import HighlightInsert from '../highlights/HighlightInsert.vue'
import { LinkedText } from '../passages/linked-text'
import type { EditStatus } from '../../components/edit-status'
import { t } from '../../i18n'
import { LINK_ROLES, type LinkFields, type LinkRole, type ProjectLink } from '../../api/projects'
import ProjectMatchBar from './ProjectMatchBar.vue'
import { projectEditingKey } from './editing'
import { pageReference, passageName } from '../passages/model'
import { canOpenPassagePage, openPassagePage } from '../passages/records'
import ProjectSavedElsewhere from './ProjectSavedElsewhere.vue'
import PassageQuote from '../passages/PassageQuote.vue'
import {
  changedFields,
  clashedFields,
  elsewhereNoteId,
  linkLabel,
  linkRoleLabel,
  linkTargetHref,
  projectEditorDomId,
  rebasedDraft,
  resumedClashes,
  resumedDraft,
  resumedFields,
  targetTypeLabel,
} from './view'

const props = defineProps<{
  link: ProjectLink
  /** A Project-level link has only the `related` role. */
  onQuestion: boolean
}>()

const editing = inject(projectEditingKey)
function fieldsOf(link: ProjectLink) {
  return { role: link.role as LinkRole, locator: link.locator, note: link.note }
}
function blankEditor() {
  return {
    open: false,
    busy: false,
    /** A pending Remove leaves the draft dirty; only a pending Save does not. */
    saving: false,
    status: null as EditStatus | null,
    draft: fieldsOf(props.link),
    /** The link as the editor opened on it; its revision is the save's base. */
    base: props.link,
    elsewhere: {} as Partial<ReturnType<typeof fieldsOf>>,
    /** Fields of a recovered draft: changes whatever the copy holds. */
    kept: [] as string[],
    keepSaved: {} as Record<string, boolean>,
  }
}
function dirty(state: ReturnType<typeof blankEditor>): boolean {
  return state.open && !state.saving && Object.keys(changedFields(state.draft, fieldsOf(state.base), state.kept)).length > 0
}
function describe(state: ReturnType<typeof blankEditor>) {
  const fields: { name: string; label: string; value: string; choice?: boolean }[] = [
    { name: 'role', label: t('projects.link.role'), value: linkRoleLabel(state.draft.role), choice: true },
    { name: 'note', label: t('projects.link.note'), value: state.draft.note },
  ]
  if (state.base.target.type === 'work') fields.splice(1, 0, { name: 'locator', label: t('projects.link.locator'), value: state.draft.locator })
  return { title: linkLabel(state.base), fields }
}
type Editor = ReturnType<typeof blankEditor>
const spec = {
  create: blankEditor,
  dirty,
  describe,
  changes: (state: Editor) => changedFields(state.draft, fieldsOf(state.base), state.kept),
  baseRevision: (state: Editor) => state.base.revision,
  opened: (state: Editor) => fieldsOf(state.base),
  resume(state: Editor, changes: Record<string, string>, opened: Record<string, string>) {
    Object.assign(state, blankEditor())
    state.elsewhere = resumedClashes(state.draft, changes, opened)
    state.kept = resumedFields(state.draft, changes)
    state.draft = resumedDraft(state.draft, changes)
    state.open = true
  },
}
const editor = editing ? editing.recordEditor({ kind: 'link', id: props.link.id }, spec) : reactive(blankEditor())
const { open, busy, saving, status, draft, base, elsewhere } = toRefs(editor)

function rebase(): void {
  const opened = fieldsOf(base.value)
  const current = fieldsOf(props.link)
  elsewhere.value = clashedFields(elsewhere.value, draft.value, opened, current, editor.kept)
  draft.value = rebasedDraft(draft.value, opened, current, editor.kept)
  base.value = props.link
}
// A copy saved in another place moves an open draft onto it: the next Save names its revision.
// A refresh can also remount this link in another role group.
watch(
  () => props.link.revision,
  () => {
    if (open.value && base.value.revision !== props.link.revision) rebase()
  },
  { immediate: true },
)

const href = computed(() => linkTargetHref(props.link))
// The label of an untitled Passage is the opening of its quote, which the quote block shows, so the link names its Work.
const label = computed(() => {
  const passage = props.link.target.passage
  return passage && !passage.title ? passage.work_title || t('common.untitled') : linkLabel(props.link)
})
const passage = computed(() => props.link.target.passage ?? null)
const passageNamed = computed(() => passage.value ? passageName(passage.value) : label.value)
const formId = projectEditorDomId('link')
const kindLine = computed(() => {
  // The Linked records section already groups by type. Evidence groups by role.
  const parts = props.onQuestion ? [targetTypeLabel(props.link.target.type)] : []
  if (props.link.target.type === 'question' && props.link.target.project_title) {
    parts.push(t('projects.link.inProject', { project: props.link.target.project_title }))
  }
  const place = props.link.target.passage
  if (place) {
    if (place.work_title && place.title) parts.push(place.work_title)
    parts.push(pageReference(place))
  }
  if (props.link.locator) parts.push(props.link.locator)
  return joinFacts(parts)
})
const pageOpens = computed(() => !!props.link.target.passage && canOpenPassagePage(props.link.target.passage))

function openPage(): void {
  if (props.link.target.passage) openPassagePage(props.link.target.passage, props.link.target.id)
}


function startEdit(): void {
  base.value = props.link
  draft.value = fieldsOf(props.link)
  elsewhere.value = {}
  editor.kept = []
  editor.keepSaved = {}
  status.value = null
  open.value = true
}

function cancel(): void {
  open.value = false
  status.value = null
}

async function save(): Promise<void> {
  if (!editing || busy.value) return
  const locator = draft.value.locator.trim()
  const changed = changedFields({ ...draft.value, locator }, fieldsOf(base.value), editor.kept, editor.keepSaved)
  const fields: LinkFields = {}
  if (props.onQuestion && 'role' in changed) fields.role = draft.value.role
  if (props.link.target.type === 'work' && 'locator' in changed) fields.locator = locator
  if ('note' in changed) fields.note = draft.value.note
  if (Object.keys(fields).length === 0) {
    open.value = false
    return
  }
  busy.value = true
  saving.value = true
  try {
    status.value = await editing.saveLink(base.value, fields)
  } finally {
    busy.value = false
    saving.value = false
  }
  if (!status.value) open.value = false
}

async function remove(): Promise<void> {
  if (!editing || busy.value) return
  busy.value = true
  try {
    status.value = await editing.removeLink(props.link)
  } finally {
    busy.value = false
  }
  if (!status.value) open.value = false
}
</script>

<template>
  <li class="prks-project-link" :data-prks-project-link="link.id">
    <ProjectMatchBar kind="link" :id="link.id" />
    <div class="prks-project-link__head">
      <div class="prks-project-link__identity">
        <a v-if="href" class="prks-project-link__title" :href="href">{{ label }}</a>
        <span v-else class="prks-project-link__title">{{ label }}</span>
        <span v-if="kindLine" class="prks-project-link__kind">{{ kindLine }}</span>
      </div>
      <span class="prks-project-link__actions" role="group" :aria-label="label">
        <PrksButton
          v-if="pageOpens"
          icon="book-open"
          variant="ghost"
          size="sm"
          :aria-label="t('passages.goToNamed', { name: passageNamed })"
          data-prks-role="project-link-show-page"
          @click="openPage"
        >
          {{ t(passage?.chapter == null ? 'passages.goTo' : 'passages.goToText') }}
        </PrksButton>
        <PrksButton icon="pencil" :compact-label="t('common.action.edit')" v-if="!open" variant="ghost" size="sm" :disabled="busy" data-prks-edit @click="startEdit" />
        <PrksButton
          icon="x"
          :compact-label="t('projects.link.remove')"
          variant="quiet-danger"
          size="sm"
          :disabled="busy"
          data-prks-role="project-link-remove"
          @click="remove"
        />
      </span>
    </div>
    <PassageQuote v-if="passage" :key="link.target.id" :quote="passage.quote" :name="passageNamed" />
    <p v-if="link.note && !open" class="prks-project-text prks-project-link__note"><LinkedText :text="link.note" /></p>
    <form v-if="open" class="prks-project-form" @submit.prevent="save">
      <PrksChoiceGroup
        v-if="onQuestion"
        :id="`${formId}-role`"
        v-model="draft.role"
        :label="t('projects.link.role')"
        :choices="LINK_ROLES"
        :label-for="linkRoleLabel"
        :disabled="busy"
        :described-by="elsewhereNoteId(`${formId}-role`, elsewhere.role)"
      />
      <ProjectSavedElsewhere
        v-if="onQuestion"
        v-model="editor.keepSaved.role"
        :for-id="`${formId}-role`"
        field="role"
        :draft="draft.role"
        :value="elsewhere.role && linkRoleLabel(elsewhere.role)"
        :disabled="busy"
      />
      <PrksField
        v-if="link.target.type === 'work'"
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-locator`, elsewhere.locator)"
        :label="t('projects.link.locator')"
        :for-id="`${formId}-locator`"
        :help="t('projects.link.locatorHelp')"
      >
        <input
          :id="`${formId}-locator`"
          v-model="draft.locator"
          :readonly="busy"
          type="text"
          class="prks-input"
          maxlength="100"
          autocomplete="off"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        >
      </PrksField>
      <ProjectSavedElsewhere
        v-if="link.target.type === 'work'"
        v-model="editor.keepSaved.locator"
        :for-id="`${formId}-locator`"
        field="locator"
        :draft="draft.locator"
        :value="elsewhere.locator"
        :disabled="busy"
      />
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :also-described-by="elsewhereNoteId(`${formId}-note`, elsewhere.note)"
        :label="t('projects.link.note')"
        :for-id="`${formId}-note`"
        :help="t('projects.link.noteHelp')"
      >
        <textarea
          :id="`${formId}-note`"
          v-model="draft.note"
          :readonly="busy"
          class="prks-textarea prks-textarea--short"
          maxlength="20000"
          :aria-labelledby="labelledBy"
          :aria-describedby="describedBy"
        ></textarea>
        <HighlightInsert :text="draft.note" :name="t('projects.link.note')" plain :disabled="busy" />
      </PrksField>
      <ProjectSavedElsewhere
        v-model="editor.keepSaved.note"
        :for-id="`${formId}-note`"
        field="note"
        :draft="draft.note"
        :value="elsewhere.note"
        :disabled="busy"
      />
      <div class="prks-project-form__actions">
        <PrksButton icon="check" type="submit" variant="primary" size="sm" :busy="busy" :busy-label="t('common.status.saving')">
          {{ t('common.action.save') }}
        </PrksButton>
        <PrksButton icon="x" variant="ghost" size="sm" :disabled="busy" @click="cancel">
          {{ t('common.action.cancel') }}
        </PrksButton>
      </div>
    </form>
    <PrksEditStatus :status="status" />
  </li>
</template>
