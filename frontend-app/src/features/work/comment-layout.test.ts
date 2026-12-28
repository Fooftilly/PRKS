import { describe, expect, it } from 'vitest'
import { layoutCards, routeLines } from './comment-layout'

const card = (id: string, top: number, height = 40) => ({ id, top, height })

describe('the comments beside the pages', () => {
  it('stand beside their text when there is room', () => {
    expect(layoutCards([card('a', 0), card('b', 100)], '')).toEqual([0, 100])
  })

  it('move down when they would cover each other', () => {
    expect(layoutCards([card('a', 0), card('b', 10), card('c', 20), card('d', 400)], '')).toEqual([0, 48, 96, 400])
  })

  it('make room for the one in focus on both sides', () => {
    expect(layoutCards([card('a', 0), card('b', 10), card('c', 20), card('d', 30)], 'c')).toEqual([-76, -28, 20, 68])
    expect(layoutCards([card('a', 0), card('b', 200), card('c', 210)], 'c')).toEqual([0, 162, 210])
  })

  it('do not follow a focus that is not here', () => {
    expect(layoutCards([card('a', 5)], 'gone')).toEqual([5])
    expect(layoutCards([], 'a')).toEqual([])
  })
})

describe('the lines to the comments', () => {
  const points = (way: string) => {
    const at: [number, number][] = []
    for (const [, step, one, two] of way.matchAll(/([MLHV]) (-?[\d.]+)(?: (-?[\d.]+))?/g)) {
      const [x, y] = at.at(-1) ?? [0, 0]
      at.push(step === 'H' ? [Number(one), y] : step === 'V' ? [x, Number(one)] : [Number(one), Number(two)])
    }
    return at
  }
  /** The heights at which a line passes one place of the gutter. */
  const passes = (way: string, x: number) => points(way).flatMap(([x2, y2], index, all) => {
    const [x1, y1] = all[index - 1] ?? [x2, y2]
    return x1 < x && x < x2 ? [y1 + (y2 - y1) * (x - x1) / (x2 - x1)] : []
  })

  it('rise to the card at 45 degrees', () => {
    expect(routeLines([{ from: 50, to: 30 }], -10, 24)).toEqual(['M -10 50 H 4 L 24 30'])
    expect(routeLines([{ from: 60, to: 30 }], -20, 24)).toEqual(['M -20 60 H -6 L 24 30'])
    expect(routeLines([{ from: 50, to: 50 }], -10, 24)).toEqual(['M -10 50 H 24 L 24 50'])
  })

  it('go down or up on tracks of their own and never cross', () => {
    for (const lines of [
      [{ from: 10, to: 15 }, { from: 14, to: 80 }, { from: 18, to: 160 }, { from: 40, to: 240 }],
      [{ from: 100, to: -200 }, { from: 103, to: -100 }, { from: 106, to: 0 }, { from: 109, to: 90 }],
      [{ from: 100, to: 20 }, { from: 110, to: 200 }],
      Array.from({ length: 12 }, (_, index) => ({ from: index * 3, to: 10 + index * 60 })),
    ]) {
      const ways = routeLines(lines, -10, 24)
      const upright = ways.flatMap((way) => points(way).flatMap(([x, y], at, all) => {
        const next = all[at + 1]
        return next?.[0] === x && next[1] !== y ? [{ x, top: Math.min(y, next[1]), bottom: Math.max(y, next[1]) }] : []
      }))
      for (const one of upright) {
        const on = upright.filter(({ x, top, bottom }) => Math.abs(x - one.x) < 1 && top < one.bottom && one.top < bottom)
        expect(on).toEqual([one])
      }
      for (let x = -9.95; x < 24; x += 0.5) {
        const heights = ways.map((way) => passes(way, x)[0]!)
        expect(heights, `${ways.join(' ')} at ${x}`).toEqual([...heights].sort((a, b) => a - b))
      }
      ways.forEach((way, index) => expect(points(way).at(-1)).toEqual([24, lines[index]!.to]))
    }
  })
})
