import { computed, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import {
  addPlaceLink, deleteRegion, newRegionId, PagesChanged, putSamePlace, readPages, removePlaceLink, saveRegion,
  type AnsweredPage, type PicturePage, type PictureRegion, type PlaceLink, type RegionDraft,
} from '../../api/pictures'
import { useConnected } from '../../components/use-connected'
import { t, type LiveText } from '../../i18n'
import { useDetailEditLeave } from '../detail-edit-leave'
import { mapPlacesChanged, mapsOfSame } from './map-places'
import { putPages, refreshOpenPages } from './pages'
import type { RegionShape } from './region-shape'

export type RegionColor = PictureRegion['color']

/** A mark that the server did not confirm. It may have it: only the same request is safe to send again. */
type Unsaved = Omit<RegionDraft, 'name'> & { readonly name: string } & { readonly id: string; readonly assetId: string }

/** The regions of the page that a pane shows, and one form for a comment. A form that waits for Save stays when the pane shows another page. */
export function useRegions(workId: string, pages: readonly PicturePage[], page: Readonly<Ref<PicturePage>>) {
  const busy = ref(false)
  const problem = shallowRef<LiveText | null>(null)
  const selected = ref('')
  const color = ref<RegionColor>('#ffcd45')
  const unsaved = shallowRef<Unsaved | null>(null)
  /** What saves sent that got no answer. The server may have any of it. */
  const sent = shallowRef<readonly { name: string; comment: string; color: RegionColor }[]>([])
  /** `wasComment`, `wasColor` and `revision` are of the region that the form shows: another pane can change it meanwhile. */
  const edit = reactive({ id: '', assetId: '', name: '', comment: '', color: color.value, wasName: '', wasComment: '', wasColor: color.value, revision: 0, conflict: false })

  const regionsOf = (assetId: string) => pages.find((one) => one.asset_id === assetId)?.regions ?? []
  const find = (assetId: string, id: string) => regionsOf(assetId).find((one) => one.id === id)
  const nameChanged = () => [edit.wasName, ...sent.value.map((one) => one.name)].some((one) => one !== edit.name.trim())
  const commentChanged = () => [edit.wasComment, ...sent.value.map((one) => one.comment)].some((one) => one !== edit.comment.trim())
  const colorChanged = () => [edit.wasColor, ...sent.value.map((one) => one.color)].some((one) => one !== edit.color)
  const typed = () => nameChanged() || commentChanged()
  const changed = () => !!edit.id && (typed() || colorChanged())
  /** Names and comments that were not saved, of regions that are gone now. */
  const orphans = ref<{ id: string; comment: string }[]>([])
  const leave = useDetailEditLeave(null, () => changed() || !!unsaved.value || orphans.value.length > 0, () => t('pictures.region.discard'))
  watch([edit, sent, unsaved, orphans], leave.sync)
  watch(() => pages.map((one) => one.asset_id), (ids) => {
    if (unsaved.value && !ids.includes(unsaved.value.assetId)) {
      unsaved.value = null
      problem.value = () => t('pictures.region.pageGone')
    }
  })

  watch(() => !!edit.id && !find(edit.assetId, edit.id), (gone) => { if (gone) closeLost() })
  function closeLost(): void {
    if (typed()) orphans.value.push({ id: edit.id, comment: [edit.name, edit.comment].map((one) => one.trim()).filter(Boolean).join('\n') })
    edit.id = ''
  }

  const pageOf = (id: string) => pages.find(({ regions }) => regions.some((one) => one.id === id))
  /** The other maps that show the same place, and so what is said of it here. */
  const onOtherMaps = (id: string) => mapsOfSame(pageOf(id)?.regions.filter((one) => one.id === id) ?? [])
  const tellOthers = async (id: string, before: Iterable<string> = []) => {
    for (const other of new Set([...before, ...await onOtherMaps(id)])) refreshOpenPages(other)
  }

  /** The server answered the last change with another state. */
  let refused = false
  /** The server answered that it did not keep the last change. */
  let declined = false
  /** What the server answered the last change that it kept. The shared pages can be newer already. */
  let answered: AnsweredPage[] = []
  /** One change at a time. False when it was not kept, and `problem` tells why. */
  async function write(assetId: string, id: string, run: () => Promise<AnsweredPage[]>, failed: LiveText): Promise<boolean> {
    if (busy.value) return false
    busy.value = true
    problem.value = null
    refused = false
    const listed = onOtherMaps(id)
    // A change without others to ask for starts at once: a backup can be restored meanwhile.
    const before = listed instanceof Promise ? await listed : listed
    declined = false
    try {
      answered = await run()
      putPages(workId, answered)
      window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
      return true
    } catch (error) {
      declined = error instanceof PrksApiError && error.status >= 400 && error.status < 500
      if (error instanceof PagesChanged) {
        refused = true
        putPages(workId, error.now)
        window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
        const now = find(assetId, id)
        if (edit.id === id) {
          if (now) takeNow(now)
          else closeLost()
        }
        problem.value = () => t(now ? 'pictures.region.changed' : 'pictures.region.gone')
      } else {
        // PRKS can have saved it: the copy on the device is not sure any more.
        if (!declined) window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
        problem.value = requestFailureText(error, failed)
      }
      return false
    } finally {
      // Without an answer the change can be kept too.
      mapPlacesChanged()
      void tellOthers(id, before)
      busy.value = false
    }
  }
  const put = ({ assetId, ...draft }: Unsaved) => write(assetId, draft.id, () => saveRegion(assetId, draft), () => t('pictures.region.notSaved'))

  /** What the user did not touch shows the present value. What the user typed stays, and only Save sends it. */
  function takeNow(now: PictureRegion): void {
    if (!nameChanged()) edit.name = now.name
    if (!commentChanged()) edit.comment = now.comment
    if (!colorChanged()) edit.color = now.color
    sent.value = []
    Object.assign(edit, { wasName: now.name, wasComment: now.comment, wasColor: now.color, revision: now.revision, conflict: true })
  }

  function openForm(assetId: string, region: PictureRegion): void {
    sent.value = []
    Object.assign(edit, {
      id: region.id, assetId, name: region.name, comment: region.comment, color: region.color,
      wasName: region.name, wasComment: region.comment, wasColor: region.color, revision: region.revision, conflict: false,
    })
  }

  async function save(): Promise<boolean> {
    if (!changed()) return true
    const now = find(edit.assetId, edit.id)
    if (!now) {
      closeLost()
      problem.value = () => t('pictures.region.gone')
      return false
    }
    const [name, comment] = [edit.name.trim(), edit.comment.trim()]
    if (now.name && !name) {
      problem.value = () => t('pictures.place.noName')
      return false
    }
    const { shape, points } = unsaved.value?.id === edit.id ? unsaved.value : now
    const before = sent.value
    sent.value = [...before, { name, comment, color: edit.color }]
    const kept = await put({ id: edit.id, assetId: edit.assetId, shape, points, name, comment, color: edit.color, revision: edit.revision })
    if (kept) sent.value = []
    else if (declined) sent.value = before
    if (kept && unsaved.value?.id === edit.id) unsaved.value = null
    if (kept) color.value = edit.color
    return kept
  }
  async function submit(): Promise<boolean> {
    if (!(await save())) return false
    edit.id = ''
    return true
  }
  async function cancel(): Promise<boolean> {
    if (changed() && !(await window.prksConfirmUnsavedRouteLeave?.({ message: t('pictures.region.discard') }))) return false
    edit.id = ''
    problem.value = null
    return true
  }

  /** What stands in the open form is kept first. False: it has to stay open. */
  async function keepForm(): Promise<boolean> {
    if (!edit.id || !changed()) return true
    if (!edit.conflict) return save()
    problem.value = () => t('pictures.region.changed')
    return false
  }

  async function change(region: PictureRegion): Promise<boolean> {
    const { asset_id: assetId } = page.value
    if (!(await keepForm())) return false
    if (page.value.asset_id !== assetId) {
      // The user went to another page during the save.
      edit.id = ''
      return false
    }
    problem.value = null
    selected.value = region.id
    openForm(assetId, find(assetId, region.id) ?? region)
    return true
  }

  /** Keeps the mark at once and then asks for its name and comment, so a slow comment never loses the mark. */
  async function add(shape: RegionShape, place: boolean): Promise<boolean> {
    unsaved.value = { ...shape, id: newRegionId(), assetId: page.value.asset_id, color: color.value, name: place ? t('pictures.place.new') : '', comment: '', revision: null }
    return sendAgain()
  }
  async function sendAgain(): Promise<boolean> {
    const one = unsaved.value
    if (one && one.revision !== null) return sendShape(one)
    if (!one || !(await keepForm())) return false
    edit.id = ''
    const kept = await put(one)
    if (kept || refused) unsaved.value = null
    const now = kept && find(one.assetId, one.id)
    if (!now) return false
    selected.value = one.id
    openForm(one.assetId, now)
    return true
  }
  function forget(): void {
    unsaved.value = null
    problem.value = null
  }
  function forgetOrphan(id: string): void {
    orphans.value = orphans.value.filter((one) => one.id !== id)
  }

  /** Gives a region another shape. */
  async function reshape({ id, color: own, name, comment, revision }: PictureRegion, shape: RegionShape): Promise<boolean> {
    unsaved.value = { ...shape, id, assetId: page.value.asset_id, color: own, name, comment, revision }
    return sendAgain()
  }
  async function sendShape(one: Unsaved): Promise<boolean> {
    const kept = await put(one)
    const now = find(one.assetId, one.id)
    if (kept) {
      // The form is of the same region, and only its shape is new. A revision of another pane would hide that pane's comment.
      const mine = answered.find((page) => page.asset_id === one.assetId)?.regions?.find(({ id }) => id === one.id)
      if (mine && edit.id === one.id && edit.revision === one.revision) edit.revision = mine.revision
    } else if (!refused) return false
    else if (now && !(now.shape === one.shape && now.points.join() === one.points.join())) {
      // Somebody changed the region. The new shape waits for the user's choice.
      unsaved.value = { ...one, name: now.name, comment: now.comment, color: now.color, revision: now.revision }
      return false
    }
    unsaved.value = null
    if (now) problem.value = null
    return !!now
  }
  /** Tells about the shape that waits. Another one would replace it. */
  function remind(): void {
    problem.value = () => t('pictures.region.notSaved')
  }

  async function remove(region: PictureRegion): Promise<boolean> {
    const { asset_id: assetId } = page.value
    const confirmed = await window.prksConfirmDestructive?.({
      ...(region.name
        ? { title: t('pictures.place.deleteTitle', { name: region.name }), message: t('pictures.place.deleteMessage'), confirmLabel: t('pictures.place.delete') }
        : { title: t('pictures.region.deleteTitle', { number: region.number }), message: t('pictures.region.deleteMessage'), confirmLabel: t('pictures.region.delete') }),
    })
    if (!confirmed) return false
    const gone = await write(assetId, region.id, () => deleteRegion(assetId, region), () => t('pictures.region.notDeleted'))
    if (gone && edit.id === region.id) edit.id = ''
    if (gone && unsaved.value?.id === region.id) unsaved.value = null
    return gone
  }

  function changePlace({ id }: PictureRegion, run: (assetId: string, id: string) => Promise<AnsweredPage[]>): Promise<boolean> {
    // The pane can show another page since the user began to choose.
    const { asset_id: assetId } = pageOf(id) ?? page.value
    return write(assetId, id, () => run(assetId, id), () => t('pictures.place.notLinked')).then((kept) => {
      if (!kept && !declined) void settle(id)
      return kept
    })
  }
  /** Places whose change got no answer. PRKS can have joined them to places that this page does not know. */
  const unsure = new Set<string>()
  async function settle(id: string): Promise<void> {
    unsure.add(id)
    try {
      const now = await readPages(workId)
      unsure.delete(id)
      if (now.length) putPages(workId, now)
      await tellOthers(id)
    } catch { /* The next connection asks again. */ }
  }
  useConnected(() => { for (const id of unsure) void settle(id) })
  const link = (region: PictureRegion, target: Pick<PlaceLink, 'kind' | 'id'>) => changePlace(region, (assetId, id) => addPlaceLink(assetId, id, target))
  const unlink = (region: PictureRegion, target: Pick<PlaceLink, 'kind' | 'id'>) => changePlace(region, (assetId, id) => removePlaceLink(assetId, id, target))
  /** `other` is the region of the same place on another map, or null when no other is the same. */
  const same = (region: PictureRegion, other: string | null) => changePlace(region, (assetId, id) => putSamePlace(assetId, id, other))

  const chosen = computed(() => page.value.regions.find(({ id }) => id === selected.value) ?? null)

  return { busy, problem, selected, chosen, color, unsaved, orphans, edit, change, submit, cancel, add, sendAgain, remind, forget, forgetOrphan, reshape, remove, link, unlink, same }
}

export type Regions = ReturnType<typeof useRegions>
