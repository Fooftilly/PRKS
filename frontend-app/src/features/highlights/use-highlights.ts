import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue'
import { isAbortError } from '../../api/http'
import { matching, passageOf, withUnsent, withUnsentPassages, type Highlight, type HighlightWork } from './model'
import { NOTHING_UNSENT, readHighlights, readMoreHighlights, readUnsent, watchHighlights, withSourceChanges, type HighlightQuery, type UnsentHighlights } from './records'

/** Rows that enter the page at once. */
const STEP = 50
const TYPING_MS = 250
/** A new highlight gets its text from a job that the server runs after the change. */
const TEXT_WAITS_MS = [1_500, 3_000, 6_000, 12_000, 24_000]

const keyOf = (row: Highlight): string => `${row.work_id}\n${row.id}`

export type HighlightsPhase = 'loading' | 'ready' | 'unavailable' | 'failed'

/** The list of one search, read again when a highlight changes. `active` is false while nobody sees it. */
export function useHighlights(query: Ref<HighlightQuery | null>, active: Ref<boolean>) {
  const phase = ref<HighlightsPhase>('loading')
  const held = shallowRef<readonly Highlight[]>([])
  const kept = shallowRef<readonly Highlight[]>([])
  const sources = shallowRef<readonly HighlightWork[]>([])
  const total = ref(0)
  const stored = ref<'' | 'whole' | 'part'>('')
  const unsent = shallowRef<UnsentHighlights>(NOTHING_UNSENT)
  const works = computed<ReadonlyMap<string, HighlightWork>>(() => {
    // Each read of what is unsent can bring another title, author or year.
    void unsent.value
    return new Map(withSourceChanges(sources.value).map((work) => [work.id, work]))
  })
  const shown = shallowRef<HighlightQuery | null>(null)
  const drawn = ref(STEP)
  const more = ref<'' | 'busy' | 'failed'>('')

  let reading: AbortController | null = null
  let stale = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let textWaits = 0
  /** Reads of the queue begin and end in any order: only a later one replaces what is shown. */
  let queueReads = 0
  let queueShown = 0

  const searched = computed(() => !!shown.value?.words || !!shown.value?.meaning)
  const rows = computed(() => {
    const { changes, passages } = unsent.value
    const effective = (list: readonly Highlight[]) => withUnsentPassages(withUnsent(list, changes), passages)
    if (!searched.value) return effective(held.value)
    const has = new Set(held.value.map(keyOf))
    const changedHere = kept.value.filter((row) => changes.has(keyOf(row)) && !has.has(keyOf(row)))
    const find = (list: readonly Highlight[]) => matching(list, shown.value!.words, shown.value!.meaning)
    const now = [...held.value, ...changedHere].flatMap((row) => {
      const changed = changes.has(keyOf(row))
      // The server searched the rows that did not change here.
      if (!stored.value && !changed && !(row.type === 'passage' && passages.titles.has(row.id))) return effective([row])
      const marked = find(effective([row]))
      const passage = changed && !marked.length ? passageOf(row) : null
      return passage ? find(withUnsentPassages([passage], passages)) : marked
    })
    // One row for a Passage: its highlight, else its own.
    const named = new Set(now.flatMap((row) => (row.type === 'passage' ? [] : `${row.work_id}\n${row.passage_id}`)))
    return now.filter((row) => row.type !== 'passage' || (!named.has(keyOf(row)) && named.add(keyOf(row))))
  })
  const visible = computed(() => rows.value.slice(0, drawn.value))
  const count = computed(() => stored.value && searched.value ? rows.value.length : Math.max(rows.value.length, total.value - (held.value.length - rows.value.length)))
  const hasMore = computed(() => rows.value.length > drawn.value || (!stored.value && held.value.length < total.value))

  function later(delay: number): void {
    clearTimeout(timer)
    timer = setTimeout(() => void read(), delay)
  }

  async function readQueue(): Promise<() => void> {
    const mine = ++queueReads
    const waiting = await readUnsent()
    return () => {
      if (mine < queueShown || !waiting) return
      queueShown = mine
      unsent.value = waiting
    }
  }

  async function read(): Promise<void> {
    clearTimeout(timer)
    const wanted = query.value
    if (!wanted) {
      reading?.abort()
      reading = null
      shown.value = null
      held.value = []
      total.value = 0
      more.value = ''
      phase.value = 'loading'
    }
    if (!wanted || !active.value) {
      stale = true
      return
    }
    stale = false
    reading?.abort()
    const mine = (reading = new AbortController())
    more.value = ''
    const other = shown.value !== wanted
    if (other) {
      phase.value = 'loading'
      drawn.value = STEP
      textWaits = 0
    }
    try {
      const [answer, showQueue] = await Promise.all([readHighlights(wanted, mine.signal), readQueue()])
      if (reading !== mine) return
      shown.value = wanted
      showQueue()
      // Without it a deleted highlight could come back.
      if (!queueShown) throw new Error('The changes of this device cannot be read')
      if (!answer) {
        held.value = []
        total.value = 0
        phase.value = 'unavailable'
        return
      }
      held.value = answer.list.highlights
      kept.value = answer.kept?.highlights ?? []
      sources.value = [...(answer.kept?.works ?? []), ...answer.list.works]
      total.value = answer.list.total
      stored.value = answer.source === 'server' ? '' : answer.partial ? 'part' : 'whole'
      phase.value = 'ready'
      const unread = held.value.some((row) => row.text_state === 'unread')
      if (!unread) textWaits = 0
      else if (!stored.value && textWaits < TEXT_WAITS_MS.length) later(TEXT_WAITS_MS[textWaits++]!)
    } catch (error) {
      if (reading !== mine || isAbortError(error)) return
      shown.value = wanted
      held.value = []
      total.value = 0
      phase.value = 'failed'
    }
  }

  async function showMore(): Promise<void> {
    if (rows.value.length > drawn.value) {
      drawn.value += STEP
      return
    }
    const wanted = shown.value
    const mine = reading
    if (!wanted || !mine || more.value === 'busy') return
    more.value = 'busy'
    try {
      const part = await readMoreHighlights(wanted, held.value.length, mine.signal)
      if (reading !== mine) return
      const known = new Set(held.value.map(keyOf))
      held.value = [...held.value, ...part.highlights.filter((row) => !known.has(keyOf(row)))]
      sources.value = [...sources.value, ...part.works]
      total.value = part.highlights.length ? part.total : held.value.length
      drawn.value += STEP
      more.value = ''
    } catch (error) {
      if (reading === mine && !isAbortError(error)) more.value = 'failed'
    }
  }

  watch(query, (now, before) => {
    const typed = !!now && !!before && now.words !== before.words
    if (typed) later(TYPING_MS)
    else void read()
  })
  watch(active, (seen) => {
    if (seen && stale) void read()
  })

  let stop: (() => void) | undefined
  onMounted(() => {
    stop = watchHighlights((sent) => {
      textWaits = 0
      if (!active.value) stale = true
      else if (sent) later(300)
      else void readQueue().then((showQueue) => showQueue())
    })
    void read()
  })
  onBeforeUnmount(() => {
    stop?.()
    clearTimeout(timer)
    reading?.abort()
    reading = null
  })

  return { phase, visible, works, count, stored, unsent, hasMore, more, showMore, read }
}
