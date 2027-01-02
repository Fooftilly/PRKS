// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import purifySource from '../../../../frontend/vendor/dompurify/purify.min.js?raw'
import katexSource from '../../../../frontend/vendor/katex/katex.min.js?raw'
import sanitizeSource from '../../../../frontend/js/markdown-sanitize.js?raw'
import { asKnown, fileKind } from '../add-source/file-kind'
import { refusal } from '../add-source/refusal'
import { openSection, readSection, sectionText } from '../book/section'
import { lineAt, pageNumberOf, placeOfPageNumber, startsOf } from '../book/place'
import { renderNoteMarkdown } from '../../note-markdown/render'
import { copyIntoNote, fitsNote } from './copy-into-note'
import { decodeText } from './decode'
import { textTitle } from './formats'
import TextPreview from './TextPreview.vue'
import { markdownParts, openText, plainParts } from './text-book'

const blob = (text: string | Uint8Array<ArrayBuffer>) => {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text
  return { arrayBuffer: async () => bytes.slice().buffer } as Blob
}
const shown = async (text: string | Uint8Array<ArrayBuffer>, format: 'md' | 'txt' = 'md', number = 0) => {
  const book = await openText(blob(text), format)
  return { book, section: await openSection(book, number) }
}
/** "Čovek je išao đačkom stazom žurno" in Windows-1250. */
const WINDOWS_1250 = new Uint8Array([...'\xc8ovek je i\x9aao \xf0a\xe8kom stazom \x9eurno, a no\xe6 je bila duga.'].map((sign) => sign.charCodeAt(0)))

beforeAll(() => {
  new Function(purifySource).call(window)
  new Function(sanitizeSource).call(window)
})

describe('Markdown', () => {
  it('shows headings, lists, tables and links', async () => {
    const { book, section } = await shown('# Harbour\n\n- one\n- two\n\n| Ship | Year |\n|---|---|\n| Vila | 1911 |\n\n[The port](https://example.org/port)\n\nTides *turn*\n============\n')
    expect(section.shown.querySelectorAll('h1')).toHaveLength(2)
    expect([...section.shown.querySelectorAll('li')].map((item) => item.textContent)).toEqual(['one', 'two'])
    expect([...section.shown.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual(['Vila', '1911'])
    expect(section.shown.querySelector('a')?.getAttribute('href')).toBe('https://example.org/port')
    expect(book.contents.map(({ label, level }) => [label, level])).toEqual([['Harbour', 1], ['Tides turn', 1]])
  })

  it('runs no script and loads nothing', async () => {
    const { section } = await shown('<script>window.bad = 1</script><img src="https://evil.example/x.png" onerror="bad()">\n\n<iframe src="https://evil.example"></iframe>\n\n[go](javascript:alert(1))\n\n<style>p{background:url(https://evil.example)}</style>\n\nafter')
    expect(section.shown.querySelector('script, iframe, style, [onerror], [src]')).toBeNull()
    expect(section.shown.innerHTML).not.toMatch(/evil\.example|javascript:/)
    expect(section.text).toContain('after')
  })

  it('leads a link of its own contents to the heading', async () => {
    const { book } = await shown('[Second](#the-end)\n\n# Start\n\n# The end\n\n# The end\n')
    expect(book.contents.map(({ id }) => id)).toEqual(['start', 'the-end', 'the-end-1'])
  })

  it('gives no two headings one name, also when a heading is called like a made name', async () => {
    const names = async (text: string) => (await shown(text)).book.contents.map(({ id }) => id)
    expect(await names('# Part\n\n# Part\n\n# Part-1\n\n# Part\n')).toEqual(['part', 'part-1', 'part-1-1', 'part-2'])
    expect(await names('# Part-1\n\n# Part\n\n# Part\n')).toEqual(['part-1', 'part', 'part-2'])
  })

  it('gives each heading its own name, also beside HTML and over two lines', async () => {
    const { book, section } = await shown('<h1>Logo</h1>\n\nFirst line\nsecond line\n---\n\n# End\n\n<h1>Seal</h1>\n\n# *Late* end\n')
    expect(book.contents.map(({ label, level, id }) => [label.replace(/\s+/g, ' '), level, id])).toEqual([
      ['First line second line', 2, 'first-line-second-line'], ['End', 1, 'end'], ['Late end', 1, 'late-end']])
    expect(section.text.slice(section.places.get('end'))).toMatch(/^End/)
    expect(section.text.slice(section.places.get('late-end'))).toMatch(/^Late end/)
    expect(section.text.slice(section.places.get('first-line-second-line'))).toMatch(/^First line/)
  })

  it('names a heading as the page shows it, also beside HTML', async () => {
    const { book, section } = await shown('<h1>Logo</h1>\n\n# A &amp; B\n\n# `a &lt; b` and snake_case \\*\n\n# See [the *port*][p] <b>now</b>\n\n[p]: https://example.org/port\n')
    expect(book.contents.map(({ label }) => label)).toEqual(['A & B', 'a &lt; b and snake_case *', 'See the port now'])
    for (const { id, label } of book.contents) expect(section.text.slice(section.places.get(id)).startsWith(label), label).toBe(true)
  })

  it('leads a link to a heading in another part', async () => {
    const { book, section } = await shown(`# Start\n\n[Š](#%C5%A1uma) [here](#start) [none](#gone)\n\n${'word '.repeat(70_000)}\n\n# Šuma\n`)
    expect(book.sections).toHaveLength(2)
    expect([...section.shown.querySelectorAll('a')].map((one) => section.links.get(one))).toEqual([
      { section: 1, id: 'šuma' }, { section: 0, id: 'start' }, { section: 0, id: 'gone' }])
  })

  it('takes a # in code and the facts above the text for no heading', async () => {
    const { book, section } = await shown('---\ntitle: Tides\n---\n\n```sh\n# a comment\n```\n\n# Real\n')
    expect(book.contents.map(({ label }) => label)).toEqual(['Real'])
    expect(section.text).toContain('title: Tides')
  })

  it('shows the boxes of a list of tasks', async () => {
    const { section } = await shown('- [x] read\n- [ ] write\n')
    expect(section.text).toMatch(/☑\s*read/)
    expect(section.text).toMatch(/☐\s*write/)
  })

  it('counts the letters after a formula the same without KaTeX', async () => {
    const opened = shown('Area $x^2$ and $\\sqrt{y}$ end\n')
    await vi.waitFor(() => expect(document.querySelector('script[src*="katex"]')).not.toBeNull())
    document.querySelector('script[src*="katex"]')!.dispatchEvent(new Event('error'))
    const { section } = await opened
    expect(section.shown.querySelector('math')).toBeNull()
    expect(section.text).toBe('Area x^2 and \\sqrt{y} end\n')
  })

  it('shows formulas as MathML, and one that cannot be read as it was written', async () => {
    const opened = shown('Area $x^2$ and $\\frac{1$ end\n\n$$\\sqrt{y}$$\n')
    await vi.waitFor(() => expect(document.querySelector('script[src*="katex"]')).not.toBeNull())
    new Function(katexSource).call(window)
    document.querySelectorAll('[href*="katex"], [src*="katex"]').forEach((part) => part.dispatchEvent(new Event('load')))
    const { section } = await opened
    expect(section.shown.querySelector('math msup')?.textContent).toBe('x2')
    expect(section.shown.querySelector('math[display="block"] msqrt')?.textContent).toBe('y')
    expect(section.text).toBe('Area x^2 and \\frac{1 end\n\\sqrt{y}\n')
    expect(sectionText(section.source).text).toBe(section.text)
    expect(section.shown.querySelector('.note-math__tex')?.getAttribute('aria-hidden')).toBe('true')
  })

  it.each(['tight', 'loose'])('counts on in a long numbered list, with the lists in it: %s', (kind) => {
    const row = (number: number) => `1. ship ${number}\n   - mast ${number}\n     1. sail`
    const { parts, numbers } = markdownParts(`Ships\n\n${Array.from({ length: 30 }, (_, number) => row(number)).join(kind === 'tight' ? '\n' : '\n\n')}\n\nAfter\n`, 60, 200)
    expect(parts.length).toBeGreaterThan(2)
    const seen = parts.flatMap((part, number) => {
      const { body } = new DOMParser().parseFromString(renderNoteMarkdown(part), 'text/html')
      const list = body.querySelector('ol')
      const first = numbers.get(number) ?? 1
      expect(body.querySelectorAll('pre')).toHaveLength(0)
      return [...list?.children ?? []].map((item, at) => `${first + at} ${item.querySelectorAll('ul > li > ol').length} ${/ship (\d+)/.exec(item.textContent)![1]}`)
    })
    expect(seen).toEqual(Array.from({ length: 30 }, (_, number) => `${number + 1} 1 ${number}`))
  })

  it('shows the numbers of a list that goes on in a later part', async () => {
    const book = await openText(blob(`5. first\n${`1. ${'word '.repeat(1_000)}\n`.repeat(240)}`), 'md')
    expect(book.sections.length).toBeGreaterThan(1)
    const entries = async (number: number) => {
      const list = (await openSection(book, number)).shown.querySelector('ol')!
      return [list.start, list.children.length] as const
    }
    const [start, count] = await entries(0)
    expect([start, (await entries(1))[0]]).toEqual([5, 5 + count])
  })

  it('takes the first definition of a name in the whole file', async () => {
    const book = await openText(blob(`[p]: https://example.org/first "First"\n\n${'word '.repeat(70_000)}\n\n# See [P]\n\n[port][p]\n\n[p]: https://example.org/second\n`), 'md')
    expect((await openSection(book, 1)).shown.querySelector('p a')?.getAttribute('href')).toBe('https://example.org/first')
    expect(book.contents.map(({ label }) => label)).toEqual(['See P'])
  })

  it('names the columns again in each part of a long table', () => {
    const rows = Array.from({ length: 40 }, (_, number) => `| ship ${number} | ${number} |`)
    const { parts } = markdownParts(`Ships\n\n| Name | Tons |\n|---|---:|\n${rows.join('\n')}\n\nAfter | all`, 60, 200)
    expect(parts.length).toBeGreaterThan(2)
    const read = parts.map((part) => new DOMParser().parseFromString(renderNoteMarkdown(part), 'text/html'))
    for (const part of read.filter(({ body }) => body.textContent.includes('ship '))) expect([...part.querySelectorAll('th')].map((one) => one.textContent)).toEqual(['Name', 'Tons'])
    expect(read.flatMap((part) => [...part.querySelectorAll('tbody tr')].map((row) => [...row.children].map((cell) => cell.textContent))))
      .toEqual(rows.map((_row, number) => [`ship ${number}`, String(number)]))
    expect(read.at(-1)!.body.textContent).toContain('After | all')
  })

  it.each([['> ', '> '], ['>', '>'], ['> > ', '> > '], ['- ', '  '], ['> - ', '>   '], ['100. ', '     '], ['- 1. ', '     '], ['> 100. ', '>      '], ['100. Ships\n\n     ', '     ']])('names the columns again for a table in a quotation or a list: %s', (first, next) => {
    const rows = Array.from({ length: 40 }, (_, number) => `${next}| ship ${number} | ${number} |`)
    const { parts } = markdownParts(`Ships\n\n${first}| Name | Tons |\n${next}|---|---:|\n${rows.join('\n')}\n${next}\n${next}${'After '.repeat(30)}\n${next}\n${next}${'all '.repeat(30)}`, 60, 200)
    const read = parts.map((part) => new DOMParser().parseFromString(renderNoteMarkdown(part), 'text/html'))
    expect(read.flatMap((part) => [...part.querySelectorAll('tbody tr')].map((row) => [...row.children].map((cell) => cell.textContent))))
      .toEqual(rows.map((_row, number) => [`ship ${number}`, String(number)]))
    // What follows in the entry is no code.
    expect(read.flatMap((part) => [...part.querySelectorAll('pre')])).toEqual([])
    const withNames = read.filter(({ body }) => body.textContent.includes('Name'))
    expect(withNames.length).toBeGreaterThan(2)
    expect(withNames).toEqual(read.filter(({ body }) => body.textContent.includes('ship ')))
  })

  it.each([
    ['a table', '| Name | Tons |\n|---|---:|', (number: number) => `| ship ${number} | 1 |`],
    ['code', '```', (number: number) => `line ${number}`, '```'],
    ['paragraphs', 'First', (number: number) => `\nParagraph ${number} ${'word '.repeat(8)}`],
    ['one line', 'First', (number: number) => `${number ? '' : 'word '.repeat(300)}`],
  ])('shows what follows %s as text in a later part of a list entry', (_name, start, line, end = '') => {
    for (const [first, next] of [['- ', '  '], ['100. ', '     '], ['> 100. ', '>      '], ['- 1. ', '     ']] as const) {
      const entry = [start, ...Array.from({ length: 40 }, (_, number) => line(number)), end, '', 'After **it**', '', '```', 'kept', '```', '', '- within'].join('\n')
      const { parts } = markdownParts(`${first}${entry.split('\n').join(`\n${next}`)}\n\nLast **words**\n\n    code`, 60, 200)
      expect(parts.length).toBeGreaterThan(2)
      const read = parts.map((part) => new DOMParser().parseFromString(renderNoteMarkdown(part), 'text/html'))
      const all = (selector: string) => read.flatMap((part) => [...part.querySelectorAll(selector)].map((one) => one.textContent.trim()))
      expect(all('strong'), first).toEqual(['it', 'words'])
      expect(all('pre').filter((code) => !code.includes('line')), first).toEqual(['kept', 'code'])
      expect(all('li').at(-1), first).toMatch(/within$/)
      expect(read.map(({ body }) => body.textContent).join(''), first).not.toContain('```')
    }
  })

  it.each(['> quoted', '- item', '<div>'])('does not name the columns in the lines after a table: %s', (next) => {
    const { parts } = markdownParts(`| Name | Tons |\n|---|---:|\n| ship | 1 |\n${`${next} words\n`.repeat(40)}`, 60, 200)
    expect(parts.length).toBeGreaterThan(2)
    expect(parts.filter((part) => part.includes('Name'))).toHaveLength(1)
  })

  it('leads to a heading that has only signs', async () => {
    const book = await openText(blob('Before\n\n## 📝\n\n## !\n'), 'md')
    const section = await openSection(book, 0)
    expect(book.contents.map(({ id }) => id)).toEqual(['heading', 'heading-1'])
    expect(book.contents.map(({ id }) => section.places.get(id!)! > 0)).toEqual([true, true])
  })

  it('takes no line of a formula for a heading', async () => {
    const book = await openText(blob('# Sum\n\n$$\na\n=\nb\n$$\n\nLast\n===\n'), 'md')
    expect(book.contents.map(({ label }) => label)).toEqual(['Sum', 'Last'])
    const section = await openSection(book, 0)
    expect([...section.shown.querySelectorAll('h1, h2')].map((one) => one.textContent)).toEqual(['Sum', 'Last'])
  })

  it('names the headings in a quotation and a list too', async () => {
    const book = await openText(blob('[Jump](#inside)\n\n> ## Inside\n>\n> <h2>HTML</h2>\n\n- # In a list\n\n# Last\n'), 'md')
    expect(book.contents.map(({ id, label }) => [id, label])).toEqual([['inside', 'Inside'], ['in-a-list', 'In a list'], ['last', 'Last']])
    const section = await openSection(book, 0)
    expect([...section.shown.querySelectorAll('h1, h2')].map((one) => [one.id, one.textContent])).toEqual([['inside', 'Inside'], ['', 'HTML'], ['in-a-list', 'In a list'], ['last', 'Last']])
    expect(section.links.get(section.shown.querySelector('a')!)).toMatchObject({ id: 'inside' })
  })

  it('cuts a long text at headings, never in code, and keeps the addresses of its links', async () => {
    const code = `\`\`\`\n${'# no heading\n'.repeat(30)}\`\`\``
    const text = `# A\n${'word '.repeat(20)}\n${code}\n# B\nsee [port][p]\n\n[p]: https://example.org/port\n`
    const { parts, headings } = markdownParts(text, 50)
    expect(parts.join('\n')).toBe(text)
    expect(parts[0]).toContain(code)
    expect(headings.map(({ label, part }) => [label, part])).toEqual([['A', 0], ['B', 1]])
    const long = await openText(blob(`[port][p]\n\n${'word '.repeat(70_000)}\n\n# B\n\n[p]: https://example.org/port\n`), 'md')
    expect(long.sections).toHaveLength(2)
    expect((await openSection(long, 0)).shown.querySelector('a')?.getAttribute('href')).toBe('https://example.org/port')
  })

  it('leads from the number of a footnote to its text and back', async () => {
    const { section } = await shown('One[^a] and two[^a]\n\n[^a]: Because.\n')
    const [first, second, back] = [...section.shown.querySelectorAll('a')]
    expect([first, second].map((link) => [link!.textContent, link!.getAttribute('role'), section.links.get(link!)])).toEqual(
      Array(2).fill(['1', 'doc-noteref', { section: 0, id: 'prks-footnote-1' }]))
    expect(section.links.get(back!)).toEqual({ section: 0, id: 'prks-footnote-ref-1' })
    expect(section.text.slice(section.places.get('prks-footnote-1'))).toContain('Because.')
    expect(section.places.get('prks-footnote-ref-1')).toBe(3)
  })

  it('cuts a text without a blank line, a long line and a long block of code before they are too long', () => {
    const lines = Array.from({ length: 40 }, (_, number) => `line ${number}`)
    const longest = (text: string) => {
      const { parts } = markdownParts(text, 50, 150)
      expect(Math.max(...parts.map((part) => part.length))).toBeLessThan(170)
      return parts
    }
    expect(longest(lines.join('\n')).join('\n')).toBe(lines.join('\n'))
    const line = 'word '.repeat(100)
    expect(longest(`first\n${line}\nlast`).join('').replace(/\n/g, '')).toBe(`first${line}last`)
    const code = longest(`\`\`\`js\n${lines.join('\n')}\n\`\`\`\nafter`)
    expect(code.length).toBeGreaterThan(2)
    for (const part of code.slice(0, -1)) expect(part).toMatch(/^```js\n[^`]*\n```$/)
    expect(code.at(-1)).toMatch(/\n```\nafter$/)
    expect(code.map((part) => part.replace(/^```js\n|\n```(\nafter)?$/g, '')).join('\n')).toBe(lines.join('\n'))
  })

  it.each([
    ['a quotation', '> ', '> '],
    ['a quotation in a quotation', '> > ', '> > '],
    ['a list entry', '- ', '  '],
    ['a numbered list entry', '1. ', '   '],
    ['a quotation in a list entry', '- > ', '  > '],
    ['a list entry in a quotation', '> - ', '>   '],
    ['a further line of a deep list entry', '1. a\n   1. b\n\n      ', '      '],
  ])('goes on with a block of code in %s', async (_name, first, next) => {
    const code = Array.from({ length: 40 }, (_, number) => `# sample ${number}`)
    const text = `${first}~~~txt\n${[...code, '~~~'].map((line) => next + line).join('\n')}\n\n# After\n\nwords\n`
    const { parts, headings } = markdownParts(text, 50, 150)
    expect(headings.map(({ label }) => label)).toEqual(['After'])
    expect(parts.length).toBeGreaterThan(3)
    const shownCode = parts.map((part) => {
      const page = new DOMParser().parseFromString(renderNoteMarkdown(part), 'text/html')
      return [...page.querySelectorAll('pre')].map((block) => block.textContent.replace(/\n$/, '')).join('\n')
    })
    expect(shownCode.filter(Boolean).join('\n')).toBe(code.join('\n'))
    const quotes = (next.match(/>/g) ?? []).length
    if (!/[-\d]/.test(first)) for (const part of parts.slice(0, -2)) expect(new DOMParser().parseFromString(renderNoteMarkdown(part), 'text/html').querySelectorAll('blockquote')).toHaveLength(quotes)
  })

  it('ends code with its quotation or list entry, and takes no code inside a line for a block', () => {
    for (const start of ['> ```\n> code', '- ```\n  code', '```code``` in a line', '1. ```\n   code\n   ```']) {
      const { parts, headings } = markdownParts(`${start}\n\n${'word '.repeat(20)}\n# One\n${'word '.repeat(20)}\n# Two\n`, 50)
      expect(headings.map(({ label, part }) => [label, part])).toEqual([['One', 1], ['Two', 2]])
      expect(parts).toHaveLength(3)
    }
  })

  it('gives the name to the heading of Markdown, not to an equal one of HTML before it', async () => {
    const { section } = await shown('<h1>Introduction</h1>\n\n# Introduction\n\ntext\n')
    expect(section.text.slice(section.places.get('introduction'))).toMatch(/^Introduction\s+text/)
  })

  it('names a heading by its words when the address of its link is in another part', async () => {
    const long = await openText(blob(`# [Port][p]\n\n[b]: https://example.org/b\n\n${'word '.repeat(70_000)}\n\n# [Bay][b]\n\n[to](#port)\n\n[p]: https://example.org/p\n`), 'md')
    expect(long.contents.map(({ label, id }) => [label, id])).toEqual([['Port', 'port'], ['Bay', 'bay']])
    expect([(await openSection(long, 0)).places.get('port'), (await openSection(long, 1)).places.get('bay')]).toEqual([0, 0])
  })

  it('shows links and footnotes whose definition in another part has several lines', async () => {
    const defined = '[p]:\n  https://example.org\n\n[^1]: The keeper\n  wrote it.\n\n  Twice.\n\n```\n[q]: https://example.org/code\n```\n'
    const long = await openText(blob(`[port][p] and[^1] and [none][q]\n\n${'word '.repeat(70_000)}\n\n# B\n\n${defined}`), 'md')
    const { shown: part, text } = await openSection(long, 0)
    expect([...part.querySelectorAll('a[href^="http"]')].map((link) => link.getAttribute('href'))).toEqual(['https://example.org'])
    expect(text).toMatch(/The keeper\s*wrote it\.\s+Twice\./)
    expect(text).toContain('[none][q]')
  })
})

describe('a place in a part', () => {
  it('is kept in a footnote that the part takes from another one, and in one that this footnote cites', async () => {
    const book = await openText(blob(`one[^a] two[^a] three[^b]\n\n${'word '.repeat(70_000)}\n\n# B\n\n[^a]: ${'note '.repeat(5000)}[^c]\n\n[^b]: short\n\n[^c]: ${'last '.repeat(2000)}\n\n[^d]: ${'other '.repeat(9000)}\n`), 'md')
    const { text } = await openSection(book, 0)
    const starts = startsOf(book)
    const place = { section: 0, at: text.lastIndexOf('last') }
    expect(place.at).toBeGreaterThan(380_000)
    expect(placeOfPageNumber(starts, pageNumberOf(starts, place))).toEqual(place)
    expect(starts[1]).toBeLessThan(text.length + 1000)
  })
})

describe('plain text', () => {
  it('keeps every line and shows nothing as HTML', async () => {
    const { book, section } = await shown('one\r\n\r\n  <b>two</b> # x\nthree', 'txt')
    expect(section.shown.querySelectorAll('.line')).toHaveLength(4)
    expect(section.shown.querySelector('b')).toBeNull()
    expect(section.text).toBe('one\n\n  <b>two</b> # x\nthree')
    expect(lineAt(book, section, section.text.indexOf('three'))).toBe(4)
  })

  it('shows a part of very many short lines', async () => {
    const { body } = await readSection(await openText(blob('x\n'.repeat(150_000)), 'txt'), 0)
    expect(body.childElementCount).toBe(150_000)
  })

  it('counts the lines on in the next part', () => {
    const text = 'line\n'.repeat(100)
    const parts = plainParts(text, 50)
    expect(parts.map((part) => part.text).join('')).toBe(text)
    expect(parts[1]).toMatchObject({ line: 12 })
    expect(plainParts('')).toEqual([{ text: '', line: 1 }])
    expect(plainParts('x'.repeat(200), 50).map((part) => part.text).join('')).toBe('x'.repeat(200))
  })

  it('reads the letters of Windows-1250', async () => {
    expect(decodeText(WINDOWS_1250).encoding).toBe('windows-1250')
    expect(decodeText(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))).toEqual({ text: 'Café', encoding: 'windows-1252' })
    expect(decodeText(new Uint8Array([0x61, 0xc5]), true).encoding).toBe('utf-8')
    expect((await shown(WINDOWS_1250, 'txt')).section.text).toBe('Čovek je išao đačkom stazom žurno, a noć je bila duga.')
  })
})

describe('adding', () => {
  it.each([
    ['a.txt', 'plain words', 'text/plain'], ['a.md', '# One', 'text/markdown'], ['A.MARKDOWN', 'x', 'text/markdown'], ['old.txt', WINDOWS_1250, 'text/plain'], ['car.txt', 'BMW service log', 'text/plain'], ['form.md', 'FORM of application', 'text/markdown'], ['tags.txt', 'ID3 tags', 'text/plain'],
    ['windows.txt', new Uint8Array([0xff, 0xfe, 0x0c, 0x01, 0x61, 0x00]), 'text/plain'],
  ])('takes %s', async (name, content, type) => {
    const file = new File([content as BlobPart], name)
    const known = await fileKind(file)
    expect(refusal(known, name)).toBeNull()
    expect(asKnown(file, known).type).toBe(type)
  })

  it.each(['a.log', 'notes'])('refuses %s and says what to do', async (name) => {
    expect(refusal(await fileKind(new File(['plain words'], name)), name)?.()).toContain('.txt')
  })

  it.each([
    ['BMP', [0x42, 0x4d, 0x46, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0]], ['MP3', [0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0x21]],
    ['PDF', [...'%PDF-1.7 words'].map((sign) => sign.charCodeAt(0))],
  ])('sees a %s behind the name of a text', async (format, bytes) => {
    expect((await fileKind(new File([new Uint8Array(bytes)], 'a.txt'))).format).toBe(format)
  })

  it('refuses bytes that are no text', async () => {
    const file = new File([new Uint8Array([1, 2, 3, 4, 5, 200, 0, 7])], 'a.txt')
    expect(refusal(await fileKind(file), 'a.txt')).not.toBeNull()
  })

  it('takes the ending off the name', () => {
    expect(['a.b.txt', 'a.MD', 'a.markdown'].map(textTitle)).toEqual(['a.b', 'a', 'a'])
  })
})

describe('a note from the text', () => {
  const create = vi.fn(async () => ({ entity_id: 'N-1' }))
  beforeEach(() => {
    create.mockClear()
    window.prksCreateNoteDurably = create
  })

  it('holds the title and the text, without signs that a note cannot keep', async () => {
    await copyIntoNote('  My\ntext ', 'a\x07b\n\tc')
    expect(create).toHaveBeenCalledWith({ title: 'My text', text: 'ab\n\tc' })
  })

  it('has a limit in bytes', () => {
    expect(fitsNote('a'.repeat(20_000_000))).toBe(true)
    expect(fitsNote('ш'.repeat(17_000_000))).toBe(false)
  })
})

describe('the start of a text before it is saved', () => {
  const preview = async (source: File | string) => {
    const wrapper = mount(TextPreview, { props: { source } })
    await vi.waitFor(() => expect(wrapper.find('pre').exists()).toBe(true))
    await flushPromises()
    return wrapper
  }

  it.each([['utf-16le', [0xff, 0xfe, 0x68, 0, 0x69, 0], 'UTF-16LE'], ['utf-16be', [0xfe, 0xff, 0, 0x68, 0, 0x69], 'UTF-16BE'], ['windows-1250', [0x68, 0x69, 0x20, 0x9a, 0xe8], 'Windows-1250']])('names the encoding %s', async (_, bytes, name) => {
    const wrapper = await preview(new File([new Uint8Array(bytes)], 'a.txt'))
    expect(wrapper.get('pre').text()).toContain('hi')
    expect(wrapper.get('[data-text-encoding]').text()).toContain(name)
    expect(wrapper.find('[data-text-sample]').exists()).toBe(false)
  })

  it('reads only the first part of a file that is too large, and says so', async () => {
    // The sample ends inside a letter.
    const file = new File(['a', 'č'.repeat(1_000_000)], 'log.txt')
    const whole = vi.spyOn(file, 'arrayBuffer')
    const slice = vi.spyOn(file, 'slice')
    const wrapper = await preview(file)
    expect([whole.mock.calls.length, slice.mock.calls]).toEqual([0, [[0, 1024 * 1024 + 1]]])
    expect(wrapper.find('[data-text-sample]').exists()).toBe(true)
    expect(wrapper.find('[data-text-encoding]').exists()).toBe(false)
  })

  it('asks the server only for the first part', async () => {
    const ask = vi.fn<typeof fetch>(async () => new Response('Tide\n', { status: 206 }))
    vi.stubGlobal('fetch', ask)
    await preview('/api/processing-items/a/sound')
    expect(new Headers(ask.mock.calls[0]![1]!.headers).get('Range')).toBe('bytes=0-1048576')
    vi.unstubAllGlobals()
  })
})
