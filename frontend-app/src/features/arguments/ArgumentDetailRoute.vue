<script setup lang="ts">
import { excerpt, passageName } from '../passages/model'
import { canOpenPassagePage, openPassagePage } from '../passages/records'
import PassageQuote from '../passages/PassageQuote.vue'
import { t } from '../../i18n'
import { computed, inject, nextTick, onMounted, provide, ref, watch } from 'vue'
import ProjectReferencesSection from '../projects/ProjectReferencesSection.vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksField from '../../components/PrksField.vue'
import PrksResearchRow from '../../components/PrksResearchRow.vue'
import PrksResearchSectionHead from '../../components/PrksResearchSectionHead.vue'
import HighlightInsert from '../highlights/HighlightInsert.vue'
import { highlightsRecordKey } from '../highlights/session'
import ArgumentSectionJumps from './ArgumentSectionJumps.vue'
import { jumpToSection } from '../../components/sectionJump'
import { argumentDomScopeKey } from './dom-scope'
import { takeNewArgumentEntry } from './create'
import { argumentIntentsKey } from './intents'
import { useArgumentPendingAction } from './pending-action'
import { defaultArgumentVerdict } from './match'
import { detailEditOwnerKey, useDetailEditLeave } from '../detail-edit-leave'
import { researchMarkdownHtml } from './markdown'
import {
  argumentEditorDraftFromForm,
  createEditorRowKeys,
  draftFromArgument,
  type ArgumentDetailProjection,
} from './projection'
import type {
  ArgumentEditSession,
  ArgumentEditorForm,
  ArgumentEditorSourceRow,
  ArgumentEditorTargetRow,
  ArgumentSourceRef,
} from './types'

const MUTATION_ROLE = 'argument-mutation-control'

const props = defineProps<{
  projection: ArgumentDetailProjection
  internalRefresh?: boolean
}>()

const intents = inject(argumentIntentsKey)
const domScope = inject(argumentDomScopeKey, 'prks-arg-pane')
const kinds = ['argument', 'stance'] as const

function kindName(kind: (typeof kinds)[number]): string {
  return kind === 'stance' ? t('arguments.kind.stance') : t('arguments.kind.argument')
}

const editing = ref(false)
const targetSection = ref<HTMLElement | null>(null)
const sourceSection = ref<HTMLElement | null>(null)
const draft = ref<ArgumentEditorForm | null>(null)
/* The base the open editor's form was built on, pinned when Edit opened it. */
let editSession: ArgumentEditSession | null = null
// Compare the editable fields with what Edit opened, never a refreshed record or row keys.
const opening = ref('')
const changed = computed(() => !!draft.value &&
  JSON.stringify(argumentEditorDraftFromForm(draft.value)) !== opening.value)
const owner = inject(detailEditOwnerKey, null)
const { sync: syncLeave } = useDetailEditLeave('argumentEditing', () => changed.value,
  () => t('arguments.detail.discardEdits', { name: argument.value?.name ?? '' }))
watch(changed, syncLeave, { flush: 'sync' })
const nextRowKey = createEditorRowKeys()
const { actionBusy, actionBlocked, withBusy } = useArgumentPendingAction()

const availability = computed(() => props.projection.availability)
const argument = computed(() => props.projection.argument)
const ready = computed(() => availability.value === 'ready' && !!argument.value)
provide(highlightsRecordKey, computed(() => (argument.value ? { type: 'argument' as const, id: argument.value.id } : null)))
const kindLabel = computed(() => kindName(draft.value?.kind ?? argument.value?.kind ?? 'argument'))
const mainTextHtml = computed(() => {
  const text = String(argument.value?.main_text || '')
  return text.trim() ? researchMarkdownHtml(text) : ''
})

const readView = ref<HTMLElement | null>(null)
const mainText = ref<HTMLTextAreaElement | null>(null)

function jumpTo(headingId: string): void {
  jumpToSection(readView.value?.querySelector<HTMLElement>('#' + headingId))
}

function sourceAuthorsLabel(source: ArgumentSourceRef): string {
  return source.authors
    .map((author) => `${author.first_name || ''} ${author.last_name || ''}`.trim() || author.credit_name || '')
    .filter(Boolean)
    .join(', ')
}

function targetHref(row: { type: string; id: string }): string {
  return row.type === 'position'
    ? `#/positions/${encodeURIComponent(row.id)}`
    : `#/arguments/${encodeURIComponent(row.id)}`
}

function targetKind(row: { type: string; kind?: string }): string {
  if (row.type === 'position') return t('arguments.kind.position')
  return row.kind === 'stance' ? t('arguments.kind.stance') : t('arguments.kind.argument')
}

function leaveEdit(): void {
  editing.value = false
  draft.value = null
  opening.value = ''
  editSession = null
  intents?.cancelEdit()
}

const verdictLabels = computed(() => new Map(argument.value?.verdicts.map(({ id, label }) => [id, label])))
const verdictIds = computed(() => [...verdictLabels.value.keys()])

function verdictLabel(id: string): string {
  return verdictLabels.value.get(id) || id
}

// A longer catalog or an old verdict outside today's catalog uses the native list.
function showVerdictButtons(selected: string): boolean {
  const count = verdictIds.value.length
  return count >= 2 && count <= 4 && verdictLabels.value.has(selected)
}

function verdictChoices(selected: string): { id: string; label: string }[] {
  const choices = verdictIds.value.map((id) => ({ id, label: verdictLabel(id) }))
  if (selected && !choices.some((choice) => choice.id === selected)) {
    choices.unshift({ id: selected, label: selected })
  }
  return choices
}

function targetKindLabel(row: ArgumentEditorTargetRow): string {
  if (row.type === 'position') return t('arguments.kind.position')
  if (row.kind === 'stance') return t('arguments.kind.stance')
  return t('arguments.kind.argument')
}

async function onEdit(): Promise<void> {
  const current = argument.value
  if (!current || !intents) return
  const generation = props.projection.generation
  await withBusy('edit', async () => {
    /* The session pins the form this editor shows, so a newer record read
     * while it opens is not mistaken for the user's edit. */
    const form = draftFromArgument(current, nextRowKey)
    const session = await intents.enterEdit(current.id, argumentEditorDraftFromForm(form))
    if (!session || props.projection.generation !== generation || argument.value?.id !== current.id) return
    editSession = session
    opening.value = JSON.stringify(argumentEditorDraftFromForm(form))
    draft.value = form
    editing.value = true
  })
}

/** The next step after creating an entry is to write it. */
async function openNewEntry(): Promise<void> {
  const current = argument.value
  if (!ready.value || !current || !takeNewArgumentEntry(current.id)) return
  await onEdit()
  await nextTick()
  mainText.value?.focus()
}
onMounted(openNewEntry)
watch(() => argument.value?.id, openNewEntry, { flush: 'post' })

function onCancel(): void {
  leaveEdit()
}

async function onSave(): Promise<void> {
  const current = argument.value
  const body = draft.value
  const session = editSession
  if (!current || !body || !session || !intents) return
  await withBusy('save', async () => {
    const ok = await intents.save(current.id, argumentEditorDraftFromForm(body), session)
    if (ok && argument.value?.id === current.id) {
      editing.value = false
      draft.value = null
      opening.value = ''
      editSession = null
    }
  })
}

function onViewGraph(): void {
  if (argument.value) intents?.viewGraph(argument.value)
}

function onResponse(): void {
  const current = argument.value
  if (!current) return
  void withBusy('response', () => intents?.createResponse(current) ?? Promise.resolve())
}

function onDelete(): void {
  const current = argument.value
  if (!current) return
  void withBusy('delete', () => intents?.remove(current) ?? Promise.resolve())
}

function addTarget(): void {
  const body = draft.value
  const current = argument.value
  if (!body || !current) return
  void withBusy('add-target', async () => {
    const verdict = defaultArgumentVerdict(body.kind)
    await intents?.pickTarget(current.id, (picked) => {
      const rowKey = nextRowKey()
      body.targets.push({
        rowKey,
        initialVerdictId: verdict,
        type: picked.type,
        id: picked.id,
        name: picked.name || picked.id,
        kind: picked.kind,
        verdict_id: verdict,
      })
      void nextTick(() => {
        if (draft.value !== body) return
        const group = targetSection.value?.querySelector<HTMLElement>('#prks-arg-verdict-' + rowKey)
        const choice = group?.matches('select')
          ? group
          : group?.querySelector<HTMLInputElement>('input:checked') ?? group?.querySelector<HTMLInputElement>('input')
        choice?.focus({ preventScroll: true })
        group?.scrollIntoView?.({ block: 'center' })
      })
    })
  })
}

function addSource(): void {
  const body = draft.value
  const current = argument.value
  if (!body || !current) return
  void withBusy('add-source', async () => {
    await intents?.pickSource(current.id, (picked) => {
      const rowKey = nextRowKey()
      body.sources.push({
        rowKey,
        work_id: picked.work_id,
        work_title: picked.work_title || picked.work_id,
        pages: picked.pages,
        passage_id: picked.passage_id,
        quote: picked.quote,
      })
      void nextTick(() => {
        if (draft.value !== body) return
        const pages = sourceSection.value?.querySelector<HTMLInputElement>('#prks-arg-pages-' + rowKey)
        pages?.focus({ preventScroll: true })
        pages?.scrollIntoView?.({ block: 'center' })
      })
    })
  })
}

function removeRow(kind: 'source' | 'target', rowKey: string): void {
  const body = draft.value
  if (!body) return
  const rows = kind === 'target' ? body.targets : body.sources
  const index = rows.findIndex(row => row.rowKey === rowKey)
  if (index < 0) return
  rows.splice(index, 1)
  void nextTick(() => {
    const section = kind === 'target' ? targetSection.value : sourceSection.value
    if (!section || draft.value !== body) return
    const picks = section.querySelectorAll<HTMLButtonElement>('[data-pick]')
    const next = picks[index] ?? picks[index - 1] ?? section.querySelector<HTMLButtonElement>('#prks-arg-add-' + kind)
    next?.focus()
  })
}

function repaintTarget(row: ArgumentEditorTargetRow): void {
  void withBusy(`target:${row.rowKey}`, async () => {
    await intents?.pickTarget(argument.value?.id || '', (picked) => {
      row.type = picked.type
      row.id = picked.id
      row.name = picked.name || picked.id
      row.kind = picked.kind
    })
  })
}

function repaintSource(row: ArgumentEditorSourceRow): void {
  void withBusy(`source:${row.rowKey}`, async () => {
    await intents?.pickSource(argument.value?.id || '', (picked) => {
      // Typed pages stay for another file; the pages of a Passage go with it.
      if (picked.passage_id || row.passage_id) row.pages = picked.pages
      row.passage_id = picked.passage_id
      row.quote = picked.quote
      row.work_id = picked.work_id
      row.work_title = picked.work_title || picked.work_id
    })
  })
}

watch(
  [() => props.projection.generation, () => argument.value?.id],
  () => {
    // beginRoute clears the tab's flags and unload holds even for a retained
    // refresh. Keep the original revision pin with a changed, same-record form.
    if (props.internalRefresh && ready.value && editSession && editSession.argument_id === argument.value?.id && changed.value) {
      if (owner?.ui) owner.ui.argumentEditing = true
      syncLeave()
      return
    }
    leaveEdit()
  },
)
</script>

<template>
  <div data-prks-argument-detail-view>
    <PrksPageState v-if="availability === 'unavailable'" kind="unsaved" :reason="t('arguments.detail.unavailable')" />
    <PrksPageState
      v-else-if="availability === 'not-found' || !argument"
      kind="missing"
      :reason="t('arguments.detail.notFound')"
      record="argument"
      :list="{ label: t('routes.arguments.title'), href: '#/arguments' }"
    />
    <template v-else-if="ready && argument">
      <div class="prks-page-header page-header prks-record-header">
        <div class="page-header__title-row prks-record-header__title-row">
          <div>
            <p class="saved-view-detail__kicker">{{ kindLabel }}</p>
            <h1 class="prks-page-title">{{ argument.name || argument.id }}</h1>
          </div>
          <div v-if="!editing" class="page-header__actions">
            <PrksButton icon="share-2" :compact-label="t('common.action.viewGraph')" id="prks-arg-view-graph" @click="onViewGraph" />
            <PrksButton
              icon="pencil"
              :compact-label="t('common.action.edit')"
              id="prks-arg-edit"
              :data-prks-role="MUTATION_ROLE"
              :busy="actionBusy('edit')"
              :disabled="actionBlocked('edit')"
              :busy-label="t('common.status.editing')"
              @click="onEdit"
            />
            <PrksButton
              icon="reply"
              id="prks-arg-response"
              :data-prks-role="MUTATION_ROLE"
              :busy="actionBusy('response')"
              :disabled="actionBlocked('response')"
              :busy-label="t('common.status.creating')"
              @click="onResponse"
            >
              {{ t('arguments.detail.newResponse') }}
            </PrksButton>
            <PrksButton
              icon="trash"
              :compact-label="t('common.action.delete')"
              id="prks-arg-delete"
              variant="quiet-danger"
              class="prks-page-action--destructive"
              :data-prks-role="MUTATION_ROLE"
              :busy="actionBusy('delete')"
              :disabled="actionBlocked('delete')"
              :busy-label="t('common.status.deleting')"
              @click="onDelete"
            />
          </div>
        </div>
        <ArgumentSectionJumps v-if="!editing" :argument="argument" @jump="jumpTo" />
      </div>
      <div v-if="!editing" ref="readView" class="research-entity">
        <section class="research-entity__section" aria-labelledby="prks-arg-text-h">
          <PrksResearchSectionHead :title="t('arguments.detail.mainText')" heading-id="prks-arg-text-h" />
          <div v-if="mainTextHtml" class="research-md" v-html="mainTextHtml"></div>
          <div v-else class="research-md"><p class="meta-row">{{ t('arguments.detail.noMainText') }}</p></div>
        </section>
        <section class="research-entity__section" aria-labelledby="prks-arg-targets-h">
          <PrksResearchSectionHead
            :title="t('arguments.detail.respondsTo')"
            heading-id="prks-arg-targets-h"
            :count="argument.targets.length"
          />
          <div v-if="argument.targets.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in argument.targets"
              :key="`${row.type}:${row.id}`"
              :href="targetHref(row)"
              :title="row.name || row.id"
              :kind="targetKind(row)"
              :meta="[row.verdict_label || row.verdict_id || ''].filter(Boolean)"
            />
          </div>
          <p v-else class="meta-row">{{ t('arguments.detail.noTargets') }}</p>
        </section>
        <section class="research-entity__section" aria-labelledby="prks-arg-sources-h">
          <PrksResearchSectionHead
            :title="t('arguments.detail.sources')"
            heading-id="prks-arg-sources-h"
            :count="argument.sources.length"
            :sub="t('arguments.detail.sourcesHelp')"
          />
          <div v-if="argument.sources.length" class="list-view prks-research-index">
            <template v-for="row in argument.sources" :key="row.passage_id || `${row.work_id}\n${row.pages}`">
              <PrksResearchRow
                :href="`#/works/${encodeURIComponent(row.work_id)}`"
                :title="row.work_title || row.work_id"
                :meta="[sourceAuthorsLabel(row), row.pages ? t('arguments.detail.pagesShort', { pages: row.pages }) : '', row.passage?.title ?? ''].filter(Boolean)"
              />
              <div v-if="row.passage" class="argument-source-quote" data-prks-role="argument-source-passage">
                <PassageQuote :quote="row.passage.quote" :name="passageName(row.passage)" />
                <PrksButton
                  v-if="canOpenPassagePage(row.passage)"
                  icon="book-open"
                  variant="ghost"
                  size="sm"
                  :aria-label="t('passages.goToNamed', { name: passageName(row.passage) })"
                  @click="openPassagePage(row.passage)"
                >
                  {{ t('passages.goTo') }}
                </PrksButton>
              </div>
            </template>
          </div>
          <p v-else class="meta-row">{{ t('arguments.detail.noSources') }}</p>
        </section>
        <section class="research-entity__section" aria-labelledby="prks-arg-resp-h">
          <PrksResearchSectionHead
            :title="t('arguments.detail.responses')"
            heading-id="prks-arg-resp-h"
            :count="argument.responses.length"
          />
          <div v-if="argument.responses.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in argument.responses"
              :key="row.id"
              :href="`#/arguments/${encodeURIComponent(row.id)}`"
              :title="row.name || row.id"
              :kind="row.kind === 'stance' ? t('arguments.kind.stance') : t('arguments.kind.argument')"
              :meta="[row.verdict_label || row.verdict_id || ''].filter(Boolean)"
            />
          </div>
          <p v-else class="meta-row">{{ t('arguments.detail.noResponses') }}</p>
        </section>
        <section class="research-entity__section" aria-labelledby="prks-arg-mentions-h">
          <PrksResearchSectionHead
            :title="t('arguments.detail.mentions')"
            heading-id="prks-arg-mentions-h"
            :count="argument.mentions.length"
          />
          <div v-if="argument.mentions.length" class="list-view prks-research-index">
            <PrksResearchRow
              v-for="row in argument.mentions"
              :key="row.work_id"
              :href="`#/works/${encodeURIComponent(row.work_id)}`"
              :title="row.title || row.work_id"
            />
          </div>
          <p v-else class="meta-row">{{ t('arguments.detail.noMentions') }}</p>
        </section>
        <ProjectReferencesSection target-type="argument" :target-id="argument.id" />
      </div>
      <form v-else-if="draft" id="prks-arg-form" class="prks-arg-form form-pane" @submit.prevent="onSave">
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.name')" for-id="prks-arg-name">
          <input id="prks-arg-name" v-model="draft.name" :disabled="actionBusy('save')" type="text" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
        </PrksField>
        <PrksChoiceGroup
          :id="`${domScope}-kind`"
          v-model="draft.kind"
          :label="t('arguments.form.kind')"
          :choices="kinds"
          :label-for="kindName"
          :disabled="actionBusy('save')"
        />
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('arguments.detail.mainText')" for-id="prks-arg-text">
          <textarea id="prks-arg-text" ref="mainText" v-model="draft.main_text" :disabled="actionBusy('save')" class="textarea-md" rows="6" :aria-labelledby="labelledBy" :aria-describedby="describedBy"></textarea>
          <HighlightInsert :text="draft.main_text" :name="t('arguments.detail.mainText')" :disabled="actionBusy('save')" />
        </PrksField>
        <div class="argument-relations" ref="targetSection">
          <div class="argument-relations__head">
            <h2>{{ t('arguments.detail.respondsTo') }}</h2>
            <PrksButton
              icon="plus"
              id="prks-arg-add-target"
              size="sm"
              :busy="actionBusy('add-target')"
              :disabled="actionBlocked('add-target')"
              :busy-label="t('common.status.adding')"
              @click="addTarget"
            >
              {{ t('arguments.form.addTarget') }}
            </PrksButton>
          </div>
          <div id="prks-arg-targets">
            <p v-if="!draft.targets.length" class="meta-row">{{ t('common.noneYet') }}</p>
            <div v-for="row in draft.targets" :key="row.rowKey" class="prks-arg-row">
              <PrksButton
                class="prks-arg-rel__pick"
                :id="`prks-arg-target-${row.rowKey}`"
                data-pick="target"
                :busy="actionBusy(`target:${row.rowKey}`)"
                :disabled="actionBlocked(`target:${row.rowKey}`)"
                :busy-label="t('common.status.choosing')"
                @click="repaintTarget(row)"
              >
                <span class="prks-research-row__kicker">{{ targetKindLabel(row) }}</span>
                <span>{{ row.name || row.id || t('arguments.form.choose') }}</span>
              </PrksButton>
              <PrksButton
                icon="x"
                :compact-label="t('common.action.remove')"
                variant="ghost"
                data-remove="target"
                :aria-describedby="`prks-arg-target-${row.rowKey}`"
                :disabled="actionBusy('save')"
                @click="removeRow('target', row.rowKey)"
              />
              <PrksChoiceGroup
                v-if="showVerdictButtons(row.initialVerdictId)"
                data-field="verdict"
                :id="`prks-arg-verdict-${row.rowKey}`"
                v-model="row.verdict_id"
                :choices="verdictIds"
                :label="t('arguments.form.verdict')"
                :label-for="verdictLabel"
                :described-by="`prks-arg-target-${row.rowKey}`"
                :disabled="actionBusy('save')"
              />
              <template v-else>
                <label class="form-field-label" :for="`prks-arg-verdict-${row.rowKey}`">{{ t('arguments.form.verdict') }}</label>
                <select
                  :id="`prks-arg-verdict-${row.rowKey}`"
                  v-model="row.verdict_id"
                  data-field="verdict"
                  :aria-describedby="`prks-arg-target-${row.rowKey}`"
                  :disabled="actionBusy('save')"
                  :aria-label="t('arguments.form.verdict')"
                >
                  <option v-for="choice in verdictChoices(row.initialVerdictId)" :key="choice.id" :value="choice.id">
                    {{ choice.label }}
                  </option>
                </select>
              </template>
            </div>
          </div>
        </div>
        <div ref="sourceSection" class="argument-relations argument-sources">
          <div class="argument-relations__head">
            <h2>{{ t('arguments.detail.sources') }}</h2>
            <PrksButton
              icon="plus"
              id="prks-arg-add-source"
              size="sm"
              :busy="actionBusy('add-source')"
              :disabled="actionBlocked('add-source')"
              :busy-label="t('common.status.adding')"
              @click="addSource"
            >
              {{ t('arguments.form.addSource') }}
            </PrksButton>
          </div>
          <p class="meta-row">{{ t('arguments.detail.sourcesHelp') }}</p>
          <div id="prks-arg-sources">
            <p v-if="!draft.sources.length" class="meta-row">{{ t('common.noneYet') }}</p>
            <div v-for="row in draft.sources" :key="row.rowKey" class="prks-arg-row">
              <PrksButton
                class="prks-arg-rel__pick"
                :id="`prks-arg-work-${row.rowKey}`"
                data-pick="source"
                :busy="actionBusy(`source:${row.rowKey}`)"
                :disabled="actionBlocked(`source:${row.rowKey}`)"
                :busy-label="t('common.status.choosing')"
                @click="repaintSource(row)"
              >
                <span>{{ row.work_title || row.work_id || t('arguments.form.chooseWork') }}</span>
                <span v-if="row.quote" class="argument-source-words">“{{ excerpt(row.quote, 90) }}”</span>
              </PrksButton>
              <label class="form-field-label" :for="`prks-arg-pages-${row.rowKey}`">{{ t('arguments.form.pages') }}</label>
              <input
                :id="`prks-arg-pages-${row.rowKey}`"
                v-model="row.pages"
                :disabled="actionBusy('save')"
                type="text"
                data-field="pages"
                :aria-describedby="`prks-arg-work-${row.rowKey}`"
                maxlength="100"
                :aria-label="t('arguments.form.pages')"
              >
              <PrksButton
                icon="x"
                :compact-label="t('common.action.remove')"
                variant="ghost"
                data-remove="source"
                :aria-describedby="`prks-arg-work-${row.rowKey}`"
                :disabled="actionBusy('save')"
                @click="removeRow('source', row.rowKey)"
              />
            </div>
          </div>
        </div>
        <p class="prks-arg-form__actions">
          <PrksButton icon="x" id="prks-arg-cancel" :disabled="actionBusy('save')" @click="onCancel">
            {{ t('common.action.cancel') }}
          </PrksButton>
          <PrksButton icon="check" type="submit" variant="primary" :disabled="actionBlocked('save')" :busy="actionBusy('save')" :busy-label="t('common.status.saving')">
            {{ t('common.action.save') }}
          </PrksButton>
        </p>
      </form>
    </template>
  </div>
</template>

<style scoped>
.argument-relations {
  display: grid;
  gap: var(--space-sm);
  min-width: 0;
}
.argument-relations__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--space-xs);
}
.argument-relations__head h2 { margin: 0; }
.argument-sources .prks-arg-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(7rem, 10rem) auto;
}
.argument-sources .form-field-label { margin: 0; }
.argument-source-quote {
  display: grid;
  justify-items: start;
  gap: var(--space-xs);
  padding: 0 var(--space-sm) var(--space-sm);
}
.argument-source-quote > :first-child { width: 100%; }
.argument-source-words { color: var(--text-secondary); }
.argument-sources [data-field="pages"] { width: 100%; }
@container argument-detail (max-width: 34rem) {
  .argument-sources .prks-arg-row {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
  .argument-sources [data-pick] { grid-column: 1 / 3; }
  .argument-sources [data-remove] {
    grid-column: 3;
    grid-row: 1;
  }
  .argument-sources [data-field="pages"] { grid-column: 2 / -1; }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .argument-relations [data-remove] { min-width: 44px; }
  .argument-sources [data-field="pages"] { font-size: max(1rem, 16px); }
}
</style>
