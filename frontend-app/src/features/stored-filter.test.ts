import '../../../frontend/js/research-links.js'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import type { Component } from 'vue'
import ArgumentsIndexRoute from './arguments/ArgumentsIndexRoute.vue'
import { acceptArgumentIndexItem } from './arguments/projection'
import ConceptsIndexRoute from './concepts/ConceptsIndexRoute.vue'
import PositionsIndexRoute from './positions/PositionsIndexRoute.vue'

afterEach(() => sessionStorage.clear())

const rows = [{ id: 'R1', name: 'Memory' }, { id: 'R2', name: 'Archive' }]
const lists: [string, Component, object[]][] = [
  ['Concepts', ConceptsIndexRoute, rows.map((row) => ({ ...row, aliases: [], parents: [], subconcept_count: 0, mention_count: 0 }))],
  ['Positions', PositionsIndexRoute, rows.map((row) => ({ ...row, description: '' }))],
  ['Arguments', ArgumentsIndexRoute, rows.map((row) => acceptArgumentIndexItem(row)!)],
]

describe.each(lists)('the %s list', (_name, route, items) => {
  const open = () => mount(route, { props: { projection: { availability: 'ready', kind: 'all', items, generation: 1 } } })
  const input = (list: ReturnType<typeof open>) => list.get<HTMLInputElement>('.prks-name-filter input')
  const shown = (list: ReturnType<typeof open>) => list.findAll('a.prks-research-row').length

  it('has its filter again after another page, until the filter is cleared', async () => {
    const first = open()
    await input(first).setValue('Mem')
    first.unmount()

    const second = open()
    expect([input(second).element.value, shown(second)]).toEqual(['Mem', 1])
    await second.get('.prks-name-filter button').trigger('click')
    await flushPromises()
    second.unmount()

    const third = open()
    expect([input(third).element.value, shown(third)]).toEqual(['', 2])
    third.unmount()
  })
})
