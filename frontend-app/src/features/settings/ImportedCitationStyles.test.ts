import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetImportedStylesForTests } from '../citations/styles'
import { dialogsClosed, resetDialogsForTest } from '../../modal/dialogs'
import { openSettingsToLastCategory, settingsActiveCategory } from './navigation'
import ImportedCitationStyles from './ImportedCitationStyles.vue'

enableAutoUnmount(afterEach)

const HOUSE = `custom-${'e'.repeat(32)}`
const win = window as Window & { prksConfirmDestructive?: (options: unknown) => Promise<boolean> }

interface Call { method: string; path: string; body: unknown; key: string | null }
let calls: Call[]
let styles: Array<{ id: string; title: string; created_at: string }>
let importAnswer: { status: number; body: unknown }
let closeAnswer: { status: number; body: unknown } | null
let importGate: Promise<void> | null
let closeGates: Array<Promise<void>>

beforeEach(() => {
  resetImportedStylesForTests()
  settingsActiveCategory.value = 'export'
  calls = []
  styles = [{ id: HOUSE, title: 'House Style', created_at: 'x' }]
  importAnswer = { status: 201, body: { id: `custom-${'f'.repeat(32)}`, title: 'New Style', created_at: 'x' } }
  closeAnswer = null
  importGate = null
  closeGates = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const key = new Headers(init?.headers).get('PRKS-Request-Key')
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null, key })
    if (path.startsWith('/api/request-outcomes/')) {
      const gate = closeGates.shift()
      if (gate) await gate
      const answer = closeAnswer ?? { status: 200, body: { request_key: path.split('/')[3], outcome: 'closed' } }
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }
    if (method === 'POST') {
      if (importGate) await importGate
      if (importAnswer.status === 201) styles = [...styles, importAnswer.body as (typeof styles)[number]]
      return new Response(JSON.stringify(importAnswer.body), { status: importAnswer.status })
    }
    if (method === 'DELETE') {
      styles = styles.filter((style) => !path.endsWith(style.id))
      return new Response(JSON.stringify({ deleted: path.split('/').pop() }))
    }
    return new Response(JSON.stringify({ styles }))
  }))
  win.prksConfirmDestructive = vi.fn(async () => true)
})

afterEach(() => {
  resetDialogsForTest()
  settingsActiveCategory.value = 'general'
  vi.unstubAllGlobals()
  delete win.prksConfirmDestructive
  document.body.innerHTML = ''
})

async function pick(wrapper: ReturnType<typeof mount>, file: File): Promise<void> {
  const input = wrapper.get('[data-prks-role="import-citation-style-file"]')
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  await input.trigger('change')
  await flushPromises()
}

const LOST = { status: 503, body: { error: 'The database is unavailable.', code: 'DATABASE_UNAVAILABLE' } }
const NEW_STYLE = { id: `custom-${'f'.repeat(32)}`, title: 'New Style', created_at: 'x' }
const UNCONFIRMED = (file: string) =>
  `PRKS did not confirm the import of ${file}. Retry sends the same file again, and PRKS stores it at most once.`

function imports(): Call[] {
  return calls.filter((call) => call.path === '/api/citation-styles' && call.method === 'POST')
}

function closes(): string[] {
  return calls.filter((call) => call.path.startsWith('/api/request-outcomes/')).map((call) => call.path.split('/')[3])
}

function names(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll('[data-prks-style-id] label').map((row) => row.text())
}

describe('ImportedCitationStyles', () => {
  it('reads the list only once the Export category is shown', async () => {
    settingsActiveCategory.value = 'general'
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    expect(calls).toEqual([])
    settingsActiveCategory.value = 'export'
    await flushPromises()
    expect(names(wrapper)).toEqual(['House Style'])
  })

  it('lists the imported styles and links to where styles come from', async () => {
    const wrapper = mount(ImportedCitationStyles, { attachTo: document.body })
    await flushPromises()
    expect(names(wrapper)).toEqual(['House Style'])
    const help = wrapper.get('[aria-controls="prks-csl-help"]')
    expect(help.attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('#prks-csl-help').isVisible()).toBe(false)
    await help.trigger('click')
    expect(help.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('#prks-csl-help').isVisible()).toBe(true)
    const links = wrapper.findAll('a').map((link) => link.attributes('href'))
    expect(links).toEqual(['https://www.zotero.org/styles', 'https://editor.citationstyles.org/visualEditor/'])
    wrapper.unmount()
  })

  it('reloads a failed style list once without uploading or changing a selection', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }))
    const select = document.createElement('select')
    select.id = 'prks-citation-style'
    document.body.append(select)
    const wrapper = mount(ImportedCitationStyles, { attachTo: document.body })
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('could not be listed')
    expect(wrapper.findAll('[role="alert"]')).toHaveLength(1)
    const beforeReload = calls.length
    const reload = wrapper.get<HTMLButtonElement>('#prks-csl-reload')
    reload.element.focus()
    await Promise.all([reload.trigger('click'), reload.trigger('click')])
    await flushPromises()
    expect(names(wrapper)).toEqual(['House Style'])
    expect(wrapper.find('#prks-csl-reload').exists()).toBe(false)
    expect(document.activeElement).toBe(select)
    expect(wrapper.emitted('changed')).toBeUndefined()
    expect(calls.slice(beforeReload).map((call) => call.method)).toEqual(['GET'])
    wrapper.unmount()
  })

  it('clears a list failure while retrying and announces a repeated failure', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }))
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    const failure = wrapper.get('[role="alert"]').text()
    expect(failure).toContain('could not be listed')
    let finish!: (response: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve }))
    await wrapper.get('#prks-csl-reload').trigger('click')
    expect(wrapper.get('[role="alert"]').text()).toBe('')
    finish(new Response('{}', { status: 503 }))
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe(failure)
    wrapper.unmount()
  })

  it('imports a picked file and lists it', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    await pick(wrapper, new File(['<style/>'], 'new.csl'))
    expect(calls.find((call) => call.method === 'POST')).toEqual({
      method: 'POST', path: '/api/citation-styles', body: { csl: '<style/>' }, key: expect.any(String),
    })
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
    expect(names(wrapper)).toEqual(['House Style', 'New Style'])
    expect(wrapper.emitted('changed')).toEqual([[null]])
  })

  it('shows why PRKS refused a file, and refuses a file over 1 MB before sending it', async () => {
    importAnswer = { status: 400, body: { error: 'This is a dependent style: it only points to another style. Import that style instead.' } }
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    await pick(wrapper, new File(['<style/>'], 'dependent.csl'))
    expect(wrapper.get('[role="alert"]').text()).toBe('This is a dependent style: it only points to another style. Import that style instead.')
    calls = []
    await pick(wrapper, new File(['x'.repeat(1024 * 1024 + 1)], 'big.csl'))
    expect(wrapper.get('[role="alert"]').text()).toBe('The style file is larger than 1 MB.')
    expect(calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  it('does not call a refusal without a PRKS explanation a lost connection', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'POST'
        ? new Response('<html>Too large</html>', { status: 413 })
        : new Response(JSON.stringify({ styles }))))
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    expect(wrapper.get('[role="alert"]').text()).toBe(UNCONFIRMED('house.csl'))
  })

  it('refuses a file that is not UTF-8 before sending it, and sends UTF-8 text as it is', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    calls = []
    // "Café" in Latin-1: 0xE9 is not UTF-8.
    await pick(wrapper, new File([new Uint8Array([0x3c, 0x73, 0x3e, 0x43, 0x61, 0x66, 0xe9])], 'latin1.csl'))
    expect(wrapper.get('[role="alert"]').text()).toBe('The style file is not UTF-8 text. Save it as UTF-8 and import it again.')
    expect(calls.filter((call) => call.method === 'POST')).toEqual([])
    await pick(wrapper, new File(['<style>Café</style>'], 'utf8.csl'))
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ csl: '<style>Café</style>' })
  })

  it('deletes a style after the destructive confirm', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    await wrapper.get(`[data-prks-style-id="${HOUSE}"] button`).trigger('click')
    await flushPromises()
    expect(win.prksConfirmDestructive).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Delete style' }))
    expect(calls.some((call) => call.method === 'DELETE' && call.path === `/api/citation-styles/${HOUSE}`)).toBe(true)
    expect(names(wrapper)).toEqual([])
    expect(wrapper.emitted('changed')).toEqual([[HOUSE]])
  })

  it('keeps a style when the confirm is cancelled', async () => {
    win.prksConfirmDestructive = vi.fn(async () => false)
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    await wrapper.get(`[data-prks-style-id="${HOUSE}"] button`).trigger('click')
    await flushPromises()
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
    expect(names(wrapper)).toEqual(['House Style'])
  })

  it('announces a repeated list failure while an import warning stays', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }))
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const alert = wrapper.get('[role="alert"]')
    expect(alert.text()).toContain(UNCONFIRMED('house.csl'))
    expect(alert.text()).toContain('could not be listed')
    let finish!: (response: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve }))
    await wrapper.get('#prks-csl-reload').trigger('click')
    expect(alert.text()).toBe(UNCONFIRMED('house.csl'))
    finish(new Response('{}', { status: 503 }))
    await flushPromises()
    expect(alert.text()).toContain('could not be listed')
    expect(alert.text()).toContain(UNCONFIRMED('house.csl'))
    wrapper.unmount()
  })

  it('holds an import PRKS did not answer, and Retry sends the same key and text', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    expect(wrapper.get('[role="alert"]').text()).toBe(UNCONFIRMED('house.csl'))
    importAnswer = { status: 200, body: NEW_STYLE }
    await wrapper.get('[data-prks-role="retry-citation-style-import"]').trigger('click')
    await flushPromises()
    const [first, again] = imports()
    expect(again).toEqual(first)
    expect(first.key).toEqual(expect.any(String))
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
    expect(closes()).toEqual([])
  })

  it('closes the key of a refused resend: a committed close is the import', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    importAnswer = { status: 409, body: { error: 'This request key was used for another request.', code: 'REQUEST_KEY_REUSED' } }
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    await wrapper.get('[data-prks-role="retry-citation-style-import"]').trigger('click')
    await flushPromises()
    expect(closes()).toEqual([key])
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
    expect(wrapper.emitted('changed')).toEqual([[null]])
  })

  it('closes a held import before it sends another file, and keeps it when the close fails', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    closeAnswer = LOST
    await pick(wrapper, new File(['<other/>'], 'other.csl'))
    expect(closes()).toEqual([key])
    expect(imports()).toHaveLength(1)
    expect(wrapper.get('[role="alert"]').text()).toBe(UNCONFIRMED('house.csl'))
    closeAnswer = null
    importAnswer = { status: 201, body: NEW_STYLE }
    await pick(wrapper, new File(['<other/>'], 'other.csl'))
    expect(closes()).toEqual([key, key])
    expect(imports().map((call) => call.body)).toEqual([{ csl: '<style/>' }, { csl: '<other/>' }])
    expect(imports()[1].key).not.toBe(key)
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toBe('')
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
  })

  it('closes a held import when Settings unmounts', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    wrapper.unmount()
    await flushPromises()
    expect(closes()).toEqual([imports()[0].key])
  })
  it('closes a held import when Settings closes, and keeps it when the close fails', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    closeAnswer = LOST
    dialogsClosed()
    await flushPromises()
    expect(closes()).toEqual([key])
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(true)
    closeAnswer = null
    dialogsClosed()
    await flushPromises()
    expect(closes()).toEqual([key, key])
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
  })

  it('closes an import that is answered without confirmation after Settings closed', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    let answer = (): void => undefined
    importGate = new Promise((resolve) => { answer = resolve })
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    dialogsClosed()
    await flushPromises()
    expect(closes()).toEqual([])
    answer()
    await flushPromises()
    expect(closes()).toEqual([imports()[0].key])
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
  })
  it('sends another file only after the held close answers', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    let answerClose = (): void => undefined
    closeGates = [new Promise((resolve) => { answerClose = resolve })]
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    await pick(wrapper, new File(['<other/>'], 'other.csl'))
    expect(closes()).toEqual([key])
    expect(imports()).toHaveLength(1)
    answerClose()
    await flushPromises()
    expect(imports()).toHaveLength(2)
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toBe(UNCONFIRMED('other.csl'))
  })
  it('closes an import answered without confirmation after Settings opened and closed again', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    let answer = (): void => undefined
    importGate = new Promise((resolve) => { answer = resolve })
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    dialogsClosed()
    openSettingsToLastCategory()
    dialogsClosed()
    await flushPromises()
    answer()
    await flushPromises()
    expect(closes()).toEqual([imports()[0].key])
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
  })

  it('shows the outcome a close settles for the held import', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    dialogsClosed()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('')
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')

    openSettingsToLastCategory()
    await pick(wrapper, new File(['<other/>'], 'other.csl'))
    closeAnswer = null
    dialogsClosed()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('PRKS did not store other.csl. Import it again to add it.')
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
  })

  it('shows the import a shared close stored, then sends the other file', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    let answerClose = (): void => undefined
    closeGates = [new Promise((resolve) => { answerClose = resolve })]
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    await pick(wrapper, new File(['<other/>'], 'other.csl'))
    answerClose()
    await flushPromises()
    expect(closes()).toEqual([key])
    expect(imports()).toHaveLength(2)
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
    expect(wrapper.get('[role="alert"]').text()).toBe(UNCONFIRMED('other.csl'))
  })
  it('sends the same file again under the held key', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    importAnswer = { status: 200, body: NEW_STYLE }
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const [first, again] = imports()
    expect(again.key).toBe(first.key)
    expect(closes()).toEqual([])
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
  })

  it('does not import the held file again when a close stores it while the file is read', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    let answerClose = (): void => undefined
    closeGates = [new Promise((resolve) => { answerClose = resolve })]
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    let read = (): void => undefined
    const file = new File(['<style/>'], 'house.csl')
    const bytes = file.arrayBuffer.bind(file)
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>((resolve) => { read = () => { void bytes().then(resolve) } }),
    })
    await pick(wrapper, file)
    answerClose()
    await flushPromises()
    read()
    await flushPromises()
    expect(imports()).toHaveLength(1)
    expect(closes()).toEqual([key])
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
  })

  it('imports the held file again under a new key when a close finds it unused while the file is read', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    let answerClose = (): void => undefined
    closeGates = [new Promise((resolve) => { answerClose = resolve })]
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    let read = (): void => undefined
    const file = new File(['<style/>'], 'house.csl')
    const bytes = file.arrayBuffer.bind(file)
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>((resolve) => { read = () => { void bytes().then(resolve) } }),
    })
    importAnswer = { status: 201, body: NEW_STYLE }
    await pick(wrapper, file)
    answerClose()
    await flushPromises()
    read()
    await flushPromises()
    const [, again] = imports()
    expect(again.key).not.toBe(key)
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
  })

  it('shares one close between Settings closes, so a stored import is not sent again', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    let answerClose = (): void => undefined
    closeGates = [new Promise((resolve) => { answerClose = resolve })]
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    dialogsClosed()
    openSettingsToLastCategory()
    closeAnswer = LOST
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    let read = (): void => undefined
    const file = new File(['<style/>'], 'house.csl')
    const bytes = file.arrayBuffer.bind(file)
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>((resolve) => { read = () => { void bytes().then(resolve) } }),
    })
    await pick(wrapper, file)
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    answerClose()
    await flushPromises()
    read()
    await flushPromises()
    expect(closes()).toEqual([key])
    expect(imports()).toHaveLength(1)
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
  })

  it('does not resend an import a close is settling', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    let answerClose = (): void => undefined
    closeGates = [new Promise((resolve) => { answerClose = resolve })]
    closeAnswer = { status: 200, body: { request_key: key, outcome: 'committed', route: 'POST /api/citation-styles', response: NEW_STYLE } }
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    await wrapper.get('[data-prks-role="retry-citation-style-import"]').trigger('click')
    answerClose()
    await flushPromises()
    expect(imports()).toHaveLength(1)
    expect(wrapper.get('[role="alert"]').text()).toBe('')
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
    expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
  })

  it('keeps the outcome a close settles while a resend is unanswered', async () => {
    for (const outcome of ['committed', 'closed'] as const) {
      calls = []
      const wrapper = mount(ImportedCitationStyles)
      await flushPromises()
      openSettingsToLastCategory()
      importAnswer = LOST
      await pick(wrapper, new File(['<style/>'], 'house.csl'))
      const key = imports()[0].key
      let answerImport = (): void => undefined
      importGate = new Promise((resolve) => { answerImport = resolve })
      await wrapper.get('[data-prks-role="retry-citation-style-import"]').trigger('click')
      closeAnswer = outcome === 'committed'
        ? { status: 200, body: { request_key: key, outcome, route: 'POST /api/citation-styles', response: NEW_STYLE } }
        : null
      dialogsClosed()
      await flushPromises()
      answerImport()
      await flushPromises()
      expect([imports().length, closes()]).toEqual([2, [key]])
      expect(wrapper.find('[data-prks-role="retry-citation-style-import"]').exists()).toBe(false)
      if (outcome === 'committed') {
        expect(wrapper.get('[role="alert"]').text()).toBe('')
        expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
      } else {
        expect(wrapper.get('[role="alert"]').text()).toBe('PRKS did not store house.csl. Import it again to add it.')
      }
      importGate = null
      wrapper.unmount()
    }
  })

  it('resends a held import after its close fails', async () => {
    const wrapper = mount(ImportedCitationStyles)
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = LOST
    await pick(wrapper, new File(['<style/>'], 'house.csl'))
    const key = imports()[0].key
    closeAnswer = LOST
    dialogsClosed()
    await flushPromises()
    openSettingsToLastCategory()
    importAnswer = { status: 200, body: NEW_STYLE }
    await wrapper.get('[data-prks-role="retry-citation-style-import"]').trigger('click')
    await flushPromises()
    expect(imports().map((call) => call.key)).toEqual([key, key])
    expect(wrapper.get('[role="status"]').text()).toBe('Imported “New Style”. Choose it above to use it.')
  })
})
