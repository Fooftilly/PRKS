import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectDetail, ProjectLink } from '../../api/projects'
import sanitizeSource from '../../../../frontend/js/markdown-sanitize.js?raw'
import purifySource from '../../../../frontend/vendor/dompurify/purify.min.js?raw'
import { renderNoteMarkdown } from '../../note-markdown/render'
import type { NoteText } from '../notes/records'
import { noteUnder, projectDocument } from './document'
import { NOW, detail } from './test-support/page'

const notes = vi.hoisted(() => new Map<string, { name: string, text: string }>())
vi.mock('../notes/records', async (original) => ({
  ...await original<typeof import('../notes/records')>(),
  readNoteText: (id: string): Promise<NoteText | null> => Promise.resolve(notes.get(id) ?? null),
}))

const signal = new AbortController().signal
afterEach(() => {
  notes.clear()
  vi.unstubAllGlobals()
  delete window.prksNoteLinkReader
})

let order = 0
function link(type: ProjectLink['target']['type'], id: string, label: string, more: Partial<ProjectLink> = {}, target: object = {}): ProjectLink {
  order += 1
  return {
    id: `RL-${order}`, question_id: 'RQ-1', role: 'supports', locator: '', note: '', revision: 0, created_at: NOW, updated_at: NOW,
    target: { type, id, label, kind: null, project_id: null, project_title: null, ...target }, ...more,
  } as ProjectLink
}
const passage = (over: object = {}) => ({
  passage: {
    quote: 'The sea\nrises.', title: 'Tides', work_id: 'W-1', work_title: 'Shores', page_index_start: 11, page_index_end: 12,
    page_label_start: 'x', page_label_end: 'xi', source_state: 'current', asset_primary: true, asset_state: 'active', ...over,
  },
})
const project = (over: object) => ({ ...detail(), purpose: '', links: [], ...over }) as unknown as ProjectDetail
const question = (id: string, statement: string, over: object = {}) => ({ ...detail().questions[0], id, statement, ...over })

async function text(over: object): Promise<string> {
  const source = await projectDocument(project(over), signal)
  return source.parts.map((part) => part.text).join('\n\n')
}

for (const source of [purifySource, sanitizeSource]) new Function(source).call(window)
async function render(notes: string): Promise<HTMLElement> {
  const page = document.createElement('div')
  page.innerHTML = renderNoteMarkdown(await text({ questions: [], purpose: notes }))
  page.querySelector('p')!.remove()
  return page
}

describe('projectDocument', () => {
  it('has the questions as headings in the order of the page, one level deeper for each level', async () => {
    const written = await text({
      purpose: 'Why *this*', questions: [
        question('RQ-3', 'Open', { kind: 'open_problem', order_index: 3 }), question('RQ-1', 'First\nline #1', { notes: 'A note', resolution: 'Done' }),
        question('RQ-2', 'Below', { parent_question_id: 'RQ-1' }),
      ],
    })
    expect(written.match(/^#+ .*$/gm)).toEqual(['# First line #1', '## Below', '# Open'])
    expect(written).toMatch(/^\*\*Purpose\*\*\n\nWhy \\\*this\\\*\n\n# First/)
    expect(written).toContain('A note\n\n**Resolution**\n\nDone\n\n## Below')
  })

  it('writes files with a citation and their place, and other things with their type', async () => {
    const source = await projectDocument(project({
      questions: [question('RQ-1', 'Why?')],
      links: [link('work', 'W-1', 'Shores', { locator: 'ch. 2', note: 'See\n\nthis' }), link('person', 'P-1', 'Ana_B')],
    }), signal)
    const [part] = source.parts
    expect(part!.text).toContain('- [[@0]], ch. 2\n\n  See\n\n  this\n- Ana\\_B (Person)')
    expect(part!.link('@0')).toEqual({ text: 'Shores', work: 'W-1' })
  })

  it('writes a passage as a quote with the pages of the file, or the ones it was taken from', async () => {
    const source = await projectDocument(project({
      questions: [question('RQ-1', 'Why?')],
      links: [
        link('passage', 'PS-1', 'x', {}, passage()), link('passage', 'PS-2', 'y', {}, passage({ source_state: 'replaced' })),
        link('passage', 'PS-3', 'z', {}, passage({ source_state: 'replaced', page_label_end: '' })),
      ],
    }), signal)
    const [part] = source.parts
    expect(part!.text).toContain('> The sea  \n> rises.\n> \n> [[@0]]')
    expect(part!.link('@0')).toMatchObject({ work: 'W-1', pageIndex: 11, lastPageIndex: 12 })
    expect(part!.link('@1')).toMatchObject({ work: 'W-1', page: 'x–xi' })
    expect(part!.link('@1')).toMatchObject({ pageCounted: false })
    expect(part!.link('@1').pageIndex).toBeUndefined()
    expect(part!.link('@2')).toMatchObject({ page: 'x–13', pageCounted: true })
  })

  it.each([
    'Observation\n---\nConclusion', 'A\n===', 'A\n=\nB', '--', 'A\n- - -', '***', '[^1]: note', 'a[^1]', '[a]: /b', '[ ] x', '1) a', '<!-- a', '$$a$$', 'a_b@example.org',
  ])('keeps the text of a plain field: %j', async (plain) => {
    const shown = await render(plain)
    expect(shown.querySelectorAll('h1, h2, hr, li, button, em, strong, table, .prks-note-math')).toHaveLength(0)
    expect(shown.textContent!.replace(/\s+/g, '')).toBe(plain.replace(/\s+/g, ''))
  })

  it.each([
    ['See [https://x.example/a] now', 'https://x.example/a'], ['https://x.example/?e[]=2', 'https://x.example/?e%5B%5D=2'],
    ['(https://x.example/A_(b)_c).', 'https://x.example/A_(b)_c'], ['*https://x.example/a*b*, c', 'https://x.example/a*b'],
    ['www.x.example/a_b_.', 'http://www.x.example/a_b_'],
  ])('links a web address up to its end: %j', async (plain, href) => {
    const shown = await render(plain)
    expect(shown.textContent!.trim()).toBe(plain)
    expect(shown.querySelector('a')!.getAttribute('href')).toBe(href)
  })

  it('puts a linked note once, below its question, and names a note that is gone', async () => {
    notes.set('N-1', { name: 'My note', text: '# Top\n\ntext' })
    const written = await text({
      questions: [question('RQ-1', 'Why?'), question('RQ-2', 'How?', { order_index: 2 })],
      links: [link('note', 'N-1', 'Old name'), link('note', 'N-1', 'Old name', { question_id: 'RQ-2' }), link('note', 'N-9', 'Gone', { question_id: null })],
    })
    expect(written.match(/^#+ .*$/gm)).toEqual(['# Why?', '## My note', '### Top', '# How?', '## My note', '# Linked records', '## Gone'])
    expect(written.match(/^text$/gm)).toHaveLength(1)
    expect(written).toContain('The text of this note stands above.')
  })

  it('stops when the files cannot be read, so that no citation is lost', async () => {
    notes.set('N-1', { name: 'N', text: '[[Shores]]' })
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')))
    const linked = project({ links: [link('note', 'N-1', 'N')] })
    await expect(projectDocument(linked, signal)).rejects.toThrow()
    notes.set('N-1', { name: 'N', text: '[[concept:Tides]] [[person:P-1|Ana]] `[[Shores]]`\n\n```\n[[Shores]]\n```' })
    await expect(projectDocument(linked, signal)).resolves.toBeDefined()
  })

  it('reads the links of a note, but not what only looks like a citation of the project', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('[]', { headers: { 'Content-Type': 'application/json' } })))
    window.prksNoteLinkReader = () => (inner) => ({ text: `read ${inner}` })
    notes.set('N-1', { name: 'N', text: '[[@0]] [[concept:A]]' })
    const source = await projectDocument(project({
      questions: [question('RQ-1', 'Why?', { notes: '[[concept:B]] and [[pdf:AN-1|a_b]]' })], links: [link('work', 'W-1', 'S'), link('note', 'N-1', 'N')],
    }), signal)
    expect(source.parts[0]!.text).not.toContain('[[concept:B]]')
    expect(source.parts[0]!.text).toContain('[[pdf:AN-1|a_b]]')
    expect(source.parts[1]!.link('@0')).toEqual({ text: 'read @0' })
  })
})

describe('noteUnder', () => {
  it.each([
    ['# A\n\n###### B', '### A\n\n###### B'],
    ['A\n===\n\nB\nc\n---\ntext', '### A\n\n#### B c\ntext'],
    ['```\n# A\nB\n===\n```', '```\n# A\nB\n===\n```'],
    ['    # A', '    # A'],
    ['- a\n---', '- a\n---'],
    ['text\n\n---', 'text\n\n---'],
    ['#tag', '#tag'],
    ['> # A', '> ### A'],
    ['- # A\n  ## B\n\n      # code', '- ### A\n  #### B\n\n      # code'],
    ['1. > # A', '1. > ### A'],
    ['[^1]: # A', '[^n1-1]: ### A'],
    ['- A\n  ===', '- ### A'],
    ['- a\n===', '- a\n==='],
    ['> A\n> b\n> ---', '> #### A b'],
    ['text\n    # A', 'text\n    # A'],
  ])('puts the headings below the one of the note: %j', (from, to) => {
    expect(noteUnder(from, 2, 'n1')).toBe(to)
  })

  it('gives footnotes names of their own, outside code', () => {
    expect(noteUnder('a[^1] `b[^1]`\n\n```\n[^1]\n```\n\n[^1]: c', 2, 'n2')).toBe('a[^n2-1] `b[^1]`\n\n```\n[^1]\n```\n\n[^n2-1]: c')
  })

  it('tells which names belong together', () => {
    expect(noteUnder('] [a] ][a] [x][a][a] [a][x][a] [![i][a]][a] [^1][a]\n\n[a]: /a\n\n[^1]: n', 2, 'n2')).toBe(
      '] [a][n2-a] ][a][n2-a] [x][n2-a][a][n2-a] [a][x][n2-a] [![i][n2-a]][n2-a] [^n2-1][a][n2-a]\n\n[n2-a]: /a\n\n[^n2-1]: n')
  })

  it('keeps the words of a text that only looks like an address of a short name', () => {
    expect(noteUnder('The [year]: this. [x][year]:\n\n[Note]: this is long\n\n[Other]:\nthis is long\n\n[year]: /year', 2, 'n2')).toBe(
      'The [year][n2-year]: this. [x][n2-year]:\n\n[Note]: this is long\n\n[Other]:\nthis is long\n\n[n2-year]: /year')
  })

  it('leaves what only looks like a footnote', () => {
    expect(noteUnder('\\[^1] [^2] \\\\[^1]\n\n> [^1]: c', 2, 'n2')).toBe('\\[^1] [^2] \\\\[^n2-1]\n\n> [^n2-1]: c')
  })

  it('gives short names of addresses names of their own', () => {
    const written = '![Chart][Fig] [fig] [Fig][] [x](y) [fig](z) [[fig]] `[fig]` [other]\n\n[fig]: /a.png\n\n    [fig]: code'
    expect(noteUnder(written, 2, 'n2')).toBe(
      '![Chart][n2-Fig] [fig][n2-fig] [Fig][n2-Fig] [x](y) [fig](z) [[fig]] `[fig]` [other]\n\n[n2-fig]: /a.png\n\n    [fig]: code')
  })

  it.each([
    '[Site](https://example.org/?filter[year]=2026)', '![a](<x [year]> "in [year]")', '[a](/x?[year]=(1) \'[year]\') b', 'https://example.org/?[year]=1',
    '<https://example.org/?[year]=1>', '\\[year] \\`[^1]', '<a title="[year]">x</a>', '[year](/[^1])',
  ])('leaves addresses as they are: %j', (written) => {
    const more = '\n\n[year]: /year?[year]=1 "[year]"\n[b]:\n/b[year]'
    const under = more.replace('\n[year]:', '\n[n2-year]:').replace('[b]:', '[n2-b]:')
    expect(noteUnder(`${written}${more}`, 2, 'n2')).toBe(`${written}${under}`)
    expect(noteUnder(`[see https://example.org][year] ${written} [year]${more}`, 2, 'n2')).toBe(`[see https://example.org][n2-year] ${written} [year][n2-year]${under}`)
  })

  it('leaves formulas as they are, and reads a heading after one', () => {
    const formulas = '$[a] + x[^1]$ $$[a]$$\n\n$$\n# [a]\n=\n[^1]\n$$\n'
    expect(noteUnder(`${formulas}Text\n===\n\n$$ open\n\n# A\n\n[a]: /a\n\n[^1]: n`, 1, 'n2')).toBe(
      `${formulas}## Text\n\n$$ open\n\n## A\n\n[n2-a]: /a\n\n[^n2-1]: n`)
  })

  it('finds the short names in lines that follow each other', () => {
    expect(noteUnder('[A] [B] [C]\n\n[A]: /a\n"Title"\n[B]:\n/b\n> [C]: /c\n\ntext\n[D]: d', 2, 'n2')).toBe(
      '[A][n2-A] [B][n2-B] [C][n2-C]\n\n[n2-A]: /a\n"Title"\n[n2-B]:\n/b\n> [n2-C]: /c\n\ntext\n[D]: d')
  })
})
