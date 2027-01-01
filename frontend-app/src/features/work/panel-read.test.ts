import { describe, expect, it } from 'vitest'
import { projectWorkPanelRead, refreshWorkPanelDisplay, safeHttpUrl, safeTagColorCss, savedFromLine, workPanelBibFields } from './panel-read'

const server = {
  id: 'w1',
  title: 'Server title',
  status: 'Planned',
  doc_type: 'article',
  year: '1999',
  publisher: 'Server Press',
  folder_id: 'f1',
  folder_title: 'Notes',
  playlist_id: 'p1',
  playlist_title: 'Course',
  file_path: 'files/a.pdf',
  roles: [{ id: 'person-server', role_type: 'Author', first_name: 'Ada', last_name: 'Lovelace' }],
}

describe('untrusted presentation fields', () => {
  it('links only parsed http(s) URLs; preserves raw metadata without a dangerous href', () => {
    expect(safeHttpUrl('https://example.test/a.pdf')).toBe('https://example.test/a.pdf')
    expect(safeHttpUrl('http://localhost/doc')).toBe('http://localhost/doc')
    for (const raw of ['javascript:alert(1)', 'data:text/html,<script>', 'vbscript:msgbox(1)',
                       'file:///tmp/a.pdf', 'relative/file.pdf', '//example.test/a.pdf']) {
      expect(safeHttpUrl(raw)).toBe('')
      const model = projectWorkPanelRead({
        ownerTabId: 'main', ownerGeneration: 1, workId: 'w',
        work: { id: 'w' }, effectiveWork: { source_url: raw },
        sourceKind: 'pdf', tags: [],
      })
      expect(model.display.sourceUrl).toBe(raw)
      expect(model.display.sourceUrlHref).toBe('')
    }
  })

  it('limits Tag accents to CSS hex colors even for imported records', () => {
    for (const good of ['#abc', '#abcd', '#abcdef', '#AABBCCDD']) {
      expect(safeTagColorCss(good)).toBe(good)
    }
    for (const bad of ['red;position:fixed;inset:0', 'x;background:url(https://example.test)',
                       'red', '#12345', '#abcdefg', '']) {
      expect(safeTagColorCss(bad)).toBe('#6d6cf7')
      const model = projectWorkPanelRead({
        ownerTabId: 'main', ownerGeneration: 1, workId: 'w',
        work: { id: 'w' }, tags: [{ id: 'tag-1', name: 'Tag', color: bad }],
      })
      expect(model.display.tags[0].color).toBe('#6d6cf7')
    }
  })
})

describe('where the PDF came from', () => {
  const model = (saved_from: unknown) => projectWorkPanelRead({ ownerTabId: 'main', ownerGeneration: 1, workId: 'w', work: { id: 'w', saved_from } })
  const said = ({ editor }: ReturnType<typeof model>) => editor.savedFrom && savedFromLine(editor.savedFrom)
  const read = (saved_from: unknown) => said(model(saved_from))
  const from = { source: 'archive', id: 'goody', url: 'https://archive.org/details/goody', version: '2', rights: 'public', date: '2026-12-31 09:00:00' }

  it('names the source, the identifier, the version, the rights and the day', () => {
    expect(read(from)).toEqual({ href: from.url, text: expect.stringMatching(/^Internet Archive · goody · Version 2 · Public domain · .*2026/) })
    expect(read({ ...from, source: 'gone', url: 'javascript:alert(1)', version: '', rights: '' })).toEqual({ href: '', text: expect.stringMatching(/^gone · goody · Rights unknown · [^·]*2026/) })
    expect(read(null)).toBeNull()
  })

  it('stays when the metadata or the tags change', () => {
    const shown = model(from)
    const next = refreshWorkPanelDisplay(refreshWorkPanelDisplay(shown, { effectiveWork: { id: 'w', year: '2001' } }), { tags: [] })
    expect(said(next)).toEqual(said(shown))
    expect(said(next)).not.toBeNull()
  })
})

describe('projectWorkPanelRead', () => {
  it('keeps the editor base separate from metadata and role overlays', () => {
    const model = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 4,
      workId: 'w1',
      work: server,
      effectiveWork: {
        id: 'w1',
        title: 'Pending title',
        status: 'In Progress',
        publisher: 'Pending Press',
        roles: [{ id: 'person-1', role_type: 'Author', credit_name: 'A. Lovelace', first_name: 'Ada', last_name: 'Lovelace' }],
      },
      tags: [{ id: 't1', name: 'Logic', color: '#fff' }],
      sourceKind: 'pdf',
      publishedDisplay: '',
      docType: { value: 'article', label: 'Article' },
      statusIcon: 'play',
    })

    expect(model.editor.fields.title).toBe('Server title')
    expect(model.editor.fields.publisher).toBe('Server Press')
    expect(model.editor.folderTitle).toBe('Notes')
    expect(model.editor.playlistTitle).toBe('Course')
    expect(model.display.title).toBe('Pending title')
    expect(model.display.publisher).toBe('Pending Press')
    expect(model.display.people[0]?.displayName).toBe('A. Lovelace')
    expect(model.display.people[0]?.canonicalName).toBe('Ada Lovelace')
    expect(model.display.folder?.title).toBe('Notes')
    expect(model.display.playlist?.title).toBe('Course')
    expect(model.display.tags.map((tag) => tag.name)).toEqual(['Logic'])
    expect(model.display.showOriginalUrl).toBe(false)
  })

  it('builds independent models for Main and Secondary', () => {
    const main = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 1,
      workId: 'w-main',
      work: { id: 'w-main', title: 'Main work', folder_title: 'Main folder', folder_id: 'fm' },
      tags: [],
      sourceKind: 'pdf',
    })
    const secondary = projectWorkPanelRead({
      ownerTabId: 'secondary',
      ownerGeneration: 9,
      workId: 'w-side',
      work: { id: 'w-side', title: 'Side work' },
      tags: [{ id: 't2', name: 'Side', color: '' }],
      sourceKind: 'video',
    })
    expect(main.display.title).toBe('Main work')
    expect(secondary.display.title).toBe('Side work')
    expect(main.ownerTabId).not.toBe(secondary.ownerTabId)
    expect(main.display.folder?.title).toBe('Main folder')
    expect(secondary.display.folder).toBeNull()
    expect(secondary.display.tagsCount).toBe(1)
  })

  it('a tags refresh does not replace the editor base or the pending title', () => {
    const current = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 2,
      workId: 'w1',
      work: server,
      effectiveWork: { id: 'w1', title: 'Pending title' },
      tags: [],
      sourceKind: 'pdf',
    })
    const next = refreshWorkPanelDisplay(current, {
      tags: [{ id: 't9', name: 'Added', color: '#111' }],
    })
    expect(next.editor.fields.title).toBe('Server title')
    expect(next.display.title).toBe('Pending title')
    expect(next.display.tags.map((tag) => tag.name)).toEqual(['Added'])
    expect(next.display.folder?.title).toBe('Notes')
  })

  it('shows the whole date of an archive document also when it has a year', () => {
    const shown = (doc_type: string) => projectWorkPanelRead({
      ownerTabId: 'main', ownerGeneration: 1, workId: 'w1', work: { ...server, doc_type, year: '1891' }, tags: [],
      sourceKind: 'pdf', publishedDisplay: '14/03/1891',
    }).display.showPublishedDate
    expect([shown('archival'), shown('book')]).toEqual([true, false])
  })

  it('a metadata refresh does not copy the overlay onto the editor base', () => {
    const current = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 2,
      workId: 'w1',
      work: server,
      effectiveWork: server,
      tags: [],
      sourceKind: 'pdf',
    })
    const next = refreshWorkPanelDisplay(current, {
      effectiveWork: { title: 'Overlay title', publisher: 'Overlay Press' },
      publishedDisplay: '02/02/2002',
    })
    expect(next.editor.fields.title).toBe('Server title')
    expect(next.editor.fields.publisher).toBe('Server Press')
    expect(next.display.title).toBe('Overlay title')
    expect(next.display.publisher).toBe('Overlay Press')
    expect(next.display.publishedDisplay).toBe('02/02/2002')
    expect(next.editor.fields.author_text).toBe('')
    expect(next.editor.fields.thumb_page).toBe('')
    expect(next.editor.fields.source_url).toBe('')
  })

  it('a metadata refresh keeps pending people and updates type, status, and source url', () => {
    const current = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 2,
      workId: 'w1',
      work: {
        ...server,
        author_text: 'Acknowledged author',
        thumb_page: '2',
        source_url: 'https://example.test/old',
        doc_type: 'article',
        status: 'Planned',
      },
      effectiveWork: {
        id: 'w1',
        title: 'Pending title',
        status: 'Planned',
        doc_type: 'article',
        source_url: 'https://example.test/old',
        author_text: 'Pending author',
        roles: [{ id: 'person-pending', role_type: 'Author', credit_name: 'Pending Person', first_name: 'Pending', last_name: 'Person' }],
      },
      tags: [],
      sourceKind: 'pdf',
      docType: { value: 'article', label: 'Article' },
      statusIcon: 'circle',
    })
    const next = refreshWorkPanelDisplay(current, {
      effectiveWork: {
        title: 'Overlay title',
        status: 'Completed',
        doc_type: 'book',
        source_url: 'https://example.test/new',
        author_text: 'Overlay author',
        thumb_page: '4',
        language: 'sr',
        roles: [{ id: 'person-server', role_type: 'Author', first_name: 'Ada', last_name: 'Lovelace' }],
      },
      docType: { value: 'book', label: 'Book' },
      statusIcon: 'check',
    })
    expect(next.display.people[0]?.displayName).toBe('Pending Person')
    expect(next.display.peopleCount).toBe(1)
    expect(next.display.docType).toEqual({ value: 'book', label: 'Book' })
    expect(next.display.status).toBe('Completed')
    expect(next.display.statusIcon).toBe('check')
    expect(next.display.sourceUrl).toBe('https://example.test/new')
    expect(next.display.showOriginalUrl).toBe(true)
    expect(workPanelBibFields(next.display)).toEqual(
      expect.arrayContaining([
        { field: 'thumb_page', label: 'Thumbnail page', value: '4' },
        { field: 'author_text', label: 'Author', value: 'Overlay author' },
        { field: 'language', label: 'Language', value: 'Serbian' },
        { field: 'source_url', label: 'Original URL', value: 'https://example.test/new' },
      ]),
    )
    expect(next.editor.fields.author_text).toBe('Acknowledged author')
    expect(next.editor.fields.thumb_page).toBe('2')
    expect(next.editor.fields.source_url).toBe('https://example.test/old')
    expect(next.editor.fields.title).toBe('Server title')
  })

  it('recomputes a changed document type and drops a stale status icon', () => {
    const current = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 2,
      workId: 'w1',
      work: server,
      effectiveWork: { id: 'w1', status: 'Planned', doc_type: 'article' },
      tags: [],
      sourceKind: 'pdf',
      docType: { value: 'article', label: 'Article' },
      statusIcon: 'circle',
    })
    const next = refreshWorkPanelDisplay(current, {
      effectiveWork: { status: 'Completed', doc_type: 'book' },
    })
    expect(next.display.docType.value).toBe('book')
    expect(next.display.docType.label).toBe('book')
    expect(next.display.status).toBe('Completed')
    expect(next.display.statusIcon).toBe('')
  })

  it('names a scan without text, and keeps the answer when the metadata changes', () => {
    const read = (work: Record<string, unknown>) => projectWorkPanelRead({
      ownerTabId: 'main', ownerGeneration: 1, workId: 'w1', work: { ...server, ...work }, effectiveWork: { ...server, ...work }, tags: [], sourceKind: 'pdf',
    })
    expect(read({}).editor.pdfWithoutText).toBe(false)
    const scan = read({ pdf_without_text: true })
    expect(scan.editor.pdfWithoutText).toBe(true)
    expect(refreshWorkPanelDisplay(scan, { effectiveWork: { ...server, year: '2001' } }).editor.pdfWithoutText).toBe(true)
  })

  it('lists author, thumbnail page, and a non-PDF source url without calling the card empty', () => {
    const model = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 1,
      workId: 'w1',
      work: { id: 'w1', title: 'Server title', author_text: 'Server author', thumb_page: '1' },
      effectiveWork: {
        id: 'w1',
        title: 'Server title',
        author_text: 'Ada Lovelace',
        thumb_page: '3',
        source_url: 'https://example.test/video',
      },
      tags: [],
      sourceKind: 'video',
    })
    expect(model.editor.fields.author_text).toBe('Server author')
    expect(model.editor.fields.thumb_page).toBe('1')
    expect(model.display.showOriginalUrl).toBe(false)
    expect(model.display.hasBibliographicText).toBe(true)
    expect(workPanelBibFields(model.display).map((field) => field.field)).toEqual([
      'thumb_page',
      'author_text',
      'source_url',
    ])

    const urlOnly = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 1,
      workId: 'w2',
      work: { id: 'w2', title: 'Clip' },
      effectiveWork: { id: 'w2', source_url: 'https://example.test/only' },
      tags: [],
      sourceKind: 'video',
    })
    const permissionOnly = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 1,
      workId: 'w3',
      work: { id: 'w3', title: 'Talk' },
      effectiveWork: { id: 'w3', quote_permission: 'Only without the name' },
      tags: [],
      sourceKind: 'audio',
    })
    expect(permissionOnly.display.hasBibliographicText).toBe(true)
    expect(urlOnly.display.showOriginalUrl).toBe(false)
    expect(urlOnly.display.hasBibliographicText).toBe(true)
    expect(workPanelBibFields(urlOnly.display)).toEqual([
      { field: 'source_url', label: 'Original URL', value: 'https://example.test/only' },
    ])
  })

  it('does not link a folder that has a title and no id', () => {
    const model = projectWorkPanelRead({
      ownerTabId: 'main',
      ownerGeneration: 1,
      workId: 'w1',
      work: { id: 'w1', title: 'Loose', folder_title: 'Notes only' },
      tags: [],
      sourceKind: 'pdf',
    })
    expect(model.display.folder).toBeNull()
    expect(model.editor.folderId).toBe('')
    expect(model.editor.folderTitle).toBe('')
  })
})
