import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installCoordinator, removeCoordinator, type Send } from './coordinator.fixtures'
import { mergePerson, personMergeRefusal, previewPersonMerge } from './person-merge'

const SOURCE = `P-${'A'.repeat(32)}`
const TARGET = `P-${'B'.repeat(32)}`
const MERGED = { status: 'merged', person_id: SOURCE, target_person_id: TARGET, credits_moved: 1 }

function preview(): Record<string, unknown> {
  return {
    source: { id: SOURCE, name: 'I. Kant', aliases: '' },
    target: { id: TARGET, name: 'Immanuel Kant', aliases: '' },
    plan_token: 'a'.repeat(64),
    credits: { moved: 1, shared: 0, works: 1 },
    groups: { added: [], shared: [] },
    aliases: { added: ['I. Kant'], after: 'I. Kant' },
    fields: { filled: [], dropped: [] },
    drafts: 0,
    portrait: 'none',
  }
}

let sent: Array<[string, RequestInit]> = []

function answering(answer: (url: string) => Response | Promise<Response>): void {
  sent = []
  installCoordinator(async (url, init) => {
    sent.push([url, init])
    return answer(url)
  })
}

beforeEach(() => {
  answering((url) => new Response(JSON.stringify(url.endsWith('merge-preview') ? preview() : MERGED)))
})

afterEach(() => {
  removeCoordinator()
  vi.unstubAllGlobals()
})

const ATTEMPT = '00000000-0000-4000-8000-000000000001'

describe('Person merge client', () => {
  it('posts the preview and the merge with the token', async () => {
    await expect(previewPersonMerge(SOURCE, TARGET)).resolves.toMatchObject({ plan_token: 'a'.repeat(64) })
    await expect(mergePerson(SOURCE, TARGET, 'a'.repeat(64), ATTEMPT)).resolves.toEqual({
      person_id: SOURCE, target_person_id: TARGET, credits_moved: 1,
    })
    expect(sent.map(([url]) => url)).toEqual([`/api/persons/${SOURCE}/merge-preview`, `/api/persons/${SOURCE}/merge`])
    expect(JSON.parse(String(sent[1]![1].body))).toEqual({
      target_person_id: TARGET, plan_token: 'a'.repeat(64),
    })
    expect((sent[1]![1].headers as Record<string, string>)['PRKS-Request-Key']).toBe(ATTEMPT)
  })

  it('refuses an answer in an unexpected shape', async () => {
    answering(() => new Response(JSON.stringify({ person_id: SOURCE }), { status: 200 }))
    await expect(mergePerson(SOURCE, TARGET, 'a'.repeat(64), ATTEMPT)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('keeps the Persons a PERSON_MERGED refusal names', async () => {
    answering(() => new Response(JSON.stringify({
      error: 'Merged.', code: 'PERSON_MERGED', person_id: SOURCE, target_person_id: TARGET,
    }), { status: 409 }))
    const failure = await mergePerson(SOURCE, TARGET, 'a'.repeat(64), ATTEMPT).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'PERSON_MERGED', status: 409 })
    expect(personMergeRefusal(failure)).toEqual({ plan_token: null, person_id: SOURCE, target_person_id: TARGET, project_id: null })
  })

  it('waits for every write accepted before it', async () => {
    let release: (response: Response) => void = () => {}
    answering((url) => (url.endsWith('/metadata')
      ? new Promise<Response>((resolve) => { release = resolve })
      : new Response(JSON.stringify(MERGED))))
    const earlier = (window.prksRequest as Send)(`/api/persons/${SOURCE}/metadata`, { method: 'PATCH', body: '{}' })
    const merged = mergePerson(SOURCE, TARGET, 'a'.repeat(64), ATTEMPT)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent.map(([url]) => url)).toEqual([`/api/persons/${SOURCE}/metadata`])
    release(new Response('{}', { status: 200 }))
    await earlier
    await expect(merged).resolves.toMatchObject({ target_person_id: TARGET })
    expect(sent.map(([url]) => url)).toEqual([`/api/persons/${SOURCE}/metadata`, `/api/persons/${SOURCE}/merge`])
  })
})
