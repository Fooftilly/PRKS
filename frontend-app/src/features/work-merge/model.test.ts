import { describe, expect, it } from 'vitest'
import { parseWorkMergePreview } from '../../api/work-merge'
import { previewPayload } from '../../api/work-merge.fixtures'
import { mergeAnswers, mergeDecisions, mergeRefusalMessage, mergeSummary, mergeVersionChoices } from './model'

const preview = parseWorkMergePreview(previewPayload())

describe('Work merge model', () => {
  it('asks one question per decision, with both sides and a join for notes', () => {
    const decisions = mergeDecisions(preview)
    expect(decisions.map((d) => d.name)).toEqual(['folder', 'note:research'])
    expect(decisions[0]?.options.map((o) => [o.value, o.detail])).toEqual([['target', 'Thesis'], ['source', 'Inbox']])
    expect(decisions[1]?.label).toBe('Research Notes')
    expect(decisions[1]?.options.map((o) => o.value)).toEqual(['target', 'source', 'both'])
  })

  it('offers each frozen Version value the target’s value', () => {
    expect(mergeVersionChoices(preview)).toEqual([{
      choice: 'version:MF-11111111:title',
      inherit: 'Show the target’s title “Ethics” on a moved Version',
      keep: 'Unchecked, that Version keeps “Draft copy” as its own title.',
    }])
  })

  it('sends nothing until every decision has an answer, and a Version answer only when it inherits', () => {
    expect(mergeAnswers(preview, { folder: 'target' }, {})).toBeNull()
    expect(mergeAnswers(preview, { folder: 'target', 'note:research': 'both' }, {})).toEqual({
      folder: 'target', 'note:research': 'both',
    })
    expect(mergeAnswers(preview, { folder: 'source', 'note:research': 'target' }, { 'version:MF-11111111:title': true }))
      .toEqual({ folder: 'source', 'note:research': 'target', 'version:MF-11111111:title': 'target' })
  })

  it('summarises what moves and where links go', () => {
    const lines = mergeSummary(preview)
    expect(lines[0]).toBe('1 Version with 2 files move to “Ethics”.')
    expect(lines).toContain('Tags added: ethics.')
    expect(lines.at(-1)).toBe('Links to “Draft copy” will open the target.')
  })

  it('names each refusal and falls back for the rest', () => {
    expect(mergeRefusalMessage('MERGE_PLAN_CHANGED')).toContain('changed since this preview')
    expect(mergeRefusalMessage('MERGE_BLOCKED')).toContain('credited differently')
    expect(mergeRefusalMessage(null)).toContain('could not complete the merge')
  })
})
