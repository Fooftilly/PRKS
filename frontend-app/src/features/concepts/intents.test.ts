import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ModalHost from '../../modal/ModalHost.vue'
import { browserConceptIntents, changedAliasesNotice, changedElsewhereNotice, changedNameNotice } from './intents'
import type { ConceptAliasesEdit, ConceptDefinitionEdit, ConceptDetail } from './types'

const hosts: Array<{ unmount: () => void }> = []

afterEach(() => {
  for (const wrapper of hosts.splice(0)) wrapper.unmount()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksConfirmDestructive
  delete window.prksAlertDialog
  delete window.prksPromptTextDialog
  delete window.deleteConcept
  delete window.prksNavigate
  delete window.prksTabContextOwnsEntityRoute
  delete window.prksCreateConceptFlow
  delete window.updateConcept
  delete window.prksBeginConceptDefinitionEdit
  delete window.prksBeginConceptAliasesEdit
  delete window.putConceptAliases
  delete window.changeConceptParents
  delete window.fetchConceptMentionCount
  delete window.fetchConceptParentChoices
  delete window.prksOpenResearchPicker
  delete window.prksIsModalConfirmOpen
  delete window.prksModalHost
})

function editSession(value: string, revision: number, opId: string | null = null): ConceptDefinitionEdit {
  return {
    concept_id: 'C1',
    value,
    base: { description: { value, revision } },
    expected: { description: opId },
  }
}

function aliasSession(name: string, aliases: string[], revision: number): ConceptAliasesEdit {
  return {
    concept_id: 'C1', name, value: aliases,
    base: { identity: { name, aliases: [...aliases], revision } },
    expected: { identity: null },
  }
}

function changedElsewhereError(): Error {
  const err = new Error('changed') as Error & { code?: string }
  err.code = 'changed_elsewhere'
  return err
}

function concept(partial?: Partial<ConceptDetail>): ConceptDetail {
  return {
    id: 'C1',
    name: 'One',
    description: '',
    aliases: [],
    parents: [],
    children: [],
    mentions: [],
    mention_count: 0,
    subconcept_count: 0,
    ...partial,
  }
}

describe('browserConceptIntents', () => {
  it('does not delete when the destructive confirm helper is missing', async () => {
    const deleteConcept = vi.fn()
    window.deleteConcept = deleteConcept
    const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 1)
    await intents.remove(concept())
    expect(deleteConcept).not.toHaveBeenCalled()
  })

  it('explains why a mentioned Concept cannot be deleted, and does not ask', async () => {
    const confirm = vi.fn(async () => true)
    window.prksConfirmDestructive = confirm
    window.deleteConcept = vi.fn()
    const alert = vi.fn(async (_opts: { title: string; message: string }) => {})
    window.prksAlertDialog = alert
    await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 2).remove(concept({ mention_count: 2 }))
    expect(alert.mock.calls[0]![0].title).toBe('Cannot delete Concept')
    expect(alert.mock.calls[0]![0].message).toContain('still mention this Concept 2 times')
    expect(confirm).not.toHaveBeenCalled()
    expect(window.deleteConcept).not.toHaveBeenCalled()
  })

  it('counts the mentions again before it answers, as the page can be old', async () => {
    const owner = { tabId: 't1', isCurrent: () => true }
    const confirm = vi.fn(async () => false)
    window.prksConfirmDestructive = confirm
    const alert = vi.fn(async () => {})
    window.prksAlertDialog = alert
    window.prksNavigate = vi.fn()
    window.fetchConceptMentionCount = vi.fn(async () => 0)
    await browserConceptIntents(owner, 1).remove(concept({ mention_count: 2 }))
    expect([confirm.mock.calls.length, alert.mock.calls.length]).toEqual([1, 0])
    window.fetchConceptMentionCount = vi.fn(async () => 1)
    await browserConceptIntents(owner, 1).remove(concept())
    expect([confirm.mock.calls.length, alert.mock.calls.length]).toEqual([1, 1])
    expect(window.prksNavigate).toHaveBeenCalledWith('#/concepts/C1', { replace: true, tabId: 't1' })
  })

  it('says what a delete does to the subconcepts', async () => {
    const confirm = vi.fn(async (_opts: { message: string }) => false)
    window.prksConfirmDestructive = confirm as unknown as typeof window.prksConfirmDestructive
    const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 2)
    await intents.remove(concept({ children: [{ id: 'C2', name: 'Two' }] }))
    expect(confirm.mock.calls[0]![0].message).toContain('1 subconcept stays')
    await intents.remove(concept())
    expect(confirm.mock.calls[1]![0].message).not.toContain('subconcept')
  })

  describe('parents', () => {
    type Picker = Parameters<NonNullable<typeof window.prksOpenResearchPicker>>[0]
    function setup(change = vi.fn(async (..._args: unknown[]) => ({}))) {
      window.changeConceptParents = change
      window.fetchConceptParentChoices = vi.fn(async () => [{ id: 'C2', name: 'Two', aliases: ['Zwei'] }])
      window.prksNavigate = vi.fn()
      window.prksAlertDialog = vi.fn(async () => {})
      return change
    }
    const owner = { tabId: 't1', isCurrent: () => true }

    it('adds the picked Concept, found by name or alias', async () => {
      const change = setup()
      let picker: Picker | null = null
      window.prksOpenResearchPicker = opts => { picker = opts; opts.onPick('C2') }
      await browserConceptIntents(owner, 1).addParent(concept())
      expect(picker!.items()).toEqual([{ id: 'C2', label: 'Two', kind: '', pickType: 'concept', haystack: 'Zwei' }])
      expect(change).toHaveBeenCalledWith('C1', { add: 'C2' })
      expect(window.prksNavigate).toHaveBeenCalledWith('#/concepts/C1', { replace: true, tabId: 't1' })
    })

    it('changes nothing when the picker closes, and gives the focus back', async () => {
      const change = setup()
      const opener = document.body.appendChild(document.createElement('button'))
      opener.focus()
      window.prksOpenResearchPicker = opts => { opener.blur(); opts.onClose?.() }
      await browserConceptIntents(owner, 1).addParent(concept())
      expect(change).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(opener)
      opener.remove()
    })

    it("does not open over another pane's dialog", async () => {
      setup()
      window.prksIsModalConfirmOpen = () => true
      window.prksOpenResearchPicker = vi.fn()
      await browserConceptIntents(owner, 1).addParent(concept())
      expect(window.prksOpenResearchPicker).not.toHaveBeenCalled()
    })

    it('removes one parent', async () => {
      const change = setup()
      await browserConceptIntents(owner, 1).removeParent(concept(), 'C2')
      expect(change).toHaveBeenCalledWith('C1', { remove: 'C2' })
    })

    it('reports a change that was not saved', async () => {
      setup(vi.fn(async () => { throw new Error('busy') }))
      await browserConceptIntents(owner, 1).removeParent(concept(), 'C2')
      expect(window.prksAlertDialog).toHaveBeenCalledWith({ title: 'Could not save these parents', message: 'busy' })
      expect(window.prksNavigate).not.toHaveBeenCalled()
    })
  })

  it('does not navigate after mutation when the owner generation is stale', async () => {
    window.prksConfirmDestructive = vi.fn(async () => true)
    window.deleteConcept = vi.fn(async () => undefined)
    const navigate = vi.fn()
    window.prksNavigate = navigate
    window.prksTabContextOwnsEntityRoute = () => false
    const intents = browserConceptIntents(
      { tabId: 't1', isCurrent: () => false },
      3,
    )
    await intents.remove(concept())
    expect(window.deleteConcept).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('passes owning tab context into createConceptFlow', async () => {
    const flow = vi.fn(async () => null)
    window.prksCreateConceptFlow = flow
    const owner = { tabId: 'secondary', isCurrent: (g: number) => g === 9 }
    const intents = browserConceptIntents(owner, 9)
    await intents.create('Fresh')
    expect(flow).toHaveBeenCalledWith('Fresh', {
      tabId: 'secondary',
      generation: 9,
      isCurrent: expect.any(Function),
    })
  })

  it('fails closed when updateConcept is missing after an edit prompt', async () => {
    window.prksPromptTextDialog = vi.fn(async () => 'Updated definition')
    window.prksBeginConceptDefinitionEdit = vi.fn(async () => editSession('old', 1))
    window.prksTabContextOwnsEntityRoute = () => true
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const alerts: Array<{ title: string; message: string }> = []
    window.prksAlertDialog = vi.fn(async (opts) => {
      alerts.push(opts)
    })
    delete window.updateConcept
    const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 4)
    await intents.editDefinition(concept({ description: 'old' }))
    expect(navigate).not.toHaveBeenCalled()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.title).toBe('Could not save the definition')
    expect(alerts[0]?.message).toContain('updateConcept is unavailable')
  })

  it('fails closed when deleteConcept is missing after confirm', async () => {
    window.prksConfirmDestructive = vi.fn(async () => true)
    delete window.deleteConcept
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const alerts: Array<{ title: string; message: string }> = []
    window.prksAlertDialog = vi.fn(async (opts) => {
      alerts.push(opts)
    })
    const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 5)
    await intents.remove(concept())
    expect(navigate).not.toHaveBeenCalled()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.title).toBe('Cannot delete Concept')
    expect(alerts[0]?.message).toContain('deleteConcept is unavailable')
  })

  describe('rename', () => {
    it('opens on the pinned name, not stale painted route data, and saves against it', async () => {
      const session = aliasSession('Current', ['alias-A'], 2)
      window.prksBeginConceptAliasesEdit = vi.fn(async () => session)
      const prompts: Array<{ defaultValue?: string }> = []
      window.prksPromptTextDialog = vi.fn(async opts => {
        prompts.push(opts)
        return '  Renamed  '
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const update = vi.fn(async () => ({ id: 'C1' }))
      window.updateConcept = update
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 6)
        .rename(concept({ name: 'stale-painted' }))
      expect(prompts[0]?.defaultValue).toBe('Current')
      expect(update).toHaveBeenCalledWith('C1', { name: 'Renamed' }, { identityEdit: session })
    })

    it('retains the typed name and shows the newer name after another device renamed it', async () => {
      const old = aliasSession('Original', [], 0)
      const renamed = aliasSession('Elsewhere', ['Original'], 1)
      window.prksBeginConceptAliasesEdit = vi.fn()
        .mockResolvedValueOnce(old).mockResolvedValueOnce(renamed)
      const prompts: Array<{ defaultValue?: string; message?: string }> = []
      window.prksPromptTextDialog = vi.fn(async opts => {
        prompts.push(opts)
        return 'Mine'
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const update = vi.fn().mockRejectedValueOnce(changedElsewhereError())
        .mockResolvedValueOnce({ id: 'C1' })
      window.updateConcept = update
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 7).rename(concept())
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.defaultValue).toBe('Mine')
      expect(prompts[1]?.message).toContain('Elsewhere')
      expect(prompts[1]?.message).toBe(changedNameNotice(old, renamed))
      expect(prompts[1]?.message).toContain('this concept name and its aliases changed')
      expect(update).toHaveBeenNthCalledWith(1, 'C1', { name: 'Mine' }, { identityEdit: old })
      expect(update).toHaveBeenNthCalledWith(2, 'C1', { name: 'Mine' }, { identityEdit: renamed })
    })
  })

  describe('one prompt at a time per route owner', () => {
    it('ignores a second Rename while the first is still open', async () => {
      const session = aliasSession('One', [], 0)
      let release: (value: string | null) => void = () => {}
      window.prksBeginConceptAliasesEdit = vi.fn(async () => session)
      window.prksPromptTextDialog = vi.fn(() => new Promise<string | null>(resolve => { release = resolve }))
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      window.updateConcept = vi.fn(async () => ({ id: 'C1' }))
      const owner = { tabId: 't1', isCurrent: () => true }
      const first = browserConceptIntents(owner, 10).rename(concept())
      const second = browserConceptIntents(owner, 10).rename(concept())
      await second
      await vi.waitFor(() => expect(window.prksPromptTextDialog).toHaveBeenCalledTimes(1))
      release('Renamed')
      await first
      expect(window.prksBeginConceptAliasesEdit).toHaveBeenCalledTimes(1)
      expect(window.updateConcept).toHaveBeenCalledTimes(1)
      /* Settled: the next Rename opens again. */
      window.prksPromptTextDialog = vi.fn(async () => null)
      await browserConceptIntents(owner, 10).rename(concept())
      expect(window.prksPromptTextDialog).toHaveBeenCalledTimes(1)
    })
  })

  describe('one Concept dialog at a time per route owner, of any kind', () => {
    type Kind = 'rename' | 'editDefinition' | 'editAliases' | 'addParent' | 'remove' | 'create'
    const run = (owner: object, kind: Kind) => {
      const intents = browserConceptIntents(owner, 10)
      return kind === 'create' ? intents.create() : intents[kind](concept())
    }
    /* Each dialog stays open until the test closes it; reads wait too. */
    function harness() {
      let open = 0
      let most = 0
      const closers: Array<() => void> = []
      const reads: Array<() => void> = []
      const dialog = <T>(answer: T) => vi.fn(() => {
        open += 1
        most = Math.max(most, open)
        return new Promise<T>(resolve => closers.push(() => { open -= 1; resolve(answer) }))
      })
      const deferred = <T>(value: T) => vi.fn(() => new Promise<T>(resolve => reads.push(() => resolve(value))))
      window.prksPromptTextDialog = dialog<string | null>(null)
      window.prksConfirmDestructive = dialog(false)
      window.prksCreateConceptFlow = dialog(null)
      window.prksBeginConceptAliasesEdit = deferred(aliasSession('One', [], 0))
      window.prksBeginConceptDefinitionEdit = deferred(editSession('', 0))
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      window.fetchConceptParentChoices = deferred([])
      window.prksOpenResearchPicker = vi.fn(opts => {
        open += 1
        most = Math.max(most, open)
        closers.push(() => { open -= 1; opts.onClose?.() })
      })
      return {
        most: () => most,
        opened: () => [window.prksPromptTextDialog, window.prksConfirmDestructive, window.prksCreateConceptFlow,
          window.prksOpenResearchPicker]
          .reduce((n, fn) => n + (fn as ReturnType<typeof vi.fn>).mock.calls.length, 0),
        async settle() {
          for (let i = 0; i < 20; i += 1) {
            reads.splice(0).forEach(go => go())
            closers.splice(0).forEach(close => close())
            await Promise.resolve()
            await new Promise(resolve => setTimeout(resolve, 0))
          }
        },
      }
    }
    const delayed: Kind[] = ['rename', 'editDefinition', 'editAliases', 'addParent']
    const others: Kind[] = [...delayed, 'remove', 'create']
    for (const first of delayed) {
      for (const second of others) {
        it(`${first} waiting on its read keeps ${second} from opening a dialog it would displace`, async () => {
          const h = harness()
          const owner = { tabId: 't1', isCurrent: () => true }
          const pending = run(owner, first)
          const other = run(owner, second)
          await new Promise(resolve => setTimeout(resolve, 0))
          /* The second click opened nothing, so the delayed prompt displaces no draft. */
          expect(h.opened()).toBe(0)
          await h.settle()
          await Promise.all([pending, other])
          expect(h.opened()).toBe(1)
          expect(h.most()).toBe(1)
          /* Settled: another kind opens again. */
          const next = run(owner, second)
          await h.settle()
          await next
          expect(h.opened()).toBe(2)
        })
      }
    }
  })

  describe('a delayed Concept dialog in one pane never displaces a dialog in another', () => {
    /* The real modal host, bridged as ui.js bridges it: one confirm or prompt
     * for every mounted pane, and a new one displaces the open one. */
    function installHost() {
      const wrapper = mount(ModalHost, { attachTo: document.body })
      hosts.push(wrapper)
      const host = window.prksModalHost!
      window.prksPromptTextDialog = vi.fn(opts => host.prompt(opts))
      window.prksConfirmDestructive = vi.fn(opts => host.confirm({ ...opts, danger: true }))
      window.prksAlertDialog = vi.fn(async opts => { await host.confirm({ ...opts, alertOnly: true }) })
      window.prksIsModalConfirmOpen = () => host.isConfirmOpen()
    }
    const otherPrompt = () => window.prksPromptTextDialog!({ title: 'Another pane' })
    async function type(value: string) {
      await nextTick()
      const field = document.querySelector('#prks-modal-confirm input, #prks-modal-confirm textarea') as HTMLInputElement
      field.value = value
      field.dispatchEvent(new Event('input'))
      await nextTick()
    }
    const shown = () => document.getElementById('prks-modal-confirm-title')?.textContent
    const ok = () => (document.getElementById('prks-modal-confirm-ok') as HTMLElement).click()
    const flush = () => new Promise(resolve => setTimeout(resolve, 0))
    /* Ownership is each pane's own: no route stub, so ownsDetail asks the
     * owner whether its generation is current. */
    const live = new Set<string>()
    const pane = (tabId: string) => {
      live.add(tabId)
      return { tabId, isCurrent: () => live.has(tabId) }
    }

    type Delayed = 'rename' | 'editDefinition' | 'editAliases'
    const reads: Record<Delayed, 'prksBeginConceptAliasesEdit' | 'prksBeginConceptDefinitionEdit'> = {
      rename: 'prksBeginConceptAliasesEdit',
      editDefinition: 'prksBeginConceptDefinitionEdit',
      editAliases: 'prksBeginConceptAliasesEdit',
    }
    const answers = {
      prompt: (kind: Delayed) => (kind === 'editDefinition' ? editSession('', 0) : aliasSession('One', [], 0)),
      alert: () => null,
    }
    for (const kind of ['rename', 'editDefinition', 'editAliases'] as Delayed[]) {
      for (const outcome of ['prompt', 'alert'] as const) {
        it(`${kind} in pane A whose read ends in a ${outcome} keeps pane B's draft`, async () => {
          installHost()
          let answer: (value: unknown) => void = () => {}
          window[reads[kind]] = vi.fn(() => new Promise(resolve => { answer = resolve })) as never
          window.prksNavigate = vi.fn()
          const paneA = pane('a')
          const delayed = browserConceptIntents(paneA, 1)[kind](concept({ id: 'A' }))
          const other = otherPrompt()
          await type('P2')
          answer(answers[outcome](kind))
          await flush()
          await nextTick()
          /* Pane B's prompt is still the one shown, with its draft. */
          expect(shown()).toBe('Another pane')
          ok()
          await expect(other).resolves.toBe('P2')
          if (outcome === 'alert') {
            /* The failure is not lost: it shows once B's dialog closed. */
            await vi.waitFor(() => expect(shown()).toMatch(/^Could not/))
            ok()
          }
          await delayed
        })
      }
    }

    /* A submitted edit whose write fails while pane B has a dialog open keeps
     * its outcome: the failure, or the draft again after a conflict, shows
     * once B's dialog closed, and B's draft is saved. */
    const editors: Record<Delayed, {
      write: 'updateConcept' | 'putConceptAliases'
      title: string
      failure: string
      session: () => unknown
    }> = {
      rename: { write: 'updateConcept', title: 'Rename Concept', failure: 'Could not rename',
        session: () => aliasSession('One', [], 0) },
      editDefinition: { write: 'updateConcept', title: 'Definition', failure: 'Could not save the definition',
        session: () => editSession('', 0) },
      editAliases: { write: 'putConceptAliases', title: 'Search keys / aliases',
        failure: 'Could not save these aliases', session: () => aliasSession('One', [], 0) },
    }
    const field = () =>
      (document.querySelector('#prks-modal-confirm input, #prks-modal-confirm textarea') as HTMLInputElement).value
    for (const kind of ['rename', 'editDefinition', 'editAliases'] as Delayed[]) {
      for (const failure of ['fails', 'changed elsewhere'] as const) {
        it(`${kind} in pane A whose submitted write ${failure} while pane B's prompt is open keeps both`, async () => {
          installHost()
          const editor = editors[kind]
          window[reads[kind]] = vi.fn(async () => editor.session()) as never
          let reject: (err: Error) => void = () => {}
          window[editor.write] = vi.fn(() => new Promise((_, no) => { reject = no })) as never
          window.prksNavigate = vi.fn()
          const edit = browserConceptIntents(pane('a'), 1)[kind](concept({ id: 'A' }))
          await vi.waitFor(() => expect(shown()).toBe(editor.title))
          await type('Typed in A')
          ok()
          await flush()
          const other = otherPrompt()
          await type('P2')
          reject(failure === 'fails' ? new Error('boom') : changedElsewhereError())
          await new Promise(resolve => setTimeout(resolve, 250))
          await nextTick()
          expect(shown()).toBe('Another pane')
          expect(field()).toBe('P2')
          ok()
          await expect(other).resolves.toBe('P2')
          if (failure === 'fails') {
            await vi.waitFor(() => expect(shown()).toBe(editor.failure))
            ok()
          } else {
            await vi.waitFor(() => expect(shown()).toBe(editor.title))
            expect(field()).toBe('Typed in A')
            ;(document.getElementById('prks-modal-confirm-cancel') as HTMLElement).click()
            if (kind !== 'rename') {
              await nextTick()
              expect(shown()).toBe(editor.title)
              ;(document.getElementById('prks-modal-unsaved-confirm-discard') as HTMLElement).click()
            }
          }
          await edit
        })
      }
    }
    it("Rename in pane A keeps pane B's Delete confirm", async () => {
      installHost()
      let answer: (value: ConceptAliasesEdit) => void = () => {}
      window.prksBeginConceptAliasesEdit = vi.fn(() => new Promise<ConceptAliasesEdit>(resolve => { answer = resolve }))
      window.deleteConcept = vi.fn(async () => ({}))
      window.prksNavigate = vi.fn()
      const rename = browserConceptIntents(pane('a'), 1).rename(concept({ id: 'A' }))
      const remove = browserConceptIntents(pane('b'), 1).remove(concept({ id: 'B' }))
      await flush()
      answer(aliasSession('One', [], 0))
      await flush()
      await nextTick()
      expect(shown()).toBe('Delete Concept?')
      ok()
      await remove
      expect(window.deleteConcept).toHaveBeenCalledWith('B', 'One')
      await rename
    })

    /* Pane A's outcome waits behind B's dialog, and A's route goes away
     * meanwhile: when B closes, nothing opens for A, and A's hold is released. */
    for (const kind of ['rename', 'editDefinition', 'editAliases'] as Delayed[]) {
      for (const failure of ['fails', 'changed elsewhere'] as const) {
        it(`${kind} in pane A whose write ${failure} opens nothing once A is no longer current`, async () => {
          installHost()
          const editor = editors[kind]
          window[reads[kind]] = vi.fn(async () => editor.session()) as never
          let reject: (err: Error) => void = () => {}
          window[editor.write] = vi.fn(() => new Promise((_, no) => { reject = no })) as never
          window.prksNavigate = vi.fn()
          const paneA = pane('a')
          const edit = browserConceptIntents(paneA, 1)[kind](concept({ id: 'A' }))
          await vi.waitFor(() => expect(shown()).toBe(editor.title))
          await type('Typed in A')
          ok()
          await flush()
          const other = otherPrompt()
          await type('P2')
          reject(failure === 'fails' ? new Error('boom') : changedElsewhereError())
          await new Promise(resolve => setTimeout(resolve, 250))
          live.delete('a')
          ok()
          await expect(other).resolves.toBe('P2')
          await new Promise(resolve => setTimeout(resolve, 250))
          expect(shown()).not.toBe(editor.title)
          expect(window.prksModalHost!.isConfirmOpen()).toBe(false)
          expect(window.prksAlertDialog).not.toHaveBeenCalled()
          expect(window.prksPromptTextDialog).toHaveBeenCalledTimes(2)
          await edit
          /* The hold is released: once current again, A opens a dialog. */
          live.add('a')
          const again = browserConceptIntents(paneA, 1)[kind](concept({ id: 'A' }))
          await vi.waitFor(() => expect(shown()).toBe(editor.title))
          ;(document.getElementById('prks-modal-confirm-cancel') as HTMLElement).click()
          await again
        })
      }
    }
    it('a route the pane navigated to is not held up by the read of the route it left', async () => {
      installHost()
      let answer: (value: ConceptAliasesEdit) => void = () => {}
      window.prksBeginConceptAliasesEdit = vi.fn(() => new Promise<ConceptAliasesEdit>(resolve => { answer = resolve }))
      window.prksNavigate = vi.fn()
      let generation = 1
      const owner = { tabId: 'a', isCurrent: (g: number) => g === generation }
      const rename = browserConceptIntents(owner, 1).rename(concept({ id: 'A' }))
      await flush()
      generation = 2
      const other = otherPrompt()
      await vi.waitFor(() => expect(shown()).toBe('Another pane'))
      await type('P2')
      answer(aliasSession('One', [], 0))
      await rename
      await nextTick()
      /* The left route's Rename opens nothing over it. */
      expect(shown()).toBe('Another pane')
      ok()
      await expect(other).resolves.toBe('P2')
    })
    it("Create opens nothing over another pane's dialog", async () => {
      installHost()
      window.prksCreateConceptFlow = vi.fn(async () => null)
      const other = otherPrompt()
      await type('P2')
      await browserConceptIntents(pane('a'), 1).create()
      expect(window.prksCreateConceptFlow).not.toHaveBeenCalled()
      expect(shown()).toBe('Another pane')
      ok()
      await expect(other).resolves.toBe('P2')
    })
    it("a Delete error in pane A opens nothing once A is no longer current", async () => {
      installHost()
      let reject: (err: Error) => void = () => {}
      window.deleteConcept = vi.fn(() => new Promise((_, no) => { reject = no })) as never
      window.prksNavigate = vi.fn()
      const remove = browserConceptIntents(pane('a'), 1).remove(concept({ id: 'A' }))
      await vi.waitFor(() => expect(shown()).toBe('Delete Concept?'))
      ok()
      await flush()
      const other = otherPrompt()
      await type('P2')
      const inUse = new Error('in use') as Error & { code?: string }
      inUse.code = 'concept_in_use'
      reject(inUse)
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(shown()).toBe('Another pane')
      live.delete('a')
      ok()
      await expect(other).resolves.toBe('P2')
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(window.prksModalHost!.isConfirmOpen()).toBe(false)
      expect(window.prksAlertDialog).not.toHaveBeenCalled()
      await remove
    })
  })

  it('types a rename and an alias save so each needs its session', () => {
    /* vue-tsc checks this file: each marked call MUST stay a type error. */
    const renameBody = { name: 'New', description: 'x' }
    const calls = [
      // @ts-expect-error a rename without the session its prompt opened on
      () => window.updateConcept?.('C1', { name: 'X' }),
      // @ts-expect-error a definition sent with a rename still needs the session
      () => window.updateConcept?.('C1', { description: 'D', name: 'X' }, {}),
      // @ts-expect-error an alias save without its session
      () => window.putConceptAliases?.('C1', ['A']),
      () => window.updateConcept?.('C1', { description: 'D' }),
      // @ts-expect-error a body held in a variable still needs the session when it has a name
      () => window.updateConcept?.('C1', renameBody),
    ]
    expect(calls).toHaveLength(5)
  })

  describe('the Rename notice names what changed', () => {
    it('says the aliases changed when only they did', async () => {
      const old = aliasSession('Same', ['a'], 0)
      const fresh = aliasSession('Same', ['a', 'b'], 1)
      window.prksBeginConceptAliasesEdit = vi.fn()
        .mockResolvedValueOnce(old).mockResolvedValueOnce(fresh)
      const prompts: Array<{ message?: string }> = []
      window.prksPromptTextDialog = vi.fn(async opts => {
        prompts.push(opts)
        return prompts.length === 1 ? 'Mine' : null
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      window.updateConcept = vi.fn().mockRejectedValueOnce(changedElsewhereError())
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 8).rename(concept())
      const message = prompts[1]?.message ?? ''
      expect(message).toContain('this concept’s aliases changed')
      expect(message).not.toContain('concept name changed')
      expect(message).toContain('current aliases: a, b')
      expect(window.prksNavigate).toHaveBeenCalledWith('#/concepts/C1', expect.objectContaining({ replace: true }))
    })

    it('leaves the page alone when the prompt is cancelled on what it shows', async () => {
      window.prksBeginConceptAliasesEdit = vi.fn(async () => aliasSession('One', [], 0))
      window.prksPromptTextDialog = vi.fn(async () => null)
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      window.updateConcept = vi.fn()
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 9).rename(concept())
      expect(window.prksNavigate).not.toHaveBeenCalled()
      expect(window.updateConcept).not.toHaveBeenCalled()
    })

    it('names only the name when only it moved', () => {
      const message = changedNameNotice(aliasSession('Old', ['x'], 0), aliasSession('New', ['x'], 1))
      expect(message).toContain('this concept name changed')
      expect(message).not.toContain('aliases')
    })
  })

  describe('editAliases (#784)', () => {
    it('opens on the pinned server value, not stale painted route data', async () => {
      const session = aliasSession('Current', ['alias-A'], 2)
      window.prksBeginConceptAliasesEdit = vi.fn(async () => session)
      const prompts: Array<{ defaultValue?: string }> = []
      window.prksPromptTextDialog = vi.fn(async opts => {
        prompts.push(opts)
        return 'alias-A\nalias-B'
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const put = vi.fn(async () => ({ id: 'C1' }))
      window.putConceptAliases = put
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 6)
        .editAliases(concept({ aliases: ['stale-painted'] }))
      expect(prompts[0]?.defaultValue).toBe('alias-A')
      expect(put).toHaveBeenCalledWith('C1', ['alias-A', 'alias-B'],
        { aliasesEdit: session })
    })

    it('retains the draft and asks before removing another tab rename alias', async () => {
      const old = aliasSession('Original', [], 0)
      const renamed = aliasSession('Renamed', ['Original'], 1)
      window.prksBeginConceptAliasesEdit = vi.fn()
        .mockResolvedValueOnce(old).mockResolvedValueOnce(renamed)
      const prompts: Array<{ defaultValue?: string; message?: string }> = []
      window.prksPromptTextDialog = vi.fn(async opts => {
        prompts.push(opts)
        return 'from-stale-tab'
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const put = vi.fn().mockRejectedValueOnce(changedElsewhereError())
        .mockResolvedValueOnce({ id: 'C1' })
      window.putConceptAliases = put
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 7)
        .editAliases(concept())
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.defaultValue).toBe('from-stale-tab')
      expect(prompts[1]?.message).toContain('Original')
      expect(put).toHaveBeenNthCalledWith(1, 'C1', ['from-stale-tab'],
        { aliasesEdit: old })
      expect(put).toHaveBeenNthCalledWith(2, 'C1', ['from-stale-tab'],
        { aliasesEdit: renamed })
    })

    it('Cancel after a conflict retains the other tab data', async () => {
      window.prksBeginConceptAliasesEdit = vi.fn()
        .mockResolvedValueOnce(aliasSession('Original', [], 0))
        .mockResolvedValueOnce(aliasSession('Renamed', ['Original'], 1))
      window.prksPromptTextDialog = vi.fn()
        .mockResolvedValueOnce('mine').mockResolvedValueOnce(null)
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const put = vi.fn().mockRejectedValueOnce(changedElsewhereError())
      window.putConceptAliases = put
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 8)
        .editAliases(concept())
      expect(put).toHaveBeenCalledTimes(1)
    })

    it('reports an unsuccessful conflicted alias Save without navigating to a saved state', async () => {
      const pending = aliasSession('Renamed', ['Original'], 0)
      window.prksBeginConceptAliasesEdit = vi.fn(async () => pending)
      window.prksPromptTextDialog = vi.fn(async () => 'Original')
      window.prksTabContextOwnsEntityRoute = () => true
      const alerts = vi.fn()
      const navigate = vi.fn()
      window.prksAlertDialog = alerts
      window.prksNavigate = navigate
      window.putConceptAliases = vi.fn(async () => {
        throw new Error('This concept identity needs a conflict decision.')
      })
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 8)
        .editAliases(concept({ aliases: ['Original'] }))
      expect(alerts).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Could not save these aliases',
        message: expect.stringContaining('conflict decision'),
      }))
      expect(navigate).not.toHaveBeenCalled()
      expect(window.prksPromptTextDialog).toHaveBeenCalledTimes(1)
      expect(alerts).toHaveBeenCalledTimes(1)
    })

    it('does not open without a knowable identity base', async () => {
      window.prksBeginConceptAliasesEdit = vi.fn(async () => null)
      window.prksPromptTextDialog = vi.fn()
      window.prksTabContextOwnsEntityRoute = () => true
      const alerts = vi.fn()
      window.prksAlertDialog = alerts
      await browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 9)
        .editAliases(concept())
      expect(window.prksPromptTextDialog).not.toHaveBeenCalled()
      expect(alerts).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Could not edit these aliases',
      }))
    })

    it('bounds previews of newer alias values', () => {
      expect(changedAliasesNotice('Renamed', ['x'.repeat(500)])).toContain(
        'x'.repeat(280) + '…')
    })
  })

  describe('editDefinition (#568)', () => {
    it('opens on the text its base was read with and saves against that session', async () => {
      const session = editSession('Stored elsewhere', 4)
      window.prksBeginConceptDefinitionEdit = vi.fn(async () => session)
      const prompts: Array<{ defaultValue?: string }> = []
      window.prksPromptTextDialog = vi.fn(async (opts) => {
        prompts.push(opts)
        return 'Mine'
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const update = vi.fn(async () => ({ id: 'C1' }))
      window.updateConcept = update
      const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 6)
      // The page still paints an older definition; the editor does not open on it.
      await intents.editDefinition(concept({ description: 'Painted before' }))
      expect(prompts).toHaveLength(1)
      expect(prompts[0]?.defaultValue).toBe('Stored elsewhere')
      expect(update).toHaveBeenCalledWith('C1', { description: 'Mine' }, { definitionEdit: session })
      expect(window.prksNavigate).toHaveBeenCalledTimes(1)
    })

    it('keeps the draft and shows the newer text when the definition changed elsewhere', async () => {
      const first = editSession('Original', 2)
      const fresh = editSession('Def A', 3)
      window.prksBeginConceptDefinitionEdit = vi
        .fn<(id: string) => Promise<ConceptDefinitionEdit | null>>()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(fresh)
      const prompts: Array<{ defaultValue?: string; message?: string }> = []
      window.prksPromptTextDialog = vi.fn(async (opts) => {
        prompts.push(opts)
        return prompts.length === 1 ? 'Def B' : 'Def B, after reading A'
      })
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const update = vi
        .fn()
        .mockRejectedValueOnce(changedElsewhereError())
        .mockResolvedValueOnce({ id: 'C1' })
      window.updateConcept = update
      const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 7)
      await intents.editDefinition(concept({ description: 'Original' }))

      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.defaultValue).toBe('Def B')
      expect(prompts[1]?.message).toContain('changed in another tab')
      expect(prompts[1]?.message).toContain('Def A')
      expect(update).toHaveBeenNthCalledWith(1, 'C1', { description: 'Def B' }, { definitionEdit: first })
      expect(update).toHaveBeenNthCalledWith(
        2,
        'C1',
        { description: 'Def B, after reading A' },
        { definitionEdit: fresh },
      )
      expect(window.prksNavigate).toHaveBeenCalledTimes(1)
    })

    it('saves nothing more when the user cancels after a stale save, and repaints', async () => {
      window.prksBeginConceptDefinitionEdit = vi
        .fn<(id: string) => Promise<ConceptDefinitionEdit | null>>()
        .mockResolvedValueOnce(editSession('Original', 2))
        .mockResolvedValueOnce(editSession('Def A', 3))
      let calls = 0
      window.prksPromptTextDialog = vi.fn(async () => (++calls === 1 ? 'Def B' : null))
      window.prksTabContextOwnsEntityRoute = () => true
      window.prksNavigate = vi.fn()
      const update = vi.fn().mockRejectedValueOnce(changedElsewhereError())
      window.updateConcept = update
      const alerts: unknown[] = []
      window.prksAlertDialog = vi.fn(async (opts) => {
        alerts.push(opts)
      })
      const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 8)
      await intents.editDefinition(concept({ description: 'Original' }))
      expect(update).toHaveBeenCalledTimes(1)
      expect(alerts).toHaveLength(0)
      expect(window.prksNavigate).toHaveBeenCalledTimes(1)
    })

    it('does not open an editor whose base cannot be known', async () => {
      window.prksBeginConceptDefinitionEdit = vi.fn(async () => null)
      const prompt = vi.fn()
      window.prksPromptTextDialog = prompt
      window.prksTabContextOwnsEntityRoute = () => true
      const alerts: Array<{ title: string; message: string }> = []
      window.prksAlertDialog = vi.fn(async (opts) => {
        alerts.push(opts)
      })
      const intents = browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 9)
      await intents.editDefinition(concept())
      expect(prompt).not.toHaveBeenCalled()
      expect(alerts[0]?.title).toBe('Could not edit the definition')
      expect(alerts[0]?.message).toContain('cannot be edited offline yet')
    })

    it('bounds the newer text it quotes', () => {
      const notice = changedElsewhereNotice('x'.repeat(1000))
      expect(notice).toContain('x'.repeat(280) + '…')
      expect(notice).not.toContain('x'.repeat(281))
      expect(changedElsewhereNotice('  ')).toContain('(empty)')
    })
  })

  it('opens the graph on the concept', () => {
    window.prksNavigate = vi.fn()
    browserConceptIntents({ tabId: 't1', isCurrent: () => true }, 9).viewGraph(concept())
    expect(window.prksNavigate).toHaveBeenCalledWith('#/graph?focus=concept%3AC1', { tabId: 't1' })
  })
})
