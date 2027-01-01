<script setup lang="ts">
/** The text that a user typed from the page, beside its picture. A text that is not saved stays while the pane shows other pages. */
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { PagesChanged, readPages, readTranscriptions, saveTranscription, TranscriptionChanged, TRANSCRIPTIONS_AT_ONCE, type PageTranscription, type PicturePage } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import { useConnected } from '../../components/use-connected'
import { newDomId } from '../../components/dom-id'
import { t, type LiveText } from '../../i18n'
import { useDetailEditLeave } from '../detail-edit-leave'
import { rankOn } from '../search/found-place'
import { matchParts } from '../search/found-text'
import { putPages } from './pages'

const props = defineProps<{
  workId: string
  pages: readonly PicturePage[]
  page: PicturePage
  number: number
  editable: boolean
  /** The panel is on the screen. */
  shown: boolean
  /** What the search found: the first of these that a page holds is shown. */
  found?: readonly string[] | null
}>()
const emit = defineEmits<{ open: [assetId: string] }>()

interface Text { readonly text: string; readonly revision: number }
/** `sent` holds the other texts that the server has or may have: of each save that runs or got no answer, or of somebody else. `clash` means that another text came first, and the user has to choose. */
interface Draft { text: string; was: string; revision: number; sent: readonly string[]; clash?: boolean; problem?: LiveText }

const root = ref<HTMLElement | null>(null)
const headingId = newDomId()
const fieldId = newDomId()
const problemId = newDomId()
const connected = useConnected()

const id = computed(() => props.page.asset_id)
const texts = reactive(new Map<string, Text>())
const drafts = reactive(new Map<string, Draft>())
const draft = computed(() => drafts.get(id.value))
const missing = (page: PicturePage) => page.transcription_revision > (texts.get(page.asset_id)?.revision ?? 0)
const typed = (one: Draft) => one.text.replace(/\r\n?/g, '\n').trim()
/** The server does not have this text, or may have another one. */
const changed = (one: Draft) => [one.was, ...one.sent].some((text) => text !== typed(one))
const text = computed(() => texts.get(id.value)?.text ?? '')

/** Texts that were not saved, of pages that are gone now. */
const orphans = ref<{ id: string; text: string }[]>([])
const leave = useDetailEditLeave(null, () => orphans.value.length > 0 || [...drafts.values()].some(changed), () => t('pictures.text.discard'))
watch([drafts, orphans], leave.sync)
watch(() => props.pages.map((page) => page.asset_id), (ids) => {
  for (const [assetId, one] of drafts) {
    if (ids.includes(assetId)) continue
    drafts.delete(assetId)
    if (changed(one)) orphans.value.push({ id: assetId, text: one.text })
  }
})
function forget(id: string): void {
  orphans.value = orphans.value.filter((one) => one.id !== id)
}

// Reading

const notRead = shallowRef<LiveText | null>(null)
const notFound = shallowRef<LiveText | null>(null)
const query = ref('')
const wanted = shallowRef(props.found ?? null)
const end = new AbortController()
let reading: Promise<void> | null = null
let finding: Promise<void> | null = null
/** Counts restored backups. Each can change the texts without a newer revision. */
let restored = 0
const stopListening = window.prksBrowserScope?.subscribe?.((event) => {
  if (event.type !== 'epoch') return
  restored += 1
  texts.clear()
  if (props.shown) void read()
})
const state = () => `${id.value} ${props.page.transcription_revision}`
const failure = (error: unknown) => (end.signal.aborted ? null : requestFailureText(error, () => t('pictures.text.notRead')))

function read(): Promise<void> {
  reading ??= readMissing().finally(() => { reading = null })
  return reading
}
/** The text of the page that is shown, which can change meanwhile. */
async function readMissing(): Promise<void> {
  notRead.value = null
  try {
    for (let asked = '', again = false; missing(props.page);) {
      const now = state()
      if (now !== asked) {
        again &&= asked === ''
        asked = now
        const before = restored
        const rows = await readTranscriptions(props.workId, [id.value], end.signal)
        if (before === restored) rows.forEach(keep)
        else asked = ''
      } else if (!again) {
        // This page can be gone from the file.
        putPages(props.workId, await readPages(props.workId))
        await nextTick()
        again = true
        asked = ''
      } else {
        notRead.value = () => t('pictures.text.notRead')
        return
      }
    }
  } catch (error) {
    notRead.value = failure(error)
  }
}
function keep({ asset_id: assetId, text: own, revision }: PageTranscription): void {
  if (revision >= (texts.get(assetId)?.revision ?? 0)) texts.set(assetId, { text: own, revision })
}

function find(): Promise<void> {
  finding ??= findWanted().finally(() => { finding = null })
  return finding
}
/** Keeps only the text that it opens: all of them together can be very long. */
async function findWanted(): Promise<void> {
  notFound.value = null
  const before = restored
  let best: { readonly row: PageTranscription; readonly rank: number; readonly text: string } | null = null
  try {
    for (let rest = props.pages.filter((page) => page.transcription_revision).map((page) => page.asset_id); rest.length && best?.rank !== 0;) {
      const asked = rest.slice(0, TRANSCRIPTIONS_AT_ONCE)
      const rows = await readTranscriptions(props.workId, asked, end.signal)
      for (const row of rows) {
        const found = rankOn(row.text, wanted.value!)
        if (found && (!best || found.rank < best.rank)) best = { row, ...found }
      }
      rest = rest.slice(rows.length ? rest.indexOf(rows.at(-1)!.asset_id) + 1 : asked.length)
    }
  } catch (error) {
    notFound.value = failure(error)
    return
  }
  wanted.value = null
  if (!best) return
  if (before === restored) keep(best.row)
  query.value = best.text
  emit('open', best.row.asset_id)
  void nextTick(() => {
    const marks = [...root.value?.querySelectorAll('mark') ?? []]
    // Its words can also stand alone before the place where they stand together.
    const ranks = marks.map((mark) => rankOn(mark.textContent, [query.value])?.rank ?? Infinity)
    marks[ranks.indexOf(Math.min(...ranks))]?.scrollIntoView?.({ block: 'center' })
  })
}
function load(): void {
  void read()
  if (wanted.value) void find()
}
watch([() => props.shown, state], ([shown]) => {
  if (shown) load()
}, { immediate: true })
watch(connected, (now) => { if (now && (notRead.value || notFound.value)) load() })
onBeforeUnmount(() => { end.abort(); stopListening?.() })
/** What could not be read, while it is still of use. */
const unread = computed(() => (missing(props.page) ? notRead.value : null) ?? notFound.value)

const parts = computed(() => (query.value ? matchParts(text.value, query.value, true) : [{ text: text.value, hit: false }]))

// Writing

const busy = ref(false)
const problem = computed(() => draft.value?.problem ?? null)
/** The text that came first. It can be replaced again before the user chooses. */
const clash = computed(() => (draft.value?.clash ? texts.get(id.value) ?? null : null))

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}

async function write(): Promise<void> {
  query.value = ''
  // Typing over a text that this page did not show would replace it.
  if (!draft.value && missing(props.page)) await read()
  if (!draft.value && !missing(props.page)) drafts.set(id.value, { text: text.value, was: text.value, revision: texts.get(id.value)?.revision ?? 0, sent: [] })
  void focus('textarea')
}

async function save(): Promise<void> {
  const [assetId, one] = [id.value, draft.value]
  if (!one || busy.value) return
  busy.value = true
  one.problem = undefined
  const [sent, before] = [typed(one), one.sent]
  one.sent = [...before, sent]
  try {
    const pages = await saveTranscription(assetId, sent, one.revision)
    const revision = pages.find((page) => page.asset_id === assetId)?.transcription_revision ?? 0
    // Another revision, or a newer text here: somebody has replaced it already.
    if (revision <= one.revision + 1 && revision >= (texts.get(assetId)?.revision ?? 0)) texts.set(assetId, { text: sent, revision })
    one.clash = false
    one.sent = []
    // What was typed during the request stays in the field.
    if (typed(one) === sent) drafts.delete(assetId)
    else Object.assign(one, { was: sent, revision })
    putPages(props.workId, pages)
    window.prksOfflineMarkEntityChanged?.('work', props.workId, { refill: true })
    if (assetId === id.value && !drafts.has(assetId)) void focus('[data-transcribe]')
  } catch (error) {
    if (error instanceof TranscriptionChanged) {
      if (error.revision >= (texts.get(assetId)?.revision ?? 0)) texts.set(assetId, { text: error.text, revision: error.revision })
      one.clash = true
      one.sent = [error.text]
    } else if (error instanceof PagesChanged || (error instanceof PrksApiError && error.status >= 400 && error.status < 500)) one.sent = before
    // PRKS can have saved it: the copy on the device is not sure any more.
    else window.prksOfflineMarkEntityChanged?.('work', props.workId, { refill: true })
    if (error instanceof PagesChanged) putPages(props.workId, error.now)
    else one.problem = requestFailureText(error, () => t('pictures.text.notSaved'))
  } finally {
    busy.value = false
  }
}
function keepMine(): void {
  Object.assign(draft.value!, { was: clash.value!.text, revision: clash.value!.revision, clash: false })
  void save()
}
async function cancel(): Promise<void> {
  const [assetId, one] = [id.value, draft.value]
  if (one && changed(one) && !(await window.prksConfirmUnsavedRouteLeave?.({ message: t('pictures.text.discard') }))) return
  drop(assetId)
}
function drop(assetId: string): void {
  drafts.delete(assetId)
  if (assetId !== id.value) return
  void focus('[data-transcribe]')
}

defineExpose({ write })
</script>

<template>
  <section ref="root" class="page-text" :aria-labelledby="headingId">
    <h2 :id="headingId" class="page-text__heading">{{ t('pictures.text.title', { page: number }) }}</h2>
    <div v-for="one in orphans" :key="one.id" class="page-text__clash" role="alert" data-transcription-orphan>
      <p class="prks-status prks-status--danger">{{ t('pictures.text.pageGone') }}</p>
      <blockquote class="page-text__other" dir="auto">{{ one.text }}</blockquote>
      <PrksButton size="sm" variant="ghost" @click="forget(one.id)">{{ t('pictures.region.forget') }}</PrksButton>
    </div>
    <form v-if="editable && draft" class="page-text__form" @submit.prevent="save">
      <label :for="fieldId" class="prks-sr-only">{{ t('pictures.text.title', { page: number }) }}</label>
      <textarea :id="fieldId" v-model="draft.text" class="prks-textarea page-text__field" rows="12" maxlength="100000" dir="auto" :aria-describedby="problem || clash ? problemId : undefined"></textarea>
      <div v-if="clash" :id="problemId" class="page-text__clash" role="alert" data-transcription-clash>
        <p class="prks-status prks-status--danger">{{ t('pictures.text.changed') }}</p>
        <blockquote class="page-text__other" dir="auto">{{ clash.text || t('pictures.text.empty') }}</blockquote>
        <PrksButton size="sm" :busy="busy" @click="keepMine">{{ t('pictures.text.keepMine') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" :disabled="busy" @click="drop(id)">{{ t('pictures.text.takeTheirs') }}</PrksButton>
      </div>
      <p v-else-if="problem" :id="problemId" class="prks-status prks-status--danger" role="alert">{{ problem() }}</p>
      <div v-if="!clash" class="page-text__actions">
        <PrksButton size="sm" type="submit" variant="primary" :busy="busy">{{ t('common.action.save') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" :disabled="busy" @click="cancel">{{ t('common.action.cancel') }}</PrksButton>
      </div>
    </form>
    <template v-else>
      <p v-if="unread" class="prks-status prks-status--danger page-text__actions" role="alert">
        {{ unread() }}
        <PrksButton size="sm" @click="load">{{ t('common.action.retry') }}</PrksButton>
      </p>
      <p v-else-if="missing(page)" class="meta-row" role="status">{{ t('common.status.loading') }}</p>
      <p v-else-if="!text" class="meta-row">{{ t('pictures.text.none') }}</p>
      <p v-if="text" class="page-text__text" dir="auto" data-transcription><template v-for="(part, at) in parts" :key="at"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></p>
      <div v-if="editable" class="page-text__actions" data-prks-edit>
        <PrksButton size="sm" icon="pencil" data-transcribe @click="write">{{ text ? t('pictures.text.edit') : t('pictures.text.write') }}</PrksButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
.page-text { display: grid; gap: var(--space-sm); }
.page-text p { margin: 0; }
.page-text__heading { margin: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
.page-text__form { display: grid; gap: var(--space-sm); }
.page-text__field { width: 100%; box-sizing: border-box; font-size: var(--text-md); line-height: 1.6; resize: vertical; }
.page-text__text { font-size: var(--text-md); line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; }
.page-text__actions, .page-text__clash { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.page-text__clash p { flex: 1 1 100%; }
.page-text__other { flex: 1 1 100%; max-height: 10rem; margin: 0; padding: var(--space-xs) var(--space-sm); overflow-y: auto; border-inline-start: 2px solid var(--border-strong); color: var(--text-secondary); overflow-wrap: anywhere; white-space: pre-wrap; }
mark { background: var(--search-mark); color: var(--text-primary); }
</style>
