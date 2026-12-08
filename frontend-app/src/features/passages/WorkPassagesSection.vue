<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import type { ProjectReference } from '../../api/projects'
import { passageLabel, passagePlace } from '../projects/picker'
import { countLinkingProjects, moveLinksToCorrection, passageLinks } from '../projects/records'
import { linkRoleLabel } from '../projects/view'
import { currentReference, excerpt, pageReference, passageName, refusalMessage, type PassageRow } from './model'
import {
  captureRegion,
  correctionOf,
  deletePassage,
  discardRefused,
  panelShows,
  readWorkPassages,
  refusedOf,
  saveTitle,
  setCorrection,
  showPage,
  unsettledOf,
  watchQueue,
  watchSources,
  type RefusedCapture,
  type TitleBase,
} from './records'

/**
 * "Passages" in the Work panel: the Passages on the Work's files and the
 * captures that wait for the server.
 */
const props = defineProps<{
  workId: string
  ownerTabId: string
  ownerGeneration: number
  /** The file the owning pane's reader shows: a Passage can be captured on it and its pages shown. Empty without a PDF. */
  pdfAssetId: string
  workTitle?: string
}>()

const TITLE_MAX = 240

const rows = ref<PassageRow[]>([])
const unread = ref(false)
const refused = ref<RefusedCapture[]>([])
/** The Passage that the reader's next capture corrects. The reader owns it. */
const correcting = ref('')
const picking = ref(false)
const regionFailure = ref('')
const copied = ref<{ id: string; ok: boolean } | null>(null)
const editing = ref<string | null>(null)
const draft = ref('')
const busy = ref<string | null>(null)
const failure = ref<{ id: string; message: string } | null>(null)
const titleField = ref<HTMLInputElement[]>([])
/** The links of a corrected Passage that the researcher chooses to move to a correction. */
const moving = ref<{ id: string; links: ProjectReference[]; chosen: string[]; to: string } | null>(null)
const moved = ref<{ id: string; message: string } | null>(null)

let held: PassageRow[] | null = null
let waiting: string[] = []
let reads = 0
/** A whole read is due until one shows: a later queue change must not replace it with the held list. */
let owed = true
let stop: (() => void) | null = null
let mounted = true
let base: TitleBase | null = null

/** A dialog or an editor that outlives the panel's Work must not write. */
function owned(workId: string): boolean {
  return mounted && workId === props.workId && panelShows(props.ownerTabId, props.ownerGeneration, workId)
}

/** Reads the list again when it was never read or when the server answered one of the Work's operations. */
async function refresh(full: boolean): Promise<void> {
  if (full) owed = true
  const mine = ++reads
  const workId = props.workId
  const whole = owed || held === null
  let answer = await readWorkPassages(workId, whole ? undefined : (held ?? undefined))
  if (mine !== reads) return
  const now = unsettledOf(answer.operations, workId)
  if (!whole && waiting.some((id) => !now.includes(id))) {
    answer = await readWorkPassages(workId)
    if (mine !== reads) return
  }
  if (whole && !answer.unread) owed = false
  held = answer.read
  waiting = unsettledOf(answer.operations, workId)
  rows.value = answer.rows
  unread.value = answer.unread
  refused.value = refusedOf(answer.operations, workId)
  let target = correctionOf(props.ownerTabId, props.ownerGeneration, workId)
  // The row holds the only Cancel: a correction of a Passage that left the list could not be ended.
  if (target && !answer.unread && !answer.rows.some((row) => row.id === target)) {
    setCorrection(props.ownerTabId, props.ownerGeneration, workId, props.pdfAssetId, null)
    target = correctionOf(props.ownerTabId, props.ownerGeneration, workId)
  }
  correcting.value = target
  if (editing.value && !answer.rows.some((row) => row.id === editing.value)) editing.value = null
  if (moving.value && !answer.unread && !answer.rows.some((row) => row.id === moving.value?.id)) moving.value = null
}

onMounted(() => {
  const stopQueue = watchQueue((answered) => void refresh(answered))
  const stopSources = watchSources(() => props.workId, () => void refresh(true))
  stop = () => {
    stopQueue()
    stopSources()
  }
  void refresh(true)
})

watch(
  () => props.workId,
  () => {
    held = null
    waiting = []
    rows.value = []
    refused.value = []
    correcting.value = ''
    copied.value = null
    editing.value = null
    failure.value = null
    moving.value = null
    moved.value = null
    void refresh(true)
  },
)

onBeforeUnmount(() => {
  mounted = false
  reads += 1
  stop?.()
})

const visible = computed(() => rows.value.length > 0 || refused.value.length > 0 || props.pdfAssetId !== '')
const headingId = computed(() => `prks-work-passages-h-${props.ownerTabId}`)

function meta(row: PassageRow): string[] {
  const parts = [pageReference(row)]
  const now = currentReference(row)
  if (now) parts.push(now)
  if (row.capture_method === 'transcription') parts.push(t('passages.transcription'))
  if (row.source_state === 'replaced') parts.push(t('passages.replaced'))
  if (row.corrects_passage_id) parts.push(t('passages.corrects'))
  if (row.corrected_by?.length) parts.push(t('passages.corrected'))
  if (row.pending) parts.push(t('passages.waiting'))
  return parts
}

async function pickRegion(): Promise<void> {
  if (picking.value) return
  picking.value = true
  regionFailure.value = ''
  try {
    const outcome = await captureRegion(props.ownerTabId, props.ownerGeneration, props.workId, props.pdfAssetId)
    if (mounted && outcome === 'unavailable') regionFailure.value = t('passages.notShown')
  } finally {
    picking.value = false
  }
}

function reason(capture: RefusedCapture): string {
  if (capture.code === 'SOURCE_CHANGED') return t('passages.refused.sourceChanged')
  if (capture.code === 'ANNOTATION_NOT_FOUND') return t('passages.refused.annotationGone')
  if (capture.code === 'PAGE_OUT_OF_RANGE') return t('passages.refused.pageGone')
  if (capture.code.startsWith('SOURCE_')) return t('passages.refused.sourceGone')
  return t('passages.refused.other')
}

async function copyRefused(capture: RefusedCapture): Promise<void> {
  try {
    if (!window.prksCopyTextToClipboard) throw new Error('clipboard unavailable')
    await window.prksCopyTextToClipboard(capture.quote)
    copied.value = { id: capture.opId, ok: true }
  } catch {
    copied.value = { id: capture.opId, ok: false }
  }
}

async function discard(capture: RefusedCapture): Promise<void> {
  if (busy.value || !window.prksConfirmDestructive) return
  const workId = props.workId
  const confirmed = await window.prksConfirmDestructive({
    title: t('passages.refused.discardDialog.title'),
    message: t('passages.refused.discardDialog.message', { quote: excerpt(capture.quote, 120) }),
    confirmLabel: t('passages.refused.discardDialog.confirm'),
  })
  if (!confirmed || !owned(workId)) return
  busy.value = capture.opId
  try {
    await discardRefused(capture.opId)
  } catch {
    // The capture left the queue in another tab: the read below shows what the queue holds.
  } finally {
    busy.value = null
  }
  if (owned(workId)) await refresh(false)
}

function goTo(row: PassageRow): void {
  const shown = showPage(props.ownerTabId, props.ownerGeneration, props.workId, row)
  failure.value = shown ? null : { id: row.id, message: t('passages.notShown') }
}

function correct(row: PassageRow | null, target: PassageRow): void {
  const held = setCorrection(props.ownerTabId, props.ownerGeneration, props.workId, target.asset_id, row)
  correcting.value = correctionOf(props.ownerTabId, props.ownerGeneration, props.workId)
  failure.value = held ? null : { id: target.id, message: t('passages.notShown') }
}

async function startEdit(row: PassageRow): Promise<void> {
  editing.value = row.id
  draft.value = row.title
  base = { title: row.title, revision: row.revision }
  failure.value = null
  await nextTick()
  titleField.value[0]?.focus()
}

function cancelEdit(): void {
  editing.value = null
  failure.value = null
}

async function save(row: PassageRow): Promise<void> {
  const workId = props.workId
  if (busy.value || !base || !owned(workId)) return
  busy.value = row.id
  failure.value = null
  try {
    await saveTitle(row.id, draft.value, base, workId)
    if (editing.value === row.id) editing.value = null
  } catch (error) {
    failure.value = { id: row.id, message: refusalMessage(error, 'passages.notSaved') }
  } finally {
    busy.value = null
  }
}

function correctionsOf(row: PassageRow): PassageRow[] {
  return (row.corrected_by ?? []).flatMap((id) => rows.value.filter((other) => other.id === id))
}

async function chooseLinks(row: PassageRow): Promise<void> {
  const workId = props.workId
  if (busy.value) return
  busy.value = row.id
  failure.value = null
  moved.value = null
  moving.value = null
  let links: ProjectReference[] | null
  try {
    links = await passageLinks(row.id, row.pending === true)
  } catch {
    links = null
  } finally {
    busy.value = null
  }
  if (!owned(workId)) return
  const to = correctionsOf(row)[0]
  if (links === null) moved.value = { id: row.id, message: t('passages.moveLinks.unread') }
  else if (!links.length || !to) moved.value = { id: row.id, message: t('passages.moveLinks.none') }
  else moving.value = { id: row.id, links, chosen: [], to: to.id }
}

async function moveLinks(row: PassageRow): Promise<void> {
  const workId = props.workId
  const choice = moving.value
  const to = rows.value.find((other) => other.id === choice?.to)
  if (busy.value || !choice || !to || !choice.chosen.length || !owned(workId)) return
  busy.value = row.id
  try {
    const links = choice.links.filter((link) => choice.chosen.includes(link.link_id))
    await moveLinksToCorrection(links, to.id, {
      label: passageLabel(to), kind: null, passage: passagePlace(to, props.workTitle ?? ''),
    })
    moving.value = null
    moved.value = { id: row.id, message: t('passages.moveLinks.done', { count: links.length }) }
  } catch {
    failure.value = { id: row.id, message: t('passages.moveLinks.failed') }
  } finally {
    busy.value = null
  }
}

function linkName(link: ProjectReference): string {
  return [link.project_title, link.question_statement, linkRoleLabel(link.role)].filter(Boolean).join(' · ')
}

/** The delete confirmation names how many Research Projects lose a link; without a server answer it says that links go too. */
async function deleteMessage(row: PassageRow): Promise<string> {
  const quote = excerpt(row.quote, 120)
  let projects: number | null
  try {
    projects = await countLinkingProjects('passage', row.id)
  } catch {
    projects = null
  }
  if (projects === null) return t('passages.deleteDialog.messageLinksUnknown', { quote })
  return projects
    ? t('passages.deleteDialog.messageLinked', { quote, count: projects })
    : t('passages.deleteDialog.message', { quote })
}

async function remove(row: PassageRow): Promise<void> {
  if (busy.value || !window.prksConfirmDestructive) return
  const workId = props.workId
  const message = await deleteMessage(row)
  if (!owned(workId)) return
  const confirmed = await window.prksConfirmDestructive({
    title: t('passages.deleteDialog.title'),
    message,
    confirmLabel: t('passages.deleteDialog.confirm'),
  })
  if (!confirmed || !owned(workId)) return
  busy.value = row.id
  failure.value = null
  try {
    await deletePassage(row, workId)
  } catch (error) {
    failure.value = { id: row.id, message: refusalMessage(error, 'passages.notDeleted') }
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div v-if="visible" class="doc-meta-card" data-prks-work-passages>
    <div class="card-heading-row card-heading-row--wrap">
      <h3 :id="headingId">{{ t('passages.title') }}</h3>
      <PrksButton
        v-if="pdfAssetId"
        variant="ghost"
        size="sm"
        data-prks-role="work-passage-region"
        :disabled="picking"
        @click="pickRegion"
      >
        {{ t('passages.region.action') }}
      </PrksButton>
    </div>
    <PrksInlineMessage v-if="picking" status>{{ t('passages.region.picking') }}</PrksInlineMessage>
    <PrksInlineMessage v-if="regionFailure" tone="error" status>{{ regionFailure }}</PrksInlineMessage>
    <PrksInlineMessage v-if="unread" tone="warning">{{ t('passages.unread') }}</PrksInlineMessage>
    <ul v-if="refused.length" class="prks-work-passages" :aria-label="t('passages.refused.title')">
      <li v-for="capture in refused" :key="capture.opId" class="prks-work-passages__row" data-prks-role="work-passage-refused">
        <PrksInlineMessage tone="warning">{{ reason(capture) }}</PrksInlineMessage>
        <blockquote class="prks-work-passages__quote">{{ excerpt(capture.quote, 280) }}</blockquote>
        <p class="meta-row prks-work-passages__meta">{{ t('passages.pdfPage', { page: capture.pageIndex + 1 }) }}</p>
        <div class="prks-work-passages__actions">
          <PrksButton variant="ghost" size="sm" data-prks-role="work-passage-refused-copy" @click="copyRefused(capture)">
            {{ t('passages.refused.copy') }}
          </PrksButton>
          <PrksButton
            variant="quiet-danger"
            size="sm"
            data-prks-role="work-passage-refused-discard"
            :disabled="busy === capture.opId"
            @click="discard(capture)"
          >
            {{ t('passages.refused.discard') }}
          </PrksButton>
        </div>
        <PrksInlineMessage v-if="copied && copied.id === capture.opId" :tone="copied.ok ? 'neutral' : 'error'" status>
          {{ copied.ok ? t('passages.refused.copied') : t('passages.refused.notCopied') }}
        </PrksInlineMessage>
      </li>
    </ul>
    <p v-if="rows.length === 0 && refused.length === 0 && !unread" class="meta-row">{{ t('passages.hint') }}</p>
    <ul v-if="rows.length" class="prks-work-passages" :aria-labelledby="headingId">
      <li v-for="row in rows" :key="row.id" class="prks-work-passages__row" data-prks-role="work-passage">
        <p v-if="row.title && editing !== row.id" class="prks-work-passages__title">{{ row.title }}</p>
        <blockquote class="prks-work-passages__quote">{{ excerpt(row.quote, 280) }}</blockquote>
        <p class="meta-row prks-work-passages__meta">{{ meta(row).join(' · ') }}</p>
        <form v-if="editing === row.id" class="prks-work-passages__edit" @submit.prevent="save(row)">
          <label class="meta-row" :for="`prks-passage-title-${row.id}`">{{ t('passages.titleLabel') }}</label>
          <input
            :id="`prks-passage-title-${row.id}`"
            ref="titleField"
            v-model="draft"
            class="prks-input"
            type="text"
            :maxlength="TITLE_MAX"
            autocomplete="off"
            @keydown.esc.stop.prevent="cancelEdit"
          />
          <div class="prks-work-passages__actions">
            <PrksButton variant="primary" size="sm" type="submit" :busy="busy === row.id" :busy-label="t('passages.saving')">
              {{ t('passages.save') }}
            </PrksButton>
            <PrksButton variant="ghost" size="sm" :disabled="busy === row.id" @click="cancelEdit">
              {{ t('passages.cancel') }}
            </PrksButton>
          </div>
        </form>
        <div v-else class="prks-work-passages__actions">
          <PrksButton
            v-if="row.asset_id === pdfAssetId && row.source_state === 'current'"
            variant="ghost"
            size="sm"
            :aria-label="t('passages.goToNamed', { name: passageName(row) })"
            @click="goTo(row)"
          >
            {{ t('passages.goTo') }}
          </PrksButton>
          <PrksButton
            v-if="row.asset_id === pdfAssetId && correcting !== row.id"
            variant="ghost"
            size="sm"
            :aria-label="t('passages.correctNamed', { name: passageName(row) })"
            @click="correct(row, row)"
          >
            {{ t('passages.correct') }}
          </PrksButton>
          <PrksButton
            v-if="correctionsOf(row).length"
            variant="ghost"
            size="sm"
            data-prks-role="work-passage-move-links"
            :busy="busy === row.id && !moving"
            :busy-label="t('passages.moveLinks.reading')"
            :aria-label="t('passages.moveLinks.actionNamed', { name: passageName(row) })"
            @click="chooseLinks(row)"
          >
            {{ t('passages.moveLinks.action') }}
          </PrksButton>
          <PrksButton
            variant="ghost"
            size="sm"
            :aria-label="t('passages.renameNamed', { name: passageName(row) })"
            @click="startEdit(row)"
          >
            {{ t('passages.rename') }}
          </PrksButton>
          <PrksButton
            variant="quiet-danger"
            size="sm"
            :disabled="busy === row.id"
            :aria-label="t('passages.deleteNamed', { name: passageName(row) })"
            @click="remove(row)"
          >
            {{ t('passages.delete') }}
          </PrksButton>
        </div>
        <form
          v-if="moving && moving.id === row.id"
          class="prks-work-passages__edit"
          data-prks-role="work-passage-move"
          @submit.prevent="moveLinks(row)"
        >
          <p class="meta-row">
            {{ t('passages.moveLinks.intro', { name: passageLabel(correctionsOf(row).find((to) => to.id === moving?.to) ?? row) }) }}
          </p>
          <template v-if="correctionsOf(row).length > 1">
            <label class="meta-row" :for="`prks-passage-move-to-${row.id}`">{{ t('passages.moveLinks.to') }}</label>
            <select :id="`prks-passage-move-to-${row.id}`" v-model="moving.to" class="prks-input" data-prks-role="work-passage-move-to">
              <option v-for="to in correctionsOf(row)" :key="to.id" :value="to.id">{{ passageLabel(to) }}</option>
            </select>
          </template>
          <label v-for="link in moving.links" :key="link.link_id" class="prks-work-passages__choice" data-prks-role="work-passage-move-choice">
            <input v-model="moving.chosen" type="checkbox" :value="link.link_id" />
            <span>{{ linkName(link) }}</span>
          </label>
          <div class="prks-work-passages__actions">
            <PrksButton
              variant="primary"
              size="sm"
              type="submit"
              data-prks-role="work-passage-move-confirm"
              :disabled="!moving.chosen.length"
              :busy="busy === row.id"
              :busy-label="t('passages.moveLinks.moving')"
            >
              {{ t('passages.moveLinks.confirm') }}
            </PrksButton>
            <PrksButton
              variant="ghost"
              size="sm"
              data-prks-role="work-passage-move-cancel"
              :disabled="busy === row.id"
              @click="moving = null"
            >
              {{ t('passages.cancel') }}
            </PrksButton>
          </div>
        </form>
        <PrksInlineMessage v-if="moved && moved.id === row.id" status>{{ moved.message }}</PrksInlineMessage>
        <div v-if="correcting === row.id" class="prks-work-passages__correction">
          <PrksInlineMessage status>{{ t('passages.correcting') }}</PrksInlineMessage>
          <PrksButton variant="ghost" size="sm" data-prks-role="work-passage-correction-cancel" @click="correct(null, row)">
            {{ t('passages.cancel') }}
          </PrksButton>
        </div>
        <PrksInlineMessage v-if="failure && failure.id === row.id" tone="error" status>{{ failure.message }}</PrksInlineMessage>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.prks-work-passages {
  list-style: none;
  margin: 0;
  padding: 0;
}

.prks-work-passages__row {
  padding: var(--space-sm) 0;
  border-top: 1px solid var(--border);
}

.prks-work-passages__title {
  margin: 0 0 var(--space-xs);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.prks-work-passages__quote {
  margin: 0;
  padding-left: var(--space-sm);
  border-left: 2px solid var(--border);
  overflow-wrap: anywhere;
}

.prks-work-passages__meta {
  margin: var(--space-xs) 0 0;
}

.prks-work-passages__edit {
  display: grid;
  gap: var(--space-xs);
  margin-top: var(--space-xs);
}

.prks-work-passages__choice {
  display: flex;
  gap: var(--space-xs);
  align-items: baseline;
  overflow-wrap: anywhere;
}

.prks-work-passages__correction {
  display: grid;
  gap: var(--space-xs);
  justify-items: start;
  margin-top: var(--space-xs);
}

.prks-work-passages__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
  margin-top: var(--space-xs);
}
</style>
