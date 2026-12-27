import { describe, expect, it } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { parentOptions } from './parent-options'

const rows = [
  { id: 'root', title: 'Archive', parent_id: null },
  { id: 'street', title: 'Straßenbau', parent_id: 'root' },
  { id: 'notes', title: 'Notes', parent_id: 'street' },
]

describe('parentOptions', () => {
  it('folds names and paths like every name filter', () => {
    const names = (query: string) => parentOptions(rows, query, row => row.title).map(option => option.name)
    expect(names('STRASSEN')).toEqual(['Straßenbau', 'Notes'])
    expect(names('archive')).toEqual(['Archive', 'Straßenbau', 'Notes'])
    expect(names('NOTES')).toEqual(['Notes'])
    expect(names('archive → STRASSENBAU')).toEqual(['Straßenbau', 'Notes'])
    expect(names('archive → straßenbau → notes')).toEqual(['Notes'])
  })

  it('leads with the spelling typed when names differ only in accents', () => {
    const rows = ['Skolastika', 'Škola', 'Skola'].map(title => ({ id: title, title, parent_id: null }))
    const names = (query: string) => parentOptions(rows, query, row => row.title).map(option => option.name)
    expect(names('skola')).toEqual(['Skola', 'Škola', 'Skolastika'])
    expect(names('škola')).toEqual(['Škola', 'Skola', 'Skolastika'])
  })

  it('lists the picked row first so a repeated title keeps the pick', () => {
    const twins = [
      { id: 'top', title: 'Survey', parent_id: null },
      { id: 'west', title: 'West', parent_id: null },
      { id: 'survey', title: 'Survey', parent_id: 'west' },
    ]
    const ids = (picked?: string) => parentOptions(twins, 'Survey', row => row.title, { pickedId: picked }).map(option => option.item.id)
    expect(ids()).toEqual(['top', 'survey'])
    expect(ids('survey')).toEqual(['survey', 'top'])
    expect(ids('west')).toEqual(['top', 'survey'])
  })
})
