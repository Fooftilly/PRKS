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
  })
})
