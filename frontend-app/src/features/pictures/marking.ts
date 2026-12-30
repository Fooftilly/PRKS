import { computed, ref, shallowRef, type Ref } from 'vue'
import { t } from '../../i18n'
import type { PictureRegion } from '../../api/pictures'
import { inPicture, movedBy, onScreen, rectBetween, rectInView, screenBox, shapeOf, sizedBy, type Matrix, type Point, type RegionShape } from './region-shape'

/** Pixels for one press of an arrow key. */
const STEP = 10
const ARROWS: Readonly<Record<string, Point>> = {
  ArrowLeft: { x: -STEP, y: 0 }, ArrowRight: { x: STEP, y: 0 }, ArrowUp: { x: 0, y: -STEP }, ArrowDown: { x: 0, y: STEP },
}

export interface MarkingOptions {
  matrix: Readonly<Ref<Matrix | null>>
  view: () => { readonly width: number; readonly height: number }
  /** The user finished a shape. `region` is the one that gets it, or null for a new one. */
  done: (shape: RegionShape, region: PictureRegion | null) => void
}

/** Marks a part of a picture, with the pointer or with the keyboard. */
export function useMarking({ matrix, view, done }: MarkingOptions) {
  const on = ref(false)
  const shape = ref<RegionShape['shape']>('rect')
  const draft = shallowRef<RegionShape | null>(null)
  /** The region that gets another shape. */
  const again = shallowRef<PictureRegion | null>(null)
  /** What the pointer drew, as parts of the picture: a zoom on the way keeps it. */
  let line: Point[] = []

  /** Where the rectangle of the keyboard stands, as the screen shows the picture. */
  const said = computed(() => {
    if (!on.value || !draft.value || !matrix.value || line.length) return ''
    const all = screenBox(matrix.value, { shape: 'rect', points: [0, 0, 1, 1] })
    const own = screenBox(matrix.value, draft.value)
    const part = (value: number, whole: number) => Math.round((100 * value) / whole)
    const [wide, high] = [all.right - all.left, all.bottom - all.top]
    return t('pictures.region.now', {
      left: part(own.left - all.left, wide), top: part(own.top - all.top, high),
      width: part(own.right - own.left, wide), height: part(own.bottom - own.top, high),
    })
  })

  function start(region: PictureRegion | null = null): void {
    on.value = true
    line = []
    again.value = region
    draft.value = region && { shape: region.shape, points: region.points }
    if (region) shape.value = region.shape
  }
  function cancel(): void {
    on.value = false
    line = []
    draft.value = again.value = null
  }
  function finish(): void {
    const drawn = draft.value
    const region = again.value
    cancel()
    if (drawn) done(drawn, region)
  }

  function pressed(point: Point): void {
    line = matrix.value ? [inPicture(matrix.value, point)] : []
  }
  function dragged(point: Point): void {
    const m = matrix.value
    const last = line.at(-1)
    if (!m || !last) return
    if (shape.value === 'rect') {
      draft.value = rectBetween(m, onScreen(m, line[0]!), point)
      return
    }
    const before = onScreen(m, last)
    if (Math.hypot(before.x - point.x, before.y - point.y) < 2) return
    line.push(inPicture(m, point))
    draft.value = shapeOf(m, line)
  }
  function released(): void {
    const drawn = line.length > 0
    line = []
    if (drawn && draft.value && draft.value.points !== again.value?.points) finish()
  }
  /** Two fingers zoom. */
  function pinched(): void {
    if (!line.length) return
    line = []
    draft.value = again.value && { shape: again.value.shape, points: again.value.points }
  }

  /** True when the key was for the mark. */
  function key(event: KeyboardEvent): boolean {
    const m = matrix.value
    if (!on.value || !m) return false
    const arrow = ARROWS[event.key]
    if (event.key === 'Escape') cancel()
    else if (event.key === 'Enter' && draft.value) finish()
    else if (event.key === 'Enter' || (arrow && !draft.value)) draft.value = rectInView(m, view())
    else if (arrow) draft.value = (event.shiftKey ? sizedBy : movedBy)(m, draft.value!, arrow)
    else return false
    return true
  }

  return { on, shape, draft, again, said, start, cancel, pressed, dragged, released, pinched, key }
}
