import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/name-order.js'
import citeprocSource from '../../../../frontend/vendor/citeproc/citeproc.js?raw'
import apaStyle from '../../../../frontend/vendor/csl/apa.csl?raw'
import ieeeStyle from '../../../../frontend/vendor/csl/ieee.csl?raw'
import enUsLocale from '../../../../frontend/vendor/csl/locales-en-US.xml?raw'
import ModalHost from '../../modal/ModalHost.vue'
import { beginOpening, resetDialogsForTest, showDialog } from '../../modal/dialogs'
import { setCiteprocLoaderForTests, type CiteprocModule } from '../citations/engine'
import { importedStyles } from '../citations/styles'
import AnnotatedBibliographyDialog from './AnnotatedBibliographyDialog.vue'
import { ANNOTATED_BIBLIOGRAPHY_ID, openAnnotatedBibliography } from './opening'

const { saveDocument } = vi.hoisted(() => ({ saveDocument: vi.fn() }))
vi.mock('../note-export/save', async (original) => ({ ...await original<typeof import('../note-export/save')>(), saveDocument }))
vi.mock('../citations/styles', async (original) => ({ ...await original<typeof import('../citations/styles')>(), loadImportedStyles: async () => {} }))

const book = (id: string, annote?: string) => ({
  id, type: 'book', title: `Book ${id}`, author: [{ family: 'Byron', given: 'Ada' }], issued: { 'date-parts': [[1999]] }, ...(annote ? { annote } : {}),
})
let answer: () => Response
let asked: string[][]
let copied: string[]
let ieee: string | Promise<string>

beforeEach(() => {
  setCiteprocLoaderForTests(async () => new Function(`${citeprocSource}\nreturn CSL;`)() as CiteprocModule)
  asked = []
  copied = []
  ieee = ieeeStyle
  answer = () => new Response(JSON.stringify({ format: 'annotated', items: [book('W-1', 'Mine.'), book('W-2')], tags: {}, missing: ['W-3'] }))
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/citations') { asked.push(JSON.parse(String(init!.body)).work_ids); return answer() }
    if (path === '/vendor/csl/apa.csl') return new Response(apaStyle)
    if (path === '/vendor/csl/ieee.csl') return new Response(await ieee)
    if (path === '/vendor/csl/locales-en-US.xml') return new Response(enUsLocale)
    return new Response('', { status: 404 })
  }))
  vi.stubGlobal('openModal', (id: string) => { showDialog(id); beginOpening(id) })
  vi.stubGlobal('ClipboardItem', undefined)
  vi.stubGlobal('prksCopyTextToClipboard', async (text: string) => { copied.push(text) })
})
afterEach(() => {
  setCiteprocLoaderForTests(null)
  saveDocument.mockClear()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  resetDialogsForTest()
})

async function open(request: Parameters<typeof openAnnotatedBibliography>[0]) {
  const app = mount({ components: { ModalHost, AnnotatedBibliographyDialog }, template: '<ModalHost><AnnotatedBibliographyDialog /></ModalHost>' }, { attachTo: document.body })
  openAnnotatedBibliography(request)
  await flushPromises()
  await flushPromises()
  return { app, dialog: document.getElementById(ANNOTATED_BIBLIOGRAPHY_ID)! }
}

it('shows the bibliography, names the files without a summary, and saves it', async () => {
  const { app, dialog } = await open({ title: 'Marsh', parts: [{ workIds: ['W-1', 'W-2', 'W-3', 'W-1'] }] })
  expect(asked).toEqual([['W-1', 'W-2', 'W-3']])
  expect(dialog.textContent).toContain('Annotated bibliography: 3 files')
  expect(dialog.querySelector('.annotated__paper')!.textContent).toContain('Mine.')
  const without = dialog.querySelector('[data-annotated-without]')!
  expect(without.textContent).toContain('1 of 2 files has no summary')
  expect([...without.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['Book W-2', '#/works/W-2']])
  dialog.querySelector('form')!.requestSubmit()
  await flushPromises()
  expect(saveDocument).toHaveBeenCalledWith(expect.objectContaining({ title: 'Marsh' }), 'docx', 'Marsh')
  dialog.querySelector<HTMLElement>('[data-annotated-copy]')!.click()
  await flushPromises()
  expect(copied[0]).toContain('Mine.')
  expect(dialog.textContent).toContain('Copied as plain text.')
  app.unmount()
})

it('says what went wrong and reads the files again', async () => {
  const good = answer
  answer = () => { throw new TypeError('Failed to fetch') }
  const { app, dialog } = await open({ parts: [{ workIds: ['W-1'] }] })
  expect(dialog.textContent).toContain('An annotated bibliography needs a connection')
  answer = good
  dialog.querySelector<HTMLElement>('[data-annotated-retry]')!.click()
  await flushPromises()
  await flushPromises()
  expect(dialog.textContent).not.toContain('needs a connection')
  expect(dialog.querySelector('.annotated__paper')!.textContent).toContain('Mine.')
  app.unmount()
})

it('reads the files again for another style when the first read failed', async () => {
  const good = answer
  answer = () => { throw new TypeError('Failed to fetch') }
  const { app, dialog } = await open({ parts: [{ workIds: ['W-1'] }] })
  const choose = async (style: string) => {
    const select = [...dialog.querySelectorAll('select')].find((one) => one.querySelector('option[value=ieee]'))!
    select.value = style
    select.dispatchEvent(new Event('change'))
    await flushPromises()
    await flushPromises()
  }
  await choose('ieee')
  expect(dialog.querySelector('[data-annotated-retry]')).not.toBeNull()
  answer = good
  await choose('apa')
  expect(dialog.querySelector('.annotated__paper')!.textContent).toContain('Mine.')
  app.unmount()
})

it('says whether the copy has its formatting', async () => {
  const { app, dialog } = await open({ parts: [{ workIds: ['W-1'] }] })
  const press = async () => {
    dialog.querySelector<HTMLElement>('[data-annotated-copy]')!.click()
    await flushPromises()
  }
  await press()
  expect(dialog.textContent).toContain('Copied as plain text.')
  const write = vi.fn(async () => {})
  vi.stubGlobal('ClipboardItem', class { constructor(readonly parts: unknown) {} })
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { write } }))
  await press()
  expect(write).toHaveBeenCalledOnce()
  expect(dialog.textContent).toContain('Copied with its formatting.')
  app.unmount()
})

it('goes back to the style it has while another one is still read', async () => {
  const { app, dialog } = await open({ parts: [{ workIds: ['W-1'] }] })
  let sent = (_style: string) => {}
  ieee = new Promise<string>((resolve) => { sent = resolve })
  const select = [...dialog.querySelectorAll('select')].find((one) => one.querySelector('option[value=ieee]'))!
  for (const style of ['ieee', 'apa']) {
    select.value = style
    select.dispatchEvent(new Event('change'))
    await flushPromises()
  }
  expect(dialog.querySelector('.annotated__paper')!.getAttribute('aria-busy')).toBe('false')
  sent(ieeeStyle)
  await flushPromises()
  await flushPromises()
  expect(dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(false)
  expect(dialog.querySelector('.annotated__paper')!.textContent).toContain('Mine.')
  app.unmount()
})

it('asks for no more files than the server answers', async () => {
  const { app, dialog } = await open({ parts: [{ workIds: Array.from({ length: 501 }, (_, at) => `W-${at}`) }] })
  expect(asked).toEqual([])
  expect(dialog.textContent).toContain('at most 500 files')
  app.unmount()
})

it('shows and saves the style chosen while the files and the style are still read', async () => {
  let finish = () => {}
  const files = answer()
  const held = new Promise<void>((resolve) => { finish = resolve })
  answer = (() => held.then(() => files)) as unknown as typeof answer
  const { app, dialog } = await open({ parts: [{ workIds: ['W-1'] }] })
  let sent = (_style: string) => {}
  ieee = new Promise<string>((resolve) => { sent = resolve })
  const select = [...dialog.querySelectorAll('select')].find((one) => one.querySelector('option[value=ieee]'))!
  select.value = 'ieee'
  select.dispatchEvent(new Event('change'))
  finish()
  await flushPromises()
  const save = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!
  expect(save.disabled).toBe(true)
  expect(dialog.querySelector('.annotated__paper')!.textContent).not.toContain('Byron')
  sent(ieeeStyle)
  await flushPromises()
  await flushPromises()
  expect(save.disabled).toBe(false)
  expect(dialog.querySelector('.annotated__paper')!.textContent).toContain('[1]')
  app.unmount()
})

it('goes on in another style when somebody deleted the imported one', async () => {
  const house = `custom-${'a'.repeat(32)}`
  importedStyles.value = [{ id: house, label: 'House' }]
  vi.stubGlobal('__prksCitationStyle', house)
  const read = fetch
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) =>
    path === '/api/citation-styles' ? new Response('{"styles":[]}') : path.includes(house) ? new Response('{"error":"Citation style not found."}', { status: 404 }) : read(path, init)))
  const { app, dialog } = await open({ parts: [{ workIds: ['W-1'] }] })
  await flushPromises()
  expect(dialog.querySelector('.annotated__paper')!.textContent).toContain('Mine.')
  expect(dialog.querySelector('[data-annotated-retry]')).toBeNull()
  app.unmount()
})
