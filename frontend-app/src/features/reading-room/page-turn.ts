/** One leaf of the open book, drawn in frames for an SVG animation of its path. */
const SPINE = 372
const MIDDLE = 258
const WIDTH = 45
const HALF_HEIGHT = 30
const STEPS = 6
const FRAMES = 26
/** The part of a cycle in which the leaf moves; then the book rests. */
const TURNING = 0.46
/** How far the outer edge of the leaf stays behind the edge at the spine, in radians. */
const LAG = 0.95
/** The leaf comes nearer to the eye at the top of its way, so it is drawn larger. */
const NEARER = 0.005

type Point = [x: number, half: number]

const round = (value: number): number => Math.round(value * 10) / 10
const ease = (t: number): number => (1 - Math.cos(Math.PI * t)) / 2

/** Points of the leaf from the spine to its outer edge at time `t` (0 right, 1 left). */
function leaf(t: number): Point[] {
  const angle = Math.PI * ease(t)
  const lag = LAG * Math.sin(Math.PI * t)
  let x = 0
  let height = 0
  const points: Point[] = [[0, 1]]
  for (let step = 1; step <= STEPS; step += 1) {
    const at = angle + lag * (0.35 - step / STEPS)
    x += Math.cos(at) * (WIDTH / STEPS)
    height += Math.sin(at) * (WIDTH / STEPS)
    const near = 1 + Math.max(0, height) * NEARER
    points.push([x * near, near])
  }
  return points
}

function outline(points: Point[]): string {
  const top = points.map(([x, near]) => `${round(SPINE + x)} ${round(MIDDLE - HALF_HEIGHT * near)}`)
  const bottom = points.map(([x, near]) => `${round(SPINE + x)} ${round(MIDDLE + HALF_HEIGHT * near)}`).reverse()
  // i18n-exempt: SVG path data
  return `M${[...top, ...bottom].join('L')}Z`
}

/** Five lines of text. The last line is short: it ends at `from` on one side of the leaf, at `to` on the other. */
function text(points: Point[], [from, to]: readonly [number, number]): string {
  return [-18, -8.4, 1.2, 10.8, 19.2].map((line, index) => {
    const [first, last] = index === 4 ? [from, to] : [1, 5]
    // i18n-exempt: SVG path data
    return `M${points.slice(first, last + 1).map(([x, near]) => `${round(SPINE + x)} ${round(MIDDLE + line * near)}`).join('L')}`
  }).join('')
}

const FRONT = [1, 3] as const
const BACK = [3, 5] as const

const times = Array.from({ length: FRAMES + 1 }, (_, index) => index / FRAMES)
const leaves = times.map(leaf)
const frames = (draw: (points: Point[]) => string): string => {
  const all = leaves.map(draw)
  return [...all, all.at(-1)].join(';')
}

export const pageTurn = {
  keyTimes: [...times.map((time) => (time * TURNING).toFixed(4)), '1'].join(';'),
  outline: frames(outline),
  front: frames((points) => text(points, FRONT)),
  back: frames((points) => text(points, BACK)),
  /** The front shows until the middle of the way. */
  sides: `0;${((TURNING / 2)).toFixed(4)};1`,
}

/** The two pages that lie still, equal to the first and the last frame. */
export const stillPages = {
  left: outline(leaf(1)),
  right: outline(leaf(0)),
  leftText: text(leaf(1), BACK),
  rightText: text(leaf(0), FRONT),
}
