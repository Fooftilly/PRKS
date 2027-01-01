import { describe, expect, it } from 'vitest'
import {
  acknowledgeEditBase,
  advanceEditBase,
  awaitedEditOps,
  canStillSend,
  fieldAckOf,
  settleEditBase,
  newerEditBase,
  adoptFresh,
  applyOwnerAck,
  carryObservation,
  compareRevisions,
  decideAck,
  editBaseAfterRead,
  entityKey,
  isRevision,
  observe,
  observedOrder,
  orderBaseAfterRead,
  orderOf,
  overlay,
  pendingFor,
  pinEditBase,
  pinnedEdits,
  planAck,
  readBefore,
} from './reconcile'

const at = (sequence: number, fence: Record<string, unknown> = {}) =>
  ({ scope: 'prks-local-v2:test', epoch: '1', device: 'D', sequence, ...fence })

describe('revisions', () => {
  it('are non-negative safe integers', () => {
    expect(isRevision(0)).toBe(true)
    expect(isRevision(7)).toBe(true)
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3', null, undefined, NaN]) {
      expect(isRevision(bad)).toBe(false)
    }
  })

  it('compare numerically', () => {
    expect(compareRevisions(1, 2)).toBeLessThan(0)
    expect(compareRevisions(2, 2)).toBe(0)
    expect(compareRevisions(10, 9)).toBeGreaterThan(0)
    expect(() => compareRevisions(-1, 2)).toThrow(TypeError)
    expect(() => compareRevisions(1, 0.5)).toThrow('revisions are non-negative safe integers')
  })

  it('share the offline runtime entity key', () => {
    expect(entityKey('work', 'W-1')).toBe('work\u0000W-1')
  })
})

describe('decideAck with a held revision', () => {
  it('applies an equal or newer ACK', () => {
    expect(decideAck({ ackRevision: 3, heldRevision: 3 })).toBe('apply')
    expect(decideAck({ ackRevision: 4, heldRevision: 3 })).toBe('apply')
    expect(decideAck({ ackRevision: 1, heldRevision: 0 })).toBe('apply')
  })

  it('never lets an older ACK replace a newer value', () => {
    expect(decideAck({ ackRevision: 1, heldRevision: 2 })).toBe('superseded')
    // A held revision outranks agreement and read time.
    expect(decideAck({ ackRevision: 1, heldRevision: 2, agrees: true, observedOrder: at(1), operationOrder: at(5) }))
      .toBe('superseded')
  })

  it('treats a malformed held revision as no proof', () => {
    expect(decideAck({ ackRevision: 1, heldRevision: -4 })).toBe('unproven')
  })

  it('refuses an ACK without a revision', () => {
    expect(() => decideAck({ ackRevision: null })).toThrow(TypeError)
    expect(() => decideAck({ ackRevision: -1 })).toThrow('an ACK carries a revision')
  })
})

describe('decideAck without a held revision', () => {
  const created = at(5)

  it('applies when the value was read before the operation existed', () => {
    expect(decideAck({ ackRevision: 1, observedOrder: at(4), operationOrder: created })).toBe('apply')
  })

  it('is unproven when the value was read at or after the operation was created', () => {
    expect(decideAck({ ackRevision: 1, observedOrder: at(5), operationOrder: created })).toBe('unproven')
    expect(decideAck({ ackRevision: 1, observedOrder: at(6), operationOrder: created })).toBe('unproven')
  })

  it('is unproven when either order is unknown or malformed', () => {
    expect(decideAck({ ackRevision: 1, operationOrder: created })).toBe('unproven')
    expect(decideAck({ ackRevision: 1, observedOrder: at(4) })).toBe('unproven')
    for (const bad of [4, '4', null, { ...at(4), sequence: -1 }, { ...at(4), sequence: 1.5 },
      { ...at(4), device: '' }, { ...at(4), scope: undefined }]) {
      expect(decideAck({ ackRevision: 1, observedOrder: bad, operationOrder: created })).toBe('unproven')
    }
  })

  it('never compares across a scope, an epoch or a reset (#1473)', () => {
    for (const fence of [{ scope: 'other' }, { epoch: '2' }, { device: 'reset' }]) {
      expect(decideAck({ ackRevision: 1, observedOrder: at(4, fence), operationOrder: created })).toBe('unproven')
    }
  })

  it('takes no wall-clock time as proof (#1473)', () => {
    // A read stamped before the operation by a clock that later stepped back.
    expect(decideAck({ ackRevision: 1, observedOrder: Date.parse('2026-11-25T09:59:00Z'),
      operationOrder: '2026-11-25T10:00:00.000Z' })).toBe('unproven')
  })

  it('needs no proof when the value already shows the ACK', () => {
    expect(decideAck({ ackRevision: 1, observedOrder: at(6), operationOrder: created, agrees: true })).toBe('apply')
  })
})

describe('read orders', () => {
  it('keep only complete evidence', () => {
    expect(orderOf(at(3))).toEqual(at(3))
    expect(orderOf({ ...at(3), extra: true })).toEqual(at(3))
    expect(orderOf(null)).toBeNull()
    expect(orderOf({ ...at(3), epoch: 1 })).toBeNull()
    for (const empty of ['scope', 'epoch', 'device']) expect(orderOf(at(3, { [empty]: '' }))).toBeNull()
    expect(readBefore(at(2), at(3))).toBe(true)
    expect(readBefore(at(3), at(3))).toBe(false)
  })
})

describe('pending overlay', () => {
  const ops = [
    { op_id: 'b', sequence: 2, status: 'pending', target: 'x', add: 2 },
    { op_id: 'a', sequence: 1, status: 'syncing', target: 'x', add: 1 },
    { op_id: 'c', sequence: 3, status: 'acknowledged', target: 'x', add: 100 },
    { op_id: 'd', sequence: 4, status: 'conflict', target: 'y', add: 1000 },
    { op_id: 'e', sequence: 5, status: 'conflict', target: 'x', add: 3 },
  ]
  const onX = (op: { target: string }) => op.target === 'x'

  it('keeps unsettled operations for the target in queue order', () => {
    expect(pendingFor(ops, onX).map((op) => op.op_id)).toEqual(['a', 'b', 'e'])
    expect(pendingFor(ops, onX, 'b').map((op) => op.op_id)).toEqual(['a', 'e'])
    expect(pendingFor<(typeof ops)[number]>(null, onX)).toEqual([])
  })

  it('folds pending operations over the acknowledged base, oldest first', () => {
    const order: string[] = []
    const value = overlay(10, ops, onX, (sum, op) => {
      order.push(op.op_id)
      return sum * 10 + op.add
    })
    expect(order).toEqual(['a', 'b', 'e'])
    expect(value).toBe(((10 * 10 + 1) * 10 + 2) * 10 + 3)
  })

  it('keeps arrival order when sequences are missing', () => {
    const rows = ['d', 'c', 'b', 'a'].map((op_id) => ({ op_id, status: 'pending' }))
    expect(pendingFor(rows, () => true).map((op) => op.op_id)).toEqual(['d', 'c', 'b', 'a'])
  })
})

describe('observations', () => {
  it('belong to one object and survive only an explicit carry', () => {
    const read = observe({ id: 'W-1', tags: [] }, at(42))
    expect(observedOrder(read)).toEqual(at(42))
    const copied = { ...read, tags: ['T-1'] }
    expect(observedOrder(copied)).toBeNull()
    expect(observedOrder(carryObservation(read, copied))).toEqual(at(42))
    expect(observedOrder(null)).toBeNull()
    expect(observedOrder('x')).toBeNull()
    expect(observe(null, at(1))).toBeNull()
    expect(observe('x', at(1))).toBe('x')
    expect(carryObservation(read, 'y')).toBe('y')
    expect(carryObservation(read, null)).toBeNull()
    const untimed = observe({}, Date.now())
    expect(observedOrder(untimed)).toBeNull()
  })
})

describe('a value whose read order is known', () => {
  it('keeps that order when a later stamp or carry has none', () => {
    const work = observe({ id: 'W' }, at(4))
    expect(observedOrder(observe(work, null))).toEqual(at(4))
    expect(observedOrder(carryObservation({ id: 'other' }, work))).toEqual(at(4))
  })
})

describe('planAck', () => {
  const created = at(1000)

  it('lets a sibling revision prove an ACK superseded', () => {
    expect(planAck({ ackRevision: 1, heldRevision: 2, agrees: false, observedOrder: at(1), operationOrder: created }))
      .toBe('superseded')
  })

  it('never lets a sibling revision prove the value current', () => {
    // Options at revision 1 say "apply", but the detail was read after the op.
    expect(planAck({ ackRevision: 1, heldRevision: 1, observedOrder: at(1005), operationOrder: created }))
      .toBe('unproven')
    expect(planAck({ ackRevision: 1, heldRevision: 0, observedOrder: at(995), operationOrder: created }))
      .toBe('apply')
  })

  it('needs no write when the value already agrees', () => {
    expect(planAck({ ackRevision: 3, agrees: true })).toBe('unchanged')
  })
})

describe('adoptFresh', () => {
  it('adopts a server answer while the owner still holds the patched value', async () => {
    const held = { id: 'W' }
    let owner: unknown = held
    const adopted = await adoptFresh(async () => ({ value: { id: 'W', fresh: true }, source: 'server' }),
      () => owner, held, (value) => { owner = value })
    expect(adopted).toBe(true)
    expect(owner).toEqual({ id: 'W', fresh: true })
  })

  it('leaves an owner whose value changed meanwhile', async () => {
    const held = { id: 'W' }
    let owner: unknown = held
    const adopted = await adoptFresh(async () => {
      owner = { id: 'W', newer: true }
      return { value: { id: 'W', fresh: true }, source: 'server' }
    }, () => owner, held, (value) => { owner = value })
    expect(adopted).toBe(false)
    expect(owner).toEqual({ id: 'W', newer: true })
  })

  it('ignores cached, missing and failed reads', async () => {
    const held = {}
    const never = () => { throw new Error('must not adopt') }
    expect(await adoptFresh(async () => ({ value: {}, source: 'cache' }), () => held, held, never)).toBe(false)
    expect(await adoptFresh(async () => ({ value: null, source: 'server' }), () => held, held, never)).toBe(false)
    expect(await adoptFresh(async () => ({ value: undefined, source: 'server' }), () => held, held, never)).toBe(false)
    expect(await adoptFresh(async () => null, () => held, held, never)).toBe(false)
    expect(await adoptFresh(async () => { throw new Error('offline') }, () => held, held, never)).toBe(false)
  })
})

describe('applyOwnerAck', () => {
  type Work = { id: string; tags: string[] }
  function owner(initial: Work | null, fresh: Work | null = null) {
    const state = { value: initial as Work | null, reads: 0, adopted: 0 }
    const api = {
      get: () => state.value,
      set: (value: Work) => { state.value = value },
      agrees: (value: Work) => value.tags.includes('T'),
      patch: (value: Work) => ({ ...value, tags: [...value.tags, 'T'] }),
      read: async () => { state.reads += 1; return { value: fresh, source: 'server' } },
      adopted: () => { state.adopted += 1 },
    }
    return { state, api }
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('patches a value read before the operation and keeps its read order', () => {
    const { state, api } = owner(observe({ id: 'W', tags: [] }, at(10)))
    expect(applyOwnerAck({ ackRevision: 1, operationOrder: at(20) }, api)).toBe('apply')
    expect(state.value?.tags).toEqual(['T'])
    expect(observedOrder(state.value)).toEqual(at(10))
    expect(state.reads).toBe(0)
  })

  it('skips a superseded ACK and an agreeing value', () => {
    const a = owner(observe({ id: 'W', tags: [] }, at(10)))
    expect(applyOwnerAck({ ackRevision: 1, heldRevision: 2, operationOrder: at(20) }, a.api)).toBe('superseded')
    expect(a.state.value?.tags).toEqual([])
    const b = owner({ id: 'W', tags: ['T'] })
    expect(applyOwnerAck({ ackRevision: 1 }, b.api)).toBe('unchanged')
    expect(owner(null).api.get()).toBeNull()
    expect(applyOwnerAck({ ackRevision: 1 }, owner(null).api)).toBe('unchanged')
  })

  it('patches an unproven value, then lets the server read correct it', async () => {
    const newer = { id: 'W', tags: ['N'] }
    const { state, api } = owner({ id: 'W', tags: [] }, newer)
    expect(applyOwnerAck({ ackRevision: 1, operationOrder: at(20) }, api)).toBe('unproven')
    expect(state.value?.tags).toEqual(['T'])
    await flush()
    expect(state.reads).toBe(1)
    expect(state.value).toBe(newer)
    expect(state.adopted).toBe(1)
  })

  it('adopts only the merged part of the re-read, stamped with its read order', async () => {
    type Held = Work & { folder: string }
    const newer = observe({ id: 'W', tags: ['N'], folder: 'server' }, at(50))
    const state = { value: observe({ id: 'W', tags: [], folder: 'pending' } as Held, at(30)) as Held }
    const plan = applyOwnerAck<Held>({ ackRevision: 1, operationOrder: at(20) }, {
      get: () => state.value,
      set: (value) => { state.value = value },
      agrees: (value) => value.tags.includes('T'),
      patch: (value) => ({ ...value, tags: [...value.tags, 'T'] }),
      read: async () => ({ value: newer, source: 'server' }),
      merge: (held, fresh) => ({ ...held, tags: fresh.tags }),
    })
    expect(plan).toBe('unproven')
    await flush()
    expect(state.value).toEqual({ id: 'W', tags: ['N'], folder: 'pending' })
    expect(observedOrder(state.value)).toEqual(at(50))
  })
})

describe('edit-session bases', () => {
  const shown = { name: 'Group', description: 'old' }

  it('pins the revision read for each field the form shows', () => {
    const pinned = pinEditBase(shown, {
      name: { value: 'Group', revision: 3 },
      description: { value: 'old', revision: 0 },
    })
    expect(pinned).toEqual({ name: { value: 'Group', revision: 3 }, description: { value: 'old', revision: 0 } })
  })

  it('leaves a field unknown when the read already holds a newer value', () => {
    const pinned = pinEditBase(shown, {
      name: { value: 'Group', revision: 3 },
      description: { value: 'from another tab', revision: 1 },
      extra: { value: 'ignored', revision: 9 },
    })
    expect(pinned).toEqual({ name: { value: 'Group', revision: 3 }, description: null })
    expect(pinEditBase(shown, { name: { value: 'Group', revision: -1 } })).toEqual({ name: null, description: null })
    expect(pinEditBase(shown, null)).toBeNull()
  })

  it('pins an unsent edit of this device at the revision it was measured against', () => {
    const read = { name: { value: 'Group', revision: 3 }, description: { value: 'old', revision: 2 } }
    const showsPending = { name: 'Group', description: 'unsent' }
    expect(pinEditBase(showsPending, read, { description: { value: 'unsent', revision: 2 } })).toEqual({
      name: { value: 'Group', revision: 3 },
      description: { value: 'old', revision: 2, pending: 'unsent' },
    })
    expect(pinEditBase(showsPending, read, { description: { value: 'unsent', revision: 2, pendingOp: 'op-1' } })
      ?.description).toEqual({ value: 'old', revision: 2, pending: 'unsent', pendingOp: 'op-1' })
    // A read at a later revision holds another device's value, not the base
    // the unsent edit replaced.
    const newer = { ...read, description: { value: 'theirs', revision: 4 } }
    expect(pinEditBase(showsPending, newer, { description: { value: 'unsent', revision: 2 } })?.description).toBeNull()
    expect(pinEditBase(shown, read, { description: { value: 'unsent', revision: 2 } })?.description).toBeNull()
    expect(pinEditBase(shown, read, { description: 'malformed' })?.description).toBeNull()
  })

  it('moves a cached edit base only along this device\'s own acknowledged write', () => {
    const write = { value: 'mine', baseRevision: 2, ackRevision: 3 }
    expect(acknowledgeEditBase({ value: 'old', revision: 2 }, write)).toEqual({ value: 'mine', revision: 3 })
    // A read at the ACK revision comes back for the caller to stamp, whatever its text.
    expect(acknowledgeEditBase({ value: 'mine ', revision: 3 }, write)).toEqual({ value: 'mine ', revision: 3 })
    expect(acknowledgeEditBase({ value: 'mine', revision: 3, ackOp: 'op-1' }, write)).toBeUndefined()
    expect(acknowledgeEditBase({ value: 'later', revision: 5 }, write)).toBeUndefined()
    // Read at revision 1, written against 2: revision 2's value was never read here.
    expect(acknowledgeEditBase({ value: 'older', revision: 1 }, write)).toBeNull()
    expect(acknowledgeEditBase(null, write)).toBeNull()
  })

  it('keeps an acknowledged edit base newer than a late read', () => {
    const read = { value: 'read', revision: 2 }
    expect(newerEditBase({ value: 'mine', revision: 3 }, read)).toEqual({ value: 'mine', revision: 3 })
    expect(newerEditBase({ value: 'old', revision: 1 }, read)).toBe(read)
    expect(newerEditBase({ value: 'same', revision: 2 }, read)).toBe(read)
    // A read at the stamped revision keeps the stamp; a newer read drops it.
    expect(newerEditBase({ value: 'raw ', revision: 2, ackOp: 'op-1' }, read)).toEqual({ value: 'read', revision: 2, ackOp: 'op-1' })
    expect(newerEditBase({ value: 'mine', revision: 1, ackOp: 'op-1' }, read)).toBe(read)
    expect(newerEditBase(null, read)).toBe(read)
    expect(newerEditBase({ value: 'mine', revision: 3 }, null)).toBeNull()
  })

  it('merges a read into the cached edit-base snapshot of the same record', () => {
    const held = {
      argument_id: 'A',
      fields: { name: { value: 'acked', revision: 4 }, kind: { value: 'k', revision: 1 }, gone: { value: 'x', revision: 1 } },
      lists: { sources: { value: '[]', revision: 2 } },
    }
    const read = {
      fields: { name: { value: 'late', revision: 3 }, kind: { value: 'k2', revision: 2 }, main_text: null },
      lists: { sources: null, targets: { value: '[]', revision: 1 } },
    }
    expect(editBaseAfterRead(held, 'argument_id', 'A', read)).toEqual({
      argument_id: 'A',
      // A late read does not roll back an acknowledged pair; a newer read replaces an older one.
      fields: { name: { value: 'acked', revision: 4 }, kind: { value: 'k2', revision: 2 }, main_text: null },
      // A name the read does not hold keeps its pair.
      lists: { sources: { value: '[]', revision: 2 }, targets: { value: '[]', revision: 1 } },
    })
    // Another record's snapshot, or none, is not merged from.
    expect(editBaseAfterRead({ ...held, argument_id: 'B' }, 'argument_id', 'A', read).fields).toEqual(
      { name: { value: 'late', revision: 3 }, kind: { value: 'k2', revision: 2 }, main_text: null })
    expect(editBaseAfterRead(null, 'group_id', 'G', { fields: { name: null } })).toEqual(
      { group_id: 'G', fields: { name: null } })
  })

  it('keeps a newer cached order base than the one read', () => {
    const read = { work_ids: ['W1', 'W2'], revision: 3 }
    expect(orderBaseAfterRead({ playlist_id: 'L', work_ids: ['W2'], revision: 4 }, 'L', read))
      .toEqual({ playlist_id: 'L', work_ids: ['W2'], revision: 4 })
    expect(orderBaseAfterRead({ playlist_id: 'L', work_ids: ['W2'], revision: 3 }, 'L', read))
      .toEqual({ playlist_id: 'L', work_ids: ['W1', 'W2'], revision: 3 })
    expect(orderBaseAfterRead({ playlist_id: 'M', work_ids: [], revision: 9 }, 'L', read).revision).toBe(3)
    expect(orderBaseAfterRead({ playlist_id: 'L', revision: 9 }, 'L', read).revision).toBe(3)
    expect(orderBaseAfterRead(null, 'L', read)).toEqual({ playlist_id: 'L', work_ids: ['W1', 'W2'], revision: 3 })
    // Reordering the cached Playlist leaves the read as the server gave it.
    orderBaseAfterRead(null, 'L', read).work_ids.reverse()
    expect(read.work_ids).toEqual(['W1', 'W2'])
  })

  it('pins an unsent edit the read already holds at the read revision', () => {
    // The edit was acknowledged while the opening read was in flight: the
    // read holds it at revision 4, the queued row still says base 3.
    const read = { name: { value: 'Group', revision: 3 }, description: { value: 'unsent', revision: 4 } }
    const showsPending = { name: 'Group', description: 'unsent' }
    expect(pinEditBase(showsPending, read, { description: { value: 'unsent', revision: 3 } })?.description).toEqual({
      value: 'unsent',
      revision: 4,
    })
  })

  it('names the unsent edit a read already holds, so the form may replace it', () => {
    const read = { name: { value: 'Group', revision: 3 }, description: { value: 'unsent', revision: 4 } }
    const showsPending = { name: 'Group', description: 'unsent' }
    expect(
      pinEditBase(showsPending, read, { description: { value: 'unsent', revision: 3, pendingOp: 'op-1' } })?.description,
    ).toEqual({ value: 'unsent', revision: 4, pendingOp: 'op-1' })
  })

  it('sends changed fields against the pinned revision, never a newer one', () => {
    const pinned = { name: { value: 'Group', revision: 3 }, description: { value: 'old', revision: 0 } }
    expect(pinnedEdits(shown, { name: 'Group', description: 'mine' }, pinned)).toEqual({
      changes: { description: 'mine' },
      base: pinned,
      unknown: [],
    })
  })

  it('advances the pin to the edits this session queued', () => {
    const pinned = {
      name: { value: 'A', revision: 3 },
      about: { value: 'x', revision: 1, pending: 'y', pendingOp: 'op-y' },
      image_url: { value: 'u', revision: 2, pending: 'v', pendingOp: 'op-v' },
      aliases: null,
    }
    const next = advanceEditBase(pinned, { name: 'B', about: 'z', image_url: 'u', aliases: 'q' }, [
      { op_id: 'op-b', base_revision: 3, payload: { field: 'name', value: 'B' } },
      { op_id: 'op-z', base_revision: 4, payload: { field: 'about', value: 'z' } },
    ])
    expect(next).toEqual({
      name: { value: 'A', revision: 3, pending: 'B', pendingOp: 'op-b' },
      about: { value: 'y', revision: 4, pending: 'z', pendingOp: 'op-z' },
      image_url: { value: 'u', revision: 2 },
      aliases: null,
    })
    expect(pinned.name).toEqual({ value: 'A', revision: 3 })
  })

  it('keeps the pin of the fields a Save did not change', () => {
    const pinned = { name: { value: 'A', revision: 3 }, about: { value: 'x', revision: 1 } }
    const next = advanceEditBase(pinned, { name: 'B' }, [
      { op_id: 'op-b', base_revision: 3, payload: { field: 'name', value: 'B' } },
    ])
    expect(next.about).toEqual({ value: 'x', revision: 1 })
  })

  it('forgets a base that a Save cannot pair with a server revision', () => {
    const pinned = { name: { value: 'A', revision: 3 } }
    const saved = (changes: Record<string, string>, base_revision?: number) => advanceEditBase(pinned, changes,
      base_revision === undefined ? [] : [{ op_id: 'op-1', base_revision, payload: { field: 'name', value: 'B' } }])
    // Nothing was queued, yet the text is not the base.
    expect(saved({ name: 'B' })).toEqual({ name: null })
    // The write is measured from a revision whose text this form never held.
    expect(saved({ name: 'B' }, 7)).toEqual({ name: null })
    expect(advanceEditBase({ name: { value: 'A', revision: 3, pending: 'Y' } }, { name: 'B' },
      [{ op_id: 'op-1', base_revision: -1, payload: { field: 'name', value: 'B' } }])).toEqual({ name: null })
    expect(advanceEditBase({}, { name: 'B' }, [])).toEqual({ name: null })
  })

  it('shows no unsent edit when a Save wrote the text its base already has', () => {
    const pinned = { name: { value: 'A', revision: 3, pending: 'B', pendingOp: 'op-b' } }
    // `op-b` was acknowledged at revision 4, so its text is the base of this write.
    expect(advanceEditBase(pinned, { name: 'B' },
      [{ op_id: 'op-c', base_revision: 4, payload: { field: 'name', value: 'B' } }]))
      .toStrictEqual({ name: { value: 'B', revision: 4, pendingOp: 'op-c' } })
  })

  it('takes no acknowledgement from an event that carries none', () => {
    const op = { op_id: 'op-b', operation: 'SET_X', entity_id: 7, payload: { value: 'B' } }
    const acknowledged = { server_revision: 4 }
    for (const event of [null, undefined, {}, { op }, { acknowledged }, { relayed: {} },
      { acknowledged, op: { ...op, op_id: 9 } }]) {
      expect(fieldAckOf(event, 'SET_X')).toBeNull()
    }
    // A cleared field and a missing record id read as empty text.
    expect(fieldAckOf({ acknowledged, op: { op_id: 'op-b', operation: 'SET_X' } }, 'SET_X'))
      .toEqual({ op_id: 'op-b', entity_id: '', server_revision: 4, value: '' })
  })

  it('waits only for the edits the form shows and the pin could not pair', () => {
    const pinned = { a: { value: 'A', revision: 1 }, b: null, c: null, d: null }
    const pending = {
      a: { value: 'A', pendingOp: 'op-a' },
      b: { value: '', pendingOp: 'op-b' },
      c: { value: 'C' },
    }
    expect(awaitedEditOps({ a: 'A', b: null, c: 'C', d: 'D' }, pinned, pending)).toStrictEqual({ b: 'op-b' })
    expect(awaitedEditOps({ b: 'B' }, { b: null }, null)).toStrictEqual({})
  })

  it('settles nothing for an unknown base when no edit is awaited', () => {
    const pinned = { name: null }
    expect(settleEditBase(pinned, [{ op_id: 'op-a', entity_id: '7', server_revision: 4, value: 'A' }])).toBe(pinned)
  })

  it('settles only the pin\'s own acknowledged writes', () => {
    const op = { op_id: 'op-b', operation: 'SET_X', entity_id: 7, payload: { field: 'name', value: 'B' } }
    const own = fieldAckOf({ relayed: { acknowledged: { server_revision: 4 }, op } }, 'SET_X')
    expect(own).toEqual({ op_id: 'op-b', entity_id: '7', server_revision: 4, value: 'B' })
    expect(fieldAckOf({ acknowledged: { server_revision: 4 }, op }, 'SET_Y')).toBeNull()
    expect(fieldAckOf({ acknowledged: { server_revision: 'x' }, op }, 'SET_X')).toBeNull()
    const pinned = {
      name: { value: 'A', revision: 3, pending: 'B', pendingOp: 'op-b' },
      about: { value: 'x', revision: 1 },
    }
    const other = { op_id: 'op-z', entity_id: '7', server_revision: 9, value: 'Z' }
    expect(settleEditBase(pinned, [other, own!])).toEqual({
      name: { value: 'B', revision: 4 },
      about: { value: 'x', revision: 1 },
    })
    expect(settleEditBase(pinned, [other])).toBe(pinned)
  })

  it('settles a shown edit the read holds in another spelling once its ACK arrives', () => {
    const shown = { aliases: 'Alpha,Beta', about: 'Mine' }
    const read = { aliases: { value: 'Alpha, Beta', revision: 4 }, about: { value: 'Theirs', revision: 5 } }
    const pending = {
      aliases: { value: 'Alpha,Beta', revision: 3, pendingOp: 'op-a' },
      about: { value: 'Other tab', revision: 4, pendingOp: 'op-o' },
    }
    const pinned = pinEditBase(shown, read, pending)!
    expect(pinned).toEqual({ aliases: null, about: null })
    const awaiting = awaitedEditOps(shown, pinned, pending)
    expect(awaiting).toEqual({ aliases: 'op-a' })
    const acks = [
      { op_id: 'op-a', entity_id: '7', server_revision: 4, value: 'Alpha,Beta' },
      { op_id: 'op-o', entity_id: '7', server_revision: 5, value: 'Other tab' },
    ]
    expect(settleEditBase(pinned, acks, awaiting)).toEqual({
      aliases: { value: 'Alpha,Beta', revision: 4 },
      about: null,
    })
    expect(settleEditBase(pinned, acks.slice(1), awaiting)).toBe(pinned)
  })

  it('refuses a changed field whose base is unknown, but not an untouched one', () => {
    const pinned = { name: { value: 'Group', revision: 3 }, description: null }
    expect(pinnedEdits(shown, { name: 'Renamed', description: 'old' }, pinned).unknown).toEqual([])
    expect(pinnedEdits(shown, { name: 'Group', description: 'mine' }, pinned).unknown).toEqual(['description'])
    expect(pinnedEdits(shown, {}, pinned).changes).toEqual({})
  })
})

describe('canStillSend', () => {
  const answer = (...rows: { op_id: string; status: string; depends_on?: string[]; server_result?: unknown }[]) =>
    canStillSend(rows[0], new Map(rows.map((row) => [row.op_id, row])))

  it('follows every prerequisite to a row that is unsent, in flight or applied', () => {
    expect(answer({ op_id: 'a', status: 'pending' })).toBe(true)
    expect(answer({ op_id: 'a', status: 'syncing', depends_on: ['b'] }, { op_id: 'b', status: 'acknowledged' })).toBe(true)
    expect(answer({ op_id: 'a', status: 'conflict' })).toBe(false)
    expect(answer({ op_id: 'a', status: 'pending', depends_on: ['b'] })).toBe(false)
    expect(answer({ op_id: 'a', status: 'pending', depends_on: ['b'] }, { op_id: 'b', status: 'conflict' })).toBe(false)
    expect(answer({ op_id: 'a', status: 'pending', depends_on: ['b'] },
      { op_id: 'b', status: 'acknowledged', server_result: { code: 'REFUSED' } })).toBe(false)
  })

  it('accepts a prerequisite reached by two paths, and refuses a cycle', () => {
    expect(answer({ op_id: 'a', status: 'pending', depends_on: ['b', 'c'] },
      { op_id: 'b', status: 'pending', depends_on: ['d'] }, { op_id: 'c', status: 'pending', depends_on: ['d'] },
      { op_id: 'd', status: 'pending' })).toBe(true)
    expect(answer({ op_id: 'a', status: 'pending', depends_on: ['b'] },
      { op_id: 'b', status: 'pending', depends_on: ['a'] })).toBe(false)
  })
})
