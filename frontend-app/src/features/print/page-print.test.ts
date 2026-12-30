import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { printedSourceLine, registerPagePrint } from './page-print'

const WORK = {
  id: 'W-1',
  title: 'Facing Up to the Problem of Consciousness',
  year: '1995',
  journal: 'Journal of Consciousness Studies',
  volume: '2',
  issue: '3',
  pages: '200–219',
  roles: [
    { person_id: 'P-1', role_type: 'Author', first_name: 'David', last_name: 'Chalmers' },
    { person_id: 'P-2', role_type: 'Editor', first_name: 'Ed', last_name: 'Itor' },
  ],
}

describe('printedSourceLine', () => {
  it('names the authors, the year and where the text is', () => {
    expect(printedSourceLine(WORK)).toBe('David Chalmers, 1995 · Journal of Consciousness Studies 2(3), 200–219')
  })

  it('leaves out what the record does not have', () => {
    expect(printedSourceLine({ id: 'W-1', title: 'A', author_text: 'A. Writer' } as never)).toBe('A. Writer')
    expect(printedSourceLine({ id: 'W-1', title: 'A', publisher: 'Oxford', published_date: '1996-05-01' } as never))
      .toBe('1996 · Oxford')
    expect(printedSourceLine({ id: 'W-1', title: 'A' } as never)).toBe('')
  })
})

describe('registerPagePrint', () => {
  let root: HTMLElement
  let notes = ''
  const printing = () => document.documentElement.dataset.prksPrint

  beforeEach(() => {
    document.body.innerHTML = '<div id="page"></div>'
    root = document.querySelector('#page') as HTMLElement
    vi.stubGlobal('prksGetFocusedTabContext', () => ({
      root,
      getEntity: () => WORK,
    }))
    vi.stubGlobal('prksResearchNotesHtml', () => notes)
  })
  afterEach(() => {
    window.dispatchEvent(new Event('afterprint'))
    vi.unstubAllGlobals()
  })
  registerPagePrint(window)

  it('gives paper the whole note of a Work, and takes it away again', () => {
    root.innerHTML = '<div class="work-detail"></div>'
    notes = '<p>All of it</p>'
    window.dispatchEvent(new Event('beforeprint'))
    expect(printing()).toBe('page')
    const printed = root.querySelector('.work-print')
    expect(printed?.querySelector('h1')?.textContent).toBe(WORK.title)
    expect(printed?.querySelector('p')?.textContent).toMatch(/200–219 · Research Notes$/)
    expect(printed?.querySelector('.research-md')?.innerHTML).toBe('<p>All of it</p>')
    window.dispatchEvent(new Event('afterprint'))
    expect(root.querySelector('.work-print')).toBeNull()
    expect(printing()).toBeUndefined()
  })

  it('gives paper the whole text of a Note under its name', () => {
    root.innerHTML = '<div data-prks-note-page><h1>Plan</h1></div>'
    notes = '<p>All of it</p>'
    vi.stubGlobal('prksGetFocusedTabContext', () => ({
      root, getEntity: (kind: string) => (kind === 'note' ? { updated_at: '2020-02-01 10:00:00' } : null),
    }))
    window.dispatchEvent(new Event('beforeprint'))
    expect(root.querySelector('.work-print h1')?.textContent).toBe('Plan')
    expect(root.querySelector('.work-print p')?.textContent).toContain('2020')
    expect(root.querySelector('.work-print .research-md')?.innerHTML).toBe('<p>All of it</p>')
  })

  it('prints the title and the people that still wait to be sent', () => {
    vi.stubGlobal('prksEffectiveWorkSync', (work: object) => ({ ...work, title: 'A title saved offline' }))
    vi.stubGlobal('prksEffectiveWorkDetailRoles', (work: object) => ({ ...work, roles: [] }))
    root.innerHTML = '<div class="work-detail"></div>'
    window.dispatchEvent(new Event('beforeprint'))
    expect(root.querySelector('.work-print h1')?.textContent).toBe('A title saved offline')
    expect(root.querySelector('.work-print')?.textContent).not.toContain('Chalmers')
  })

  it('does not promise notes that a Work does not have', () => {
    root.innerHTML = '<div class="work-detail"></div>'
    notes = ''
    window.dispatchEvent(new Event('beforeprint'))
    expect(root.querySelector('.work-print')?.textContent).not.toContain('Research Notes')
  })

  it.each(['dark', undefined])('prints every other page as its own content, light in the theme %s', (theme) => {
    const { dataset } = document.documentElement
    if (theme) dataset.theme = theme
    window.dispatchEvent(new Event('beforeprint'))
    expect(printing()).toBe('page')
    expect(dataset.theme).toBe('light')
    expect(root.childElementCount).toBe(0)
    window.dispatchEvent(new Event('afterprint'))
    expect(dataset.theme).toBe(theme)
    delete dataset.theme
  })

  it('leaves an open dialog alone', () => {
    document.body.insertAdjacentHTML('beforeend', '<div class="modal"></div>')
    window.dispatchEvent(new Event('beforeprint'))
    expect(printing()).toBeUndefined()
  })
})
