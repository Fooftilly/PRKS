import { readReferences } from './references'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteMarkup, type Highlight } from '../highlights/model'
import citeprocSource from '../../../../frontend/vendor/citeproc/citeproc.js?raw'
import apaStyle from '../../../../frontend/vendor/csl/apa.csl?raw'
import chicagoNotes from '../../../../frontend/vendor/csl/chicago-notes-bibliography.csl?raw'
import ieeeStyle from '../../../../frontend/vendor/csl/ieee.csl?raw'
import enUsLocale from '../../../../frontend/vendor/csl/locales-en-US.xml?raw'
import sanitizeSource from '../../../../frontend/js/markdown-sanitize.js?raw'
import purifySource from '../../../../frontend/vendor/dompurify/purify.min.js?raw'
import { renderNoteMarkdown } from '../../note-markdown/render'
import { setCiteprocLoaderForTests, type CiteprocModule } from '../citations/engine'
import { checkNote, saveNote, type DocumentFormat } from './save'
import type { NoteLink } from './source'

const citeproc = new Function(`${citeprocSource}\nreturn CSL;`)() as CiteprocModule
const ITEMS = [
  { id: 'W-1', type: 'book', title: 'Shores & Tides', author: [{ family: 'Čolić', given: 'Ana' }], issued: { 'date-parts': [[1999]] }, publisher: 'Press' },
  { id: 'W-2', type: 'book', title: 'No Date' },
]
const LINKS: Record<string, NoteLink> = {
  'work:W-9|A lost book': { text: '', oldTitle: 'A lost book', work: 'W-9' },
  'work:W-1|Old name': { text: '', work: 'W-1' },
  'Shores & Tides|the shore book': { text: 'the shore book', work: 'W-1' },
  'pdf:AN-1|The sea rises': { text: 'The sea rises', annotation: 'AN-1' },
  'pdf:AN-2': { text: '', work: 'W-2', annotation: 'AN-2', pageIndex: 4 },
  'pdf:AN-lost': { text: '', annotation: 'AN-lost' },
  'work:W-2|x': { text: '', work: 'W-2' },
  'work:W-1#t=754|12:34': { text: '', oldTitle: '12:34', work: 'W-1', time: '12:34' },
  'work:W-1#page=12|p': { text: '', oldTitle: 'p', work: 'W-1', pageIndex: 11 },
  'concept:Care': { text: 'Care' },
  'person:P-1|Ana': { text: 'Ana *Čolić*' },
}
const signal = new AbortController().signal
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
for (const source of [purifySource, sanitizeSource]) new Function(source).call(window)
let saved: { name: string, blob: Blob }[]

beforeEach(() => {
  saved = []
  setCiteprocLoaderForTests(() => Promise.resolve(citeproc))
  window.prksRenderNoteMarkdown = renderNoteMarkdown
  vi.stubGlobal('createImageBitmap', async () => ({ width: 400, height: 200, close: () => {} }))
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const path = new URL(input, location.href).pathname
    if (path === '/api/citations') {
      const { work_ids: ids } = JSON.parse(String(init!.body)) as { work_ids: string[] }
      return json({ format: 'csl-json', items: ITEMS.filter(({ id }) => ids.includes(id)), missing: [] })
    }
    if (path === '/api/annotations/AN-1') return json({ locations: [{ work_id: 'W-1', page_index: 11 }] })
    if (path === '/api/works/W-1/page-labels') {
      return json({
        work_id: 'W-1', page_count: 20, revision: 0, document_version: 'v', source: 'pdf', pdf_current: true, native_ranges: [],
        ranges: [{ page_index: 0, style: 'roman_lower', prefix: '', first_number: 1 }],
      })
    }
    if (path === '/api/works/W-2/page-labels') {
      return json({ work_id: 'W-2', page_count: 9, revision: 0, document_version: 'v', source: 'none', pdf_current: true, native_ranges: [], ranges: [] })
    }
    if (path.startsWith('/api/remote-images')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })
    if (path.endsWith('locales-en-US.xml')) return new Response(enUsLocale)
    if (path.endsWith('/ieee.csl')) return new Response(ieeeStyle)
    if (path.endsWith('/apa.csl')) return new Response(apaStyle)
    if (path.endsWith('/chicago-notes-bibliography.csl')) return new Response(chicagoNotes)
    return json({ error: 'Not found.' }, 404)
  }))
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { saved.push({ name: '', blob: blob as Blob }); return 'blob:x' })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.at(-1)!.name = this.download })
})
afterEach(() => {
  setCiteprocLoaderForTests(null)
  delete window.prksRenderNoteMarkdown
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const check = (text: string) => checkNote({
  title: 'Tides: a/b', style: '', text, link: (inner) => (inner.startsWith('work:W-1|') ? LINKS['work:W-1|Old name']! : LINKS[inner] ?? { text: inner }),
}, signal)

async function save(text: string, format: DocumentFormat, style = 'apa', bibliography = true): Promise<string> {
  await saveNote(await check(text), { format, style, bibliography }, signal)
  // Every entry of the file is stored without compression, so its text can be read.
  return new TextDecoder().decode(await saved.at(-1)!.blob.arrayBuffer())
}

/** A part of the file as XML; reading it fails when it is not well formed. */
function part(file: string, start: string): Document {
  const xml = file.slice(file.indexOf(`${start}<?xml`) + start.length).replace(/PK[\u0001\u0003][^]*$/, '')
  const parsed = new DOMParser().parseFromString(xml, 'application/xml')
  expect(parsed.querySelector('parsererror')?.textContent).toBeUndefined()
  return parsed
}
const textOf = (el: Element) => Array.from(el.getElementsByTagName('w:t'), (t) => t.textContent).join('')
const paragraphs = (xml: Document) => Array.from(xml.getElementsByTagName('w:p'), textOf)

describe('citations', () => {
  it('writes each file and highlight in the chosen style, with the printed page', async () => {
    const xml = part(await save('See [[work:W-1|Old name]] and [[pdf:AN-1|The sea rises]].\n\n[[pdf:AN-2]]', 'docx'), 'word/document.xml')
    const text = paragraphs(xml)
    expect(text[1]).toBe('See (Čolić, 1999) and The sea rises (Čolić, 1999, p. xii).')
    expect(text[2]).toBe('(No Date, n.d., p. 5)')
    expect(text.slice(3)).toEqual(['Bibliography', 'Čolić, A. (1999). Shores & Tides. Press.', 'No Date. (n.d.).'])
  })

  it('puts the citations of a note style in footnotes, among the footnotes of the writer', async () => {
    const file = await save('One[^a] and [[Shores & Tides|the shore book]].\n\n[^a]: My note on [[work:W-1|x]].', 'docx', 'chicago-notes-bibliography')
    const body = part(file, 'word/document.xml')
    expect(paragraphs(body)[1]).toBe('One and the shore book.')
    expect(Array.from(body.getElementsByTagName('w:footnoteReference'), (el) => el.getAttribute('w:id'))).toEqual(['1', '2'])
    const notes = Array.from(part(file, 'word/footnotes.xml').getElementsByTagName('w:footnote'), textOf).slice(2)
    expect(notes[0]).toMatch(/^ My note on Ana Čolić, Shores & Tides \(Press, 1999\)\.$/)
    expect(notes[1]).toMatch(/^ Čolić, Shores & Tides/)
  })

  it('cites in every paragraph of a footnote, and leaves the code in one', async () => {
    const file = await save('One[^a].\n\n[^a]: First.\n\n    Second [[work:W-1|x]].\n\n        [[kept]]', 'docx')
    const [note] = Array.from(part(file, 'word/footnotes.xml').getElementsByTagName('w:footnote'), textOf).slice(2)
    expect(note).toContain('Second (Čolić, 1999).')
    expect(note).toContain('[[kept]]')
    expect(paragraphs(part(file, 'word/document.xml'))).toContain('Čolić, A. (1999). Shores & Tides. Press.')
  })

  it('keeps the emphasis around a link on its citation, but not on a footnote for it', async () => {
    const bold = (xml: Document) => Array.from(xml.getElementsByTagName('w:r')).filter((run) => run.getElementsByTagName('w:b').length).map(textOf)
    expect(bold(part(await save('See **[[work:W-1|x]]** and [[work:W-2|x]].', 'docx'), 'word/document.xml'))).toEqual(['(Čolić, 1999)'])
    const file = await save('See **[[work:W-1|x]]**.', 'docx', 'chicago-notes-bibliography')
    expect(bold(part(file, 'word/document.xml'))).toEqual(['Shores & Tides'])
    expect(bold(part(file, 'word/footnotes.xml'))).toEqual([])
  })

  it('cites a highlight where this device has it, before the server knows', async () => {
    vi.stubGlobal('prksLocatePdfAnnotation', async (id: string) =>
      id === 'AN-new' ? { workId: 'W-1', pageIndex: 2 } : id === 'AN-1' ? { missing: true } : {})
    LINKS['pdf:AN-new'] = { text: '', annotation: 'AN-new' }
    const text = paragraphs(part(await save('[[pdf:AN-new]]\n\n[[pdf:AN-1|The sea rises]]\n\n[[pdf:AN-lost]]', 'docx'), 'word/document.xml'))
    expect(text.slice(1, 4)).toEqual(['(Čolić, 1999, p. iii)', 'The sea rises', 'unknown highlight'])
  })

  it('cites the file that a highlight link names when copies hold the same id', async () => {
    const here = vi.fn(async () => ({}))
    vi.stubGlobal('prksLocatePdfAnnotation', here)
    vi.mocked(fetch).mockImplementationOnce(async () => json({ locations: [{ work_id: 'W-2', page_index: 7 }, { work_id: 'W-1', page_index: 2 }] }))
    LINKS['pdf:AN-7@W-1|Low water'] = { text: 'Low water', annotation: 'AN-7', file: 'W-1' }
    const text = paragraphs(part(await save('[[pdf:AN-7@W-1|Low water]]', 'docx'), 'word/document.xml'))
    expect(here).toHaveBeenCalledWith('AN-7', 'W-1')
    expect(text[1]).toContain('(Čolić, 1999, p. iii)')
  })

  it('cites the file that was kept when the named one was merged', async () => {
    vi.stubGlobal('prksLocatePdfAnnotation', async () => ({}))
    vi.mocked(fetch).mockImplementationOnce(async () => json({ locations: [{ work_id: 'W-1', page_index: 2 }], named_work_id: 'W-1' }))
    LINKS['pdf:AN-8@W-0|Low water'] = { text: 'Low water', annotation: 'AN-8', file: 'W-0' }
    const text = paragraphs(part(await save('[[pdf:AN-8@W-0|Low water]]', 'docx'), 'word/document.xml'))
    expect(text[1]).toContain('(Čolić, 1999, p. iii)')
  })

  it('replaces the citation of an inserted highlight with that of the style', async () => {
    window.prksLocatePdfAnnotation = async (id) => (id === 'AN-gone' ? { missing: true } : { workId: 'W-1', pageIndex: 2 })
    const row = (id: string): Highlight => ({
      id, work_id: 'W-1', type: '9', page_index: 2, page_label: 'iii', chapter: null, color: '', meaning: '', comment: '', passage_id: '', passage: null, text: 'Low water', text_state: 'read', revision: 0,
    })
    const lines = async (id: string, style: string) => {
      const markup = noteMarkup(row(id), undefined, false)
      LINKS[`pdf:${id}@W-1`] = { text: '', annotation: id, file: 'W-1' }
      return paragraphs(part(await save(`${markup}\n\nMine ([[pdf:AN-1|The sea rises]])`, 'docx', style), 'word/document.xml')).slice(1, 4)
    }
    expect(await lines('AN-q', 'apa')).toEqual(['Low water', '(Čolić, 1999, p. iii)', 'Mine (The sea rises (Čolić, 1999, p. iii))'])
    expect(await lines('AN-q', 'ieee')).toEqual(['Low water', '[1, p. iii]', 'Mine (The sea rises [1, p. iii])'])
    expect((await lines('AN-gone', 'apa'))[1]).toBe('p. iii')
    delete window.prksLocatePdfAnnotation
  })

  it('names a file that is gone as the note does', async () => {
    expect(paragraphs(part(await save('See [[work:W-9|A lost book]].', 'docx'), 'word/document.xml'))).toEqual(['Tides: a/b', 'See A lost book.'])
  })

  it('names a file in a heading and lists it, and numbers a numbered style by first use', async () => {
    const xml = part(await save('## About [[work:W-1|x]]\n\n[[pdf:AN-2]]', 'docx', 'ieee'), 'word/document.xml')
    expect(paragraphs(xml).slice(1)).toEqual(['About Shores & Tides', '[1, p. 5]', 'Bibliography', '[1] No Date.', '[2] A. Čolić, Shores & Tides. Press, 1999.'])
    expect(Array.from(xml.getElementsByTagName('w:pStyle'), (el) => el.getAttribute('w:val')).slice(0, 4)).toEqual(['Title', 'Heading2', 'Heading2', 'Bibliography'])
  })

  it('keeps the page or the moment of a link as the text in a heading', async () => {
    const text = '## Ebb [[work:W-1#page=12|p]]\n\n## Flood [[work:W-1#t=754|12:34]]'
    expect(paragraphs(part(await save(text, 'docx'), 'word/document.xml')).slice(1))
      .toEqual(['Ebb p', 'Flood 12:34', 'Bibliography', 'Čolić, A. (1999). Shores & Tides. Press.'])
  })

  it('cites the page or the moment that a link names', async () => {
    const text = '[[work:W-1#t=754|12:34]] and [[work:W-1#page=12|p]]'
    expect(paragraphs(part(await save(text, 'docx'), 'word/document.xml'))).toContain('(Čolić, 1999, 12:34) and (Čolić, 1999, p. xii)')
  })

  it('tells before saving which files have gaps and which pages are counted', async () => {
    const { references } = await check('[[work:W-1|x]] [[pdf:AN-2]] [[pdf:AN-1|The sea rises]]')
    expect(references.incomplete).toEqual([{ id: 'W-2', title: 'No Date', missing: ['author', 'year'] }])
    expect(references.countedPages).toEqual(['No Date'])
  })

  it('needs no connection for a note that cites nothing', async () => {
    await save('Only [[concept:Care]].', 'odt')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('leaves the bibliography out on request', async () => {
    expect(await save('[[work:W-1|x]]', 'docx', 'apa', false)).not.toContain('Bibliography</w:t>')
  })
})

const EVERYTHING = `# Heading [[concept:Care]]

Text with **bold**, *italic*, ~~gone~~, ==marked==, \`code [[x]]\` and a [link](https://example.org/?a=1&b=2). Čćšđž éèç Ωμέγα Ђура 😀
second line [[person:P-1|Ana]] [[pdf:AN-lost]]

> A quote
>
> - in it

3. three
   - [x] done
   - [ ] open
4. four

| a | b |
| --- | ---: |
| [[work:W-1|Old name]] | 2 |

\`\`\`
[[kept]]
  two  spaces
\`\`\`

![A picture](https://example.org/p.png)

$x^2$ and a note[^n].

***

[^n]: First.

    - item
`

describe('files', () => {
  it.each(['docx', 'odt'] as const)('writes every kind of text as well-formed %s, the same at each save', async (format) => {
    const first = await save(EVERYTHING, format)
    expect(await save(EVERYTHING, format)).toBe(first)
    expect(saved[0]!.name).toBe(`Tides a b.${format}`)
    const names = format === 'docx'
      ? ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'word/document.xml', 'word/_rels/document.xml.rels', 'word/styles.xml', 'word/numbering.xml', 'word/footnotes.xml', 'word/settings.xml']
      : ['content.xml', 'styles.xml', 'meta.xml', 'META-INF/manifest.xml']
    for (const name of names) part(first, name)
    const body = part(first, format === 'docx' ? 'word/document.xml' : 'content.xml')
    const text = body.documentElement.textContent
    for (const words of ['Čćšđž éèç Ωμέγα Ђура 😀', 'Ana *Čolić*', 'unknown highlight', '☑ ', '☐ ', 'code [[x]]', '[[kept]]', 'x^2']) expect(text).toContain(words)
    expect(text.replace('code [[x]]', '').replace('[[kept]]', '')).not.toMatch(/\[\[|pdf:|prks/)
    expect(first).toContain(format === 'docx' ? 'word/media/image1.png' : 'Pictures/image1.png')
    expect(first).toContain('https://example.org/?a=1&amp;b=2')
  })

  it('starts an ODT with its type, as the format asks', async () => {
    expect((await save('x', 'odt')).slice(30, 77)).toBe('mimetypeapplication/vnd.oasis.opendocument.text')
  })

  it('writes a footnote once, and names it again at its other references', async () => {
    const text = 'One[^a], two[^b], again[^a].\n\n[^a]: First.\n[^b]: Second.'
    const word = await save(text, 'docx')
    const body = part(word, 'word/document.xml')
    expect(Array.from(body.getElementsByTagName('w:footnoteReference'), (el) => el.getAttribute('w:id'))).toEqual(['1', '2'])
    const field = body.getElementsByTagName('w:fldSimple')[0]!
    const bookmark = /NOTEREF (\S+) \\f \\h/.exec(field.getAttribute('w:instr')!)![1]
    expect(field.textContent).toBe('1')
    expect(body.getElementsByTagName('w:bookmarkStart')[0]!.getAttribute('w:name')).toBe(bookmark)
    expect(part(word, 'word/footnotes.xml').getElementsByTagName('w:footnote')).toHaveLength(4)

    const open = part(await save(text, 'odt'), 'content.xml')
    expect(open.getElementsByTagName('text:note')).toHaveLength(2)
    const again = open.getElementsByTagName('text:note-ref')[0]!
    expect([again.getAttribute('text:ref-name'), again.textContent]).toEqual(['ftn1', '1'])
  })

  it('leaves out signs that no XML can hold', async () => {
    part(await save('a\u0001b\ud800c', 'docx'), 'word/document.xml')
  })

  it('counts a picture that PRKS cannot read, and writes its description', async () => {
    const note = await check('![Lost [[concept:Care]]](/api/nothing.png)')
    expect(await saveNote(note, { format: 'docx', style: 'apa', bibliography: true }, signal)).toBe(1)
    expect(new TextDecoder().decode(await saved.at(-1)!.blob.arrayBuffer())).toContain('Lost Care')
  })

  it('names a file in the description of a picture, in each format', async () => {
    const text = '![See [[work:W-1|Old name]] and [[work:W-9|A lost book]]](/api/remote-images/a.png)'
    expect(await save(text, 'docx')).toContain('descr="See Shores &amp; Tides and A lost book"')
    expect(await save(text, 'md')).toContain('![See Shores & Tides and A lost book](data:')
  })

  it('reports a picture request without an answer to the offline runtime', async () => {
    const failed = vi.fn()
    vi.stubGlobal('prksOfflineNoteRequestFailure', failed)
    const note = await check('![A](/api/remote-images/a.png)')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    expect(await saveNote(note, { format: 'docx', style: 'apa', bibliography: true }, signal)).toBe(1)
    expect(failed).toHaveBeenCalledOnce()
  })
})

describe('a check that the user closed', () => {
  it('looks up no further highlight', async () => {
    const stop = new AbortController()
    const located: string[] = []
    vi.stubGlobal('prksLocatePdfAnnotation', async (id: string) => { located.push(id); stop.abort(); return { workId: 'W-1' } })
    const links = Array.from({ length: 12 }, (_, at) => ({ text: '', annotation: `AN-${at}` }))
    await expect(readReferences(links, stop.signal)).rejects.toThrow()
    expect(located.length).toBeLessThanOrEqual(4)
  })
})

describe('Markdown', () => {
  it('keeps the indent of code at the start of the note', async () => {
    expect(await save('\n  \n    [[kept]]\n\nText', 'md')).toBe('# Tides: a/b\n\n    [[kept]]\n\nText\n')
  })

  it('keeps the text of the writer and puts names and citations in the place of links', async () => {
    const text = await save(EVERYTHING, 'md')
    expect(text.startsWith('# Tides: a/b\n\n# Heading Care\n')).toBe(true)
    expect(text).toContain('second line Ana \\*Čolić\\* unknown highlight')
    expect(text).toContain('| (Čolić, 1999) | 2 |')
    expect(text).toContain('```\n[[kept]]\n  two  spaces\n```')
    expect(text).toContain('![A picture](https://example.org/p.png)')
    expect(text).toMatch(/# Bibliography\n\nČolić, A. \(1999\). \*Shores & Tides\*. Press.\n$/)
  })

  it('leaves the emphasis around a link to the signs of the writer', async () => {
    const text = await save('*[[concept:Care]]* and **[[work:W-1|x]]**', 'md', 'apa', false)
    expect(text).toContain('\n*Care* and **(Čolić, 1999)**\n')
  })

  it('writes a picture of PRKS into the text, only where the note shows it', async () => {
    const path = '/api/remote-images/a.png'
    const text = await save(`![A [b]](${path} "T") [x](${path}) \`![A](${path})\`\n\n    ![A](${path})\n\n![B](${path}-large.png)`, 'md')
    expect(text.match(/data:image\/png;base64,/g)).toHaveLength(2)
    expect(text).toMatch(/^!\[A \[b\]\]\(data:image\/png;base64,AQID "T"\) \[x\]\(\/api\S+a\.png\) `!\[A\]\(\/api\S+a\.png\)`$/m)
    expect(text).toContain(`    ![A](${path})\n`)
    expect(text).toMatch(/!\[B\]\(data:image\/png;base64,AQID\)/)
  })

  it.each([
    ['# Results', '\\# Results'], ['1. First', '1\\. First'], ['12) Next', '12\\) Next'], ['- Dash', '\\- Dash'],
    ['+ Plus', '\\+ Plus'], ['#tag', '#tag'], ['1.5 metres', '1.5 metres'], ['-ness', '-ness'],
    ['&copy; and &#169;', '\\&copy; and \\&#169;'], ['Q&A; R & D', 'Q\\&A; R & D'],
  ])('keeps a name that starts with a sign of Markdown as text: %s', async (name, written) => {
    LINKS[`concept:${name}`] = { text: name }
    expect(await save(`[[concept:${name}]] is here`, 'md')).toContain(`\n${written} is here`)
  })

  it('writes a picture into the text whose address has brackets', async () => {
    const path = '/api/remote-images?url=photo(1).png&figure=1'
    const escaped = '/api/remote-images?url=photo\\(1\\).png&figure=1'
    const text = await save(`![A](${path}) ![B](${escaped} "T") (![C](${path}))`, 'md')
    const data = 'data:image/png;base64,AQID'
    expect(text).toContain(`![A](${data}) ![B](${data} "T") (![C](${data}))`)
  })

  it('writes a pasted picture into the text, and leaves the address of a web picture', async () => {
    const pasted = `https://pasted.prks.invalid/${'a'.repeat(32)}`
    const text = await save(`![A](${pasted}) ![B](https://example.org/b.png)`, 'md')
    expect(text).toContain('![A](data:image/png;base64,AQID) ![B](https://example.org/b.png)')
  })

  it('writes a picture into the text in each form of its address', async () => {
    const path = '/api/remote-images/a.png'
    const text = await save(`![A](<${path}>) ![B][b] ![c]\n\n[b]: ${path} "T"\n[c]: <${path}>\n\n\`\`\`\n[b]: ${path}\n\`\`\``, 'md')
    const data = 'data:image/png;base64,AQID'
    expect(text).toContain(`![A](${data}) ![B][b] ![c]\n\n[b]: ${data} "T"\n[c]: ${data}\n\n\`\`\`\n[b]: ${path}\n`)
  })

  it('writes the citations of a note style as footnotes with names of their own', async () => {
    const text = await save('[[work:W-1|x]][^cite-1]\n\n[^cite-1]: Mine', 'md', 'chicago-notes-bibliography')
    expect(text).toContain('Shores & Tides[^cite-x1][^cite-1]')
    expect(text).toContain('[^cite-x1]: Ana Čolić, *Shores & Tides* (Press, 1999).')
  })
})

describe('a document of several texts', () => {
  const both = (...texts: string[]) => checkNote({
    title: 'Project', style: '', parts: texts.map((text, at) => ({ text, link: () => (at ? { text: '', work: 'W-1', page: 'x–xi' } : { text: '', work: 'W-1', pageIndex: 11, lastPageIndex: 12 }) })),
  }, signal)

  it.each([
    'a\n\n~~~~\ncode', '```js', 'a\n\n<!-- b\n\nc', '<pre>\na', '> <!-- hidden', '- <!--\n  hidden', '> <style>\n> a', 'a <textarea> b', '> <!-- a\n\nb --> c',
  ])('shows what follows a text that leaves something open: %j', async (open) => {
    await saveNote(await both(open, 'Second [[x]]'), { format: 'md', style: 'apa', bibliography: true }, signal)
    const page = document.createElement('div')
    page.innerHTML = renderNoteMarkdown(await saved.at(-1)!.blob.text())
    expect([...page.querySelectorAll('p')].map((part) => part.textContent)).toContain('Second (Čolić, 1999, pp. x–xi)')
    expect([...page.querySelectorAll('h1')].at(-1)!.textContent).toBe('Bibliography')
  })

  it('keeps a formula without an end out of the next text', async () => {
    const texts = ['$$a$$ and $$ open', '```\n$$\n```', 'x `$$`', '$$ 5', '$$x+y$$ [[x]]']
    await saveNote(await both(...texts), { format: 'md', style: 'apa', bibliography: false }, signal)
    const text = await saved.at(-1)!.blob.text()
    expect(text).toContain('$$a$$ and \\$\\$ open\n\n```\n$$\n```\n\nx `$$`\n\n\\$\\$ 5\n\n$$x+y$$')
    await saveNote(await both('$$ open'), { format: 'md', style: 'apa', bibliography: false }, signal)
    expect(await saved.at(-1)!.blob.text()).toContain('\n$$ open')
  })

  it('says that a page which the link gives counts the pages of the PDF', async () => {
    const link = (pageCounted: boolean) => checkNote({ title: 'P', style: '', parts: [{ text: '[[x]]', link: () => ({ text: '', work: 'W-1', page: '12', pageCounted }) }] }, signal)
    expect((await link(true)).references.countedPages).toEqual(['Shores & Tides'])
    expect((await link(false)).references.countedPages).toEqual([])
  })

  it('reads each text alone and cites for all of them, with the pages of each', async () => {
    await saveNote(await both('<!-- open\n\n[[x]]', 'Second [[x]]\n\n| a |'), { format: 'md', style: 'apa', bibliography: true }, signal)
    const first = await saved.at(-1)!.blob.text()
    expect(first).toContain('Second (Čolić, 1999, pp. x–xi)')
    expect(first.match(/# Bibliography/g)).toHaveLength(1)
    await saveNote(await both('One [[x]].', 'Two [[x]].'), { format: 'docx', style: 'apa', bibliography: true }, signal)
    const text = paragraphs(part(new TextDecoder().decode(await saved.at(-1)!.blob.arrayBuffer()), 'word/document.xml'))
    expect(text.slice(1, 4)).toEqual(['One (Čolić, 1999, pp. xii–xiii).', 'Two (Čolić, 1999, pp. x–xi).', 'Bibliography'])
  })
})
