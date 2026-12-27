import { beforeEach, describe, expect, it, vi } from 'vitest'
import source from '../../../../frontend/js/research-graph-layout.js?raw'

type Place = { x: number; y: number }
type Box = { x1: number; x2: number; y1: number; y2: number }
type Name = { id: string; box: Box; record: Place & { r: number }; rank: number[] }
type Node = { id: string; type: string; label: string }
type Edge = { type: string; source: string; target: string }
interface Layout {
  arrange: (nodes: Node[], edges: Edge[], mode: string, force: (ids: string[], start: Map<string, Place>) => Map<string, Place>) =>
    { places: Map<string, Place>; loose: { ids: string[]; x: number; y: number; width: number; height: number } | null }
  withMoved: (plan: ReturnType<Layout['arrange']>, moved: Map<string, Place>) => ReturnType<Layout['arrange']>
  namesThatFit: (names: Name[], gap: number, held: Box[]) => Map<string, string>
  overviewBoxes: (places: (Place & { loose: boolean })[]) => Record<'all' | 'main', Box & { w: number; h: number }>
  mode: () => string
  setMode: (mode: string) => void
  moved: (mode: string) => Map<string, Place>
  move: (mode: string, id: string, place: Place) => void
  forgetMoved: (mode: string) => void
}
const page = window as unknown as { eval: (code: string) => void; prksResearchGraphLayout: Layout }
page.eval(source)
const layout = page.prksResearchGraphLayout

const nodes = (...ids: string[]) => ids.map((id) => ({ id, type: 'concept', label: id }))
const under = (source: string, target: string) => ({ type: 'concept_parent', source, target })
const start = (_ids: string[], places: Map<string, Place>) => places
const tree = (list: Node[], edges: Edge[]) => layout.arrange(list, edges, 'hierarchy', start)
const row = (places: Map<string, Place>, ...ids: string[]) => ids.map((id) => places.get(id)!.y)

describe('the hierarchy', () => {
  it('puts each record below everything it belongs to', () => {
    const { places } = tree(nodes('root', 'a', 'b', 'leaf'), [under('a', 'root'), under('b', 'a'), under('leaf', 'root'), under('leaf', 'b')])
    const [root, a, b, leaf] = row(places, 'root', 'a', 'b', 'leaf')
    expect(root < a && a < b && b < leaf).toBe(true)
  })

  it('puts a source below the Argument that cites it, and a reply below the Argument it answers', () => {
    const { places } = tree(nodes('position', 'argument', 'reply', 'work'), [
      { type: 'argument_position', source: 'argument', target: 'position' },
      { type: 'argument_argument', source: 'reply', target: 'argument' },
      { type: 'argument_source', source: 'reply', target: 'work' },
      { type: 'mentions_argument', source: 'work', target: 'argument' },
    ])
    expect(row(places, 'position', 'argument', 'reply', 'work')).toEqual([0, 130, 260, 390])
  })

  it('takes Arguments that answer each other', () => {
    const { places } = tree(nodes('a', 'b'), [
      { type: 'argument_argument', source: 'a', target: 'b' }, { type: 'argument_argument', source: 'b', target: 'a' },
    ])
    expect(new Set(row(places, 'a', 'b')).size).toBe(2)
  })

  it('keeps the records of one row apart', () => {
    const list = nodes('root', 'a', 'b', 'c', 'd', 'e')
    const { places } = tree(list, list.slice(1).map(({ id }) => under(id, 'root')))
    const xs = ['a', 'b', 'c', 'd', 'e'].map((id) => places.get(id)!.x).sort((a, b) => a - b)
    expect(xs.slice(1).every((x, i) => x - xs[i] >= 150)).toBe(true)
    expect(places.get('root')!.x).toBeCloseTo(xs[2])
  })
})

describe.each(['network', 'hierarchy'])('the %s arrangement', (mode) => {
  const list = nodes('a', 'b', 'c', 'd', 'x', 'y')
  const edges = [under('a', 'b'), under('c', 'd')]

  it('depends on the data, not on its order', () => {
    const places = (input: Node[], links: Edge[]) => [...layout.arrange(input, links, mode, start).places].sort()
    expect(places([...list].reverse(), [...edges].reverse())).toEqual(places(list, edges))
  })

  it('keeps the unconnected parts and the block of loose records apart', () => {
    const { places, loose } = layout.arrange(list, edges, mode, start)
    expect(new Set([...places.values()].map(({ x, y }) => `${x} ${y}`)).size).toBe(6)
    expect(loose!.ids).toEqual(['x', 'y'])
    const inside = ({ x, y }: Place) => Math.abs(x - loose!.x) <= loose!.width / 2 && Math.abs(y - loose!.y) <= loose!.height / 2
    expect(list.filter(({ id }) => inside(places.get(id)!)).map(({ id }) => id)).toEqual(['x', 'y'])
  })
})

it('has no block when every record has a relationship, and only the block when none has', () => {
  expect(tree(nodes('a', 'b'), [under('a', 'b')]).loose).toBeNull()
  expect(tree(nodes('a', 'b'), []).loose!.ids).toEqual(['a', 'b'])
  expect(tree([], [])).toEqual({ places: new Map(), loose: null })
})

describe('the names that fit', () => {
  const name = (id: string, x: number, y: number, rank = 0): Name =>
    ({ id, box: { x1: x - 50, x2: x + 50, y1: y + 20, y2: y + 40 }, record: { x, y, r: 14 }, rank: [rank] })
  const fit = (names: Name[], held: Box[] = []) => Object.fromEntries(layout.namesThatFit(names, 2, held))

  it('gives the place to the higher rank, and the other name stands above its record', () => {
    expect(fit([name('a', 0, 0), name('b', 60, 0, 1)])).toEqual({ b: 'below', a: 'above' })
  })

  it('leaves out a name without room on both sides', () => {
    expect(fit([name('a', 0, 0, 2), name('b', 40, 0, 1), name('c', 80, 0)])).toEqual({ a: 'below', b: 'above' })
  })

  it('covers no record and no held box', () => {
    expect(fit([name('a', 0, 0, 1), name('b', 0, 30)])).toEqual({ a: 'above', b: 'below' })
    expect(fit([name('a', 0, 0)], [{ x1: -10, x2: 10, y1: 30, y2: 35 }])).toEqual({ a: 'above' })
  })

  it('does not depend on the order of the records', () => {
    const names = [name('a', 0, 0), name('b', 60, 0), name('c', 120, 0)]
    expect(fit([...names].reverse())).toEqual(fit(names))
  })
})

describe('the overview', () => {
  const at = (x: number, y: number, loose = false) => ({ x, y, loose })

  it('counts one row of the loose records below the map', () => {
    const { all, main } = layout.overviewBoxes([at(0, 0), at(600, 100), at(0, 270, true), at(150, 270, true), at(0, 350, true), at(0, 430, true)])
    expect([all.y2, main.y2]).toEqual([430, 270])
  })

  it('counts one column of them beside the map', () => {
    const { all, main } = layout.overviewBoxes([at(0, 0), at(100, 900), at(400, 400, true), at(550, 400, true), at(400, 480, true)])
    expect([all.x2, main.x2, main.y2]).toEqual([550, 400, 900])
  })

  it('counts all of them when nothing else is there', () => {
    const { all, main } = layout.overviewBoxes([at(0, 0, true), at(0, 80, true)])
    expect(main).toEqual(all)
  })
})

describe('a record that a person put on the place of another', () => {
  const apart = (places: Map<string, Place>) => {
    const all = [...places.values()]
    return all.every((a, i) => all.slice(i + 1).every((b) => Math.abs(a.x - b.x) >= 75 || Math.abs(a.y - b.y) >= 60))
  }

  it('keeps its place, and the new loose record stays inside the block', () => {
    const corner = tree(nodes('a', 'b', 'c', 'd'), []).places.get('d')!
    const { places, loose } = layout.withMoved(tree(nodes('a', 'b', 'c', 'd'), []), new Map([['a', corner]]))
    expect(places.get('a')).toEqual(corner)
    expect(apart(places)).toBe(true)
    const d = places.get('d')!
    expect(Math.abs(d.x - loose!.x) < loose!.width / 2 && Math.abs(d.y - loose!.y) < loose!.height / 2).toBe(true)
  })

  it('leaves the block of loose records when a person took it out, and the block closes around the rest', () => {
    const plan = tree(nodes('a', 'b'), [])
    const far = { x: 900, y: 400 }
    const one = layout.withMoved(plan, new Map([['a', far]]))
    expect([one.places.get('a'), one.loose!.ids, one.loose!.x]).toEqual([far, ['b'], one.places.get('b')!.x])
    expect(one.loose!.width).toBeLessThan(plan.loose!.width)
    expect(layout.withMoved(plan, new Map([['a', far], ['b', { x: 900, y: 600 }]])).loose).toBeNull()
  })

  it('makes a connected record give way, and ignores a record that is gone', () => {
    const plan = tree(nodes('a', 'b', 'c'), [under('b', 'a'), under('c', 'b')])
    const moved = new Map([['a', plan.places.get('c')!], ['gone', plan.places.get('b')!]])
    const { places } = layout.withMoved(plan, moved)
    expect([places.get('a'), places.get('b'), places.size]).toEqual([plan.places.get('c'), plan.places.get('b'), 3])
    expect(apart(places)).toBe(true)
  })
})

describe('what a person moved', () => {
  let key: string | null
  let generation: number
  beforeEach(() => {
    localStorage.clear()
    key = 'one'
    generation = 0
    vi.stubGlobal('prksScopeRemovalGeneration', () => generation)
    vi.stubGlobal('prksBrowserScope', { current: () => (key ? { key } : null) })
  })

  it('stays with the account and the layout', () => {
    layout.move('network', 'a', { x: 1.4, y: 2 })
    layout.setMode('hierarchy')
    expect([layout.mode(), layout.moved('network').get('a'), layout.moved('hierarchy').size]).toEqual(['hierarchy', { x: 1, y: 2 }, 0])
    key = 'two'
    expect([layout.mode(), layout.moved('network').size]).toEqual(['network', 0])
    key = 'one'
    layout.forgetMoved('network')
    expect([layout.mode(), layout.moved('network').size]).toEqual(['hierarchy', 0])
  })

  it('is not kept without an account', () => {
    key = null
    layout.move('network', 'a', { x: 1, y: 2 })
    expect([localStorage.length, layout.moved('network').size]).toEqual([0, 0])
  })

  it('does not come back after another tab removed the data of the account', () => {
    key = 'removed'
    layout.move('network', 'a', { x: 1, y: 2 })
    localStorage.clear()
    generation = 1
    layout.move('network', 'a', { x: 3, y: 4 })
    layout.setMode('hierarchy')
    expect(localStorage.length).toBe(0)
  })

  it('takes back a write that the removal of the data overtook', () => {
    key = 'overtaken'
    layout.mode()
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
      generation = 1
      set.mockRestore()
      this.setItem(name, value)
    })
    layout.move('network', 'a', { x: 1, y: 2 })
    expect(localStorage.length).toBe(0)
  })

  it.each(['no JSON', '[]', '{"mode":"other","moved":{"network":{"a":[1],"b":["x",2],"c":[3,4]}}}'])('ignores damage in %s', (text) => {
    localStorage.setItem('prks.researchGraph.layout.v1:one', text)
    expect(layout.mode()).toBe('network')
    expect([...layout.moved('network').keys()].filter((id) => id !== 'c')).toEqual([])
  })

  it('survives a browser that denies storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    expect(() => layout.move('network', 'a', { x: 1, y: 2 })).not.toThrow()
    expect(layout.mode()).toBe('network')
    vi.restoreAllMocks()
  })
})
