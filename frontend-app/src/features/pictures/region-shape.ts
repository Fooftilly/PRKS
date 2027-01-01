import type { PictureRegion } from '../../api/pictures'

/** Pixels on the screen, or parts (0 to 1) of the width and the height of a picture. */
export interface Point { readonly x: number; readonly y: number }
/** Where the picture stands in the pane: x' = a·x + c·y + e, y' = b·x + d·y + f, with x and y as parts of the picture. */
export interface Matrix { readonly a: number; readonly b: number; readonly c: number; readonly d: number; readonly e: number; readonly f: number }
export interface Box { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
/** Left, top, right and bottom. */
export type Box4 = [number, number, number, number]
export type RegionShape = Pick<PictureRegion, 'shape' | 'points'>

/** The server takes 1000 numbers. */
const POINTS_MAX = 500
/** Pixels: a smaller mark is a click that slipped. */
export const LEAST = 8

export const onScreen = (m: Matrix, { x, y }: Point): Point => ({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f })

function turnedBack(m: Matrix, { x, y }: Point): Point {
  const size = m.a * m.d - m.b * m.c
  return { x: (m.d * x - m.c * y) / size, y: (m.a * y - m.b * x) / size }
}
export const inPicture = (m: Matrix, { x, y }: Point): Point => turnedBack(m, { x: x - m.e, y: y - m.f })

const clamp = (value: number, least = 0, most = 1) => Math.min(most, Math.max(least, value))

export function pointsOf({ shape, points }: RegionShape): Point[] {
  if (shape === 'rect') {
    const [left, top, right, bottom] = points as [number, number, number, number]
    return [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }]
  }
  return Array.from({ length: points.length / 2 }, (_, at) => ({ x: points[2 * at]!, y: points[2 * at + 1]! }))
}

export function boxOf(points: readonly Point[]): Box {
  const [xs, ys] = [points.map(({ x }) => x), points.map(({ y }) => y)]
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
}

/** The part of the picture that stands in the pane. A turned picture is upright in it. */
export function viewBox(m: Matrix, { width, height }: { width: number; height: number }): Box4 {
  const { left, top, right, bottom } = boxOf([inPicture(m, { x: 0, y: 0 }), inPicture(m, { x: width, y: height })])
  const box: Box4 = [clamp(left), clamp(top), clamp(right), clamp(bottom)]
  return box[0] < box[2] && box[1] < box[3] ? box : [0, 0, 1, 1]
}

export const screenBox = (m: Matrix, region: RegionShape): Box => boxOf(pointsOf(region).map((point) => onScreen(m, point)))

/** The rectangle between two points of the screen, inside the picture. Null when it is too small. */
export function rectBetween(m: Matrix, from: Point, to: Point): RegionShape | null {
  const box = boxOf([inPicture(m, from), inPicture(m, to)])
  const points = [clamp(box.left), clamp(box.top), clamp(box.right), clamp(box.bottom)]
  return bigEnough(m, { shape: 'rect', points })
}

function bigEnough(m: Matrix, region: RegionShape): RegionShape | null {
  const { left, top, right, bottom } = screenBox(m, region)
  return right - left >= LEAST && bottom - top >= LEAST ? region : null
}

function distance(point: Point, from: Point, to: Point): number {
  const [x, y] = [to.x - from.x, to.y - from.y]
  const length = x * x + y * y
  const along = length ? clamp(((point.x - from.x) * x + (point.y - from.y) * y) / length) : 0
  return Math.hypot(point.x - from.x - along * x, point.y - from.y - along * y)
}

/** Leaves out the points that change the line by less than `most` (Douglas-Peucker). */
function simpler(line: readonly Point[], most: number): Point[] {
  const kept = new Set([0, line.length - 1])
  const open: [number, number][] = [[0, line.length - 1]]
  for (let part = open.pop(); part; part = open.pop()) {
    const [from, to] = part
    let far = 0
    let at = -1
    for (let one = from + 1; one < to; one++) {
      const away = distance(line[one]!, line[from]!, line[to]!)
      if (away > far) [far, at] = [away, one]
    }
    if (far <= most) continue
    kept.add(at)
    open.push([from, at], [at, to])
  }
  return line.filter((_, at) => kept.has(at))
}

/** The shape that a drawn line closes. Null when it is too small. */
export function shapeOf(m: Matrix, line: readonly Point[]): RegionShape | null {
  let drawn = line.map((point) => onScreen(m, { x: clamp(point.x), y: clamp(point.y) }))
  for (let most = 1; ; most *= 2) {
    drawn = simpler(drawn, most)
    if (drawn.length <= POINTS_MAX) break
  }
  return outlineOf(m, drawn.map((point) => inPicture(m, point)))
}

/** A drawn line with all its points, which is quick enough for each move of the pointer. */
export function outlineOf(m: Matrix, line: readonly Point[]): RegionShape | null {
  if (line.length < 3) return null
  const points = line.flatMap(({ x, y }) => [clamp(x), clamp(y)])
  return bigEnough(m, { shape: 'free', points })
}

function stretched(region: RegionShape, to: Box): RegionShape {
  const from = boxOf(pointsOf(region))
  const part = (value: number, a: number, b: number, c: number, d: number) => clamp(c + (b > a ? (value - a) / (b - a) : 0) * (d - c))
  return {
    shape: region.shape,
    points: region.points.map((value, at) => (at % 2
      ? part(value, from.top, from.bottom, to.top, to.bottom)
      : part(value, from.left, from.right, to.left, to.right))),
  }
}

/** Moves a region by pixels of the screen, inside the picture. */
export function movedBy(m: Matrix, region: RegionShape, by: Point): RegionShape {
  const box = boxOf(pointsOf(region))
  const step = turnedBack(m, by)
  const [x, y] = [clamp(step.x, -box.left, 1 - box.right), clamp(step.y, -box.top, 1 - box.bottom)]
  return stretched(region, { left: box.left + x, right: box.right + x, top: box.top + y, bottom: box.bottom + y })
}

/** Moves the right and the lower side of a region, as the screen shows it, by pixels. */
export function sizedBy(m: Matrix, region: RegionShape, by: Point): RegionShape {
  const box = boxOf(pointsOf(region))
  const step = turnedBack(m, by)
  const corner = turnedBack(m, { x: 1, y: 1 })
  const least = turnedBack(m, { x: LEAST, y: LEAST })
  const [wide, high] = [Math.abs(least.x), Math.abs(least.y)]
  return stretched(region, {
    left: corner.x > 0 ? box.left : clamp(box.left + step.x, 0, Math.max(0, box.right - wide)),
    right: corner.x > 0 ? clamp(box.right + step.x, Math.min(1, box.left + wide)) : box.right,
    top: corner.y > 0 ? box.top : clamp(box.top + step.y, 0, Math.max(0, box.bottom - high)),
    bottom: corner.y > 0 ? clamp(box.bottom + step.y, Math.min(1, box.top + high)) : box.bottom,
  })
}

/** A point of the picture at a point of the screen. */
export function pointAt(m: Matrix, at: Point): RegionShape {
  const { x, y } = inPicture(m, at)
  return { shape: 'point', points: [clamp(x), clamp(y)] }
}

/** What the viewer shows of a region. A point has no size of its own. */
export function boxAround(regions: readonly RegionShape[]): Box {
  const { left, top, right, bottom } = boxOf(regions.flatMap(pointsOf))
  const more = right - left || bottom - top ? 0 : 0.04
  return { left: left - more, top: top - more, right: right + more, bottom: bottom + more }
}

/** A rectangle in the middle of what the pane shows of the picture. */
export function rectInView(m: Matrix, view: { readonly width: number; readonly height: number }): RegionShape {
  const picture = screenBox(m, { shape: 'rect', points: [0, 0, 1, 1] })
  const [left, right] = [Math.max(0, picture.left), Math.min(view.width, picture.right)]
  const [top, bottom] = [Math.max(0, picture.top), Math.min(view.height, picture.bottom)]
  const [x, y] = [(left + right) / 2, (top + bottom) / 2]
  const [wide, high] = [Math.max(LEAST, (right - left) / 5), Math.max(LEAST, (bottom - top) / 10)]
  return rectBetween(m, { x: x - wide, y: y - high }, { x: x + wide, y: y + high }) ?? { shape: 'rect', points: [0.3, 0.4, 0.7, 0.6] }
}

function holds(points: readonly Point[], { x, y }: Point): boolean {
  let inside = false
  points.forEach((one, at) => {
    const next = points[(at + 1) % points.length]!
    if (one.y > y !== next.y > y && x < ((next.x - one.x) * (y - one.y)) / (next.y - one.y) + one.x) inside = !inside
  })
  return inside
}

/** The smallest region at a point of the screen: one inside another can be reached too. */
export function regionAt<T extends RegionShape>(m: Matrix, regions: readonly T[], point: Point): T | null {
  const size = (region: T) => {
    const { left, top, right, bottom } = boxOf(pointsOf(region))
    return (right - left) * (bottom - top)
  }
  const there = inPicture(m, point)
  return regions.filter((region) => holds(pointsOf(region), there)).sort((one, other) => size(one) - size(other))[0] ?? null
}
