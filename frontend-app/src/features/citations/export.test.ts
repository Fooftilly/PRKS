import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import citeprocSource from '../../../../frontend/vendor/citeproc/citeproc.js?raw'
import apaStyle from '../../../../frontend/vendor/csl/apa.csl?raw'
import mlaStyle from '../../../../frontend/vendor/csl/modern-language-association.csl?raw'
import enUsLocale from '../../../../frontend/vendor/csl/locales-en-US.xml?raw'
import { setCiteprocLoaderForTests, type CiteprocModule } from './engine'
import { CitationExportError, exportCitations, incompleteCitations } from './export'
import { citationsBridge } from './session'
import { loadImportedStyles, resetImportedStylesForTests } from './styles'

const citeproc = new Function(`${citeprocSource}\nreturn CSL;`)() as CiteprocModule
const ITEM = { id: 'W-1', type: 'book', title: 'A Book', author: [{ family: 'Byron', given: 'Ada' }], issued: { 'date-parts': [[1999]] } }

let answer: unknown
let answerStatus = 200
let copied: string[]
let downloads: { name: string; type: string; text: string }[]

beforeEach(() => {
  setCiteprocLoaderForTests(() => Promise.resolve(citeproc))
  copied = []
  downloads = []
  answerStatus = 200
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path === '/api/citations') return new Response(JSON.stringify(answer), { status: answerStatus })
    if (path === '/vendor/csl/modern-language-association.csl') return new Response(mlaStyle)
    if (path === '/vendor/csl/locales-en-US.xml') return new Response(enUsLocale)
    return new Response('', { status: 404 })
  }))
  vi.stubGlobal('prksCopyTextToClipboard', async (text: string) => {
    copied.push(text)
  })
  vi.stubGlobal('ClipboardItem', undefined)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:prks-test')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ name: this.download, type: '', text: this.href })
  })
})

afterEach(() => {
  setCiteprocLoaderForTests(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete (globalThis as { __prksCitationStyle?: string }).__prksCitationStyle
})

it('names the selected Works that lack an author, a year or a title', async () => {
  answer = {
    format: 'csl-json',
    items: [ITEM, { id: 'W-2', type: 'book', title: 'Edited', editor: ITEM.author, issued: ITEM.issued },
      { id: 'W-5', type: 'book', title: 'Translated', translator: ITEM.author, issued: ITEM.issued },
      { id: 'W-3', type: 'book', title: 'okafor2019' }, { id: 'W-4', type: 'book', author: ITEM.author }],
    missing: [],
  }
  await expect(incompleteCitations(['W-1', 'W-2', 'W-3', 'W-4', 'W-5'])).resolves.toEqual([
    { id: 'W-5', title: 'Translated', missing: ['author'] },
    { id: 'W-3', title: 'okafor2019', missing: ['author', 'year'] },
    { id: 'W-4', title: '', missing: ['year', 'title'] },
  ])
})

describe('exportCitations', () => {
  it('copies a bibliography in the Library default style as plain text when rich copy is unavailable', async () => {
    ;(globalThis as { __prksCitationStyle?: string }).__prksCitationStyle = 'modern-language-association'
    answer = { format: 'csl-json', items: [ITEM], missing: ['W-2'] }
    await expect(exportCitations(['W-1', 'W-2'], 'formatted')).resolves.toEqual({ cited: 1, missing: 1 })
    expect(copied).toEqual(['Byron, Ada. A Book. 1999.'])
  })

  describe('when another session deleted the imported Library style', () => {
    const HOUSE = `custom-${'d'.repeat(32)}`
    let deleted: boolean
    let styleStatus: number
    let requests: string[]

    beforeEach(() => {
      deleted = false
      styleStatus = 404
      requests = []
      const base = fetch
      vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
        requests.push(path)
        if (path === '/api/citation-styles') {
          return new Response(JSON.stringify({ styles: deleted ? [] : [{ id: HOUSE, title: 'House', created_at: 'x' }] }))
        }
        if (path === `/api/citation-styles/${HOUSE}`) {
          return new Response(JSON.stringify({ error: 'Citation style not found.' }), { status: styleStatus })
        }
        if (path === '/vendor/csl/apa.csl') return new Response(apaStyle)
        return base(path, init)
      }))
      ;(globalThis as { __prksCitationStyle?: string }).__prksCitationStyle = HOUSE
      answer = { format: 'csl-json', items: [ITEM], missing: [] }
    })

    afterEach(() => {
      resetImportedStylesForTests()
      delete window.prksRefreshCitationStyle
    })

    it.each([
      ['modern-language-association', 'Byron, Ada. A Book. 1999.', 'MLA'],
      ['apa', 'Byron, A. (1999). A Book.', 'APA'],
    ])('copies once in the default the Library has now (%s)', async (current, expected, label) => {
      await loadImportedStyles()
      deleted = true
      window.prksRefreshCitationStyle = vi.fn(async () => {
        ;(globalThis as { __prksCitationStyle?: string }).__prksCitationStyle = current
      })
      await expect(exportCitations(['W-1'], 'formatted')).resolves.toEqual({ cited: 1, missing: 0 })
      expect(copied).toEqual([expected])
      expect(citationsBridge().libraryStyleLabel()).toContain(label)
    })

    it('copies nothing until the Library default can be read again', async () => {
      await loadImportedStyles()
      deleted = true
      const refresh = vi.fn().mockRejectedValueOnce(new Error('settings read failed')).mockImplementation(async () => {
        ;(globalThis as { __prksCitationStyle?: string }).__prksCitationStyle = 'modern-language-association'
      })
      window.prksRefreshCitationStyle = refresh
      await expect(exportCitations(['W-1'], 'formatted')).rejects.toThrow()
      expect(copied).toEqual([])
      await expect(exportCitations(['W-1'], 'formatted')).resolves.toEqual({ cited: 1, missing: 0 })
      expect(refresh).toHaveBeenCalledTimes(2)
      expect(copied).toEqual(['Byron, Ada. A Book. 1999.'])
    })

    it('reports a refused read and other failures, and copies nothing', async () => {
      await expect(exportCitations(['W-1'], 'formatted')).rejects.toMatchObject({ status: 404 })
      deleted = true
      styleStatus = 403
      requests = []
      await expect(exportCitations(['W-1'], 'formatted')).rejects.toMatchObject({ status: 403 })
      expect(requests).not.toContain('/api/citation-styles')
      expect(copied).toEqual([])
    })
  })

  it('copies BibTeX and downloads .bib and CSL-JSON files', async () => {
    answer = { format: 'bibtex', text: '@book{a}\n\n@book{b}', missing: [] }
    await expect(exportCitations(['W-1', 'W-1', 'W-2'], 'bibtex')).resolves.toEqual({ cited: 2, missing: 0 })
    expect(copied).toEqual(['@book{a}\n\n@book{b}'])
    await exportCitations(['W-1'], 'bib-file')
    answer = { format: 'csl-json', items: [ITEM], missing: [] }
    await exportCitations(['W-1'], 'csl-json-file')
    expect(downloads.map((download) => download.name)).toEqual(['prks-citations.bib', 'prks-citations.json'])
  })

  it('says so when none of the selected Works exist any more', async () => {
    answer = { format: 'csl-json', items: [], missing: ['W-1'] }
    await expect(exportCitations(['W-1'], 'formatted')).rejects.toBeInstanceOf(CitationExportError)
    answer = { format: 'bibtex', text: '', missing: ['W-1'] }
    await expect(exportCitations(['W-1'], 'bib-file')).rejects.toThrow('None of the selected files exist any more.')
  })

  it('refuses a selection over the limit before sending it', async () => {
    const ids = Array.from({ length: 501 }, (_, index) => `W-${index}`)
    await expect(exportCitations(ids, 'csl-json-file')).rejects.toThrow('Select at most 500 files to cite at once.')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('tells the reason PRKS gave for a refused export', async () => {
    answerStatus = 400
    answer = { error: 'Too many files selected.' }
    const refused = exportCitations(['W-1'], 'bibtex')
    await expect(refused).rejects.toBeInstanceOf(CitationExportError)
    await expect(exportCitations(['W-1'], 'csl-json-file')).rejects.toThrow('Too many files selected.')
  })

  it('the bridge refuses an unknown kind and labels the Library style', async () => {
    const bridge = citationsBridge()
    await expect(bridge.exportSelection(['W-1'], 'ris' as never)).rejects.toThrow('Unknown citation export.')
    expect(bridge.libraryStyleLabel()).toBe('APA (7th edition)')
  })
})
