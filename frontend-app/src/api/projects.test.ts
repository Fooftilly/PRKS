import { describe, expect, it } from 'vitest'
import { parseProjectDetail } from './projects'

const PASSAGE = {
  chapter: null, title: '', quote: 'the quoted text', work_id: 'W-1', work_title: 'Prisms', asset_id: 'AS-1', asset_primary: true,
  asset_state: 'active', source_sha256: 'hash-1', source_state: 'current', page_index_start: 4, page_index_end: 5, page_label_start: '3', page_label_end: '4',
}

function detail(target: Record<string, unknown>) {
  return {
    id: 'RP-1', title: 'T', purpose: '', description: '', scope: '', state: 'active', color: '', symbol: '', revision: 0,
    created_at: '', updated_at: '', questions: [],
    links: [{
      id: 'RL-1', question_id: null, role: 'related', locator: '', note: '', revision: 0, created_at: '', updated_at: '',
      target: { id: 'PS-1', label: 'the quoted text', kind: null, project_id: null, project_title: null, ...target },
    }],
  }
}

describe('Research Project answers', () => {
  it('reads the place of a linked Passage', () => {
    const read = parseProjectDetail(detail({ type: 'passage', passage: PASSAGE }))
    expect(read.links[0].target.passage).toEqual(PASSAGE)
  })

  it('refuses a Passage link without its place', () => {
    expect(() => parseProjectDetail(detail({ type: 'passage' }))).toThrow()
    expect(() => parseProjectDetail(detail({ type: 'passage', passage: { ...PASSAGE, page_index_start: -1 } }))).toThrow()
    expect(() => parseProjectDetail(detail({ type: 'passage', passage: { ...PASSAGE, source_state: 'moved' } }))).toThrow()
  })
})
