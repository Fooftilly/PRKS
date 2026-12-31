import '../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import type { ProjectLink, ProjectQuestion, ProjectSummary } from '../../api/projects'
import {
  evidenceGroups,
  changedFields,
  rebasedDraft,
  clashedFields,
  linkTargetHref,
  matchesProject,
  matchesProjectLink,
  movedOrder,
  projectBibliographyParts,
  projectLinkGroups,
  targetTypeLabel,
  projectSummaryMeta,
  questionForest,
  questionTreeSize,
  rankProjects,
} from './view'

function question(id: string, order: number, extra: Partial<ProjectQuestion> = {}): ProjectQuestion {
  return {
    id,
    parent_question_id: null,
    kind: 'question',
    statement: id,
    notes: '',
    state: 'open',
    resolution: '',
    order_index: order,
    revision: 0,
    created_at: '',
    updated_at: '',
    ...extra,
  }
}

function link(id: string, extra: Partial<ProjectLink> = {}): ProjectLink {
  return {
    id,
    question_id: null,
    role: 'related',
    target: { type: 'work', id: 'W-1', label: 'Minima Moralia', kind: null, project_id: null, project_title: null },
    locator: '',
    note: '',
    revision: 0,
    created_at: '',
    updated_at: '',
    ...extra,
  }
}

describe('Research Project view helpers', () => {
  it('searches linked titles, types, locations and notes without exposing internal IDs', () => {
    const record = link('RL-secret', { locator: 'p. 108', note: 'Été in Berlin' })
    for (const query of ['moralia', 'WORK', '108', ' BERLIN ', '']) expect(matchesProjectLink(record, query)).toBe(true)
    expect(matchesProjectLink(record, 'RL-secret')).toBe(false)
  })

  it('finds a linked person with the words in another order and spelling', () => {
    const person = link('RL-n', {
      target: { type: 'person', id: 'P-1', label: 'Đorđe Balašević', kind: null, project_id: null, project_title: null },
    } as Partial<ProjectLink>)
    expect(matchesProjectLink(person, 'Balašević, Djordje')).toBe(true)
    expect(matchesProjectLink(person, 'Balašević, Ana')).toBe(false)
  })

  it('searches the PDF page a linked Passage shows', () => {
    const passage = (labels: [string, string], end = 107) => link('RL-p', {
      target: {
        type: 'passage', id: 'PA-1', label: 'Quote', kind: null, project_id: null, project_title: null,
        passage: {
          work_id: 'W-1', work_title: 'Work', quote: 'Quote', page_index_start: 107, page_index_end: end,
          page_label_start: labels[0], page_label_end: labels[1], chapter: null,
        },
      },
    } as Partial<ProjectLink>)
    expect(matchesProjectLink(passage(['ix', 'ix']), '108')).toBe(true)
    expect(matchesProjectLink(passage(['', '']), '108')).toBe(true)
    expect(matchesProjectLink(passage(['', ''], 109), '110')).toBe(true)
    expect(matchesProjectLink(passage(['ix', 'ix']), '109')).toBe(false)
  })

  it('nests subquestions under their parent and splits root kinds', () => {
    const forest = questionForest({
      questions: [
        question('RQ-B', 2),
        question('RQ-A', 1),
        question('RQ-A2', 4, { parent_question_id: 'RQ-A' }),
        question('RQ-A1', 3, { parent_question_id: 'RQ-A', kind: 'open_problem' }),
        question('RQ-P', 5, { kind: 'open_problem' }),
      ],
      links: [link('RL-1', { question_id: 'RQ-P', role: 'supports' }), link('RL-2')],
    })
    expect(forest.questions.map((node) => node.question.id)).toEqual(['RQ-A', 'RQ-B'])
    expect(forest.questions[0].children.map((node) => node.question.id)).toEqual(['RQ-A1', 'RQ-A2'])
    expect(forest.openProblems.map((node) => node.question.id)).toEqual(['RQ-P'])
    expect(forest.openProblems[0].links.map((entry) => entry.id)).toEqual(['RL-1'])
    expect([questionTreeSize(forest.questions), questionTreeSize(forest.openProblems)]).toEqual([4, 1])
  })

  it('groups evidence by role and Project links by target type', () => {
    const links = [
      link('RL-1', { question_id: 'RQ-1', role: 'contrary' }),
      link('RL-2', { question_id: 'RQ-1', role: 'supports' }),
    ]
    expect(evidenceGroups(links).map((group) => group.role)).toEqual(['supports', 'contrary'])
    const person = link('RL-3', {
      target: { type: 'person', id: 'P-1', label: 'Adorno', kind: null, project_id: null, project_title: null },
    })
    expect(projectLinkGroups([...links, person, link('RL-4')]).map((group) => group.type)).toEqual(['work', 'person'])
  })

  it('opens a linked question in its own Project', () => {
    expect(linkTargetHref(link('RL-1'))).toBe('#/works/W-1')
    expect(
      linkTargetHref(
        link('RL-2', {
          target: { type: 'question', id: 'RQ-9', label: 'Q', kind: 'question', project_id: 'RP 2', project_title: 'Other' },
        }),
      ),
    ).toBe('#/projects/RP%202?question=RQ-9')
  })

  it('opens a linked Passage in its Work and lists Passages after Arguments', () => {
    const passage = link('RL-5', {
      target: {
        type: 'passage', id: 'PS-1', label: 'the quoted text', kind: null, project_id: null, project_title: null,
        passage: {
          title: '', quote: 'the quoted text', work_id: 'W 7', work_title: 'Prisms', asset_id: 'AS-1', asset_primary: true,
          asset_state: 'active', source_sha256: 'hash-1', source_state: 'current', page_index_start: 4, page_index_end: 4, page_label_start: '3', page_label_end: '3', chapter: null,
        },
      },
    })
    expect(linkTargetHref(passage)).toBe('#/works/W%207')
    expect(targetTypeLabel('passage')).toBe('Passage')
    const argument = link('RL-6', {
      target: { type: 'argument', id: 'A-1', label: 'A', kind: 'argument', project_id: null, project_title: null },
    })
    expect(projectLinkGroups([passage, argument, link('RL-1')]).map((group) => group.type)).toEqual(['work', 'argument', 'passage'])
  })

  it('moves one sibling', () => {
    expect(movedOrder(['A', 'B', 'C'], 'C', -1)).toEqual(['A', 'C', 'B'])
    expect(movedOrder(['A', 'B'], 'A', -1)).toBeNull()
  })

  it('keeps only the researcher\'s own changes when a draft moves onto the current copy', () => {
    const opened = { statement: 'Old', notes: 'Mine', state: 'open' }
    const draft = { statement: 'New', notes: 'Mine', state: 'open' }
    const current = { statement: 'Old', notes: 'Theirs', state: 'resolved' }
    expect(changedFields(draft, opened)).toEqual({ statement: 'New' })
    const rebased = rebasedDraft(draft, opened, current)
    expect(rebased).toEqual({ statement: 'New', notes: 'Theirs', state: 'resolved' })
    expect(changedFields(rebased, current)).toEqual({ statement: 'New' })
  })

  it('lists the saved values of fields both sides changed, and keeps listing them after a second rebase', () => {
    const opened = { statement: 'Old', notes: 'Old' }
    const draft = { statement: 'Mine', notes: 'Old' }
    const first = { statement: 'Theirs', notes: 'Other' }
    expect(clashedFields({}, draft, opened, first)).toEqual({ statement: 'Theirs' })
    expect(clashedFields({}, { statement: 'Theirs', notes: 'Old' }, opened, first)).toEqual({})
    const later = { statement: 'Theirs again', notes: 'Other' }
    expect(clashedFields({ statement: 'Theirs' }, draft, first, later)).toEqual({ statement: 'Theirs again' })
    expect(clashedFields({ statement: 'Theirs' }, draft, first, first)).toEqual({ statement: 'Theirs' })
  })

  it('filters by title and purpose and leaves empty counts out', () => {
    const summary: ProjectSummary = {
      id: 'RP-1',
      title: 'Late style',
      purpose: 'Adorno on Beethoven',
      state: 'active',
      color: '',
      symbol: '',
      revision: 0,
      question_count: 2,
      open_question_count: 0,
      open_problem_count: 1,
      link_count: 0,
      created_at: '',
      updated_at: '',
    }
    expect(matchesProject(summary, '  beethoven ')).toBe(true)
    expect(projectSummaryMeta(summary, 'beethoven')[0]).toBe(summary.purpose)
    expect(projectSummaryMeta(summary, 'late')).toEqual(projectSummaryMeta(summary))
    expect(matchesProject({ ...summary, title: 'Straße' }, 'STRASSE')).toBe(true)
    expect(matchesProject(summary, '\u0085\u001c')).toBe(true)
    expect(matchesProject(summary, '\uFEFFLate')).toBe(false)
    const purpose = 'ß ' + 'word\u0085'.repeat(250) + 'needle ' + 'tail '.repeat(80)
    expect(projectSummaryMeta({ ...summary, purpose }, 'needle')[0]).toContain('needle')
    expect(matchesProject(summary, 'Kant')).toBe(false)
    expect(matchesProject({ ...summary, purpose: 'Adorno\n  on Beethoven' }, 'adorno on  beethoven')).toBe(true)
    expect(projectSummaryMeta(summary)).toEqual(['Active', '2 questions', '1 open problem'])
  })

  it('ranks title hits above purpose hits and keeps directory order within each group', () => {
    const rows = [
      { id: '1', title: 'Methods', purpose: 'Tides' },
      { id: '2', title: 'Rising tides' },
      { id: '3', title: 'Tides at dawn' },
      { id: '4', title: 'TIDES' },
      { id: '5', title: 'Rising tides again' },
    ]
    expect(rankProjects([...rows], ' tides ').map(row => row.id)).toEqual(['4', '3', '2', '5', '1'])
    expect(rankProjects([...rows], '').map(row => row.id)).toEqual(['1', '2', '3', '4', '5'])
  })
})

it('gives the files of a project first and those of each question under it', () => {
  const to = (id: string, workId: string, questionId: string | null = null) => link(id, {
    question_id: questionId, target: { type: 'work', id: workId, label: workId, kind: null, project_id: null, project_title: null } })
  const questions = [question('Q-1', 0, { statement: 'Why?' }), question('Q-2', 0, { statement: 'How?', parent_question_id: 'Q-1' }), question('Q-3', 1, { statement: 'Empty?' })]
  const links = [to('L-2', 'W-2', 'Q-2'), to('L-1', 'W-1'), to('L-3', 'W-1', 'Q-1'),
    link('L-4', { target: { type: 'person', id: 'P-1', label: 'Ana', kind: null, project_id: null, project_title: null } })]
  expect(projectBibliographyParts({ questions, links })).toEqual([
    { workIds: ['W-1'] }, { heading: 'Why?', level: 1, workIds: ['W-1'] }, { heading: 'How?', level: 2, workIds: ['W-2'] },
  ])
  expect(projectBibliographyParts({ questions, links: [links[0]!] })).toEqual([
    { heading: 'Why?', level: 1, workIds: [] }, { heading: 'How?', level: 2, workIds: ['W-2'] },
  ])
})
