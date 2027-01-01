import { describe, expect, it } from 'vitest'
import { inPicture, movedBy, onScreen, rectBetween, rectInView, regionAt, screenBox, shapeOf, sizedBy, type Matrix, type RegionShape } from './region-shape'

/** 400 by 200 pixels, 50 from the left and 20 from the top. */
const upright: Matrix = { a: 400, b: 0, c: 0, d: 200, e: 50, f: 20 }
/** The same picture turned to the right: its left side is on top. */
const turned: Matrix = { a: 0, b: 400, c: -200, d: 0, e: 250, f: 20 }
const rect = (...points: number[]): RegionShape => ({ shape: 'rect', points })
const near = (region: RegionShape | null) => region?.points.map((value) => Number(value.toFixed(3)))

describe('a region of a picture', () => {
  it.each([upright, turned])('goes to the screen and back', (matrix) => {
    const { x, y } = inPicture(matrix, onScreen(matrix, { x: 0.3, y: 0.8 }))
    expect([x, y]).toEqual([expect.closeTo(0.3), expect.closeTo(0.8)])
  })

  it('is drawn in any direction, and ends at the edge of the picture', () => {
    expect(near(rectBetween(upright, { x: 250, y: 120 }, { x: 10, y: 60 }))).toEqual([0, 0.2, 0.5, 0.5])
    expect(near(rectBetween(turned, { x: 250, y: 20 }, { x: 150, y: 120 }))).toEqual([0, 0, 0.25, 0.5])
    expect(rectBetween(upright, { x: 100, y: 100 }, { x: 104, y: 160 })).toBeNull()
  })

  it.each([[upright, [0.225, 0.2, 0.425, 0.4]], [turned, [0.2, 0.15, 0.4, 0.35]]])('moves as the screen shows it', (matrix, to) => {
    expect(near(movedBy(matrix, rect(0.2, 0.2, 0.4, 0.4), { x: 10, y: 0 }))).toEqual(to)
    const right = movedBy(matrix, rect(0.2, 0.2, 0.4, 0.4), { x: 9999, y: 9999 })
    const [own, all] = [screenBox(matrix, right), screenBox(matrix, rect(0, 0, 1, 1))]
    expect([own.right, own.bottom]).toEqual([expect.closeTo(all.right), expect.closeTo(all.bottom)])
  })

  it.each([upright, turned])('gets its size on the right and below, and never vanishes', (matrix) => {
    const before = screenBox(matrix, rect(0.2, 0.2, 0.4, 0.4))
    const after = screenBox(matrix, sizedBy(matrix, rect(0.2, 0.2, 0.4, 0.4), { x: 10, y: -5 }))
    expect(Object.values(after)).toEqual([before.left, before.top, before.right + 10, before.bottom - 5].map((value) => expect.closeTo(value)))
    const least = screenBox(matrix, sizedBy(matrix, rect(0.2, 0.2, 0.4, 0.4), { x: -9999, y: -9999 }))
    expect([least.right - least.left, least.bottom - least.top]).toEqual([expect.closeTo(8), expect.closeTo(8)])
  })

  it('starts in the middle of what the pane shows', () => {
    expect(near(rectInView(upright, { width: 250, height: 400 }))).toEqual([0.15, 0.4, 0.35, 0.6])
  })

  it('keeps only the points of a drawn line that count, and at most 500', () => {
    const side = Array.from({ length: 50 }, (_, at) => ({ x: 0.1 + at / 100, y: 0.1 }))
    expect(near(shapeOf(upright, [...side, { x: 0.59, y: 0.9 }]))).toEqual([0.1, 0.1, 0.59, 0.1, 0.59, 0.9])
    const wild = Array.from({ length: 3000 }, (_, at) => ({ x: (at % 100) / 100, y: at % 2 ? at / 3000 : 0 }))
    expect(shapeOf(upright, wild)!.points.length).toBeLessThanOrEqual(1000)
    expect(shapeOf(upright, [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }])).toBeNull()
  })

  it('is found inside its outline', () => {
    const free = { shape: 'free', points: [0, 0, 1, 0, 0, 1], id: 'free' } as const
    const shapes = [{ ...free, points: [...free.points] }, { ...rect(0.1, 0.1, 0.2, 0.2), id: 'rect' }]
    expect([{ x: 110, y: 50 }, { x: 60, y: 30 }, { x: 440, y: 210 }].map((point) => regionAt(upright, shapes, point)?.id)).toEqual(['rect', 'free', undefined])
  })
})
