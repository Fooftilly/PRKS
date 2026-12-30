import { onScreen, pointsOf, type Matrix, type Point, type RegionShape } from './region-shape'

/** Pixels: pins that stand closer than this would hide each other's numbers. */
const NEAR = 28
/** From the point up to the upper edge of its pin. */
const HIGH = 34
/** The digits and the dots of a label. */
const LETTER = 7

/** The points of a map that one pin shows. */
export interface Pin<T extends RegionShape> {
  readonly at: Point
  readonly label: string
  readonly width: number
  readonly regions: readonly [T, ...T[]]
}

type Numbered = RegionShape & { readonly id: string; readonly number: number }

function labelOf(numbers: readonly number[]): string {
  return numbers.length > 3 ? `${numbers.slice(0, 2).join(' · ')} +${numbers.length - 2}` : numbers.join(' · ')
}

/** The pins of the points, and one for all that stand close together. The selected point keeps its own pin and is the last, on top. */
export function pinsOf<T extends Numbered>(m: Matrix, regions: readonly T[], selected: string): Pin<T>[] {
  const groups: { at: Point; regions: [T, ...T[]] }[] = []
  const points = regions.filter(({ shape }) => shape === 'point')
  for (const region of points) {
    if (region.id === selected) continue
    const at = onScreen(m, pointsOf(region)[0]!)
    const near = groups.find((group) => Math.hypot(group.at.x - at.x, group.at.y - at.y) < NEAR)
    if (near) near.regions.push(region)
    else groups.push({ at, regions: [region] })
  }
  const chosen = points.find(({ id }) => id === selected)
  if (chosen) groups.push({ at: onScreen(m, pointsOf(chosen)[0]!), regions: [chosen] })
  return groups.map((group) => {
    const label = labelOf(group.regions.map(({ number }) => number))
    return { ...group, label, width: Math.max(24, label.length * LETTER + 14) }
  })
}

/** The pin at a point of the screen. Where the selected one covers others, a click means those. */
export function pinAt<T extends Numbered>(pins: readonly Pin<T>[], selected: string, point: Point): Pin<T> | null {
  const there = pins.filter(({ at, width }) => Math.abs(point.x - at.x) <= width / 2 && point.y >= at.y - HIGH && point.y <= at.y + 2)
  return there.find(({ regions }) => regions[0].id !== selected) ?? there[0] ?? null
}

/** Whether a zoom to the size `ratio` (now 1) parts the points of a pin. */
export function parts<T extends RegionShape>(m: Matrix, { regions }: Pin<T>, ratio: number): boolean {
  const [first, ...others] = regions.map((region) => onScreen(m, pointsOf(region)[0]!))
  return others.some((at) => Math.hypot(at.x - first!.x, at.y - first!.y) * ratio >= NEAR)
}

/** The next of the regions that one pin shows, so that every one of them can be reached. */
export function nextIn<T extends Numbered>({ regions }: Pin<T>, all: readonly T[], selected: string): T {
  const number = all.find(({ id }) => id === selected)?.number ?? 0
  return regions.find((region) => region.number > number) ?? regions[0]
}
