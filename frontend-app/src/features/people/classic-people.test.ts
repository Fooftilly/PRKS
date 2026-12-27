import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import peopleSource from '../../../../frontend/js/components/people.js?raw'
import peopleGroupsSource from '../../../../frontend/js/components/people-groups.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import { graphFocusHash } from '../../routing/route-model'

type Work = { id: string; title: string; role_type: string; credit_name?: string }
type Ctx = {
  root: HTMLElement
  ui: {
    personDetailEditing: boolean
    personEditSession: number
    personGroupMembersEditing: boolean
    personGroupEditing: boolean
    personGroupFieldBaseline: object | null
    personGroupEditPin: object | null
  }
  lastResolvedRoute: object
  beginRoute: (route: object) => number
  setEntity: (type: string, value: unknown) => void
}
type StillOwned = () => boolean

const page = window as unknown as {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  renderPersonProfileDetailsSidebarHtml: (person: object) => string
  prksPersonViewRecord: (ctx: Ctx, person: object) => { works: { subtitle: string; created_at?: string; last_opened_at?: string }[] }
  prksPersonViewInGraph: () => void
  openPersonProfileEdit: () => void
  personLifespanDisplay: (person: object) => string
  parsePersonBirthDeathField: (text: string) => string | null
  prksBindPersonProfileDraft: (ctx: Ctx, id: string, fields: object, groups: object[], replace: boolean) => void
  deletePerson: () => Promise<void>
  savePersonProfileDraft: (ctx: Ctx, id: string, draft: object, shown: object, groups: string[], shownGroups: string[], session: number) => Promise<{ ok: boolean }>
  openPersonGroupEdit: (ctx: Ctx) => void
  prksTogglePersonGroupMembersEdit: (ctx: Ctx) => void
  prksRetainPersonGroupEditAcrossRefresh: (ctx: Ctx, keepEditing: boolean, keepMembers: boolean) => void
  mountPersonGroupAddMemberControls: (group: object, ctx: Ctx) => Promise<void>
  pagePeople: (rows?: object[]) => object[]
  allPersons: object[]
}

const linked: Work = { id: 'W1', title: 'Notes', role_type: 'Author', credit_name: 'A. A. L.' }
const alert = vi.fn(async () => {})
const confirm = vi.fn(async () => true)
const remove = vi.fn(async () => {})
const navigate = vi.fn()
let ctx: Ctx

beforeAll(() => {
  for (const source of [syncReconcileSource, ownerResourceSource, tabContextSource, peopleSource]) page.eval(source)
  // ui.js declares this list, and the picker writes it beside the window property of the same name.
  page.eval(`let allPersons = []
${peopleGroupsSource}
function pagePeople(rows) { return rows ? (allPersons = rows) : allPersons }`)
})

function openPerson(works: Work[] = []) {
  const person = { id: 'P1', first_name: 'Ada', last_name: 'Lovelace', groups: [], works }
  ctx.setEntity('person', person)
  return person
}

beforeEach(() => {
  for (const fn of [alert, confirm, remove, navigate]) fn.mockClear()
  document.body.innerHTML = '<main id="pane"></main><aside></aside>'
  page.prksMountTabContext('main', document.querySelector<HTMLElement>('#pane')!)
  ctx = page.prksGetTabContext('main')
  ctx.beginRoute({ name: 'person', params: { personId: 'P1' } })
  ctx.lastResolvedRoute = { name: 'person', params: { personId: 'P1' } }
  vi.stubGlobal('prksGetFocusedTabContext', () => ctx)
  vi.stubGlobal('renderPersonDetails', () => {})
  vi.stubGlobal('personDisplayName', () => 'Ada Lovelace')
  vi.stubGlobal('prksEscapeHtml', (text: string) => text)
  vi.stubGlobal('prksAlertMessage', alert)
  vi.stubGlobal('prksConfirmDestructive', confirm)
  vi.stubGlobal('prksDeletePersonDurably', remove)
  vi.stubGlobal('prksNavigate', navigate)
  vi.stubGlobal('prksGraphFocusHash', graphFocusHash)
})

afterEach(() => {
  page.prksDestroyAllTabContexts()
  vi.unstubAllGlobals()
})

describe('the Person panel', () => {
  function showPanel(works?: Work[]) {
    const panel = document.querySelector('aside')!
    panel.innerHTML = page.renderPersonProfileDetailsSidebarHtml(openPerson(works))
    return panel
  }
  const deleteButton = (panel: Element) => panel.querySelector<HTMLButtonElement>('.prks-btn--quiet-danger')!

  it('offers deletion of a person that no file links', () => {
    const button = deleteButton(showPanel())
    expect(button.disabled).toBe(false)
    expect(button.dataset.prksAction).toBe('person-delete')
    expect(button.hasAttribute('aria-describedby')).toBe(false)
  })

  it('says why a person that a file links cannot be deleted', () => {
    const button = deleteButton(showPanel([linked]))
    expect(button.disabled).toBe(true)
    expect(button.dataset.prksAction).toBeUndefined()
    expect(document.getElementById(button.getAttribute('aria-describedby')!)?.textContent).toMatch(/unlink/i)
  })

  it('turns Edit profile into Done while the editor is open', () => {
    expect(showPanel().querySelector('[data-prks-action="person-edit-open"]')).not.toBeNull()
    ctx.ui.personDetailEditing = true
    const panel = showPanel()
    expect(panel.querySelector('[data-prks-action="person-edit-open"]')).toBeNull()
    expect(panel.querySelector('[data-prks-action="person-edit-close"]')).not.toBeNull()
  })

  it('opens the graph on this person', () => {
    vi.stubGlobal('prksFocusedEntity', () => openPerson())
    page.prksPersonViewInGraph()
    expect(navigate).toHaveBeenCalledWith('#/graph?focus=person%3AP1')
  })
})

describe('deleting a person', () => {
  it('is refused while a file links the person', async () => {
    openPerson([linked])
    await page.deletePerson()
    expect(alert).toHaveBeenCalledOnce()
    expect(confirm).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('does nothing when the user declines', async () => {
    openPerson()
    confirm.mockResolvedValueOnce(false)
    await page.deletePerson()
    expect(remove).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('shows that it works, then opens the people list', async () => {
    document.querySelector('aside')!.innerHTML = page.renderPersonProfileDetailsSidebarHtml(openPerson())
    const busy: boolean[] = []
    vi.stubGlobal('prksSetButtonBusy', (_button: Element, on: boolean) => { busy.push(on) })
    remove.mockImplementationOnce(async () => { expect(busy).toEqual([true]) })
    await page.deletePerson()
    expect(remove).toHaveBeenCalledWith('P1', 'Ada Lovelace')
    expect(busy).toEqual([true, false])
    expect(navigate).toHaveBeenCalledWith('#/people', { replace: true, tabId: 'main' })
  })
})

describe('the files of a person', () => {
  it('name each role once and the credited name', () => {
    const person = openPerson([linked, { ...linked, role_type: 'Editor' }])
    expect(page.prksPersonViewRecord(ctx, person).works.map((work) => work.subtitle)).toEqual(['Author · Editor · A. A. L.'])
  })

  it('keep the dates that their list sorts by', () => {
    const dates = { created_at: '2026-01-02 03:04:05', last_opened_at: '2026-02-03 04:05:06' }
    expect(page.prksPersonViewRecord(ctx, openPerson([{ ...linked, ...dates }])).works[0]).toMatchObject(dates)
  })
})

describe('a lifespan', () => {
  it.each([
    [{ birth_date: '1966-04-20' }, 'Born Apr 20, 1966'],
    [{ birth_date: '1942', death_date: '2024-05-03' }, '1942 – May 3, 2024'],
    [{ birth_date: '-428', death_date: '-348-03-05' }, '428 BC – Mar 5, 348 BC'],
    [{ birth_date: '-385-02-29' }, 'Born Feb 29, 385 BC'],
    [{ birth_date: '-384-02-29' }, 'Born 29/02/-384'],
    [{ death_date: '1903' }, 'Died 1903'],
    [{}, ''],
  ])('of %o reads %s', (person, text) => {
    expect(page.personLifespanDisplay(person)).toBe(text)
  })
})

describe('a date of birth', () => {
  it.each([
    ['29/02/-385', '-385-02-29'],
    ['29/02/-384', null],
    ['29/02/2000', '2000-02-29'],
    ['29/02/1900', null],
    ['31/04/50', null],
    ['15/03/50', '50-03-15'],
  ])('%s is kept as %s', (typed, stored) => {
    expect(page.parsePersonBirthDeathField(typed)).toBe(stored)
  })
})

describe('a profile save', () => {
  const shown = {
    first_name: 'Ada', last_name: 'Lovelace', aliases: '', about: '', image_url: '', link_wikipedia: '',
    link_stanford_encyclopedia: '', link_iep: '', links_other: '', birth_date: '', death_date: '',
  }
  const saveFields = vi.fn(async (_id: string, _changes: object, _base: object, _still: StillOwned) => [] as unknown[])
  const setMembership = vi.fn(async (_group: string, _person: string, _present: boolean, _quiet: boolean, _still: StillOwned) => true)

  function save(draft: object, groups: string[]) {
    openPerson()
    ctx.ui.personEditSession = 1
    page.openPersonProfileEdit()
    page.prksBindPersonProfileDraft(ctx, 'P1', shown, [], true)
    return page.savePersonProfileDraft(ctx, 'P1', { ...shown, ...draft }, shown, groups, [], ctx.ui.personEditSession)
  }
  const reopenEditor = () => { ctx.ui.personEditSession += 1 }

  beforeEach(() => {
    saveFields.mockReset().mockResolvedValue([])
    setMembership.mockReset().mockResolvedValue(true)
    vi.stubGlobal('prksPinPersonProfileEditBase', async () => ({
      pinned: Object.fromEntries(Object.entries(shown).map(([field, value]) => [field, { value, revision: 1 }])),
      awaiting: {},
    }))
    vi.stubGlobal('prksSavePersonFieldsDurably', saveFields)
    vi.stubGlobal('prksSetPersonGroupMembership', setMembership)
    vi.stubGlobal('prksPersonRecordFor', async () => null)
  })

  it('writes the changed fields, then the groups', async () => {
    await save({ first_name: 'Augusta' }, ['G1'])
    expect(saveFields.mock.calls.map((call) => call.slice(0, 2))).toEqual([['P1', { first_name: 'Augusta' }]])
    expect(setMembership.mock.calls.map((call) => call.slice(0, 3))).toEqual([['G1', 'P1', true]])
  })

  it('tells the field write that its editor has closed', async () => {
    saveFields.mockImplementation(async (_id, _changes, _base, still) => {
      expect(still()).toBe(true)
      reopenEditor()
      expect(still()).toBe(false)
      return []
    })
    expect(await save({ first_name: 'Augusta' }, ['G1'])).toMatchObject({ ok: true })
    expect(saveFields).toHaveBeenCalledOnce()
    expect(setMembership).not.toHaveBeenCalled()
  })

  it('tells the group write that its editor has closed, and starts no other one', async () => {
    setMembership.mockImplementation(async (_group, _person, _present, _quiet, still) => {
      expect(still()).toBe(true)
      reopenEditor()
      expect(still()).toBe(false)
      return true
    })
    expect(await save({}, ['G1', 'G2'])).toMatchObject({ ok: true })
    expect(setMembership).toHaveBeenCalledOnce()
  })
})

describe('a group page', () => {
  const modes = () => [ctx.ui.personGroupEditing, ctx.ui.personGroupMembersEditing]

  beforeEach(() => {
    ctx.beginRoute({ name: 'person-group-detail', params: { groupId: 'G1' } })
    ctx.setEntity('personGroup', { id: 'G1', name: 'Analysts', members: [] })
    vi.stubGlobal('prksRefreshPersonGroupMain', () => {})
  })

  it('is in one mode at a time', () => {
    page.prksTogglePersonGroupMembersEdit(ctx)
    expect(modes()).toEqual([false, true])
    page.openPersonGroupEdit(ctx)
    expect(modes()).toEqual([true, false])
    page.prksTogglePersonGroupMembersEdit(ctx)
    expect(modes()).toEqual([false, true])
  })

  it('keeps an edit and its base through a refresh, and drops the base with the edit', () => {
    page.openPersonGroupEdit(ctx)
    const { personGroupFieldBaseline: baseline, personGroupEditPin: pin } = ctx.ui
    expect(baseline).toMatchObject({ groupId: 'G1', name: 'Analysts' })
    page.prksRetainPersonGroupEditAcrossRefresh(ctx, true, true)
    expect(modes()).toEqual([true, false])
    expect(ctx.ui.personGroupFieldBaseline).toBe(baseline)
    expect(ctx.ui.personGroupEditPin).toBe(pin)
    page.prksRetainPersonGroupEditAcrossRefresh(ctx, false, true)
    expect(modes()).toEqual([false, true])
    expect([ctx.ui.personGroupFieldBaseline, ctx.ui.personGroupEditPin]).toEqual([null, null])
  })
})

describe('the member picker of a group', () => {
  const group: { id: string; members: { id: string }[] } = { id: 'G1', members: [] }
  const bind = vi.fn()
  const known = [{ id: 'P1' }]
  const read = [{ id: 'P9' }]
  let finish: (people: { value: object[] }) => void

  function mountPicker() {
    ctx.root.innerHTML = '<input data-group-add-member-search>'
    ctx.beginRoute({ name: 'person-group-detail', params: { groupId: 'G1' } })
    ctx.setEntity('personGroup', group)
    ctx.ui.personGroupMembersEditing = true
    return page.mountPersonGroupAddMemberControls(group, ctx)
  }

  beforeEach(() => {
    bind.mockReset()
    group.members = []
    page.pagePeople(known)
    vi.stubGlobal('allPersons', known)
    vi.stubGlobal('initSearchableCombobox', bind)
    vi.stubGlobal('prksOfflinePeopleFetch', () => new Promise((resolve) => { finish = resolve }))
  })

  it('offers the people this device knows', async () => {
    const mounted = mountPicker()
    finish({ value: read })
    await mounted
    expect(bind).toHaveBeenCalledOnce()
    expect(page.pagePeople()).toBe(read)
    expect(page.allPersons).toBe(read)
  })

  it('offers a removed member again', async () => {
    group.members = [{ id: 'P1' }, { id: 'P2' }]
    const mounted = mountPicker()
    finish({ value: [] })
    await mounted
    const left = () => [...(bind.mock.calls[0]?.[4] as { excludePersonIds: Set<string> }).excludePersonIds]
    expect(left()).toEqual(['P1', 'P2'])
    group.members = [{ id: 'P1' }]
    await page.mountPersonGroupAddMemberControls(group, ctx)
    expect(left()).toEqual(['P1'])
    expect(bind).toHaveBeenCalledOnce()
  })

  it.each<[string, () => void]>([
    ['the page reloaded', () => {
      ctx.beginRoute({ name: 'person-group-detail', params: { groupId: 'G1' } })
      ctx.setEntity('personGroup', group)
      ctx.ui.personGroupMembersEditing = true
    }],
    ['managing members ended', () => { ctx.ui.personGroupMembersEditing = false }],
    ['the pane shows another group', () => ctx.setEntity('personGroup', { id: 'G2', members: [] })],
    ['the field was painted again', () => { ctx.root.innerHTML = '<input data-group-add-member-search>' }],
  ])('stays unbound when %s during the read', async (_name, change) => {
    const mounted = mountPicker()
    change()
    finish({ value: read })
    await mounted
    expect(bind).not.toHaveBeenCalled()
    expect(page.pagePeople()).toBe(known)
    expect(page.allPersons).toBe(known)
  })
})
