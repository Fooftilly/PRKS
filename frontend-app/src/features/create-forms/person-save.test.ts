import { describe, expect, it } from 'vitest'
import { createPersonSaveGate } from './person-save'
import type { PersonPayload } from './submit'

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function modal(opening: string, hidden = false): HTMLElement {
  const el = document.createElement('div')
  el.id = 'person-modal'
  if (hidden) el.classList.add('hidden')
  el.dataset.prksOpenGeneration = opening
  return el
}

const payload: PersonPayload = {
  first_name: 'Ada',
  last_name: 'Lovelace',
  aliases: '',
  about: '',
  image_url: '',
  link_wikipedia: '',
  link_stanford_encyclopedia: '',
  link_iep: '',
  links_other: '',
  birth_date: '',
  death_date: '',
}

describe('person save gate', () => {
  it('lets a newer opening save and ignores the older close/navigation', async () => {
    const gate = createPersonSaveGate()
    const firstPending = deferred<{ entity_id: string } | null>()
    const secondPending = deferred<{ entity_id: string } | null>()
    const busy: boolean[] = []
    let creates = 0
    let finishes = 0
    let closed = 0
    const shell = modal('1')
    const deps = {
      modal: () => shell,
      isBusy: () => busy.at(-1) === true,
      setBusy: (busyState: boolean) => {
        busy.push(busyState)
      },
      readPayload: () => payload,
      createPerson: () => {
        creates += 1
        return creates === 1 ? firstPending.promise : secondPending.promise
      },
      alert: async () => {
        throw new Error('older completion must not alert')
      },
      afterCreate: async (_created: { entity_id?: string } | null, stillOpening: () => boolean) => {
        if (!stillOpening()) return
        finishes += 1
        closed += 1
      },
    }
    const first = gate.save(deps)
    await Promise.resolve()
    expect(creates).toBe(1)
    // Dismiss → reopen clears busy for the new draft (afterReset).
    busy.push(false)
    shell.dataset.prksOpenGeneration = '2'
    const second = gate.save(deps)
    await Promise.resolve()
    expect(creates).toBe(2)
    firstPending.resolve({ entity_id: 'P-OLD' })
    await first
    expect(finishes).toBe(0)
    expect(closed).toBe(0)
    expect(busy.at(-1)).toBe(true)
    secondPending.resolve({ entity_id: 'P-NEW' })
    await second
    expect(finishes).toBe(1)
    expect(busy.at(-1)).toBe(false)
  })

  it('does not closeModals when the Person shell was dismissed before create settles', async () => {
    const gate = createPersonSaveGate()
    const pending = deferred<{ entity_id: string } | null>()
    let busy = false
    let finishes = 0
    const shell = modal('1')
    const save = gate.save({
      modal: () => shell,
      isBusy: () => busy,
      setBusy: (next: boolean) => {
        busy = next
      },
      readPayload: () => payload,
      createPerson: () => pending.promise,
      alert: async () => {
        throw new Error('dismissed create must not alert')
      },
      afterCreate: async () => {
        finishes += 1
      },
    })
    await Promise.resolve()
    // Dismiss Person, then open another modal (generation unchanged).
    shell.classList.add('hidden')
    expect(busy).toBe(true)
    pending.resolve({ entity_id: 'P-1' })
    await save
    expect(finishes).toBe(0)
    // A dismissed opening keeps its busy flag; only the next opening's reset
    // clears it, so the gate itself must not.
    expect(busy).toBe(true)
  })

  it('creates once when save is clicked twice in the same opening', async () => {
    const gate = createPersonSaveGate()
    const pending = deferred<{ entity_id: string } | null>()
    let creates = 0
    let busy = false
    const shell = modal('1')
    const deps = {
      modal: () => shell,
      isBusy: () => busy,
      setBusy: (next: boolean) => {
        busy = next
      },
      readPayload: () => payload,
      createPerson: () => {
        creates += 1
        return pending.promise
      },
      alert: async () => {},
      afterCreate: async () => {},
    }
    const first = gate.save(deps)
    const second = gate.save(deps)
    expect(creates).toBe(1)
    pending.resolve({ entity_id: 'P-1' })
    await first
    await second
    expect(creates).toBe(1)
  })

  it('asks before a same-name create and keeps the draft when declined', async () => {
    const gate = createPersonSaveGate()
    const answer = deferred<boolean>()
    const asked: PersonPayload[] = []
    let creates = 0
    let finishes = 0
    let busy = false
    const shell = modal('1')
    const deps = {
      modal: () => shell,
      isBusy: () => busy,
      setBusy: (next: boolean) => {
        busy = next
      },
      readPayload: () => payload,
      confirmCreate: (person: PersonPayload) => {
        asked.push(person)
        return answer.promise
      },
      createPerson: async () => {
        creates += 1
        return { entity_id: 'P-1' }
      },
      alert: async () => {},
      afterCreate: async () => {
        finishes += 1
      },
    }
    const first = gate.save(deps)
    await gate.save(deps)
    expect(asked).toEqual([payload])
    expect(busy).toBe(true)
    answer.resolve(false)
    await first
    expect(creates).toBe(0)
    expect(finishes).toBe(0)
    expect(busy).toBe(false)

    await gate.save({ ...deps, confirmCreate: async () => true })
    expect(creates).toBe(1)
    expect(finishes).toBe(1)
  })

  it('writes nothing when the draft changes while the lookup runs', async () => {
    const gate = createPersonSaveGate()
    const answer = deferred<boolean>()
    let current: PersonPayload = { ...payload }
    let seen: (() => boolean) | null = null
    let creates = 0
    let busy = false
    const shell = modal('1')
    const deps = {
      modal: () => shell,
      isBusy: () => busy,
      setBusy: (next: boolean) => {
        busy = next
      },
      readPayload: () => current,
      confirmCreate: (_person: PersonPayload, stillApplies: () => boolean) => {
        seen = stillApplies
        return answer.promise
      },
      createPerson: async () => {
        creates += 1
        return { entity_id: 'P-1' }
      },
      alert: async () => {},
      afterCreate: async () => {},
    }
    const pending = gate.save(deps)
    expect(seen!()).toBe(true)
    current = { ...payload, about: 'Corrected' }
    expect(seen!()).toBe(false)
    answer.resolve(true)
    await pending
    expect(creates).toBe(0)
    expect(busy).toBe(false)
    expect(shell.classList.contains('hidden')).toBe(false)
  })

  it('writes nothing when the form is dismissed while the lookup runs', async () => {
    const gate = createPersonSaveGate()
    const answer = deferred<boolean>()
    let seen: (() => boolean) | null = null
    let creates = 0
    const shell = modal('1')
    const pending = gate.save({
      modal: () => shell,
      isBusy: () => false,
      setBusy: () => {},
      readPayload: () => payload,
      confirmCreate: (_person: PersonPayload, stillApplies: () => boolean) => {
        seen = stillApplies
        return answer.promise
      },
      createPerson: async () => {
        creates += 1
        return { entity_id: 'P-1' }
      },
      alert: async () => {},
      afterCreate: async () => {},
    })
    shell.classList.add('hidden')
    expect(seen!()).toBe(false)
    answer.resolve(true)
    await pending
    expect(creates).toBe(0)
  })

  it('opens the existing person the user picked, after the form is closed', async () => {
    const gate = createPersonSaveGate()
    const shell = modal('1')
    const opened: (string | undefined)[] = []
    await gate.save({
      modal: () => shell,
      isBusy: () => false,
      setBusy: () => {},
      readPayload: () => payload,
      confirmCreate: async (_person, _stillApplies, openExisting) => {
        openExisting('P-7')
        return false
      },
      createPerson: async () => {
        throw new Error('no person is created')
      },
      alert: async () => {},
      afterCreate: async (person, stillOpening) => {
        shell.classList.add('hidden')
        if (stillOpening()) opened.push(person?.entity_id)
      },
    })
    expect(opened).toEqual(['P-7'])
  })
})
