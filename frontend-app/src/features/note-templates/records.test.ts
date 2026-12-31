import { QueryClient } from '@tanstack/vue-query'
import { effectScope } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isNoteTemplateList } from '../../api/note-templates'
import { PrksApiError } from '../../api/http'
import { changeNoteTemplate, noteTemplateCreator, removeNoteTemplate, templateFailure, useNoteTemplates } from './records'

const HELD = { id: 'NT-1', name: 'Letters', body: 'From:\nTo:', revision: 3, updated_at: '2026-12-28 10:00:00' }
const request = vi.fn()
let client: QueryClient
let scope: ReturnType<typeof effectScope>
const settle = () => new Promise((done) => setTimeout(done, 0))
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  client = new QueryClient()
  scope = effectScope()
  request.mockReset().mockImplementation(async () => answer(200, HELD))
  vi.stubGlobal('prksRequest', undefined)
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  scope.stop()
  client.clear()
  delete window.prksOfflineReadList
  delete window.prksOfflineMarkNoteTemplatesChanged
  vi.unstubAllGlobals()
})

const keyOf = (call: number) => new Headers(request.mock.calls[call]![1].headers).get('PRKS-Request-Key')

it('offers the copy of this device while PRKS does not answer', async () => {
  window.prksOfflineReadList = vi.fn(async () => ({ value: [HELD], source: 'cache' as const }))
  const { templates } = scope.run(() => useNoteTemplates(() => true, client))!
  await settle()
  expect(templates.value).toEqual([HELD])
  expect(window.prksOfflineReadList).toHaveBeenCalledWith(
    expect.any(String), '/api/note-templates', expect.objectContaining({ preferCacheWhenOffline: true, validate: isNoteTemplateList }))
  expect(isNoteTemplateList([{ ...HELD, body: null }])).toBe(false)
})

const lost = () => Promise.reject(new TypeError('network'))
const closed = (outcome: object) => async (url: string) =>
  answer(200, { request_key: decodeURIComponent(url.split('/').at(-2)!), ...outcome })
const sentTo = () => request.mock.calls.map(([url, { method }]) => `${method} ${String(url).replace(/[^/]+(?=\/close)/, 'key')}`)
const NEW = { name: 'Diaries', body: 'Day:' }

it('sends a new template again with its key after a lost answer', async () => {
  const { create } = noteTemplateCreator(client)
  request.mockImplementationOnce(lost)
  await expect(create(HELD)).rejects.toThrow()
  await create(HELD)
  await create(HELD)
  expect(keyOf(0)).toBeTruthy()
  expect(keyOf(1)).toBe(keyOf(0))
  expect(keyOf(2)).not.toBe(keyOf(0))
})

it('puts changed text into the template that a create without an answer made', async () => {
  const { create } = noteTemplateCreator(client)
  request.mockImplementationOnce(lost).mockImplementationOnce(lost)
    .mockImplementationOnce(closed({ outcome: 'committed', response: HELD }))
  await expect(create(HELD)).rejects.toThrow()
  await expect(create(NEW)).rejects.toThrow()
  await create(NEW)
  expect(sentTo()).toEqual([
    'POST /api/note-templates', 'POST /api/request-outcomes/key/close', 'POST /api/request-outcomes/key/close',
    'PATCH /api/note-templates/NT-1',
  ])
  expect(request.mock.calls[2]![0]).toContain(keyOf(0))
  expect(JSON.parse(request.mock.calls[3]![1].body)).toEqual({ base_revision: 3, ...NEW })
})

it('settles a create without an answer before it sends a name with other spaces', async () => {
  const { create } = noteTemplateCreator(client)
  request.mockImplementationOnce(lost).mockImplementationOnce(closed({ outcome: 'committed', response: HELD }))
  await expect(create({ ...HELD, name: 'My  letters' })).rejects.toThrow()
  await create({ ...HELD, name: 'My letters' })
  expect(sentTo()).toEqual(['POST /api/note-templates', 'POST /api/request-outcomes/key/close', 'PATCH /api/note-templates/NT-1'])
})

it.each([
  ['the same text', NEW],
  ['the text of the create', { name: HELD.name, body: HELD.body }],
])('keeps to one template when the answer to its change is lost too, then saves %s', async (_case, last) => {
  const { create } = noteTemplateCreator(client)
  let stored: typeof HELD[] = []
  let answers = false
  request.mockImplementation(async (url: string, { method, body }: { method: string, body?: string }) => {
    if (url.endsWith('/close')) return closed({ outcome: 'committed', response: HELD })(url)
    if (method === 'GET') return answer(200, stored)
    const { base_revision: base, ...sent } = JSON.parse(body!)
    if (method === 'POST') stored = [...stored, { ...HELD, id: `NT-${stored.length + 1}` }]
    else if (base !== stored[0]!.revision) return answer(409, { error: 'Changed.', code: 'revision_conflict' })
    else stored = [{ ...stored[0]!, ...sent, name: sent.name.replace(/\s+/g, ' '), revision: base + 1 }]
    return answers ? answer(200, stored.at(-1)) : lost()
  })
  await expect(create(HELD)).rejects.toThrow()
  await expect(create({ ...NEW, name: 'My  diaries' })).rejects.toThrow()
  answers = true
  await create(last)
  expect(stored).toEqual([{ ...HELD, ...last, revision: 5 }])
})

it.each([
  ['the first create never ran', false, { outcome: 'closed' }],
  ['the first create belongs to an earlier form', true, { outcome: 'committed', response: HELD }],
])('makes a template with a key of its own when %s', async (_case, again, outcome) => {
  const { create, startOver } = noteTemplateCreator(client)
  request.mockImplementationOnce(lost).mockImplementationOnce(closed(outcome))
  await expect(create(HELD)).rejects.toThrow()
  if (again) startOver()
  await create(NEW)
  expect(sentTo()).toEqual(['POST /api/note-templates', 'POST /api/request-outcomes/key/close', 'POST /api/note-templates'])
  expect(keyOf(2)).not.toBe(keyOf(0))
})

it('changes a template from the version that the form showed', async () => {
  request.mockResolvedValueOnce(answer(409, { error: 'Changed.', code: 'revision_conflict' }))
  const failure = await changeNoteTemplate(HELD, { name: 'Letters', body: 'Mine' }, client).catch((error: unknown) => error)
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ base_revision: 3, name: 'Letters', body: 'Mine' })
  expect(failure).toBeInstanceOf(PrksApiError)
  expect(templateFailure(failure)()).toContain('changed elsewhere')
})

async function withList() {
  const steps: string[] = []
  let answers = true
  window.prksOfflineMarkNoteTemplatesChanged = () => { steps.push('drop') }
  window.prksOfflineReadList = vi.fn(async () => {
    steps.push('read')
    return answers ? { value: [HELD], source: 'cache' as const } : { value: null, source: 'unavailable' as const }
  })
  const { templates } = scope.run(() => useNoteTemplates(() => true, client))!
  await settle()
  return { steps, templates, stop: () => { answers = false } }
}

it('shows a stored change also when the list cannot be read again', async () => {
  const { steps, templates, stop } = await withList()
  stop()
  request.mockResolvedValueOnce(answer(200, { ...HELD, body: 'New', revision: 4 }))
  await changeNoteTemplate(HELD, { name: 'Letters', body: 'New' }, client)
  await settle()
  expect(templates.value.map(({ body }) => body)).toEqual(['New'])
  request.mockResolvedValueOnce(answer(200, { ...HELD, id: 'NT-2' }))
  await noteTemplateCreator(client).create(HELD)
  await removeNoteTemplate(HELD.id, client)
  await settle()
  expect(templates.value.map(({ id }) => id)).toEqual(['NT-2'])
  expect(steps.slice(0, 3)).toEqual(['read', 'drop', 'read'])
})

it.each([
  ['drops', 'a lost answer', true, () => Promise.reject(new TypeError('network')), ['read', 'drop', 'read']],
  ['keeps', 'a refusal', true, async () => answer(409, { error: 'Changed.', code: 'revision_conflict' }), ['read', 'read']],
  ['keeps', 'a request that never left', false, () => Promise.reject(new TypeError('network')), ['read', 'read']],
])('%s the copy of this device after %s', async (_does, _case, online, reply, expected) => {
  const { steps } = await withList()
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  request.mockImplementationOnce(reply)
  await expect(changeNoteTemplate(HELD, HELD, client)).rejects.toThrow()
  await settle()
  expect(steps).toEqual(expected)
  vi.restoreAllMocks()
})

it('takes a template that is already gone as deleted', async () => {
  request.mockResolvedValueOnce(answer(404, { error: 'Not found.' }))
  await expect(removeNoteTemplate(HELD.id, client)).resolves.toBeUndefined()
})
