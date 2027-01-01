import { computed, ref, shallowRef, type Ref } from 'vue'
import { t } from '../../i18n'
import type { PictureRegion } from '../../api/pictures'
import { inPicture, movedBy, onScreen, outlineOf, rectBetween, rectInView, screenBox, shapeOf, sizedBy, type Matrix, type Point, type RegionShape } from './region-shape'

/** Pixels for one press of an arrow key. */
const STEP = 10
/** Of a drawn line: with more, each second one goes. */
const LINE_MAX = 1000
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
  /** Pixels between two points of the line. */
  let apart = 2
  /** The shape before the pointer came. */
  let before: RegionShape | null = null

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
    before = draft.value
    apart = 2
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
    const from = onScreen(m, last)
    if (Math.hypot(from.x - point.x, from.y - point.y) < apart) return
    line.push(inPicture(m, point))
    if (line.length > LINE_MAX) {
      line = line.filter((_, at) => at % 2 === 0)
      apart *= 2
    }
    draft.value = outlineOf(m, line)
  }
  function released(): void {
    const m = matrix.value
    if (!line.length || draft.value === before) {
      line = []
      return
    }
    const drawn = shape.value === 'free' && m ? shapeOf(m, line) : draft.value
    line = []
    draft.value = drawn ?? before
    if (drawn) finish()
  }
  /** Two fingers zoom. */
  function pinched(): void {
    if (!line.length) return
    line = []
    draft.value = before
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
