import { describe, expect, it, vi } from 'vitest'
import { parseWorkMergePreview, type WorkFacts } from '../../api/work-merge'
import { factsPayload, previewPayload } from '../../api/work-merge.fixtures'
import {
  mergeAnswers, mergeDecisions, mergeRefusalMessage, mergeSummary, mergeVersionChoices, sourceHoldsMore, workDetail,
} from './model'

/** A cached `i18n.js` from an older build: it answers every key under `prefix` with the key itself. */
function cachedRuntimeLacks(prefix: string): () => void {
  const runtime = window.prksI18n!
  const real = runtime.t.bind(runtime)
  const spy = vi.spyOn(runtime, 't').mockImplementation((key, params) => (key.startsWith(prefix) ? key : real(key, params)))
  return () => spy.mockRestore()
}

const preview = parseWorkMergePreview(previewPayload())
const prefix = 'p'.repeat(200)
const longNotes = {
  research: {
    source: { chars: 219, excerpt: prefix, text: `${prefix} kept by the source` },
    target: { chars: 219, excerpt: prefix, text: `${prefix} kept by the target` },
  },
  private: { source: { chars: 0, excerpt: '', text: '' }, target: { chars: 0, excerpt: '', text: '' } },
}

describe('Work merge model', () => {
  it('asks one question per decision, with both sides and a join for notes', () => {
    const decisions = mergeDecisions(preview)
    expect(decisions.map((d) => d.name)).toEqual(['folder', 'note:research'])
    expect(decisions[0]?.options.map((o) => [o.value, o.detail])).toEqual([['target', 'Thesis'], ['source', 'Inbox']])
    expect(decisions[1]?.label).toBe('Research Notes')
    expect(decisions[1]?.options.map((o) => o.value)).toEqual(['target', 'source', 'both'])
  })

  it('asks which paper copy to keep, with its place and return date', () => {
    const decisions = mergeDecisions(parseWorkMergePreview(previewPayload({
      choices: ['paper'],
      paper: {
        source: { copy_place: 'Shelf 3', borrowed_until: '2027-01-20' },
        target: { copy_place: 'Office', borrowed_until: '' },
      },
    })))
    expect(decisions.map((d) => d.label)).toEqual(['Paper copy'])
    expect(decisions[0]?.options.map((o) => [o.value, o.detail])).toEqual([
      ['target', 'On paper · Office'],
      ['source', expect.stringMatching(/^On paper · Shelf 3 · borrowed until .*2027/)],
    ])
  })

  it('offers each frozen Version value the target’s value, under the Version it belongs to', () => {
    expect(mergeVersionChoices(preview)).toEqual([{
      manifestation_id: 'MF-11111111',
      label: 'Version MF-11111111',
      choices: [{
        choice: 'version:MF-11111111:title',
        field: 'title',
        inherit: 'Show the target’s title “Ethics”',
        keep: 'Unchecked, this Version keeps “Draft copy” as its own title.',
      }],
    }])
  })

  it('tells apart two Versions that would freeze the same value, and groups a Version’s title and abstract', () => {
    const frozen = (mid: string, field: string, value: string, target: string) => ({
      manifestation_id: mid, field, value, target_value: target, choice: `version:${mid}:${field}`,
    })
    const groups = mergeVersionChoices(parseWorkMergePreview(previewPayload({
      versions: {
        moved: 2, files: 2, version_credits: 0, shows_target: [],
        frozen: [
          frozen('MF-11111111', 'abstract', 'Old abstract', 'New abstract'),
          frozen('MF-22222222', 'title', 'Draft copy', 'Ethics'),
          frozen('MF-11111111', 'title', 'Draft copy', 'Ethics'),
        ],
      },
    })))
    expect(groups.map((group) => group.label)).toEqual(['Version MF-11111111', 'Version MF-22222222'])
    expect(groups[0]?.choices.map((choice) => choice.choice))
      .toEqual(['version:MF-11111111:title', 'version:MF-11111111:abstract'])
    expect(groups[1]?.choices.map((choice) => choice.choice)).toEqual(['version:MF-22222222:title'])
    expect(groups[0]?.choices[0]?.inherit).toBe(groups[1]?.choices[0]?.inherit)
  })

  it('keeps each Version choice distinct when a cached runtime lacks the merge messages', () => {
    const restore = cachedRuntimeLacks('workMerge.')
    try {
      const frozen = (field: string, value: string, target: string) => ({
        manifestation_id: 'MF-11111111', field, value, target_value: target, choice: `version:MF-11111111:${field}`,
      })
      const conflicted = parseWorkMergePreview(previewPayload({
        versions: {
          moved: 1, files: 1, version_credits: 0, shows_target: [],
          frozen: [frozen('title', 'Draft copy', 'Ethics'), frozen('abstract', 'Old abstract', 'New abstract')],
        },
      }))
      const [group] = mergeVersionChoices(conflicted)
      expect(group?.label).toBe('Version MF-11111111')
      const [title, abstract] = group?.choices ?? []
      expect(title?.inherit).toContain('“Ethics”')
      expect(abstract?.inherit).toContain('“New abstract”')
      expect(abstract?.keep).toContain('“Old abstract”')
      expect(title?.inherit).not.toBe(abstract?.inherit)
      const answers = mergeAnswers(conflicted, Object.fromEntries(conflicted.choices.map((name) => [name, 'target' as const])), {
        [abstract!.choice]: true,
      })
      expect(answers?.[abstract!.choice]).toBe('target')
      expect(answers?.[title!.choice]).toBeUndefined()
    } finally {
      restore()
    }
  })

  it('names a Work by what tells two with one title apart', () => {
    expect(workDetail({ id: 'W-1', title: 'Ethics', linked_authors: 'Ada Lovelace', year: '1843', doc_type: 'book',
      manifestation_count: 2 })).toBe('Ada Lovelace · 1843 · book · 2 Versions · W-1')
    expect(workDetail({ id: 'W-2', title: 'Ethics', author_text: 'Anon' })).toBe('Anon · W-2')
  })

  it('suggests the swap only when the file to remove holds more and nothing less', () => {
    const work = (more: Record<string, number>) => ({ ...factsPayload('W-1', more) as unknown as WorkFacts, title: '' })
    const holds = (source: Record<string, number>, target: Record<string, number>) =>
      sourceHoldsMore({ source: work(source), target: work(target) })
    expect(holds({ highlights: 1 }, {})).toBe(true)
    expect(holds({ note_words: 4, other_marks: 1 }, { note_words: 4 })).toBe(true)
    expect(holds({}, {})).toBe(false)
    expect(holds({ highlights: 5 }, { note_words: 3 })).toBe(false)
    expect(holds({ tags: 5 }, {})).toBe(false)
  })

  it('shows each citation the merge drops, with its Argument and pages', () => {
    const lines = mergeSummary(parseWorkMergePreview(previewPayload({
      citations: {
        arguments: [{ id: 'A-1', name: 'Duty' }, { id: 'A-2', name: 'Care' }],
        collapsed: [{ argument_id: 'A-1', pages: '12' }, { argument_id: 'A-2', pages: '' }],
      },
    })))
    expect(lines).toContain('“Duty” (A-1) cites both files with pages “12”: one citation is dropped and the earlier one stays.')
    expect(lines).toContain('“Care” (A-2) cites both files with no pages: one citation is dropped and the earlier one stays.')
  })

  it('marks a note shown in part, and keeps both whole notes to compare', () => {
    const note = mergeDecisions(parseWorkMergePreview(previewPayload({ notes: longNotes })))[1]
    expect(note?.options[0]?.detail).toBe(`${prefix}… (the first 200 of 219 characters)`)
    expect(note?.options[0]?.detail).toBe(note?.options[1]?.detail)
    expect(note?.compare).toEqual({ source: `${prefix} kept by the source`, target: `${prefix} kept by the target` })
    expect(mergeDecisions(preview)[1]?.compare).toBeUndefined()
  })

  it('compares notes cut at 200 code points, not 200 UTF-16 units', () => {
    const start = '😀'.repeat(200)
    const note = mergeDecisions(parseWorkMergePreview(previewPayload({ notes: {
      research: {
        source: { chars: 201, excerpt: start, text: `${start}a` },
        target: { chars: 201, excerpt: start, text: `${start}b` },
      },
      private: { source: { chars: 0, excerpt: '', text: '' }, target: { chars: 0, excerpt: '', text: '' } },
    } })))[1]
    expect(note?.compare).toEqual({ source: `${start}a`, target: `${start}b` })
    expect(note?.options[0]?.detail).toBe(`${start}… (the first 200 of 201 characters)`)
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
    expect(lines[0]).toBe('“Ethics” receives 1 Version with 2 files.')
    expect(lines).toContain('Tags added: ethics.')
    expect(lines.at(-1)).toBe('Links to “Draft copy” will open the target.')
  })

  it('names each refusal and falls back for the rest', () => {
    expect(mergeRefusalMessage('MERGE_PLAN_CHANGED')).toContain('changed since this preview')
    expect(mergeRefusalMessage('MERGE_BLOCKED')).toContain('credited differently')
    expect(mergeRefusalMessage('MERGE_SUMMARY_TOO_LONG')).toContain('Shorten one of them')
    expect(mergeRefusalMessage('MERGE_LINK_NOTE_TOO_LONG')).toContain('Research Project link')
    expect(mergeRefusalMessage(null)).toContain('could not complete the merge')
  })
})
