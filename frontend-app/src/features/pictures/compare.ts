import type { Matrix, Point } from './region-shape'

/** Two pictures on one table: how the second one lies on the first. All lengths are pixels of the pictures. */

export interface Size { readonly width: number; readonly height: number }
/** x' = a·x − b·y + e, y' = b·x + a·y + f: moves, turns and scales, and never stretches. */
export interface Similarity { readonly a: number; readonly b: number; readonly e: number; readonly f: number }

export const placed = ({ a, b, e, f }: Similarity, { x, y }: Point): Point => ({ x: a * x - b * y + e, y: b * x + a * y + f })
/** First `inner`, then `outer`. */
export function after(outer: Similarity, inner: Similarity): Similarity {
  const { x: e, y: f } = placed(outer, { x: inner.e, y: inner.f })
  return { a: outer.a * inner.a - outer.b * inner.b, b: outer.b * inner.a + outer.a * inner.b, e, f }
}
export function back({ a, b, e, f }: Similarity): Similarity {
  const size = a * a + b * b
  return { a: a / size, b: -b / size, e: -(a * e + b * f) / size, f: (b * e - a * f) / size }
}

/** A viewer counts in parts of the width and the height. */
export const fromMatrix = ({ a, b, e, f }: Matrix, { width }: Size): Similarity => ({ a: a / width, b: b / width, e, f })
export const toMatrix = ({ a, b, e, f }: Similarity, { width, height }: Size): Matrix =>
  ({ a: a * width, b: b * width, c: -b * height, d: a * height, e, f })

/** Puts `from` on `to`, with a scale and a clockwise turn. */
function about(from: Point, to: Point, scale: number, turn: number): Similarity {
  const [a, b] = [scale * Math.cos(turn), scale * Math.sin(turn)]
  return { a, b, e: to.x - a * from.x + b * from.y, f: to.y - b * from.x - a * from.y }
}

interface TurnedSize extends Size { readonly turn: number }
const upright = ({ width, height, turn }: TurnedSize): Size => (turn % 180 ? { width: height, height: width } : { width, height })
const middle = ({ width, height }: Size): Point => ({ x: width / 2, y: height / 2 })

/** Before the user says more: the second picture as large as it can be inside the first, both upright. */
export function inside(first: TurnedSize, second: TurnedSize): Similarity {
  const [one, other] = [upright(first), upright(second)]
  return about(middle(second), middle(first), Math.min(one.width / other.width, one.height / other.height), (second.turn - first.turn) * Math.PI / 180)
}

export type Pair = readonly [Point, Point]
/** Lays the two points of the second picture on those of the first. Null when two points are nearly one. */
export function byPoints(first: Pair, second: Pair): Similarity | null {
  const [from, to] = [second, first].map(([one, other]) => ({ x: other.x - one.x, y: other.y - one.y })) as [Point, Point]
  const [short, long] = [Math.hypot(from.x, from.y), Math.hypot(to.x, to.y)]
  if (short < 10 || long < 10) return null
  return about(second[0], first[0], long / short, Math.atan2(to.y, to.x) - Math.atan2(from.y, from.x))
}

/** Less than half a pixel of the screen apart. */
export const nearly = (one: Matrix, other: Matrix): boolean =>
  (Object.keys(one) as (keyof Matrix)[]).every((name) => Math.abs(one[name] - other[name]) < 0.5)
