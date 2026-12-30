import '../../../../frontend/js/shortcut-letter.js'
import { nextTick } from 'vue'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import docTypesSource from '../../../../frontend/js/doc-types.js?raw'
import iconsSource from '../../../../frontend/js/icons.js?raw'
import { applyWorkMetadataChrome, presentWorkMetadataEditor, registerWorkMetadataEditorBridge, resetWorkMetadataEditorForTests } from './metadata-session'
import type { WorkMetadataGroupChrome, WorkMetadataOwner } from './metadata-session'
import { cloneWorkMetaDraft } from './metadata-draft'

function owner(tabId: string, workId: string, title: string): WorkMetadataOwner & {
  ui: {
    workDetailsMode: string
    workMetaDraft: ReturnType<typeof cloneWorkMetaDraft>
    workMetaBaseline: ReturnType<typeof cloneWorkMetaDraft>
    workMetaDraftWorkId: string
    workMetaEditSession: number
  }
} {
  const seed = cloneWorkMetaDraft({ title, status: 'Not Started', doc_type: 'article' })
  return {
    tabId,
    ui: {
      workDetailsMode: 'metadata',
      workMetaDraft: seed,
      workMetaBaseline: cloneWorkMetaDraft(seed),
      workMetaDraftWorkId: workId,
      workMetaEditSession: 1,
    },
    getEntity: () => ({ id: workId }),
  }
}

describe('work metadata editor session', () => {
  beforeAll(() => {
    // doc-types.js uses icons.js's prksCssVarClass, as on the page.
    ;(window as unknown as { eval: (code: string) => void }).eval(iconsSource)
    ;(window as unknown as { eval: (code: string) => void }).eval(docTypesSource)
  })

  afterEach(() => {
    document.body.innerHTML = ''
    resetWorkMetadataEditorForTests()
  })

  it('keeps Work A draft when a late chrome update arrives for a panel Work B owns', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    main.ui.workMetaDraft.title = 'Only Work A Draft'
    await nextTick()
    const title = document.getElementById('meta-title')
    expect(title).toBeInstanceOf(HTMLTextAreaElement)
    expect((title as HTMLTextAreaElement).value).toBe('Only Work A Draft')

    const panel = document.getElementById('panel-content') as HTMLElement
    panel.dataset.prksOwnerTabId = 'side'
    panel.innerHTML = '<div data-prks-role="work-metadata-editor-anchor"></div>'
    const side = owner('side', 'B', 'Beta')
    expect(presentWorkMetadataEditor(side, 'pdf')).toBe(true)
    await nextTick()
    expect(applyWorkMetadataChrome('main', 'A', [{
      name: 'identity',
      status: 'stale',
      saveDisabled: true,
      fields: { title: { disabled: true, title: 'stale' } },
      conflicts: [],
    }])).toBe(false)
    expect((document.getElementById('meta-title') as HTMLTextAreaElement).value).toBe('Beta')
    expect(main.ui.workMetaDraft.title).toBe('Only Work A Draft')
  })

  it('clears the document-type menu aria-disabled state when chrome becomes editable', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    await nextTick()
    const trigger = document.getElementById('meta-doc-type-trigger')
    expect(trigger).toBeInstanceOf(HTMLButtonElement)
    const button = trigger as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-disabled')).toBe('true')
    const close = document.querySelector('[aria-label="Close metadata editor"]')
    expect(close).toBeInstanceOf(HTMLButtonElement)
    expect(close?.querySelector('[aria-hidden="true"]')?.textContent).toBe('×')

    expect(applyWorkMetadataChrome('main', 'A', [{
      name: 'identity',
      status: 'All changes synced',
      saveDisabled: false,
      fields: {
        title: { disabled: false, title: '' },
        doc_type: { disabled: false, title: '' },
      },
      conflicts: [],
    }])).toBe(true)
    await nextTick()
    expect(button.disabled).toBe(false)
    expect(button.hasAttribute('aria-disabled')).toBe(false)
  })

  it('shows an acknowledged document type on the visible picker', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    await nextTick()
    const hidden = document.getElementById('meta-doc-type')
    expect(hidden).toBeInstanceOf(HTMLInputElement)
    expect((hidden as HTMLInputElement).value).toBe('article')
    expect(document.querySelector('.prks-doc-type-menu__label')?.textContent).toBe('Article')
    expect(document.querySelector('[data-value="article"]')?.getAttribute('aria-selected')).toBe('true')

    registerWorkMetadataEditorBridge(window)
    const accept = window.prksVueAcceptWorkMetadataField
    expect(typeof accept).toBe('function')
    expect(accept!(main, 'doc_type', 'book')).toBe(true)
    await nextTick()

    expect((hidden as HTMLInputElement).value).toBe('book')
    expect(document.querySelector('.prks-doc-type-menu__label')?.textContent).toBe('Book')
    const book = document.querySelector('[data-value="book"]')
    expect(book?.classList.contains('is-selected')).toBe(true)
    expect(book?.getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('[data-value="article"]')?.getAttribute('aria-selected')).toBe('false')
    expect(main.ui.workMetaDraft.doc_type).toBe('book')
  })

  it('replaces an unsaved source draft only on an explicit server choice', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'video')).toBe(true)
    await nextTick()
    main.ui.workMetaDraft.source_url = 'https://video/C'
    registerWorkMetadataEditorBridge(window)
    const accept = window.prksVueAcceptWorkMetadataField!
    expect(accept(main, 'source_url', 'https://video/B')).toBe(true)
    expect(main.ui.workMetaDraft.source_url).toBe('https://video/C')
    expect(accept(main, 'source_url', 'https://video/D', true)).toBe(true)
    expect(main.ui.workMetaDraft.source_url).toBe('https://video/D')
    expect(window.prksVueWorkMetaDraftIsDirty!(main.ui.workMetaDraft, main.ui.workMetaBaseline)).toBe(false)
  })

  it('writes a typed field onto the owning draft', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    await nextTick()
    const title = document.getElementById('meta-title') as HTMLTextAreaElement
    title.value = 'Typed title'
    title.dispatchEvent(new Event('input', { bubbles: true }))
    expect(main.ui.workMetaDraft.title).toBe('Typed title')
    const author = document.getElementById('meta-author-text') as HTMLInputElement
    const save = document.getElementById('save-work-metadata-btn')
    expect(author).toBeInstanceOf(HTMLInputElement)
    expect(save).toBeInstanceOf(HTMLButtonElement)
    expect(document.querySelectorAll('#meta-author-text')).toHaveLength(1)
    expect(document.querySelectorAll('[id^="save-work-"]')).toHaveLength(1)
  })

  function syncedChrome(workId: string): void {
    const group = (name: string) => ({ name, status: 'All changes synced', saveDisabled: false, fields: {}, conflicts: [] })
    expect(applyWorkMetadataChrome('main', workId, [group('identity'), group('status'), group('bib')])).toBe(true)
  }

  it('marks only the section that holds an unsaved edit', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    syncedChrome('A')
    const title = document.getElementById('meta-title') as HTMLTextAreaElement
    title.value = 'Typed title'
    title.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const line = (role: string) => document.querySelector(`[data-prks-role="${role}"] > span`)?.textContent
    expect(line('work-identity-sync')).toBe('Unsaved changes')
    expect(line('work-bib-sync')).toBe('All changes synced')

    main.ui.workMetaBaseline.title = 'Typed title'
    await nextTick()
    expect(line('work-identity-sync')).toBe('All changes synced')
  })

  it('keeps a sync failure visible next to an unsaved edit', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    const group = (name: string, failed = false) => ({
      name,
      status: failed ? 'Sync failed · retry scheduled' : 'All changes synced',
      hasError: failed,
      saveDisabled: false,
      fields: {},
      conflicts: [],
    })
    expect(applyWorkMetadataChrome('main', 'A', [group('identity'), group('status'), group('bib', true)])).toBe(true)
    const year = document.querySelector('[data-prks-work-field="year"]') as HTMLInputElement
    year.value = '2001'
    year.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const line = (role: string) => document.querySelector(`[data-prks-role="${role}"] > span`)?.textContent
    expect(line('work-bib-sync')).toBe('Sync failed · retry scheduled · Unsaved changes')
  })

  it('keeps a field conflict visible next to an unsaved edit in the same section', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const main = owner('main', 'A', 'Alpha')
    expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
    const group = (name: string, conflicted = false): WorkMetadataGroupChrome & { name: string } => ({
      name,
      status: conflicted ? 'DOI changed elsewhere' : 'All changes synced',
      hasError: false,
      saveDisabled: false,
      fields: conflicted ? { doi: { disabled: true, title: 'DOI changed elsewhere' } } : {},
      conflicts: conflicted
        ? [{ opId: 'op-doi', field: 'doi', group: 'bib', text: 'DOI changed elsewhere', actions: [] }]
        : [],
    })
    expect(applyWorkMetadataChrome('main', 'A', [group('identity'), group('status'), group('bib', true)])).toBe(true)
    const year = document.querySelector('[data-prks-work-field="year"]') as HTMLInputElement
    year.value = '2001'
    year.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const line = (role: string) => document.querySelector(`[data-prks-role="${role}"] > span`)?.textContent
    expect(line('work-bib-sync')).toBe('DOI changed elsewhere · Unsaved changes')
  })

  it('saves every section from Save changes and from Ctrl+S or Cmd+Enter', async () => {
    document.body.innerHTML = `
      <div id="panel-content" data-prks-owner-tab-id="main" data-prks-owner-generation="1">
        <div data-prks-role="work-metadata-editor-anchor"></div>
      </div>`
    const calls: string[] = []
    const target = window as unknown as { prksSaveWorkMetadataEdits?: (workId: string) => Promise<void> }
    target.prksSaveWorkMetadataEdits = async (workId) => { calls.push(workId) }
    try {
      const main = owner('main', 'A', 'Alpha')
      expect(presentWorkMetadataEditor(main, 'pdf')).toBe(true)
      syncedChrome('A')
      await nextTick()
      ;(document.getElementById('save-work-metadata-btn') as HTMLButtonElement).click()
      const year = document.querySelector('[data-prks-work-field="year"]') as HTMLElement
      year.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      year.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
      year.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      expect(calls).toEqual(['A', 'A', 'A'])
    } finally {
      delete target.prksSaveWorkMetadataEdits
    }
  })
})
