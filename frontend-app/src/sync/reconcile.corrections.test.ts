import { describe, expect, it } from 'vitest'
import { applyOwnerAck, observe, type FreshRead, type OwnerValue } from './reconcile'

/*
 * What an open Work shows after a change of this device was acknowledged and
 * PRKS cannot tell whether the page already holds something newer. The page
 * keeps the change on screen, asks the server again and takes its answer.
 */

type Work = { id: string; title: string; tags: string; source: string }
type Answer = FreshRead<Work> | null | undefined | Error
type Part = 'title' | 'tags'

const at = (sequence: number) => ({ scope: 'library', epoch: '1', device: 'D', sequence })
/* Lets every pending continuation run, however many awaits it takes. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const server = (value: Work): Answer => ({ value, source: 'server' })

function openWork(id = 'W') {
  const tab = {}
  const shown: { work: Work | null } = { work: { id, title: 'Old', tags: 'old', source: 'a' } }
  const reads: { family: string; answer: (value: Answer) => Promise<unknown> }[] = []
  const repainted: { part: Part; fresh: Work; own: Work }[] = []

  function acknowledge(part: Part, value: string, options: {
    work?: string; family?: string; order?: unknown; waits?: boolean; owner?: Partial<OwnerValue<Work>>
  } = {}) {
    const work = options.work ?? id
    const family = options.family ?? part
    return applyOwnerAck<Work>({ ackRevision: 2, operationOrder: options.order }, {
      get: () => (shown.work?.id === work ? shown.work : null),
      set: (next) => { shown.work = next },
      agrees: (held) => held[part] === value,
      patch: (held) => ({ ...held, [part]: value }),
      read: () => new Promise((resolve, reject) => reads.push({
        family,
        answer: (given) => {
          if (given instanceof Error) reject(given)
          else resolve(given)
          return settle()
        },
      })),
      merge: (held, fresh) => ({ ...held, [part]: fresh[part] }),
      adopted: (_value, fresh, own) => { repainted.push({ part, fresh, own }) },
      correction: { scope: tab, entity: work, family, part: options.waits === false ? undefined : part },
      ...options.owner,
    })
  }
  return { shown, reads, repainted, acknowledge }
}

const theirs: Work = { id: 'W', title: 'Theirs', tags: 'theirs', source: 'theirs' }

describe('an open Work after an acknowledgement that may be older than the page', () => {
  it('shows the server\'s newer text, and keeps what the acknowledged field does not own', async () => {
    const page = openWork()
    expect(page.acknowledge('title', 'Mine')).toBe('unproven')
    expect(page.shown.work?.title).toBe('Mine')
    await page.reads[0]!.answer(server(theirs))
    expect(page.shown.work).toEqual({ id: 'W', title: 'Theirs', tags: 'old', source: 'a' })
    expect(page.repainted).toEqual([{ part: 'title', fresh: theirs, own: theirs }])
  })

  it('repairs two fields that were acknowledged one after the other', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    page.acknowledge('tags', 'mine')
    expect(page.reads.map((read) => read.family)).toEqual(['title', 'title'])
    const first = { ...theirs, title: 'First answer' }
    await page.reads[1]!.answer(server(first))
    expect(page.reads.map((read) => read.family)).toEqual(['title', 'title', 'tags'])
    await page.reads[2]!.answer(server(theirs))
    // The last answer is the newest, so both fields come from it.
    expect(page.shown.work).toEqual({ id: 'W', title: 'Theirs', tags: 'theirs', source: 'a' })
    expect(page.repainted).toEqual([
      { part: 'title', fresh: theirs, own: first }, { part: 'tags', fresh: theirs, own: theirs },
    ])
  })

  it('asks once for two fields that one request answers', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine', { family: 'work', owner: { adopted: undefined } })
    page.acknowledge('tags', 'mine', { family: 'work' })
    await page.reads[1]!.answer(server(theirs))
    expect(page.reads).toHaveLength(2)
    expect(page.shown.work).toEqual({ id: 'W', title: 'Theirs', tags: 'theirs', source: 'a' })
    expect(page.repainted.map((paint) => paint.part)).toEqual(['tags'])
  })

  it('ignores an old answer that arrives after a new one', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    page.acknowledge('title', 'Mine again')
    await page.reads[1]!.answer(server({ ...theirs, title: 'New answer' }))
    await page.reads[0]!.answer(server({ ...theirs, title: 'Old answer' }))
    expect(page.shown.work?.title).toBe('New answer')
    expect(page.reads).toHaveLength(2)
  })

  it('leaves an old answer that arrives first to the newer request', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    page.acknowledge('title', 'Mine again')
    await page.reads[0]!.answer(server({ ...theirs, title: 'Old answer' }))
    expect(page.shown.work?.title).toBe('Mine again')
    expect(page.reads).toHaveLength(2)
  })

  const useless: [string, Answer][] = [
    ['a cached answer', { value: theirs, source: 'cache' }],
    ['an answer without the Work', { value: null, source: 'server' }],
    ['no answer', null],
    ['a failed request', new Error('offline')],
  ]
  it.each(useless)('keeps the change on screen after %s, and does not ask in a loop', async (_name, answer) => {
    const page = openWork()
    page.acknowledge('title', 'Mine', { owner: { merge: undefined } })
    await page.reads[0]!.answer(answer)
    expect(page.shown.work?.title).toBe('Mine')
    expect(page.repainted).toEqual([])
    page.acknowledge('title', 'Mine again')
    page.shown.work = { ...page.shown.work! }
    await page.reads[1]!.answer(answer)
    expect(page.reads).toHaveLength(2)
  })

  it('stops a repair of two fields at the first request that fails', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    page.acknowledge('tags', 'mine')
    await page.reads[1]!.answer({ value: theirs, source: 'cache' })
    expect(page.reads).toHaveLength(2)
    expect(page.shown.work).toMatchObject({ title: 'Mine', tags: 'mine' })
  })

  it('tries a failed repair again with the next acknowledgement of any field', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    await page.reads[0]!.answer(new Error('offline'))
    page.acknowledge('tags', 'mine', { waits: false })
    expect(page.reads.map((read) => read.family)).toEqual(['title', 'title'])
    await page.reads[1]!.answer(server(theirs))
    expect(page.shown.work).toEqual({ id: 'W', title: 'Theirs', tags: 'mine', source: 'a' })
  })

  it('asks for nothing when the acknowledged change needs no repair', async () => {
    const page = openWork()
    expect(page.acknowledge('tags', 'mine', { waits: false })).toBe('unproven')
    page.shown.work = observe({ ...theirs }, at(1))
    expect(page.acknowledge('title', 'Mine', { order: at(5) })).toBe('apply')
    await settle()
    expect(page.reads).toEqual([])
    expect(page.shown.work?.title).toBe('Mine')
  })

  it('repairs a field once', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    await page.reads[0]!.answer(server(observe({ ...theirs }, at(3))))
    expect(page.acknowledge('tags', 'mine', { order: at(5) })).toBe('apply')
    await settle()
    expect(page.reads).toHaveLength(1)
    expect(page.shown.work).toMatchObject({ title: 'Theirs', tags: 'mine' })
  })

  it('takes the whole answer when the owner merges nothing', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine', { owner: { merge: undefined } })
    await page.reads[0]!.answer(server(theirs))
    expect(page.shown.work).toBe(theirs)
  })
})

describe('an open Work that changes while its repair is running', () => {
  it('asks again when another read replaced the Work, and keeps what that read brought', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    page.shown.work = { ...page.shown.work!, source: 'b' }
    await page.reads[0]!.answer(server(theirs))
    expect(page.shown.work.title).toBe('Mine')
    expect(page.reads).toHaveLength(2)
    await page.reads[1]!.answer(server(theirs))
    expect(page.shown.work).toEqual({ id: 'W', title: 'Theirs', tags: 'old', source: 'b' })
  })

  it('stops after three more requests when the Work is replaced each time', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    for (let index = 0; index < page.reads.length && index < 10; index += 1) {
      page.shown.work = { ...page.shown.work! }
      await page.reads[index]!.answer(server(theirs))
    }
    expect(page.reads).toHaveLength(4)
    expect(page.shown.work?.title).toBe('Mine')
  })

  it('leaves another Work, or none, as it is', async () => {
    const other: Work = { id: 'W2', title: 'Other', tags: 'x', source: 'x' }
    for (const next of [other, null]) {
      const page = openWork()
      page.acknowledge('title', 'Mine')
      page.shown.work = next
      await page.reads[0]!.answer(server(theirs))
      expect(page.shown.work).toBe(next)
      expect(page.reads).toHaveLength(1)
      expect(page.repainted).toEqual([])
    }
  })

  it('repairs only the Work that is open now', async () => {
    const page = openWork()
    page.acknowledge('title', 'Mine')
    page.shown.work = { id: 'W2', title: 'Other', tags: 'x', source: 'x' }
    page.acknowledge('tags', 'mine', { work: 'W2' })
    expect(page.reads.map((read) => read.family)).toEqual(['title', 'tags'])
    await page.reads[1]!.answer(server({ ...theirs, id: 'W2' }))
    expect(page.shown.work).toEqual({ id: 'W2', title: 'Other', tags: 'theirs', source: 'x' })
    expect(page.reads).toHaveLength(2)
  })
})
