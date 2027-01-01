import '../../../../frontend/js/name-order.js'
import { beforeAll, describe, expect, it } from 'vitest'
import citeprocSource from '../../../../frontend/vendor/citeproc/citeproc.js?raw'
import apaStyle from '../../../../frontend/vendor/csl/apa.csl?raw'
import mlaStyle from '../../../../frontend/vendor/csl/modern-language-association.csl?raw'
import enUsLocale from '../../../../frontend/vendor/csl/locales-en-US.xml?raw'
import type { CslItem } from '../../api/citations'
import type { CitationResources, CiteprocModule } from '../citations/engine'
import type { Block } from '../note-export/model'
import { buildBibliography, clipboardOf, withoutSummary, type BibliographyChoices, type BibliographyFiles } from './model'

const item = (id: string, family: string, year: number, extra: Partial<CslItem> = {}): CslItem =>
  ({ id, type: 'book', title: `Book ${id}`, author: [{ family, given: 'Ada' }], issued: { 'date-parts': [[year]] }, ...extra })
const files = (...items: CslItem[]): BibliographyFiles => ({
  items: new Map(items.map((one) => [one.id, one])), tags: { 'W-1': ['marsh', 'reed'] },
})
const FILES = files(
  item('W-1', 'Zec', 2001, { annote: 'First line\nsecond line\n\nAnother <b>paragraph</b>', abstract: 'Of the author' }),
  item('W-2', 'Byron', 2010), item('W-3', 'Byron', 1999, { annote: 'Short.' }),
)
const CHOICES: BibliographyChoices = { title: '', summary: true, abstract: false, tags: false, headings: false, order: 'author' }
const ALL = [{ workIds: ['W-1', 'W-2', 'W-3'] }]

let resources: CitationResources
beforeAll(() => {
  const csl = new Function(`${citeprocSource}\nreturn CSL;`)() as CiteprocModule
  resources = { csl, style: apaStyle, locale: enUsLocale }
})

const textOf = (block: Block): string => (block.kind === 'paragraph' || block.kind === 'heading'
  ? block.inlines.map((inline) => (inline.kind === 'text' ? inline.text : '|')).join('') : '')
const build = (choices: Partial<BibliographyChoices> = {}, parts: Parameters<typeof buildBibliography>[0] = ALL) =>
  buildBibliography(parts, FILES, { ...CHOICES, ...choices }, resources)
const order = (choices: Partial<BibliographyChoices>) => build(choices).blocks.map(textOf)
  .flatMap((text) => /Book (W-\d)/.exec(text)?.[1] ?? [])

describe('the annotated bibliography', () => {
  it('puts the own words under each citation and never the abstract of the author', () => {
    const texts = build().blocks.map(textOf)
    expect(texts).toHaveLength(6)
    expect(texts[0]).toContain('Byron, A. (1999)')
    expect(texts[1]).toBe('Short.')
    expect(texts[2]).toContain('Byron, A. (2010)')
    expect(texts[3]).toContain('Zec, A. (2001)')
    expect(texts.slice(4)).toEqual(['First line|second line', 'Another <b>paragraph</b>'])
    expect(texts.join()).not.toContain('Of the author')
  })

  it('cites a letter that the style does not list', () => {
    const letter = item('W-4', 'Kovač', 1891, { type: 'personal_communication', recipient: [{ family: 'Horvat', given: 'Luka' }], annote: 'On the ships.' })
    const { blocks } = buildBibliography([{ workIds: ['W-4'] }], files(letter), CHOICES, resources)
    expect(blocks.map(textOf)).toEqual(['(A. Kovač, personal communication, 1891)', 'On the ships.'])
  })

  it('names an interview that the style cites only in the text above its summary', () => {
    const talk = item('W-4', 'Horvat', 2024, { type: 'interview', annote: 'On the port.' })
    const { blocks } = buildBibliography([{ workIds: ['W-4', 'W-2'] }], files(talk, item('W-2', 'Byron', 2010)), { ...CHOICES, order: 'list' }, resources)
    expect(blocks.map(textOf)).toEqual([expect.stringContaining('Horvat, personal communication'), 'On the port.', expect.stringContaining('Byron, A. (2010)')])
  })

  it('names the abstract and the tags when they are chosen', () => {
    const texts = build({ summary: false, abstract: true, tags: true }).blocks.map(textOf)
    expect(texts.slice(-2)).toEqual(['Abstract: Of the author', 'Tags: marsh, reed'])
    expect(texts.join()).not.toContain('Short.')
  })

  it('knows the files without own words', () => {
    expect(withoutSummary(FILES).map(({ id }) => id)).toEqual(['W-2'])
    expect(withoutSummary(files(item('W-9', 'Zec', 2000, { annote: ' \n' })))).toHaveLength(1)
  })

  it('keeps the heading above a heading with files and drops empty branches', () => {
    const part = (heading: string, level: number, ...workIds: string[]) => ({ heading, level, workIds })
    const { blocks } = build({ headings: true, summary: false }, [
      { workIds: [] }, part('Why?', 1), part('Empty?', 2), part('How?', 2, 'W-2'), part('Gone?', 1, 'W-9'), part('Below?', 2),
      part('When?', 1, 'W-3'), part('Last?', 1),
    ])
    expect(blocks.flatMap((block) => (block.kind === 'heading' ? [[block.level, textOf(block)]] : [])))
      .toEqual([[1, 'Why?'], [2, 'How?'], [1, 'When?']])
  })

  it('sorts as chosen', () => {
    expect(order({ order: 'author' })).toEqual(['W-3', 'W-2', 'W-1'])
    expect(order({ order: 'year' })).toEqual(['W-3', 'W-1', 'W-2'])
    expect(order({ order: 'title' })).toEqual(['W-1', 'W-2', 'W-3'])
    expect(order({ order: 'list' })).toEqual(['W-1', 'W-2', 'W-3'])
  })

  it('puts files under their questions, a file under each question that has it', () => {
    const parts = [{ workIds: ['W-2'] }, { heading: 'Why?', level: 1, workIds: ['W-3', 'W-2'] }, { heading: 'How?', level: 2, workIds: ['W-lost'] }]
    const texts = build({ headings: true }, parts).blocks.map(textOf)
    expect(texts[1]).toBe('Why?')
    expect(texts.filter((text) => text.includes('Book W-2'))).toHaveLength(2)
    expect(texts).not.toContain('How?')
    const flat = build({ headings: false }, parts).blocks.map(textOf)
    expect(flat).not.toContain('Why?')
    expect(flat.filter((text) => text.includes('Book W-2'))).toHaveLength(1)
  })

  it('writes the author of each entry in a style that shortens a repeated one', () => {
    const texts = buildBibliography(ALL, FILES, { ...CHOICES, summary: false }, { ...resources, style: mlaStyle }).blocks.map(textOf)
    expect(texts.filter((text) => text.startsWith('Byron'))).toHaveLength(2)
    expect(texts.join()).not.toContain('———')
  })

  it('copies italics, indents and escaped text', () => {
    const { html, text } = clipboardOf(build({ title: 'Marsh & reed' }))
    expect(html).toContain('<h1>Marsh &#38; reed</h1>')
    expect(html).toMatch(/<p style="margin-left:36pt;text-indent:-36pt">Zec, A. \(2001\)\. <i>Book W-1<\/i>/)
    expect(html).toContain('<p style="margin-left:36pt">First line<br>second line</p>')
    expect(html).toContain('Another &#60;b&#62;paragraph&#60;/b&#62;')
    expect(text).toContain('First line\nsecond line')
    expect(text.startsWith('Marsh & reed\n\n')).toBe(true)
  })
})
