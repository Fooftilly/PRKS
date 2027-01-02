import { describe, expect, it } from 'vitest'
import { after, back, byPoints, fromMatrix, inside, nearly, placed, toMatrix, type Similarity } from './compare'

const near = (one: { x: number; y: number }, x: number, y: number) => { expect([one.x, one.y]).toEqual([expect.closeTo(x, 6), expect.closeTo(y, 6)]) }

describe('two pictures on one table', () => {
  it('starts with the second one inside the first, both upright', () => {
    const fit = inside({ width: 1000, height: 2000, turn: 0 }, { width: 400, height: 400, turn: 0 })
    near(placed(fit, { x: 0, y: 0 }), 0, 500)
    near(placed(fit, { x: 400, y: 400 }), 1000, 1500)
    // The second one lies on its side, and its page is turned to the right: its lower left corner is up on the left.
    const turned = inside({ width: 1000, height: 2000, turn: 0 }, { width: 200, height: 100, turn: 90 })
    near(placed(turned, { x: 0, y: 100 }), 0, 0)
    near(placed(turned, { x: 200, y: 0 }), 1000, 2000)
  })

  it('lays two points on two points', () => {
    const fit = byPoints([{ x: 100, y: 100 }, { x: 100, y: 300 }], [{ x: 0, y: 0 }, { x: 50, y: 0 }])!
    near(placed(fit, { x: 0, y: 0 }), 100, 100)
    near(placed(fit, { x: 50, y: 0 }), 100, 300)
    near(placed(fit, { x: 0, y: 50 }), -100, 100)
    expect(byPoints([{ x: 5, y: 5 }, { x: 6, y: 5 }], [{ x: 0, y: 0 }, { x: 90, y: 0 }])).toBeNull()
  })

  it('goes there and back, also through the numbers of a viewer', () => {
    const fit: Similarity = { a: 0.6, b: 0.8, e: 7, f: -3 }
    const same = after(back(fit), fit)
    near(placed(same, { x: 12, y: 34 }), 12, 34)
    const size = { width: 300, height: 200 }
    expect(fromMatrix(toMatrix(fit, size), size)).toEqual({ a: expect.closeTo(0.6, 9), b: expect.closeTo(0.8, 9), e: 7, f: -3 })
    expect(nearly(toMatrix(fit, size), toMatrix({ ...fit, e: 7.4 }, size))).toBe(true)
    expect(nearly(toMatrix(fit, size), toMatrix({ ...fit, e: 8 }, size))).toBe(false)
  })
})
