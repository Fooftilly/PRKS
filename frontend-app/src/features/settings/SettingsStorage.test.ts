import { VueQueryPlugin } from '@tanstack/vue-query'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseStorageStatus } from '../../api/storage-status'
import { createPrksQueryClient } from '../../query/client'
import { activateSettingsCategory, openSettingsToLastCategory, resetSettingsNavigationForTests } from './navigation'
import SettingsStorage from './SettingsStorage.vue'
import { formatStorageBytes, storageRows } from './storage-labels'
import { settingsPanelHost } from './test-support/panel'

const BODY = {
  root: { configured: '/srv/prks-link', resolved: '/mnt/disk/prks', source: 'env', editable_in_app: false },
  identity: {
    storage_root_id: 'SR-0123456789abcdef0123456789abcdef',
    layout_version: 1,
    state: 'active',
    relocation_state: 'none',
    backend_type: 'local',
  },
  filesystem: {
    free_bytes: 5 * 1024 ** 3,
    total_bytes: 100 * 1024 ** 3,
    filesystem_type: 'ext4',
    network: 'local',
    case_sensitive: true,
    normalization: 'preserved',
    directory_fsync: true,
  },
  objects: { referenced: 12, missing: 0, pending_cleanup: 2, orphans: 1, held: 0 },
  database: { engine: 'PostgreSQL', host: 'db', port: '5432', name: 'prks' },
}

const mounted: VueWrapper[] = []

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

/** `fetchMock` gets the reads of the status; the space by kind has its own tests. */
function stubStatus(fetchMock: (...asked: unknown[]) => unknown): void {
  vi.stubGlobal('fetch', async (...asked: unknown[]) => (
    asked[0] === '/api/storage-use' ? new Response('{"kinds":[],"largest":[],"left_out":[]}', { status: 200 }) : await fetchMock(...asked) as Response))
}

function answer(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }))
  stubStatus(fetchMock)
  return fetchMock
}

function mountPanel(attach = false): VueWrapper {
  const wrapper = mount(SettingsStorage, {
    attachTo: attach ? settingsPanelHost() : undefined,
    global: { plugins: [[VueQueryPlugin, { queryClient: createPrksQueryClient() }]] },
  })
  mounted.push(wrapper)
  return wrapper
}

describe('SettingsStorage', () => {
  it('reads nothing until the Storage category opens', async () => {
    const fetchMock = answer(200, BODY)
    mountPanel()
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows the files and the database, read-only', async () => {
    const fetchMock = answer(200, BODY)
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/storage-status')
    const files = wrapper.get('[data-prks-storage="files"]').text()
    expect(files).toContain('/mnt/disk/prks')
    expect(files).toContain('Configured as /srv/prks-link')
    expect(files).toContain('5.0 GB free of 100 GB')
    expect(files).toContain('Set by the environment')
    expect(wrapper.get('[data-prks-storage="database"]').text()).toContain('PostgreSQL · db:5432/prks')
    expect(wrapper.get('[data-prks-storage="pending_cleanup"]').text()).toContain('2')
    expect(wrapper.get('[data-prks-storage="storage_root_id"]').text()).toContain('SR-0123456789abcdef0123456789abcdef')
    expect(wrapper.get('[data-prks-storage="case_sensitive"]').text()).toContain('Different files')
    expect(wrapper.findAll('input, select, textarea')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('Save')
    expect(wrapper.text()).not.toContain('missing from the folder')
  })

  it('puts warnings before the locations and clears them when Check again returns healthy data', async () => {
    answer(200, { ...BODY, objects: { ...BODY.objects, missing: 1 } })
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.findAll('.prks-storage-warning, #prks-storage-locations')[0].classes()).toContain('prks-storage-warning')
    const fetchMock = answer(200, BODY)
    await wrapper.get('#prks-storage-refresh').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.prks-storage-warning').exists()).toBe(false)
    expect(wrapper.get('[data-prks-storage="missing"] dd').text()).toBe('0')
  })

  it('keeps keyboard focus in the panel when Check again or Try again disappears', async () => {
    answer(200, BODY)
    activateSettingsCategory('storage')
    const wrapper = mountPanel(true)
    await flushPromises()
    answer(500, {})
    const refresh = wrapper.get('#prks-storage-refresh').element as HTMLButtonElement
    refresh.focus()
    refresh.click()
    await flushPromises()
    const retry = wrapper.get('.prks-form-actions button').element as HTMLButtonElement
    expect(document.activeElement).toBe(retry)
    answer(200, BODY)
    retry.click()
    await flushPromises()
    // Check again comes back before the place Try again had, so focus goes to the next control.
    expect(document.activeElement?.id).toBe('prks-storage-details')
  })

  it('warns about missing files and a network filesystem', async () => {
    answer(200, {
      ...BODY,
      objects: { ...BODY.objects, missing: 3 },
      filesystem: { ...BODY.filesystem, network: 'network', case_sensitive: null },
    })
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('3 files the Library names are missing from the folder.')
    expect(wrapper.text()).toContain('network filesystem')
    expect(wrapper.get('[data-prks-storage="case_sensitive"]').text()).toContain('Not measured')
  })

  it('says when the counts could not be read', async () => {
    answer(200, { ...BODY, objects: null })
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.get('[data-prks-storage="unavailable"]').text()).toContain('Could not be read')
  })

  it('tells a member who is not the owner why nothing shows', async () => {
    answer(403, { error: 'forbidden', code: 'forbidden' })
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('Only the Library owner can see where the Library is stored.')
  })

  it('refuses a body that claims the browser may change the root', () => {
    expect(() => parseStorageStatus({ ...BODY, root: { ...BODY.root, editable_in_app: true } })).toThrow()
    expect(() => parseStorageStatus({ ...BODY, filesystem: { ...BODY.filesystem, network: 'cloud' } })).toThrow()
    expect(() => parseStorageStatus({ ...BODY, objects: { ...BODY.objects, missing: -1 } })).toThrow()
  })

  it('reads again when Settings reopens on Storage, so free space stays current', async () => {
    let body: unknown = BODY
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    stubStatus(fetchMock)
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    body = { ...BODY, filesystem: { ...BODY.filesystem, free_bytes: 1024 ** 3 } }
    openSettingsToLastCategory()
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[data-prks-storage="files"]').text()).toContain('1.0 GB free')
  })

  it('hides the last answer once a later read fails', async () => {
    let status = 200
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(status === 200 ? BODY : { error: 'Forbidden', code: 'forbidden' }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }))
    stubStatus(fetchMock)
    activateSettingsCategory('storage')
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.find('#prks-storage-objects').exists()).toBe(true)
    status = 403
    openSettingsToLastCategory()
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(wrapper.find('#prks-storage-locations').exists()).toBe(false)
    expect(wrapper.find('#prks-storage-objects').exists()).toBe(false)
    expect(wrapper.find('#prks-storage-folder').exists()).toBe(false)
  })

  it('keeps a known port when the server has no host name', () => {
    const rows = storageRows(parseStorageStatus({ ...BODY, database: { engine: 'PostgreSQL', host: null, port: '5433', name: 'prks' } }))
    expect(rows.database).toBe('PostgreSQL · port 5433/prks')
  })

  it('formats sizes', () => {
    expect(formatStorageBytes(512)).toBe('512 B')
    expect(formatStorageBytes(1536)).toBe('1.5 KB')
    expect(formatStorageBytes(250 * 1024 ** 3)).toBe('250 GB')
  })
})

describe('Space by kind of file', () => {
  const use = {
    kinds: [{ kind: 'pdf', files: 1, bytes: 2 * 1024 ** 2 }, { kind: 'sound', files: 2, bytes: 3 * 1024 ** 3 }],
    largest: [
      { work_id: 'W-1', title: 'Interview', kind: 'sound', bytes: 2 * 1024 ** 3 },
      { work_id: null, title: 'waiting.wav', kind: 'sound', bytes: 1024 ** 3 },
    ],
    left_out: [] as { work_id: string; title: string; bytes: number }[],
  }

  async function open(answerOfUse: () => Response) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/storage-use' ? answerOfUse() : new Response(JSON.stringify(BODY), { status: 200 })))
    openSettingsToLastCategory()
    activateSettingsCategory('storage')
    const panel = mountPanel()
    await flushPromises()
    await flushPromises()
    return panel
  }

  it('shows each kind, the sum, and links to the largest files', async () => {
    const panel = await open(() => new Response(JSON.stringify(use), { status: 200 }))
    expect(panel.get('[data-prks-storage-kind="sound"]').text()).toMatch(/Sound\s*2 files\s*3.0 GB/)
    expect(panel.get('[data-prks-storage-kind="total"]').text()).toContain('3.0 GB')
    expect(panel.findAll('#prks-storage-largest a').map((link) => link.attributes('href'))).toEqual(['#/works/W-1', '#/processing-files'])
  })

  it('lists the recordings that the restored backup did not hold', async () => {
    const left_out = [{ work_id: 'W-2', title: 'Lecture', bytes: 1024 ** 3 }]
    const panel = await open(() => new Response(JSON.stringify({ ...use, left_out }), { status: 200 }))
    expect(panel.get('#prks-storage-left-out').text()).toMatch(/Lecture\s*1.0 GB/)
    expect(panel.get('#prks-storage-left-out a').attributes('href')).toBe('#/works/W-2')
    expect(panel.get('[data-prks-storage-kind="total"]').text()).toContain('3.0 GB')
  })

  it('keeps the other facts when the space cannot be read', async () => {
    const panel = await open(() => new Response('{}', { status: 500 }))
    expect(panel.text()).toContain('The space by kind of file could not be read.')
    expect(panel.find('#prks-storage-locations').exists()).toBe(true)
  })
})
