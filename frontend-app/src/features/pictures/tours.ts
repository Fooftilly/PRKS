import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { deleteTour, newTourId, saveTour, ToursChanged, type PictureTour, type PictureTours, type TourStep } from '../../api/pictures'
import { t, type LiveText } from '../../i18n'
import { useDetailEditLeave } from '../detail-edit-leave'
import { moved } from './pages'

/** One list for each file, so that two panes with the same file show the same tours. */
const held = new Map<string, PictureTours>()
/** The last answer about each file, when it was older than the list. */
const tooOld = new Map<string, PictureTours>()

// A restored backup can be older than what is shown: its tours count whatever their number of changes.
window.prksBrowserScope?.subscribe?.((event) => {
  if (event.type !== 'epoch') return
  for (const [workId, now] of held) Object.assign(now, tooOld.get(workId), { changes: 0 })
  tooOld.clear()
})

/** Takes what the server answered, unless a newer answer is shown. */
export function takeTours(workId: string, next: PictureTours): PictureTours {
  const now = held.get(workId)
  if (!now) {
    const tours = reactive({ ...next })
    held.set(workId, tours)
    return tours
  }
  if (next.changes >= now.changes) {
    Object.assign(now, next)
    tooOld.delete(workId)
  } else tooOld.set(workId, next)
  return now
}

/** What a step shows: a page and a part of it. */
export type TourView = Pick<TourStep, 'asset_id' | 'box'>

/** As many digits as the server keeps, so that a step it already has is found again. */
const kept = (part: number) => Number(part.toFixed(5))

const same = (one: TourStep, other: TourStep) =>
  one.asset_id === other.asset_id && one.title === other.title && one.note === other.note && one.box.join() === other.box.join()

const equalTo = (step: TourStep, list: readonly TourStep[]) => list.flatMap((one, place) => (same(one, step) ? [place] : []))

/** A step and the list in which it stood. */
interface KnownStep { readonly at: number; readonly steps: readonly TourStep[] }

const known = (steps: readonly TourStep[], at: number): KnownStep => ({ at, steps: [...steps] })

function placeOf({ at, steps: before }: KnownStep, steps: readonly TourStep[]): number {
  if (steps.length === before.length && steps.every((one, place) => same(one, before[place]!))) return at
  const now = equalTo(before[at]!, steps)
  // In a changed list nobody can tell equal steps from each other.
  return now.length === 1 && equalTo(before[at]!, before).length === 1 ? now[0]! : -1
}

/** With fewer equal steps than in the list that was sent, the server does not have it. */
const mayBeIn = (steps: readonly TourStep[]) => ({ at, steps: sent }: KnownStep) => equalTo(sent[at]!, steps).length >= equalTo(sent[at]!, sent).length

/** The tours of a file, and one form for the title of a tour or for a step. */
export function useTours(workId: string, tours: PictureTours) {
  const busy = ref(false)
  const problem = shallowRef<LiveText | null>(null)
  /** The tour whose steps the list shows. */
  const opened = ref('')
  const edit = reactive({
    kind: '' as '' | 'tour' | 'step', tour: '', title: '', note: '', wasTitle: '', wasNote: '',
    view: null as TourView | null, wasView: null as TourView | null,
    /** The step as it was when the form opened, or null for a new one; and what was sent: the server may have it. */
    step: null as KnownStep | null, sent: [] as KnownStep[],
    /** The names of the tour that the user knows of: the first one, those sent, and those that a message told. */
    names: [] as string[],
    /** The server has or had the tour, so it is a deleted one when the list does not show it. */
    existed: false,
    /** A save got no answer, so the server may have something else than what the form started from. */
    unsure: false,
  })
  const find = (id: string) => tours.tours.find((one) => one.id === id)
  watch(() => !!edit.kind && !!find(edit.tour), (there) => { if (there) edit.existed = true }, { flush: 'sync' })

  const typed = () => edit.unsure || edit.title.trim() !== edit.wasTitle || edit.note.trim() !== edit.wasNote || edit.view !== edit.wasView
  const leave = useDetailEditLeave(null, () => !!edit.kind && typed(), () => t('pictures.tour.discard'))
  watch(edit, leave.sync)
  /** The tour of the form was deleted meanwhile. What the user typed stays to be copied. */
  const lost = computed(() => !!edit.kind && edit.existed && !find(edit.tour))

  function take(next: PictureTours): void {
    takeTours(workId, next)
    window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  }
  /** What became of the last request that failed. Without an answer, nobody knows. */
  let failed: '' | 'refused' | 'unknown' = ''
  const unanswered = () => failed === 'unknown'
  async function write(id: string, run: () => Promise<PictureTours>): Promise<boolean> {
    failed = ''
    if (busy.value) return false
    busy.value = true
    problem.value = null
    try {
      take(await run())
      return true
    } catch (error) {
      failed = error instanceof ToursChanged || (error instanceof PrksApiError && error.status >= 400 && error.status < 500) ? 'refused' : 'unknown'
      if (error instanceof ToursChanged) {
        take(error.now)
        // The server refuses a new tour only when it knows its id.
        if (id === edit.tour) edit.existed = true
        problem.value = () => t('pictures.tour.changed')
      } else {
        // PRKS can have saved it: the copy on the device is not sure any more.
        if (failed === 'unknown') window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
        problem.value = requestFailureText(error, () => t('pictures.tour.notSaved'))
      }
      return false
    } finally {
      busy.value = false
    }
  }
  const put = (tour: Omit<PictureTour, 'revision'> & { revision: number | null }, next: Partial<PictureTour>) => write(tour.id, () => saveTour(workId, { ...tour, ...next }))

  function openForm(next: Partial<typeof edit>): void {
    problem.value = null
    const { title = '', note = '', view = null } = next
    Object.assign(edit, { note, wasTitle: title, wasNote: note, wasView: view, step: null, sent: [], names: [title], existed: !!find(next.tour ?? ''), unsure: false, view, title }, next)
  }
  /** False: the user goes on with the form that is open. */
  const leaves = async () => !edit.kind || !typed() || await window.prksConfirmUnsavedRouteLeave?.({ message: t('pictures.tour.discard') }) === true
  async function changeTour(tour: PictureTour | null): Promise<boolean> {
    if (!(await leaves())) return false
    openForm({ kind: 'tour', tour: tour?.id ?? newTourId(), title: tour?.title ?? '' })
    return true
  }
  async function changeStep(tour: PictureTour, at: number): Promise<boolean> {
    const step = tour.steps[at]!
    if (!(await leaves())) return false
    const { title, note } = step
    openForm({ kind: 'step', tour: tour.id, title, note, view: step, step: known(tour.steps, at) })
    return true
  }
  async function addStep(tour: PictureTour, view: TourView): Promise<boolean> {
    if (!(await leaves())) return false
    openForm({ kind: 'step', tour: tour.id, view })
    // The view alone is worth asking before it is lost.
    edit.wasView = null
    return true
  }
  function close(): void {
    edit.kind = ''
    problem.value = null
  }
  async function cancel(): Promise<boolean> {
    if (!(await leaves())) return false
    close()
    return true
  }

  /** Tells a name that another pane or member gave the tour while the form was open. */
  function renamed(): boolean {
    const name = find(edit.tour)?.title
    if (name === undefined || edit.names.includes(name)) return false
    edit.names.push(name)
    problem.value = () => t('pictures.tour.renamed', { title: name })
    return true
  }
  async function saveTitle(): Promise<boolean> {
    if (lost.value) return false
    const title = edit.title.trim()
    if (!title) {
      problem.value = () => t('pictures.tour.noTitle')
      return false
    }
    if (renamed()) return false
    edit.names.push(title)
    if (!(await put(find(edit.tour) ?? { id: edit.tour, title, steps: [], revision: null }, { title }))) {
      renamed()
      return false
    }
    opened.value = edit.tour
    return true
  }
  /** Where the step of the form stands now: another pane or member can have moved it. */
  function placeOfStep(steps: readonly TourStep[]): number {
    const places = new Set([...edit.sent, ...(edit.step ? [edit.step] : [])].map((one) => placeOf(one, steps)).filter((at) => at >= 0))
    return places.size === 1 ? [...places][0]! : -1
  }
  /** The step whose place the form takes in the list, or -1 for a new one. */
  const formAt = computed(() => (edit.kind === 'step' ? placeOfStep(find(edit.tour)?.steps ?? []) : -1))
  async function saveStep(): Promise<boolean> {
    const tour = find(edit.tour)
    if (!tour || !edit.view) return false
    const at = formAt.value
    if (at < 0 && (edit.step || edit.sent.some(mayBeIn(tour.steps)))) {
      edit.step = null
      edit.sent = []
      problem.value = () => t('pictures.tour.stepGone')
      return false
    }
    const step = { asset_id: edit.view.asset_id, box: edit.view.box.map(kept) as TourStep['box'], title: edit.title.trim().replace(/\s+/g, ' '), note: edit.note.trim() }
    const { sent } = edit
    const steps = at < 0 ? [...tour.steps, step] : tour.steps.map((one, place) => (place === at ? step : one))
    sent.push(known(steps, at < 0 ? tour.steps.length : at))
    if (await put(tour, { steps })) return true
    // An equal step in the list is then the one of somebody else.
    if (failed === 'refused') sent.pop()
    return false
  }
  async function submit(): Promise<boolean> {
    failed = ''
    if (!(await (edit.kind === 'tour' ? saveTitle() : saveStep()))) {
      if (unanswered()) edit.unsure = true
      return false
    }
    close()
    return true
  }

  const move = (tour: PictureTour, from: number, to: number) => put(tour, { steps: moved(tour.steps, from, to) })
  async function removeStep(tour: PictureTour, at: number): Promise<boolean> {
    const step = known(tour.steps, at)
    const confirmed = await window.prksConfirmDestructive?.({
      title: t('pictures.tour.deleteStepTitle', { number: at + 1 }), message: t('pictures.tour.deleteStepMessage'), confirmLabel: t('pictures.tour.deleteStep'),
    })
    if (!confirmed) return false
    const now = find(tour.id)
    if (!now) return true
    const there = placeOf(step, now.steps)
    if (there >= 0) return put(now, { steps: now.steps.filter((_, place) => place !== there) })
    problem.value = () => t('pictures.tour.stepUnclear')
    return false
  }
  async function remove(tour: PictureTour): Promise<boolean> {
    const confirmed = await window.prksConfirmDestructive?.({
      title: t('pictures.tour.deleteTitle', { title: tour.title }), message: t('pictures.tour.deleteMessage'), confirmLabel: t('pictures.tour.delete'),
    })
    if (!confirmed || !(await write(tour.id, () => deleteTour(workId, tour)))) return false
    if (edit.tour === tour.id) close()
    return true
  }

  // A tour that runs

  const running = shallowRef<{ readonly tour: string; readonly at: number } | null>(null)
  /** The step on the screen. Somebody can change the tour while it runs. */
  const now = computed(() => {
    const tour = running.value && find(running.value.tour)
    if (!tour?.steps.length) return null
    const at = Math.min(running.value!.at, tour.steps.length - 1)
    return { tour, at, step: tour.steps[at]! }
  })

  return { tours, busy, problem, opened, edit, lost, formAt, find, changeTour, changeStep, addStep, submit, cancel, close, move, removeStep, remove, running, now }
}

export type Tours = ReturnType<typeof useTours>
