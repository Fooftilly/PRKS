<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import {
  deleteTranscript, newTranscriptId, readTranscript, saveTranscript, TranscriptChanged,
  type Recording, type Transcript, type TranscriptCue, type TranscriptName,
} from '../../api/recordings'
import { requestFailureText } from '../../api/failure-text'
import PrksButton from '../../components/PrksButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { newDomId } from '../../components/dom-id'
import { t, type LiveText } from '../../i18n'
import { keyHas, nameFilterKey, nameMatches } from '../name-filter'
import { clock } from '../places/place'
import { useDetailEditLeave } from '../detail-edit-leave'
import { holdsPhrase, matchParts } from '../search/found-text'
import { takeState } from './recordings'
import { spanFinder, wholeText } from './transcript-find'
import { cueAt, languageOf, readTranscriptFile, type TranscriptProblem } from './transcript-file'

const props = defineProps<{
  workId: string
  assetId: string
  recording: Recording
  /** Seconds. */
  time: number
  found?: readonly string[] | null
}>()
const emit = defineEmits<{ play: [time: number] }>()

const PROBLEMS: Record<TranscriptProblem, LiveText> = {
  kind: () => t('sound.transcript.wrongKind'),
  letters: () => t('sound.transcript.badLetters'),
  empty: () => t('sound.transcript.empty'),
  long: () => t('sound.transcript.tooLong'),
}

const headingId = newDomId()
const findId = newDomId()
const root = ref<HTMLElement | null>(null)
const list = ref<HTMLElement | null>(null)
const picker = ref<HTMLInputElement | null>(null)

const names = computed(() => props.recording.transcripts)
const chosen = ref(names.value[0]?.id ?? '')
const shown = computed(() => names.value.find(({ id }) => id === chosen.value) ?? names.value[0] ?? null)
const read = shallowRef<Transcript | null>(null)
/** Another pane can change the transcript: words and revision must belong together. */
const isRead = (one: TranscriptName | null) => !!one && read.value?.id === one.id && read.value.revision === one.revision
const cues = computed(() => (isRead(shown.value) ? read.value!.cues : []))
const lang = computed(() => languageOf(shown.value?.name ?? ''))

const query = ref('')
/** Texts of the search that wait for the transcript. */
let wanted = props.found ?? null
/** Those texts again, after one of the transcripts could not be read. */
let unsure: typeof wanted = null
const busy = ref(false)
const problem = ref<LiveText | null>(null)
const notRead = ref<LiveText | null>(null)
const deleted = ref<Transcript | null>(null)
interface Upload {
  readonly id: string
  readonly name: string
  readonly cues: readonly TranscriptCue[]
  readonly revision: number | null
  readonly failed?: true
  /** The transcript that it should replace is another one now. */
  readonly apart?: true
}
/** The files that the server did not confirm. It may have them: only the same request is safe to send again. */
const unsaved = shallowRef<readonly Upload[]>([])

/** The chosen file, until its words are read. */
const opening = shallowRef<File | null>(null)
/** A file is read or a change is sent: the next one waits. */
const working = computed(() => busy.value || !!opening.value)

const leave = useDetailEditLeave(null, () => unsaved.value.length > 0 || !!opening.value, () => t('sound.transcript.discard'))
watch([unsaved, opening], leave.sync)

// -- reading ----------------------------------------------------------------------------

let reading = new AbortController()
async function open(): Promise<void> {
  reading.abort()
  const wants = shown.value
  if (!unsure) notRead.value = null
  if (!wants || (isRead(wants) && !wanted)) return
  notRead.value = null
  unsure = null
  const { signal } = reading = new AbortController()
  /** Which text of the search it holds: the first ones say more. */
  const rank = (one: Transcript) => {
    const text = wholeText(one.cues)
    const key = nameFilterKey(text)
    for (const [at, words] of (wanted ?? []).entries()) {
      if (holdsPhrase(text, words)) return 3 * at
      // Inside other words, then in another order.
      if (keyHas(key, nameFilterKey(words))) return 3 * at + 1
      if (one.cues.some((cue) => nameMatches(cue.text, words))) return 3 * at + 2
    }
    return Infinity
  }
  try {
    let answer = await readTranscript(props.assetId, wants.id, signal)
    let best = rank(answer)
    let missed = false
    // The search does not tell which transcript has its words.
    for (const { id } of wanted ? names.value.filter((one) => one.id !== wants.id) : []) {
      if (!best || signal.aborted) break
      const other = await readTranscript(props.assetId, id, signal).catch(() => null)
      missed ||= !other
      if (other && rank(other) < best) [answer, best] = [other, rank(other)]
    }
    if (signal.aborted) return
    const words = wanted?.[Math.floor(best / 3)]
    if (missed && best) {
      unsure = wanted
      notRead.value = () => t('sound.transcript.notAllRead')
    }
    wanted = null
    read.value = answer
    query.value = words ?? query.value
    chosen.value = answer.id
    // Somebody replaced it after this page read the file.
    const listed = names.value.find(({ id }) => id === answer.id)
    if (listed && listed.revision < answer.revision) Object.assign(listed, { name: answer.name, revision: answer.revision })
    if (!words) return
    // The new choice calls `open` again, which must not end this one.
    reading = new AbortController()
    await nextTick()
    // Many marks can stand above it.
    root.value?.scrollIntoView?.({ block: 'nearest' })
  } catch (error) {
    if (!signal.aborted) notRead.value = requestFailureText(error, () => t('sound.transcript.notRead'))
  }
}
watch(() => `${shown.value?.id} ${shown.value?.revision}`, () => { void open() }, { immediate: true })
onBeforeUnmount(() => {
  reading.abort()
  opening.value = null
})

function retry(): void {
  wanted = unsure ?? wanted
  void open()
}

function choice(id: string): void {
  wanted = unsure = null
  chosen.value = id
}

// -- the list ---------------------------------------------------------------------------

const search = computed(() => query.value.trim())
const spansOf = computed(() => spanFinder(cues.value))
const rows = computed(() => {
  const all = cues.value.map((cue, at) => ({ cue, at }))
  if (!search.value) return all
  const spans = spansOf.value(search.value)
  return all.filter(({ cue, at }) => spans.has(at) || nameMatches(cue.text, search.value) || holdsPhrase(cue.text, search.value))
})
const now = computed(() => cueAt(cues.value, props.time))

const rowOf = (at: number) => list.value?.querySelector<HTMLElement>(`[data-cue="${at}"]`) ?? null
function inView(row: HTMLElement): boolean {
  const [box, own] = [list.value!.getBoundingClientRect(), row.getBoundingClientRect()]
  return own.bottom > box.top && own.top < box.bottom
}
/** Scrolls the list only, and not the page. */
function showRow(at: number): void {
  const row = rowOf(at)
  if (!row) return
  const [box, own] = [list.value!.getBoundingClientRect(), row.getBoundingClientRect()]
  list.value!.scrollTop += own.top - box.top - (box.height - own.height) / 2
}
// The list follows the sound until the user scrolls the present part out of sight.
watch(now, (at, before) => {
  const row = rowOf(before)
  if ((before < 0 && !search.value) || (row && inView(row))) void nextTick(() => showRow(at))
})
watch([read, search], () => {
  if (!search.value) void nextTick(() => showRow(now.value))
}, { flush: 'post' })

function play(cue: TranscriptCue): void {
  if (cue.at_ms != null && !window.getSelection()?.toString()) emit('play', cue.at_ms / 1000)
}

// -- changes ----------------------------------------------------------------------------

async function focus(selector: string): Promise<void> {
  await nextTick()
  root.value?.querySelector<HTMLElement>(selector)?.focus()
}

/** The server answered the last change with another state. */
let refused = false
/** One change at a time. False when it was not kept, and `problem` tells why. */
async function change(id: string, run: () => Promise<void>, failed: LiveText): Promise<boolean> {
  busy.value = true
  problem.value = null
  refused = false
  try {
    await run()
    return true
  } catch (error) {
    if (error instanceof TranscriptChanged) {
      refused = true
      takeState(props, error.recording)
      const there = names.value.some((one) => one.id === id)
      if (!there && deleted.value?.id === id) deleted.value = null
      problem.value = () => t(there ? 'sound.transcript.changed' : 'sound.transcript.gone')
    } else problem.value = requestFailureText(error, failed)
    return false
  } finally {
    busy.value = false
  }
}

function keep(id: string, name: string, added: readonly TranscriptCue[], revision: number | null): Promise<boolean> {
  return change(id, async () => {
    takeState(props, await saveTranscript(props.assetId, { id, name, cues: added, revision }))
    const kept = names.value.find((one) => one.id === id)
    // Somebody can have replaced it already: then its words are read.
    if (kept?.revision === (revision ?? 0) + 1) read.value = { ...kept, cues: [...added] }
    chosen.value = id
    query.value = ''
  }, () => t('sound.transcript.notSaved'))
}

/** The transcript that the chosen file replaces. Null: it is a new one. */
let replaced: TranscriptName | null = null
function choose(instead: TranscriptName | null): void {
  replaced = instead
  picker.value?.click()
}
async function picked(): Promise<void> {
  const file = picker.value?.files?.[0]
  if (!file || working.value) return
  const instead = replaced
  problem.value = null
  opening.value = file
  picker.value!.value = ''
  const added = await readTranscriptFile(file).catch(() => null)
  // The pane was closed, and the user agreed to lose the file.
  if (opening.value !== file) return
  opening.value = null
  if (!added || typeof added === 'string') {
    problem.value = added ? PROBLEMS[added] : () => t('sound.transcript.notRead')
    return
  }
  deleted.value = null
  const name = file.name.trim().slice(-255)
  const sameWords = (one: Upload) => one.name === name && JSON.stringify(one.cues) === JSON.stringify(added)
  unsaved.value = unsaved.value.filter((one) => !one.apart || !sameWords(one))
  const same = unsaved.value.find((one) => sameWords(one)
    && one.revision === (instead?.revision ?? null) && (!instead || one.id === instead.id))
  await send(same ?? { id: instead?.id ?? newTranscriptId(), name, cues: added, revision: instead?.revision ?? null })
}

function discard(one: Upload): void {
  unsaved.value = unsaved.value.filter((other) => other !== one)
}

async function send(one: Upload): Promise<void> {
  if (!unsaved.value.includes(one)) unsaved.value = [...unsaved.value, one]
  const kept = await keep(one.id, one.name, one.cues, one.revision)
  unsaved.value = unsaved.value.flatMap((other) => {
    if (other !== one) return [other]
    if (kept || (refused && one.revision === null)) return []
    return [{ ...one, failed: true as const, ...(refused && { id: newTranscriptId(), revision: null, apart: true as const }) }]
  })
  if (kept) void focus('[data-transcript-add]')
}

async function remove(): Promise<void> {
  const gone = read.value
  if (!gone || !isRead(shown.value)) return
  if (!(await change(gone.id, async () => {
    takeState(props, await deleteTranscript(props.assetId, gone))
    // An old request for the deleted transcript must not reach the one that Undo makes.
    deleted.value = { ...gone, id: newTranscriptId() }
  }, () => t('sound.transcript.notDeleted')))) return
  void focus('[data-transcript-undo]')
}

async function undo(): Promise<void> {
  const { id, name, cues: said } = deleted.value!
  if (!(await keep(id, name, said, null))) return
  deleted.value = null
  void focus('[data-transcript-add]')
}
</script>

<template>
  <section ref="root" class="sound-transcript" :aria-labelledby="headingId" data-prks-role="sound-transcript">
    <div class="sound-transcript__head">
      <h2 :id="headingId" class="sound-transcript__heading">{{ t('sound.transcript.title') }}</h2>
      <select v-if="names.length > 1" class="prks-select sound-transcript__choice" :aria-label="t('sound.transcript.choose')" :value="shown?.id" @change="choice(($event.target as HTMLSelectElement).value)">
        <option v-for="one in names" :key="one.id" :value="one.id">{{ one.name }}</option>
      </select>
      <span v-else-if="shown" class="meta-row sound-transcript__name" dir="auto">{{ shown.name }}</span>
      <PrksNameFilter v-if="cues.length" v-model="query" class="sound-transcript__find" :input-id="findId" :label="t('sound.transcript.find')" :placeholder="t('sound.transcript.find')" />
    </div>
    <p v-if="!names.length && !deleted" class="meta-row">{{ t('sound.transcript.none') }}</p>
    <p v-if="notRead" class="prks-status prks-status--danger sound-transcript__line" role="alert">
      {{ notRead() }}
      <PrksButton size="sm" @click="retry">{{ t('common.action.retry') }}</PrksButton>
    </p>
    <p v-else-if="shown && !cues.length" class="meta-row" role="status">{{ t('sound.transcript.loading') }}</p>
    <p v-if="search && cues.length" class="meta-row" role="status">{{ rows.length ? t('sound.transcript.count', { count: rows.length }) : t('sound.transcript.noHit') }}</p>
    <div v-if="rows.length" ref="list" class="sound-transcript__list" role="region" tabindex="0" :aria-label="shown?.name" :lang="lang">
      <div v-for="{ cue, at } in rows" :key="at" :data-cue="at" class="sound-transcript__row" :class="{ 'sound-transcript__row--now': at === now }" :aria-current="at === now ? 'true' : undefined">
        <button v-if="cue.at_ms != null" type="button" class="sound-transcript__time" :aria-label="t('sound.transcript.playFrom', { time: clock(cue.at_ms / 1000) })" @click="emit('play', cue.at_ms / 1000)">{{ clock(cue.at_ms / 1000) }}</button>
        <p class="sound-transcript__text" :class="{ 'sound-transcript__text--plays': cue.at_ms != null }" dir="auto" @click="play(cue)">
          <template v-for="(part, index) in search ? matchParts(cue.text, search) : [{ text: cue.text, hit: false }]" :key="index"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template>
        </p>
      </div>
    </div>
    <p v-if="deleted" class="sound-transcript__line" data-prks-edit>
      <span role="status">{{ t('sound.transcript.deleted', { name: deleted.name }) }}</span>
      <PrksButton size="sm" variant="ghost" data-transcript-undo :busy="working" @click="undo">{{ t('undo.action') }}</PrksButton>
    </p>
    <p v-if="problem" class="prks-status prks-status--danger sound-transcript__line" role="alert">{{ problem() }}</p>
    <p v-for="one in unsaved.filter(({ failed }) => failed)" :key="`${one.id} ${one.revision}`" class="sound-transcript__line" data-prks-edit data-transcript-unsaved>
      <span>{{ t('sound.transcript.waits', { name: one.name }) }}</span>
      <PrksButton size="sm" :disabled="working" @click="send(one)">{{ one.apart ? t('sound.transcript.addApart') : t('common.action.retry') }}</PrksButton>
      <PrksButton size="sm" variant="ghost" :disabled="working" @click="discard(one)">{{ t('sound.transcript.discardFile') }}</PrksButton>
    </p>
    <div class="sound-transcript__actions" data-prks-edit>
      <PrksButton size="sm" icon="plus" data-transcript-add :busy="working" @click="choose(null)">{{ names.length ? t('sound.transcript.addAnother') : t('sound.transcript.add') }}</PrksButton>
      <template v-if="shown">
        <PrksButton size="sm" variant="ghost" :disabled="working || !cues.length" @click="choose(shown)">{{ t('sound.transcript.replace') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" :disabled="working || !cues.length" @click="remove">{{ t('sound.transcript.delete') }}</PrksButton>
      </template>
      <span v-if="busy" class="prks-sr-only" role="status">{{ t('sound.transcript.saving') }}</span>
      <input ref="picker" class="hidden" type="file" accept=".srt,.vtt,.txt,.md,text/plain,text/vtt" :aria-label="t('sound.transcript.add')" @change="picked">
    </div>
  </section>
</template>

<style scoped>
.sound-transcript { display: flex; flex-direction: column; gap: var(--space-sm); }
.sound-transcript__head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.sound-transcript__heading { margin: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
.sound-transcript__name { min-width: 0; overflow-wrap: anywhere; }
.sound-transcript__choice { width: auto; max-width: 100%; }
.sound-transcript__find { flex: 0 1 18rem; margin-inline-start: auto; }
.sound-transcript__line, .sound-transcript__actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.sound-transcript__line { font-size: var(--text-md); }
.sound-transcript__list {
  max-height: min(30rem, 60vh);
  overflow-y: auto;
  border: 1px solid var(--border);
  font-size: var(--text-md);
}
.sound-transcript__row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-sm);
  padding: 0 var(--space-sm);
  border-inline-start: 2px solid transparent;
  content-visibility: auto;
  contain-intrinsic-size: auto 2.5rem;
}
.sound-transcript__row--now { border-inline-start-color: var(--border-strong); background: var(--surface-selected); }
.sound-transcript__time {
  flex: none;
  min-width: 4.5em;
  padding: var(--space-sm) 0;
  border: 0;
  background: none;
  color: var(--accent-text);
  font: inherit;
  font-weight: var(--weight-semibold);
  font-variant-numeric: tabular-nums;
  text-align: start;
  cursor: pointer;
}
.sound-transcript__time:hover { text-decoration: underline; }
.sound-transcript__text { flex: 1 1 auto; min-width: 0; margin: 0; padding: var(--space-sm) 0; overflow-wrap: anywhere; white-space: pre-line; }
.sound-transcript__text--plays { cursor: pointer; }
mark { background: var(--search-mark); color: var(--text-primary); }
@media (any-pointer: coarse) {
  .sound-transcript__time { min-height: 44px; }
}
</style>
