import { afterEach, describe, expect, it, vi } from 'vitest'
import { installCoordinator, removeCoordinator, type Send } from './coordinator.fixtures'
import type { WorkMergePreview as GeneratedPreview, WorkMerged as GeneratedMerged } from './generated/openapi'
import { factsPayload, previewPayload } from './work-merge.fixtures'
import {
  mergeRefusal, mergeWork, parseWorkMergePreview, previewWorkMerge, type WorkMerged, type WorkMergePreview,
} from './work-merge'

type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never] ? true : false

afterEach(() => {
  removeCoordinator()
  vi.unstubAllGlobals()
})

const ATTEMPT = '00000000-0000-4000-8000-000000000001'

describe('Work merge client', () => {
  it('reads the keys the generated transport types name', () => {
    const preview: SameKeys<GeneratedPreview, WorkMergePreview> = true
    const merged: SameKeys<Omit<GeneratedMerged, 'status'>, WorkMerged> = true
    expect(preview && merged).toBe(true)
  })

  it('parses a preview', () => {
    const preview = parseWorkMergePreview(previewPayload())
    expect(preview.target).toEqual({ ...factsPayload('W-BBBBBBBB'), title: 'Ethics' })
    expect(preview.versions.frozen[0]?.choice).toBe('version:MF-11111111:title')
    expect(preview.folder.target?.title).toBe('Thesis')
    expect(preview.playlist.source).toBeNull()
    expect(preview.notes.research?.target.excerpt).toBe('theirs')
    expect(preview.notes.research?.target.text).toBe('theirs')
    const collapsing = parseWorkMergePreview(previewPayload({
      citations: { arguments: [{ id: 'A-1', name: 'Duty' }], collapsed: [{ argument_id: 'A-1', pages: '12' }] },
    }))
    expect(collapsing.citations.collapsed).toEqual([{ argument_id: 'A-1', pages: '12' }])
  })

  it.each([
    ['a short token', { plan_token: 'abc' }],
    ['no target', { target: null }],
    ['an unknown field', { versions: { moved: 0, files: 0, version_credits: 0, shows_target: [],
      frozen: [{ manifestation_id: 'MF-1', field: 'notes', value: '', target_value: '', choice: '' }] } }],
    ['a negative count', { imported_items: -1 }],
  ])('refuses a preview with %s', (_label, overrides) => {
    expect(() => parseWorkMergePreview(previewPayload(overrides))).toThrowError(
      expect.objectContaining({ code: 'invalid_response' }),
    )
  })

  it('posts the preview and the merge with the token and the answers', async () => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.endsWith('merge-preview')
        ? previewPayload()
        : { status: 'merged', work_id: 'W-AAAAAAAA', target_work_id: 'W-BBBBBBBB', manifestations_moved: 1 },
    ), { status: 200 }))
    installCoordinator(fetchMock)
    await previewWorkMerge('W-AAAAAAAA', 'W-BBBBBBBB')
    await expect(mergeWork('W-AAAAAAAA', 'W-BBBBBBBB', 'a'.repeat(64), { folder: 'target' }, ATTEMPT)).resolves.toEqual({
      work_id: 'W-AAAAAAAA', target_work_id: 'W-BBBBBBBB', manifestations_moved: 1,
    })
    const [previewUrl, previewInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const [mergeUrl, mergeInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(previewUrl).toBe('/api/works/W-AAAAAAAA/merge-preview')
    expect(JSON.parse(String(previewInit.body))).toEqual({ target_work_id: 'W-BBBBBBBB' })
    expect(mergeUrl).toBe('/api/works/W-AAAAAAAA/merge')
    expect(JSON.parse(String(mergeInit.body))).toEqual({
      target_work_id: 'W-BBBBBBBB', plan_token: 'a'.repeat(64), choices: { folder: 'target' },
    })
    expect((mergeInit.headers as Record<string, string>)['PRKS-Request-Key']).toBe(ATTEMPT)
  })

  it('keeps a refusal code and the names it carries', async () => {
    installCoordinator(vi.fn(async () => new Response(JSON.stringify({
      error: 'Choose what to keep for every difference.', code: 'MERGE_CHOICE_REQUIRED', choices: ['folder'],
    }), { status: 400 })))
    const failure = await mergeWork('W-AAAAAAAA', 'W-BBBBBBBB', 'a'.repeat(64), {}, ATTEMPT).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'MERGE_CHOICE_REQUIRED', status: 400 })
    expect(mergeRefusal(failure)).toEqual({ plan_token: null, choices: ['folder'], work_id: null, target_work_id: null, project_id: null })
  })

  it('keeps the Works a WORK_MERGED refusal names', async () => {
    installCoordinator(vi.fn(async () => new Response(JSON.stringify({
      error: 'That Work was merged into another one.', code: 'WORK_MERGED',
      work_id: 'W-AAAAAAAA', target_work_id: 'W-BBBBBBBB',
    }), { status: 409 })))
    const failure = await mergeWork('W-AAAAAAAA', 'W-BBBBBBBB', 'a'.repeat(64), {}, ATTEMPT).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'WORK_MERGED', status: 409 })
    expect(mergeRefusal(failure)).toMatchObject({ work_id: 'W-AAAAAAAA', target_work_id: 'W-BBBBBBBB' })
  })

  it('waits for every write accepted before it', async () => {
    let release: (response: Response) => void = () => {}
    const sent: string[] = []
    installCoordinator(async (url) => {
      sent.push(url)
      if (sent.length === 1) return new Promise<Response>((resolve) => { release = resolve })
      return new Response(JSON.stringify(
        { status: 'merged', work_id: 'W-AAAAAAAA', target_work_id: 'W-BBBBBBBB', manifestations_moved: 0 },
      ), { status: 200 })
    })
    const earlier = (window.prksRequest as Send)('/api/works/W-AAAAAAAA/tags', { method: 'POST', body: '{}' })
    const merged = mergeWork('W-AAAAAAAA', 'W-BBBBBBBB', 'a'.repeat(64), {}, ATTEMPT)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toEqual(['/api/works/W-AAAAAAAA/tags'])
    release(new Response('{}', { status: 200 }))
    await earlier
    await expect(merged).resolves.toMatchObject({ target_work_id: 'W-BBBBBBBB' })
    expect(sent).toEqual(['/api/works/W-AAAAAAAA/tags', '/api/works/W-AAAAAAAA/merge'])
  })
})
