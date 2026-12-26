import { describe, expect, it } from 'vitest'
import { hierarchyAround, placeInHierarchy } from './hierarchy'

const place = (edges: Record<string, string>) =>
  placeInHierarchy(Object.keys(edges).map((id) => ({ id })), (row) => edges[row.id])
const parents = (edges: Record<string, string>) => Object.fromEntries(place(edges).parentOf)

describe('placeInHierarchy', () => {
  it('keeps a valid hierarchy, whatever the row order', () => {
    const edges = { c: 'b', b: 'a', a: '', d: '' }
    expect(parents(edges)).toEqual(edges)
  })

  it.each([
    ['itself', { a: 'a', x: 'a' }, { a: '', x: 'a' }],
    ['each other', { a: 'b', b: 'a', x: 'a' }, { a: '', b: '', x: 'a' }],
    ['a longer loop', { x: 'b', a: 'b', b: 'c', c: 'a', y: 'x' }, { x: 'b', a: '', b: '', c: '', y: 'x' }],
    ['a parent that is not listed', { a: 'gone', x: 'a' }, { a: '', x: 'a' }],
  ])('makes a row that waits under %s a root and keeps what is under it', (_label, edges, expected) => {
    expect(parents(edges)).toEqual(expected)
  })

  it('shows a match with what is above and below it', () => {
    const edges = { a: '', b: 'a', c: 'b', d: 'c', side: 'a' }
    expect([...hierarchyAround(['c'], place(edges))].sort()).toEqual(['a', 'b', 'c', 'd'])
    expect([...hierarchyAround(['d', 'b'], place(edges))].sort()).toEqual(['a', 'b', 'c', 'd'])
  })
})
