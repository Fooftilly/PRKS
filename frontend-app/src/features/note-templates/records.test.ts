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

it('sends a new template again with its key after a lost answer, and changed text with a new one', async () => {
  const create = noteTemplateCreator(client)
  request.mockRejectedValueOnce(new TypeError('network'))
  await expect(create(HELD)).rejects.toThrow()
  await create(HELD)
  await create({ ...HELD, name: 'Diaries' })
  expect(keyOf(0)).toBeTruthy()
  expect(keyOf(1)).toBe(keyOf(0))
  expect(keyOf(2)).not.toBe(keyOf(0))
})

it('changes a template from the version that the form showed', async () => {
  request.mockResolvedValueOnce(answer(409, { error: 'Changed.', code: 'revision_conflict' }))
  const failure = await changeNoteTemplate(HELD, { name: 'Letters', body: 'Mine' }, client).catch((error: unknown) => error)
  expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ base_revision: 3, name: 'Letters', body: 'Mine' })
  expect(failure).toBeInstanceOf(PrksApiError)
  expect(templateFailure(failure)()).toContain('changed elsewhere')
})

it('drops the copy of this device before it reads the list again, and keeps it when nothing was stored', async () => {
  const steps: string[] = []
  window.prksOfflineMarkNoteTemplatesChanged = () => { steps.push('drop') }
  window.prksOfflineReadList = vi.fn(async () => { steps.push('read'); return { value: [HELD], source: 'cache' as const } })
  scope.run(() => useNoteTemplates(() => true, client))
  await settle()
  request.mockRejectedValueOnce(new TypeError('network'))
  await expect(removeNoteTemplate(HELD.id, client)).rejects.toThrow()
  await settle()
  await removeNoteTemplate(HELD.id, client)
  await settle()
  expect(steps).toEqual(['read', 'read', 'drop', 'read'])
})

it('takes a template that is already gone as deleted', async () => {
  request.mockResolvedValueOnce(answer(404, { error: 'Not found.' }))
  await expect(removeNoteTemplate(HELD.id, client)).resolves.toBeUndefined()
})
