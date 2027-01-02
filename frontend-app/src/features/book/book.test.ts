import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as http from '../../api/http'
import { bookTitle, bookType, isBookType } from './formats'
import { cfiOf, placeOfCfi } from './cfi'
import { highlightOf, storedHighlight } from './highlights'
import { findMarked, findWords, plainLetters } from './marks'
import { openBook } from './package'
import BookPanel from './BookPanel.vue'
import { chapterAt, pageNumberOf, placeOfPageNumber, PrintedPages, startsOf } from './place'
import { defineComponent, effectScope, h, shallowRef } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { detailEditOwnerKey } from '../detail-edit-leave'
import { shownText } from '../places/open'
import { useMarking } from './marking'
import { useReading, type Reading } from './reading'
import { useBookSearch } from './search'
import { applyInlineStyles } from './styles'
import { MOST_PICTURES, openSection, readable, readSection, sectionText, stylesOf, trimmed } from './section'
import { bookOf, page } from './test-files'
import WorkBookPane from './WorkBookPane.vue'

vi.mock('../places/open', async (original) => ({ ...await original<typeof import('../places/open')>(), shownText: vi.fn() }))

vi.mock('./section', async (original) => {
  const own = await original<typeof import('./section')>()
  return { ...own, readSection: vi.fn(own.readSection) }
})

const made: string[] = []
const dropped: string[] = []
beforeEach(() => {
  made.length = dropped.length = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    made.push(`blob:${made.length}`)
    return made.at(-1)!
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void dropped.push(url))
})
afterEach(() => vi.restoreAllMocks())

const NAV = '<nav epub:type="toc"><ol><li><a href="text/one.xhtml">Harbour</a><ol><li><a href="text/one.xhtml#storm">Storm</a></li></ol></li>'
  + '<li><a href="text/two.xhtml">Mountain</a></li></ol></nav>'
const PAGES = '<nav epub:type="page-list"><ol><li><a href="text/one.xhtml#p7">7</a></li><li><a href="text/one.xhtml#p8">8</a></li></ol></nav>'
const ONE = '<h1>Harbour</h1><span id="p7"/><p>The <i>old</i> keeper wrote.</p><h2 id="storm">Storm</h2><span id="p8"/><p>The wind rose.</p>'
const TWO = '<h1>Mountain</h1><p>Snow lay on the pass.</p>'

async function sectionOf(body: string, files = {}) {
  const book = await openBook(bookOf({ one: body, two: TWO }, { files }))
  return { book, section: await openSection(book, 0) }
}

describe('openBook', () => {
  it('reads the contents and the printed pages of an EPUB 3', async () => {
    const book = await openBook(bookOf({ one: ONE, two: TWO }, { nav: NAV + PAGES }))
    expect(book.contents.map(({ label, section, id }) => [label, section, id])).toEqual([['Harbour', 0, ''], ['Storm', 0, 'storm'], ['Mountain', 1, '']])
    expect(book.pages.map(({ label }) => label)).toEqual(['7', '8'])
    expect(book.language).toBe('en')
  })

  it('reads the contents of an EPUB 2', async () => {
    const ncx = '<navPoint><navLabel><text>Mountain</text></navLabel><content src="text/two.xhtml"/></navPoint>'
    expect((await openBook(bookOf({ one: ONE, two: TWO }, { ncx }))).contents).toMatchObject([{ label: 'Mountain', section: 1 }])
  })

  it('opens a book whose list of contents is damaged', async () => {
    const book = await openBook(bookOf({ one: ONE }, { nav: NAV, files: { 'OEBPS/nav.xhtml': '<nav' } }))
    expect([book.contents, book.sections.length]).toEqual([[], 1])
  })

  const encrypted = (method: string) => ({ 'META-INF/encryption.xml': '<encryption xmlns:e="http://www.w3.org/2001/04/xmlenc#">'
    + `<e:EncryptedData><e:EncryptionMethod Algorithm="${method}"/></e:EncryptedData></encryption>` })

  it('refuses a protected book, and opens one that hides only its fonts', async () => {
    await expect(openBook(bookOf({ one: ONE }, { files: encrypted('http://www.w3.org/2001/04/xmlenc#aes128-cbc') }))).rejects.toMatchObject({ fault: 'protected' })
    await expect(openBook(bookOf({ one: ONE }, { files: encrypted('http://www.idpf.org/2008/embedding') }))).resolves.toBeTruthy()
  })

  it.each([
    ['no sections', bookOf({})],
    ['entities', bookOf({ one: ONE }, { files: { 'OEBPS/package.opf': '<!DOCTYPE package [<!ENTITY a "b">]><package/>' } })],
    ['declarations', bookOf({ one: ONE }, { files: { 'OEBPS/package.opf': '<!DOCTYPE package [<!ATTLIST package a CDATA "b">]><package/>' } })],
    ['no package', bookOf({ one: ONE }, { files: { 'META-INF/container.xml': '<container/>' } })],
  ])('calls a book with %s damaged', async (_name, file) => {
    await expect(openBook(file)).rejects.toMatchObject({ fault: 'damaged' })
  })
})

describe('openSection', () => {
  const HOSTILE = '<p onclick="hurt()" style="color:red" data-x="1">Plain words.</p><script>hurt()</script><style>p{}</style>'
    + '<iframe src="https://foreign.example/"></iframe><object data="x"></object><img src="https://foreign.example/a.png" onerror="hurt()" alt="Foreign"/>'
    + '<a href="javascript:hurt()">Click</a><form action="https://foreign.example/"><input name="secret"/>Send</form>'
    + '<svg xmlns="http://www.w3.org/2000/svg"><script>hurt()</script><text>drawn</text></svg>'

  it('makes only allowed elements and attributes, and loads nothing foreign', async () => {
    const { section } = await sectionOf(HOSTILE)
    const all = [...section.shown.querySelectorAll('*')]
    expect(all.map(({ localName }) => localName)).toEqual(['body', 'p', 'img', 'a', 'img'])
    expect(new Set(all.flatMap((one) => one.getAttributeNames()))).toEqual(new Set(['alt', 'class', 'src']))
    expect(all.flatMap((one) => one.getAttribute('src') ?? [])).toEqual(['blob:0'])
    expect(section.shown.outerHTML).not.toMatch(/foreign|hurt|secret/)
    expect(section.text).toBe('Plain words.ClickSend')
  })

  it('shows a picture of the book, and lets go of it', async () => {
    const { section } = await sectionOf('<img src="../images/map.png" alt="Map"/><img src="../images/none.png" alt="None"/>')
    const [map, none] = section.shown.querySelectorAll('img')
    await vi.waitFor(() => expect(map!.src).toBe('blob:0'))
    await vi.waitFor(() => expect(none!.classList.contains('missing')).toBe(true))
    section.close()
    await vi.waitFor(() => expect(dropped).toEqual(['blob:0']))
  })

  it('reads a picture once, one after the other, and leaves out what is too much for one section', async () => {
    const book = await openBook(bookOf({ one: '<img src="../images/map.png"/><img src="../images/map.png"/><img src="../images/plan.png"/><img src="../images/wall.png"/>' },
      { files: { 'OEBPS/images/plan.png': 'plan', 'OEBPS/images/wall.png': 'wall' } }))
    const sizes: Record<string, number> = { map: MOST_PICTURES / 2, plan: MOST_PICTURES / 2, wall: 1 }
    vi.spyOn(book.zip, 'sizeOf').mockImplementation((name) => sizes[/(\w+)\.png$/.exec(name)![1]!]!)
    let reading = 0
    let most = 0
    const bytes = book.zip.bytes.bind(book.zip)
    const read = vi.spyOn(book.zip, 'bytes').mockImplementation(async (name, limit) => {
      most = Math.max(most, reading += 1)
      const got = await bytes(name, limit)
      reading -= 1
      return got
    })
    const section = await openSection(book, 0)
    const images = [...section.shown.querySelectorAll('img')]
    await vi.waitFor(() => expect(images.map((one) => one.getAttribute('src') ?? one.className)).toEqual(['blob:0', 'blob:0', 'blob:1', 'missing']))
    expect([read.mock.calls.filter(([name]) => name.endsWith('.png')).length, most]).toEqual([2, 1])
    section.close()
  })

  it.each(['<!DOCTYPE html [<!ENTITY a "b">]>', '<!DOCTYPE html [<!ATTLIST p id CDATA "b">]>'])('reads no section that declares something: %s', async (declares) => {
    const book = await openBook(bookOf({ one: ONE }, { files: { 'OEBPS/text/one.xhtml': `${declares}${page(ONE)}` } }))
    await expect(readSection(book, 0)).rejects.toMatchObject({ fault: 'damaged' })
  })

  it('reads a section that names its document type', async () => {
    const named = '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">'
    const book = await openBook(bookOf({ one: ONE }, { files: { 'OEBPS/text/one.xhtml': `${named}${page(ONE)}` } }))
    expect((await openSection(book, 0)).text).toContain('The wind rose.')
  })

  it('shows a note that the book hides for readers with note boxes', async () => {
    const { section } = await sectionOf('<p hidden="">gone</p><aside epub:type="footnote" id="n1" hidden="">The note.</aside>')
    expect([...section.shown.querySelectorAll('p, aside')].map((one) => one.hasAttribute('hidden'))).toEqual([true, false])
  })

  it('keeps what a drawing adds to its picture', async () => {
    const drawn: Blob[] = []
    vi.mocked(URL.createObjectURL).mockImplementation((data) => `blob:${drawn.push(data as Blob)}`)
    const svg = (around: string) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${around}</svg>`
    const map = '<image xlink:href="../images/map.png"/>'
    const { section } = await sectionOf(svg(`<title>Cover</title><g>${map}</g>`) + svg(`${map}<image href="https://foreign.example/a.png"/><text>North</text>`) + svg(`<g transform="rotate(90)">${map}</g>`))
    await vi.waitFor(() => expect([...section.shown.querySelectorAll('img')].filter((one) => one.src)).toHaveLength(3))
    expect(drawn.map(({ type }) => type).sort()).toEqual(['image/png', 'image/svg+xml', 'image/svg+xml'])
    const text = (await Promise.all(drawn.filter(({ type }) => type !== 'image/png').map((one) => one.text()))).join('')
    expect(text).toContain('North')
    expect(text.match(/href="data:image\/png;base64,/g)).toHaveLength(2)
    expect(text).not.toContain('foreign')
  })

  it('shows a section that is only a drawing', async () => {
    const drawn: Blob[] = []
    vi.mocked(URL.createObjectURL).mockImplementation((data) => `blob:${drawn.push(data as Blob)}`)
    const page = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="plate">\n<title>Plate 1</title><path d="M0 0h9"/>\n'
      + '<text>North</text><image xlink:href="../images/map.png"/></svg>'
    const { section } = await sectionOf('', { 'OEBPS/text/one.xhtml': page })
    const image = section.shown.querySelector('img')!
    await vi.waitFor(() => expect(image.src).toBeTruthy())
    expect([image.alt, drawn[0]!.type]).toEqual(['Plate 1', 'image/svg+xml'])
    expect(await drawn[0]!.text()).toMatch(/M0 0h9[^]*North[^]*href="data:image\/png;base64,/)
    expect([section.text, sectionText(section.source).text, section.places.get('plate')]).toEqual(['', '', 0])
  })

  it('keeps links inside the book in the reader, and opens web links in a new tab', async () => {
    const { section } = await sectionOf('<a href="two.xhtml#x">In</a><a href="https://site.example/">Out</a><a href="gone.xhtml">Gone</a>')
    const [inside, out, gone] = section.shown.querySelectorAll('a')
    expect(section.links.get(inside!)).toEqual({ section: 1, id: 'x' })
    expect([out!.target, out!.rel]).toEqual(['_blank', 'noopener noreferrer'])
    expect(gone!.hasAttribute('href')).toBe(false)
  })

  it.each([
    ['<mfrac><menclose notation="box"><mi>x</mi><mn>1</mn></menclose><mn>2</mn></mfrac>', '<mfrac><mrow><mi>x</mi><mn>1</mn></mrow><mn>2</mn></mfrac>', 'x12'],
    ['<mi>f</mi><mfenced><mi>x</mi><mi>y</mi></mfenced>', '<mi>f</mi><mrow><mo>(</mo><mi>x</mi><mo>,</mo><mi>y</mi><mo>)</mo></mrow>', 'fxy'],
    ['<mfenced open="[" close="" separators="; |"><mn>1</mn><mn>2</mn><mn>3</mn><mn>4</mn></mfenced>', '<mrow><mo>[</mo><mn>1</mn><mo>;</mo><mn>2</mn><mo>|</mo><mn>3</mn><mo>|</mo><mn>4</mn></mrow>', '1234'],
    ['<mfenced separators=""><mi>x</mi><mi>y</mi></mfenced>', '<mrow><mo>(</mo><mi>x</mi><mi>y</mi><mo>)</mo></mrow>', 'xy'],
    ['<mtable><mlabeledtr><mtd><mn>7</mn></mtd><mtd><mi>x</mi></mtd></mlabeledtr></mtable>', '<mtable><mtr><mtd><mn>7</mn></mtd><mtd><mi>x</mi></mtd></mtr></mtable>', '7x'],
    ['<semantics><mi>x</mi><annotation-xml><menclose><mi>z</mi></menclose></annotation-xml></semantics>', '<mi>x</mi>', 'x'],
    ['<apply><plus/><ci>a</ci><ci>b</ci></apply>', '', ''],
  ])('shows what stands in parts of a formula that browsers do not know: %s', async (formula, shown, text) => {
    const { section } = await sectionOf(`<p><math xmlns="http://www.w3.org/1998/Math/MathML">${formula}</math></p>`)
    expect(section.shown.querySelector('math')!.innerHTML.replaceAll(' xmlns="http://www.w3.org/1998/Math/MathML"', '')).toBe(shown)
    expect(section.text.trim()).toBe(text)
  })

  it.each([
    ['plain', ONE],
    ['hostile', HOSTILE],
    ['formula', '<p id="f">a<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mi>x</mi><annotation>tex</annotation></semantics></math>b</p><p id="g">c</p>'],
    ['formula of old elements', '<p>a<math xmlns="http://www.w3.org/1998/Math/MathML"><mfenced><mi id="x">x</mi><menclose><mi>y</mi></menclose></mfenced></math>b</p>'],
    ['old HTML', '<p id="a">one<br>two<p id="b">three'],
  ])('search reads the same text as the page shows: %s', async (_name, body) => {
    const { book, section } = await sectionOf(body)
    const read = sectionText(await readSection(book, 0))
    expect(read.text).toBe(section.text)
    expect([...read.places]).toEqual([...section.places])
  })

  it('gives the brackets and commas of a formula with its words', async () => {
    const formula = (inner: string) => `<math xmlns="http://www.w3.org/1998/Math/MathML">${inner}</math>`
    const { section } = await sectionOf(`<p>So ${formula('<mi>f</mi><mfenced><mi>x</mi><mfenced open="[" close="]"><mi>y</mi><mi>z</mi></mfenced></mfenced>')}</p><p>${formula('<mfenced><mi>a</mi></mfenced>')} ends</p>`)
    const quote = (words: string) => {
      const start = section.text.indexOf(words[0]!)
      return readable(section, start, section.text.indexOf(words.at(-1)!) + 1)
    }
    expect(readable(section, 0, section.text.length)).toBe('So f(x,[y,z])\n\n(a) ends')
    expect(['fz', 'x', 'y', 'xy', 'yz'].map(quote)).toEqual(['f(x,[y,z])', 'x', 'y', 'x,y', '[y,z]'])
  })

  it('gives words as a person reads them', async () => {
    const { section } = await sectionOf('<p>One\n   two</p>\n<p>three</p>')
    expect(readable(section, 0, section.text.length)).toBe('One two\n\nthree')
    const verse = (await sectionOf('<p>The one<br/>two <i>ships<br/></i>sank</p>')).section
    expect(readable(verse, 0, verse.text.length)).toBe('The one two ships sank')
    expect(trimmed('  a b ', 0, 6)).toEqual({ start: 2, end: 5 })
    expect(trimmed('   ', 0, 3)).toBeNull()
  })
})

describe('a marked text', () => {
  const at = (text: string, words: string) => ({ start: text.indexOf(words), end: text.indexOf(words) + words.length })

  it('has a CFI that leads back to it', async () => {
    const { book, section } = await sectionOf(ONE)
    for (const words of ['old', 'The old keeper', 'keeper wrote.StormThe wind']) {
      const { start, end } = at(section.text, words)
      const cfi = cfiOf(book, section, start, end)
      expect(cfi).toMatch(/^epubcfi\(\/6\/2!\/4/)
      expect(placeOfCfi(section, cfi)).toEqual({ start, end })
    }
    expect(placeOfCfi(section, 'epubcfi(/6/2!/4/90,/1:0,/1:3)')).toBeNull()
    expect(placeOfCfi(section, 'nonsense')).toBeNull()
  })

  it('is found by its CFI, by its characters, and by its words when the book changed', async () => {
    const { book, section } = await sectionOf(ONE)
    const place = at(section.text, 'wind rose')
    const cfi = cfiOf(book, section, place.start, place.end)
    const mark = { ...place, cfi, quote: 'wind  rose', prefix: 'The ' }
    expect(findMarked(section, { ...mark, start: 0, end: 1 })).toEqual(place)
    expect(findMarked(section, { ...mark, cfi: '' })).toEqual(place)
    const { section: later } = await sectionOf(`<p>A new start, and wind rose.</p>${ONE}`)
    const found = findMarked(later, mark)!
    expect(later.text.slice(found.start - 4, found.end)).toBe('The wind rose')
    expect(findMarked(later, { ...mark, quote: 'no such words' })).toBeNull()
  })

  it('leaves out of a quotation what the styles of the book hide, and finds it again', async () => {
    const { section } = await sectionOf('<p>one <span style="display: none">omitted <i>words</i> </span><span hidden="">alternate </span>two three</p>')
    applyInlineStyles(section.shown)
    document.body.append(section.shown)
    const place = { start: section.text.indexOf('one'), end: section.text.indexOf('two') + 3 }
    expect(readable(section, place.start, place.end)).toBe('one two')
    const mark = { ...place, cfi: '', quote: 'one two' }
    expect(findMarked(section, mark)).toEqual(place)
    expect(findMarked(section, { ...mark, start: 0, end: 1 })).toEqual(place)
    section.shown.remove()
  })

  it('keeps the size that the attributes of a picture give', async () => {
    const sized = (attributes: string) => `<img src="../images/map.png" alt="x" ${attributes}/>`
    const { section } = await sectionOf(`<p>${['width="24" height="16"', 'width="50%"', 'height="8px"', 'width="0" height="50%"', 'width="wide"'].map(sized).join('')}</p>`)
    expect([...section.shown.querySelectorAll('img')].map((one) => [one.dataset.side, one.style.getPropertyValue('--own-side')]))
      .toEqual([['width', '1.5em'], ['width', '50%'], ['height', '0.5em'], [undefined, ''], [undefined, '']])
  })

  it('keeps the size and the margin of a picture in a line', async () => {
    const { section } = await sectionOf('<p>so <img src="../images/map.png" alt="x" style="width: 1em; margin-left: 2em"/> holds</p>')
    applyInlineStyles(section.shown)
    const { width, marginLeft } = section.shown.querySelector('img')!.style
    expect([width, marginLeft]).toEqual(['1em', '2em'])
  })

  it('leaves out what a style of the book hides by its id', async () => {
    const { section } = await sectionOf('<p>one <span id="alternative">omitted</span> two</p>', {})
    const style = document.createElement('style')
    style.textContent = '#alternative { display: none }'
    document.body.append(style, section.shown)
    expect(readable(section, 0, section.text.length)).toBe('one two')
    style.remove()
    section.shown.remove()
  })

  it('goes to the annotation store and comes back', () => {
    const place = { section: 2, start: 5, end: 9, cfi: 'epubcfi(/6/2!/4,/1:5,/1:9)', quote: 'wind', prefix: 'the ', color: '#ffcd45', meaning: 'important', chapter: 'Storm' }
    const stored = storedHighlight('H1', { ...place, suffix: ' rose' })
    expect(highlightOf(JSON.parse(JSON.stringify(stored)))).toMatchObject({ id: 'H1', comment: '', ...place })
    expect(highlightOf({ ...stored, custom: {} })).toBeNull()
  })
})

describe('search words', () => {
  it('finds letters without marks and case, over any run of spaces', () => {
    const letters = plainLetters('Šola  i Đak,\nŠOLA')
    expect(letters).toHaveLength('Šola  i Đak,\nŠOLA'.length)
    expect(findWords(letters, 'sola', 10)).toEqual([{ start: 0, end: 4 }, { start: 13, end: 17 }])
    expect(findWords(letters, 'šola i đak', 10)).toEqual([{ start: 0, end: 11 }])
    expect(findWords(letters, 'sola', 1)).toHaveLength(1)
    expect(findWords(letters, '.*', 10)).toEqual([])
    expect(findWords(letters, '  ', 10)).toEqual([])
  })
})

describe('letters with their marks as signs of their own', () => {
  const S = 'S\u030c'

  it('are found as the same letters, with their marks', () => {
    const text = `Ova ${S}ola, ${S}`
    const letters = plainLetters(text)
    expect(letters).toHaveLength(text.length)
    for (const words of ['Šola', 'sola', `${S}ola`]) expect(findWords(letters, words, 10)).toEqual([{ start: 4, end: 9 }])
    expect(findWords(letters, 'š', 10)).toEqual([{ start: 4, end: 6 }, { start: 11, end: 13 }])
    expect(findWords(plainLetters('Šola'), `${S}ola`, 10)).toEqual([{ start: 0, end: 4 }])
  })

  it('keep the signs of other scripts that are no marks of a letter', () => {
    expect(findWords(plainLetters('कि'), 'का', 10)).toEqual([])
  })
})

describe('places', () => {
  it('are one number for the server', () => {
    const sizes: Record<string, number> = { a: 3_000_000, b: 0, c: 500 }
    const starts = startsOf({ sections: Object.keys(sizes).map((name) => ({ name, step: 0 })), zip: { sizeOf: (name) => sizes[name]! } })
    const again = (section: number, at: number) => placeOfPageNumber(starts, pageNumberOf(starts, { section, at }))
    for (const [section, at] of [[0, 0], [0, 1_200_000], [0, 3_000_000], [1, 0], [2, 0], [2, 499]] as const) expect(again(section, at)).toEqual({ section, at })
    expect(again(0, 9_000_000)).toEqual({ section: 0, at: 3_000_000 })
    expect(placeOfPageNumber(starts, 99_000_000).section).toBe(3)
    const large = startsOf({ sections: Array.from({ length: 2000 }, () => ({ name: 'a', step: 0 })), zip: { sizeOf: () => 32 * 1024 * 1024 } })
    const late = { section: 1999, at: 33_000_000 }
    expect(placeOfPageNumber(large, pageNumberOf(large, late))).toEqual(late)
  })

  it('name their chapter', async () => {
    const book = await openBook(bookOf({ one: ONE, two: TWO }, { nav: NAV }))
    const section = await openSection(book, 0)
    const chapter = (at: number) => book.contents[chapterAt(book, section, at)]?.label
    expect([chapter(0), chapter(section.places.get('storm')!)]).toEqual(['Harbour', 'Storm'])
    expect(chapterAt({ contents: [] }, section, 5)).toBe(-1)
  })

  it('name their printed page, also when it started in an earlier section', async () => {
    const book = await openBook(bookOf({ one: ONE, two: TWO }, { nav: NAV + PAGES }))
    const pages = new PrintedPages(book)
    const one = await openSection(book, 0)
    expect([await pages.at(one, 0), await pages.at(one, one.places.get('p7')!), await pages.at(one, one.text.length)]).toEqual(['', '7', '8'])
    expect(await pages.at(await openSection(book, 1), 3)).toBe('8')
  })

  it('read page marks in the text when the book lists none', async () => {
    const mark = '<span epub:type="pagebreak" id="p41" title="41"/>'
    const book = await openBook(bookOf({ one: `${ONE}${mark}<p>x</p>`, two: TWO }))
    expect(await new PrintedPages(book).at(await openSection(book, 1), 3)).toBe('41')
    const short = await openBook(bookOf({ one: `${ONE}${mark}<p>x</p>`, two: TWO, three: TWO, four: TWO }))
    expect(await new PrintedPages(short).at(await openSection(short, 3), 3)).toBe('41')
    expect(await new PrintedPages(book).find(' 41')).toEqual({ section: 0, at: sectionText(await readSection(book, 0)).places.get('p41') })
    expect(await new PrintedPages(book).find('42')).toBeNull()
    const none = await openBook(bookOf({ one: ONE, two: TWO }))
    expect(await new PrintedPages(none).at(await openSection(none, 1), 3)).toBe('')
  })
})

it('keeps the numbers of printed pages out of the words', async () => {
  const mark = '<span role="doc-pagebreak"><a id="p42">42</a></span>'
  const { section } = await sectionOf(`<p>one ${mark}two</p><p>three</p>`)
  expect([section.text, section.shown.textContent, readable(section, 0, 7)]).toEqual(['one twothree', 'one twothree', 'one two'])
  expect([section.pages, section.places.get('p42')]).toEqual([[{ label: '42', at: 4 }], 4])
  const { text, places } = sectionText(section.source)
  expect([text, places.get('p42')]).toEqual([section.text, 4])
  expect(placeOfCfi(section, cfiOf({ spineStep: 6, sections: [{ name: '', step: 2 }] } as never, section, 4, 7))).toEqual({ start: 4, end: 7 })
})

it('shows the text that old HTML puts into a page mark', async () => {
  const words = 'The keeper wrote a long letter to the harbour of the north.'
  const { section } = await sectionOf(`<p><span epub:type="pagebreak"/>${words}<br></p>`)
  expect(section.text).toContain(words)
})

it('goes to a printed page that only the text names', async () => {
  const book = await openBook(bookOf({ one: `${ONE}<span epub:type="pagebreak" title="41"/><p>x</p>` }))
  Element.prototype.scrollIntoView = () => {}
  const toPage = vi.fn(async (name: string) => name === '41')
  const box = mount(BookPanel, { props: { mode: 'contents', book, chapter: -1, paged: true, toPage, hits: [], searching: false, found: '', chosen: null } })
  const ask = async (name: string) => {
    await box.get('.book-panel__page input').setValue(name)
    await box.get('form').trigger('submit')
    await flushPromises()
    return box.find('[role="alert"]').exists()
  }
  expect([await ask('9'), await ask('41')]).toEqual([true, false])
  expect(toPage.mock.calls).toEqual([['9'], ['41']])
  await box.setProps({ paged: false })
  expect(box.find('form').exists()).toBe(false)
  box.unmount()
})

it('goes to a place that was asked for while the book was still coming', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollTo = () => {}
  let arrive!: (file: unknown) => void
  vi.spyOn(http, 'prksApiDownload').mockReturnValue(new Promise((resolve) => { arrive = resolve }) as never)
  const owner = { tabId: 'T', generation: 1, setResource() {}, getResource: () => null }
  const box = mount(WorkBookPane, {
    props: { workId: 'W-1', title: 'Letters', file: { assetId: 'AS-1', url: '/api/assets/AS-1/file', left: null, format: 'epub' } }, attachTo: document.body,
    global: { provide: { [detailEditOwnerKey as symbol]: owner } },
  })
  const text = vi.mocked(shownText).mock.lastCall![1]
  text.show({ kind: 'text', section: 2, at: 0 })
  arrive({ blob: bookOf({ one: ONE, two: TWO }) })
  await vi.waitFor(() => expect(text.place()?.place).toEqual({ kind: 'text', section: 2, at: 0 }))
  box.unmount()
  vi.unstubAllGlobals()
})

it.each([
  ['chose a later hit', (box: VueWrapper) => box.findAll('[data-book-hit]')[1]!.trigger('click'), 1],
  ['did nothing', () => undefined, 0],
  ['touched the text', (box: VueWrapper) => box.get('[data-book-text]').trigger('pointerdown'), -1],
])('opens the first hit of a search in the Library unless the reader went on: %s', async (_name, act, chosen) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollTo = () => {}
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1_000)
  Range.prototype.getBoundingClientRect = () => new DOMRect()
  vi.spyOn(http, 'prksApiDownload').mockResolvedValue({ blob: bookOf({ one: ONE, two: TWO }) } as never)
  let goOn!: () => void
  const held = new Promise<void>((resolve) => { goOn = resolve })
  const read = vi.mocked(readSection).getMockImplementation()!
  vi.mocked(readSection).mockImplementation(async (book, section) => {
    if (section) await held
    return read(book, section)
  })
  const box = mount(WorkBookPane, {
    props: { workId: 'W-1', title: 'Letters', file: { assetId: 'AS-1', url: '/api/assets/AS-1/file', left: null, format: 'epub' }, found: ['the'] }, attachTo: document.body,
    global: { provide: { [detailEditOwnerKey as symbol]: { tabId: 'T', generation: 1, setResource() {}, getResource: () => null } } },
  })
  const hits = () => box.findAll('[data-book-hit]').length
  await vi.waitFor(() => expect(hits()).toBe(2))
  await act(box)
  goOn()
  await vi.waitFor(() => expect(hits()).toBe(3))
  await flushPromises()
  expect(box.findAll('[data-book-hit]').findIndex((one) => one.attributes('aria-current') === 'true')).toBe(chosen)
  vi.mocked(readSection).mockImplementation(read)
  box.unmount()
  vi.unstubAllGlobals()
})

it('turns pages again after a return to the open section while another one is read', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Element.prototype.scrollTo = () => {}
  const download = vi.spyOn(http, 'prksApiDownload').mockResolvedValue({ blob: bookOf({ one: ONE, two: TWO }) } as never)
  let reading!: Reading
  const host = shallowRef<HTMLElement | null>(document.createElement('div'))
  const box = mount(defineComponent({ setup: () => {
    reading = useReading({ url: '/api/assets/AS-1/file', assetId: 'AS-1', format: 'epub' }, host, () => null)
    return () => h('div')
  } }))
  await reading.open()
  expect(download).toHaveBeenCalledOnce()
  const other = reading.show({ section: 1, at: 0 })
  expect(reading.opening.value).toBe(true)
  await reading.show({ section: 0, at: 0 })
  expect([await other, reading.section.value?.number, reading.opening.value]).toEqual([false, 0, false])
  box.unmount()
  vi.unstubAllGlobals()
})

describe('the look of books', () => {
  afterEach(() => localStorage.clear())
  const look = async (stored: string) => {
    localStorage.setItem('prks.bookLook', stored)
    vi.resetModules()
    return (await import('./look')).bookLook
  }

  it('is kept, and a broken choice gives the standard one', async () => {
    expect(await look('{"font":"sans","size":23,"width":48,"flow":"pages","lines":false}')).toEqual({ font: 'sans', size: 23, width: 48, flow: 'pages', lines: false })
    const standard = { font: 'serif', size: 18, width: 36, flow: 'scroll', lines: true }
    expect(await look('{"font":"x","size":900,"width":1,"flow":2}')).toEqual(standard)
    expect(await look('{')).toEqual(standard)
  })
})

it('knows the e-books that PRKS takes', () => {
  expect([bookType('EPUB'), bookType('MOBI')]).toEqual(['application/epub+zip', null])
  expect([isBookType('application/epub+zip'), isBookType('application/pdf')]).toEqual([true, false])
  expect(bookTitle('Letters.kepub.epub')).toBe('Letters')
})

it('shows the words around a hit, with a space between two paragraphs', async () => {
  const book = await openBook(bookOf({ one: '<h1>The Harbour</h1><p>The tide</p><p>Harbour lights<br/>burn.</p>' }))
  const { find, hits } = useBookSearch()
  await find(book, ['harbour'])
  expect(hits.value.map(({ before, words, after }) => `${before}[${words}]${after}`)).toEqual([
    'The [Harbour] The tide Harbour lights burn.', 'The Harbour The tide [Harbour] lights burn.',
  ])
})

it('finds words over the end of a paragraph, and no word made of two', async () => {
  const book = await openBook(bookOf({ one: '<p>The one</p><p>two ships<br/>sank</p>' }))
  const { find, hits } = useBookSearch()
  await find(book, ['one two'])
  expect(hits.value.map(({ start, end, words }) => [start, end, words])).toEqual([[4, 10, 'one two']])
  await find(book, ['ships sank'])
  expect(hits.value.map(({ start, end, words }) => [start, end, words])).toEqual([[11, 20, 'ships sank']])
  await find(book, ['onetwo'])
  expect(hits.value).toEqual([])
})

it('finds only words that the book shows, at their places in the whole text', async () => {
  const book = await openBook(bookOf({ one: '<p>The one <span style="display: none">omitted</span><span hidden="hidden">alternate</span>two</p><p style="display: none">unseen</p><p>three</p>' }))
  const { find, hits } = useBookSearch()
  for (const word of ['omitted', 'unseen']) {
    await find(book, [word])
    expect(hits.value).toEqual([])
  }
  await find(book, ['one two three'])
  expect(hits.value.map(({ start, end, before, words }) => [start, end, before, words])).toEqual([[4, 38, 'The ', 'one two three']])
  expect(document.body.children).toHaveLength(0)
})

it('loads the style sheets that a style sheet of the book names, in their order', async () => {
  const sheets = {
    'OEBPS/style/main.css': '@charset "utf-8"; /* @import "no.css"; */ @import "parts/a.css"; @import url(b.css) screen;\n@import \'print.css\' print; @import "https://tracker.example/x.css"; @import "lost.css"; p { color: red }',
    'OEBPS/style/parts/a.css': '@import url("../b.css"); @import "../main.css"; .a {}',
    'OEBPS/style/b.css': '.b {}',
    'OEBPS/style/print.css': '.print {}',
    'OEBPS/style/no.css': '.no {}',
  }
  const styled = new DOMParser().parseFromString('<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="../style/main.css"/><style>@import "../style/b.css"; .own {}</style></head></html>', 'application/xhtml+xml')
  const { book } = await sectionOf(ONE, sheets)
  const last = (await stylesOf(book, 'OEBPS/text/one.xhtml', styled)).map((text) => /([.\w]+) \{[^}]*\}$/.exec(text)?.[1])
  expect(last).toEqual(['.b', '.a', '.b', 'p', '.b', '.own'])
})

it('ends with style sheets that load each other again and again', async () => {
  const files = Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`OEBPS/text/${at}.css`, `@import "${at + 1}.css"; @import "./${at + 1}.css"; .s${at} {}`]))
  const styled = new DOMParser().parseFromString('<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="0.css"/></head></html>', 'application/xhtml+xml')
  const { book } = await sectionOf(ONE, files)
  const read = vi.spyOn(book.zip, 'bytes')
  expect((await stylesOf(book, 'OEBPS/text/one.xhtml', styled)).length).toBeLessThanOrEqual(64)
  expect(read.mock.calls.length).toBeLessThan(200)
})

it('finds no words of a book without styles that are hidden by their attribute', async () => {
  const book = await openBook(bookOf({ one: '<p>The one <span hidden="hidden">alternate </span>two</p>' }))
  const { find, hits } = useBookSearch()
  await find(book, ['alternate'])
  expect(hits.value).toEqual([])
  await find(book, ['one two'])
  expect(hits.value).toHaveLength(1)
})

it('stops to search when its reader goes away', async () => {
  const book = await openBook(bookOf({ one: ONE, two: TWO, three: TWO }))
  const bytes = book.zip.bytes.bind(book.zip)
  let goOn = () => {}
  const read = vi.spyOn(book.zip, 'bytes').mockImplementation(async (name, most) => {
    await new Promise<void>((resolve) => { goOn = resolve })
    return bytes(name, most)
  })
  const scope = effectScope()
  const { find, hits } = scope.run(() => useBookSearch())!
  const search = find(book, ['harbour'])
  scope.stop()
  goOn()
  await search
  await find(book, ['harbour'])
  expect([hits.value, read.mock.calls.length]).toEqual([[], 1])
})

it('keeps a bounded number of the letters that it read', async () => {
  const long = `<p>${'tide '.repeat(200)}</p>`
  const book = await openBook(bookOf({ one: long, two: '<p>The first harbour</p>', three: '<p>harbour</p>' }))
  const read = vi.spyOn(book.zip, 'bytes')
  const { find, hits } = useBookSearch(1005)
  await find(book, ['harbour'])
  expect([hits.value.length, read.mock.calls.length]).toEqual([2, 3])
  await find(book, ['harbour'])
  expect([hits.value.length, read.mock.calls.length]).toEqual([2, 5])
})

describe('the comment of a highlight', () => {
  const stored = (contents: string) => ({ id: 'H-1', pageIndex: 0, contents, color: '#ffcd45', custom: { place: { start: 0, end: 3, cfi: '' }, quote: 'The' } })
  let items = [stored('old')]
  let revision = 1
  let changed: (event?: unknown) => void = () => {}
  const save = vi.fn(async (_work: string, _desired: unknown, observed: () => { revision: number }) => observed())

  async function shown(reading = { section: shallowRef(null), view: shallowRef(null), jump: async () => false } as unknown as Reading) {
    items = [stored('old')]
    revision = 1
    save.mockClear()
    vi.stubGlobal('fetch', async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('prksAdoptPdfAnnotationSnapshot', (runtime: { annotationCache?: unknown }) => { runtime.annotationCache = { items }; return true })
    vi.stubGlobal('prksEffectiveWorkAnnotations', () => items)
    vi.stubGlobal('prksAcknowledgedPdfAnnotationBase', (_list: unknown, _state: unknown, id: string) => ({ annotation_id: id, present: true, revision }))
    vi.stubGlobal('prksPdfAnnotationBaseForWrite', (_runtime: unknown, _id: string, captured: unknown) => captured)
    vi.stubGlobal('prksSavePdfAnnotationDurably', save)
    vi.stubGlobal('prksSync', { subscribe: (run: typeof changed) => { changed = run; return () => {} } })
    let marking!: ReturnType<typeof useMarking>
    const box = mount(defineComponent({ setup() {
      marking = useMarking({ workId: 'W-1', assetId: 'AS-1', title: 'Tides' }, reading, () => [], () => null)
      return () => h('div')
    } }), { global: { provide: { [detailEditOwnerKey as symbol]: { tabId: 'T1' } } } })
    await vi.waitFor(() => { expect(marking.drawer.value.items).toHaveLength(1) })
    await marking.openComment('H-1')
    return { box, marking }
  }
  const elsewhere = async (contents: string) => {
    items = [stored(contents)]
    revision += 1
    changed()
    await flushPromises()
  }
  afterEach(() => { vi.unstubAllGlobals() })

  it('is saved on what the user saw, so that a newer one of another device is not lost', async () => {
    const { box, marking } = await shown()
    marking.onDraft('mine')
    await elsewhere('theirs')
    await marking.saveComment('mine')
    expect(await save.mock.results[0]!.value).toMatchObject({ revision: 1, asset_id: 'AS-1' })
    box.unmount()
  })

  it('is read again when another tab sent a change of it', async () => {
    const { box } = await shown()
    const read = vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', read)
    const sent = (entity_id: string, operation: string) => ({ relayed: { acknowledged: {}, op: { entity_type: 'work', entity_id, operation } } })
    changed(sent('W-2', 'SET_PDF_ANNOTATION'))
    changed(sent('W-1', 'SET_WORK_METADATA_FIELD'))
    changed()
    await flushPromises()
    expect(read).not.toHaveBeenCalled()
    changed(sent('W-1', 'SET_PDF_ANNOTATION'))
    await vi.waitFor(() => { expect(read).toHaveBeenCalledTimes(1) })
    box.unmount()
  })

  it('cannot change while the file has another main file', async () => {
    const { box, marking } = await shown()
    const server = (asset: string) => {
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ file_path: `/api/assets/${asset}/content?v=1` }), { headers: { 'Content-Type': 'application/json' } }))
      changed({ relayed: { acknowledged: {}, op: { entity_type: 'work', entity_id: 'W-1', operation: 'SET_PDF_ANNOTATION' } } })
      return flushPromises()
    }
    await server('AS-2')
    await vi.waitFor(() => { expect(marking.editable.value).toBe(false) })
    await server('AS-1')
    await vi.waitFor(() => { expect(marking.editable.value).toBe(true) })
    box.unmount()
  })

  it.each([
    ['clears the marked words', 1, () => {}],
    ['keeps other words that the user marked meanwhile', 0, (words: { end: number }) => { words.end = 11 }],
    ['keeps what the user marked after the book closed', 0, null],
  ])('a saved highlight %s', async (_what, times, meanwhile) => {
    const { book, section } = await sectionOf(ONE)
    const words = { start: 0, end: 7 }
    const reading = { book: shallowRef(book), section: shallowRef(section), view: shallowRef({ mark: () => {}, selection: () => ({ ...words }) }), jump: async () => false }
    const { box, marking } = await shown(reading as unknown as Reading)
    const clear = vi.spyOn(document.getSelection()!, 'removeAllRanges')
    await vi.waitFor(() => { expect(marking.editable.value).toBe(true) })
    document.dispatchEvent(new Event('selectionchange'))
    let kept = () => {}
    save.mockImplementationOnce(() => new Promise((resolve) => { kept = () => { resolve({ revision: 1 }) } }))
    const saving = marking.highlight('claim')
    expect(save).toHaveBeenCalledTimes(1)
    if (meanwhile) {
      meanwhile(words)
      document.dispatchEvent(new Event('selectionchange'))
    } else box.unmount()
    kept()
    await saving
    expect(clear).toHaveBeenCalledTimes(times)
    if (meanwhile) box.unmount()
  })

  it('stays open for what the user typed while it was saved', async () => {
    const { box, marking } = await shown()
    let kept = () => {}
    save.mockImplementationOnce(() => new Promise((resolve) => { kept = () => { resolve({ revision: 1 }) } }))
    marking.onDraft('one')
    const saving = marking.saveComment('one')
    marking.onDraft('one two')
    kept()
    await saving
    expect(marking.popup.open).toBe(true)
    await marking.saveComment('one two')
    expect(marking.popup.open).toBe(false)
    box.unmount()
  })

  it('shows a newer one while the user typed nothing', async () => {
    const { box, marking } = await shown()
    const { epoch } = marking.popup
    await elsewhere('theirs')
    expect(marking.popup).toMatchObject({ comment: 'theirs', epoch: epoch + 1 })
    marking.onDraft('theirs and mine')
    await marking.saveComment('theirs and mine')
    expect(await save.mock.results[0]!.value).toMatchObject({ revision: 2 })
    box.unmount()
  })
})
