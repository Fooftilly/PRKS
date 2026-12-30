import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import '../../../../frontend/js/research-links.js'
import { beginOpening, dialogsClosed, hideDialogs, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { hideMessage, message } from '../undo/undo'
import CreateFormsHost from './CreateFormsHost.vue'

type Person = Record<string, unknown>

const linked: { work_id: string; person: Person; role_type: string; isNew: boolean }[] = []
const created: Person[] = []
const opened: [string, unknown][] = []
let linkAnswer = 'saved'
let wrapper: { unmount: () => void } | null = null

async function settle(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) await nextTick()
}

function field(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement
}

function type(id: string, value: string): void {
  field(id).value = value
  field(id).dispatchEvent(new Event('input', { bubbles: true }))
}

function button(text: string): HTMLButtonElement {
  return [...document.querySelectorAll<HTMLButtonElement>('#person-modal button')]
    .find((one) => one.textContent?.trim() === text)!
}

async function openForm(work: { id: string; title: string } | null): Promise<void> {
  vi.stubGlobal('prksFocusedEntity', () => work)
  wrapper = mount(CreateFormsHost, { attachTo: document.body })
  showDialog('person-modal')
  beginOpening('person-modal')
  await settle()
}

describe('New Person', () => {
  beforeEach(() => {
    linked.length = created.length = opened.length = 0
    linkAnswer = 'saved'
    vi.stubGlobal('parsePersonBirthDeathField', (text: string) => text.trim())
    vi.stubGlobal('prksGenerateEntityId', (prefix: string) => `${prefix}-NEW`)
    vi.stubGlobal('closeModals', () => { hideDialogs(); dialogsClosed() })
    vi.stubGlobal('prksNavigate', (hash: string, options: unknown) => { opened.push([hash, options]) })
    vi.stubGlobal('prksCreatePersonDurably', async (person: Person) => {
      created.push(person)
      return { entity_id: 'P-NEW' }
    })
    vi.stubGlobal('prksLinkPersonToOpenFile', async (input: (typeof linked)[number]) => {
      linked.push(input)
      return { code: linkAnswer }
    })
    vi.stubGlobal('prksOfflinePeopleFetch', async () => ({
      value: [
        { id: 'P-ADA', first_name: 'Ada', last_name: 'Example', aliases: '', assigned_roles: ['Author'] },
        { id: 'P-BO', first_name: 'Bo', last_name: 'Other', aliases: '' },
      ],
    }))
  })

  afterEach(() => {
    wrapper?.unmount()
    document.body.innerHTML = ''
    resetDialogsForTest()
    hideMessage()
    vi.unstubAllGlobals()
  })

  it('shows how it reads the name, and swaps or splits it', async () => {
    await openForm(null)
    type('person-name', 'Example Ada')
    await settle()
    const read = () => document.querySelector('.person-create__read')?.textContent
    expect(read()).toContain('First: Example · Last: Ada')
    button('Swap').click()
    await settle()
    expect(read()).toContain('First: Ada · Last: Example')
    button('Edit parts').click()
    await settle()
    expect(document.activeElement?.id).toBe('person-fname')
    expect([field('person-fname').value, field('person-lname').value]).toEqual(['Ada', 'Example'])
    type('person-lname', 'Exam')
    button('Create').click()
    await settle()
    expect(created).toMatchObject([{ first_name: 'Ada', last_name: 'Exam' }])
    expect(message.text).toBe('Ada Exam was created.')
  })

  it('creates the person and the link to the open file in one write, and stays', async () => {
    await openForm({ id: 'W-1', title: 'Testimony' })
    type('person-name', 'Cy Invented')
    document.querySelector<HTMLInputElement>('#person-link-role input[value="Editor"]')!.click()
    await settle()
    button('Create').click()
    await settle()
    expect(created).toEqual([])
    expect(linked).toMatchObject([{
      work_id: 'W-1', role_type: 'Editor', isNew: true, person: { id: 'P-NEW', first_name: 'Cy', last_name: 'Invented' },
    }])
    expect(opened).toEqual([])
    expect(document.getElementById('person-modal')?.classList.contains('hidden')).toBe(true)
  })

  it('leaves the open file in its tab, and unlinked when the box is cleared', async () => {
    await openForm({ id: 'W-1', title: 'Testimony' })
    type('person-name', 'Cy Invented')
    field('person-link-file').click()
    await settle()
    button('Create & open').click()
    await settle()
    expect(linked).toEqual([])
    expect(created).toHaveLength(1)
    expect(opened).toEqual([['#/people/P-NEW', { target: 'new-tab', activate: true }]])
  })

  it('keeps the form and says why when the link is refused', async () => {
    linkAnswer = 'busy'
    await openForm({ id: 'W-1', title: 'Testimony' })
    type('person-name', 'Cy Invented')
    button('Create & open').click()
    await settle()
    expect(document.getElementById('person-modal')?.classList.contains('hidden')).toBe(false)
    expect(document.querySelector('[data-prks-role="person-link-error"]')?.textContent).toContain('is syncing')
    expect(opened).toEqual([])
    expect(field('person-name').value).toBe('Cy Invented')
  })

  it('links the existing person instead of making another one', async () => {
    await openForm({ id: 'W-1', title: 'Testimony' })
    type('person-name', 'Ada Exampel')
    await settle()
    const rows = document.querySelectorAll('.person-matches__row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('Did you mean Ada Example? Author')
    button('Use existing').click()
    await settle()
    expect(linked).toMatchObject([{ isNew: false, role_type: 'Author', person: { id: 'P-ADA' } }])
    expect(created).toEqual([])
    expect(document.getElementById('person-modal')?.classList.contains('hidden')).toBe(true)
  })

  it('opens the existing person when no file is open', async () => {
    await openForm(null)
    expect(document.getElementById('person-link-file')).toBeNull()
    type('person-name', 'Example Ada')
    await settle()
    button('Use existing').click()
    await settle()
    expect(opened).toEqual([['#/people/P-ADA', undefined]])
    expect(linked).toEqual([])
  })

  it('counts the fields the user filled, and not the aliases it suggests', async () => {
    vi.stubGlobal('syncPersonAliasesFromNames', () => { field('person-aliases').value = 'Invented' })
    await openForm(null)
    type('person-name', 'Cy Invented')
    await settle()
    const summary = document.querySelector('.person-more summary')!
    expect(summary.textContent).not.toContain('set')
    type('person-about', 'Writes about testimony.')
    await settle()
    expect(summary.textContent).toContain('1 set')
  })

  it('keeps one portrait: the later of a picture and an image URL', async () => {
    await openForm(null)
    const picture = new File(['x'], 'face.png', { type: 'image/png' })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.assign(paste, { clipboardData: { types: ['Files'], files: [picture] } })
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:face', revokeObjectURL: () => {} }))
    type('person-image-url', 'https://example.org/face.png')
    field('person-name').dispatchEvent(paste)
    await settle()
    expect(field('person-image-url').value).toBe('')
    expect(document.querySelector('.portrait-box__picture')?.getAttribute('src')).toBe('blob:face')
    type('person-image-url', 'https://example.org/face.png')
    await settle()
    expect(document.querySelector('.portrait-box__picture')).toBeNull()
  })
})
