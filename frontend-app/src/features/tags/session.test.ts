import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRouteSurface } from '../../route-surface/lifecycle'
import {
  presentTags,
  registerTagsBridge,
  reportTagsRefreshFailure,
  resetTagsSessionForTests,
} from './session'

afterEach(() => {
  resetTagsSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksVueCloseTagsAliasModal
  delete window.prksVueCloseTagsMergeModal
  delete window.prksNavigate
  delete window.prksIcon
  delete window.prksRefreshIcons
  delete window.fetchTags
  delete window.prksAlertMessage
  delete window.prksTagsCreate
  delete window.prksTagsSetField
  delete window.prksTagsAddAlias
  delete window.prksTagsRemoveAlias
  delete window.prksTagsDelete
  delete window.prksTagsMerge
  delete window.prksReloadTagsVocabulary
  delete window.prksConfirmDestructive
})

async function flush(): Promise<void> {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner() {
  return {
    isCurrent: () => true,
    lastResolvedRoute: { name: 'tags' },
  }
}

const ALPHA = {
  id: 't1',
  name: 'Alpha',
  color: '#abc',
  aliases: ['Latin'],
  work_count: 1,
  folder_count: 0,
}
const BETA = {
  id: 't2',
  name: 'Beta',
  color: 'red;background:url(https://evil)',
  aliases: [],
  work_count: 4,
  folder_count: 0,
}

function type(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function filterBy(el: HTMLElement, value: string, selector = '#tags-page-filter'): HTMLInputElement {
  const input = el.querySelector<HTMLInputElement>(selector)!
  input.value = value
  input.dispatchEvent(new Event('input'))
  return input
}

const groupsIn = (el: HTMLElement) => {
  const groups: Record<string, string[]> = {}
  let label = ''
  for (const node of el.querySelectorAll('.tags-group, .tags-page__name')) {
    if (node.matches('.tags-group')) label = node.textContent!.trim()
    else (groups[label] ??= []).push(node.textContent!.trim())
  }
  return groups
}

describe('Tags route bridge', () => {
  it('lists tags that nothing uses below the used ones, and in the same list for a filter', async () => {
    const el = host()
    const unused = { ...BETA, id: 't3', name: 'Typo', work_count: 0 }
    const more = Array.from({ length: 5 }, (_, i) => ({ ...ALPHA, id: `m${i}`, name: `More ${i}`, aliases: [] }))
    presentTags({ owner: owner(), host: el, tags: [ALPHA, unused, BETA], generation: 1 })
    expect(groupsIn(el)).toEqual({ '': ['Alpha', 'Beta'], Unused: ['Typo'] })
    filterBy(el, 'typ')
    await nextTick()
    expect(groupsIn(el)).toEqual({ '': ['Typo'] })
    presentTags({ owner: owner(), host: el, tags: [unused], generation: 2 })
    presentTags({ owner: owner(), host: el, tags: [...more, unused, BETA], generation: 3 })
    filterBy(el, '')
    await nextTick()
    expect(groupsIn(el)).toEqual({ 'Most used': ['Beta'], 'Other tags': more.map((tag) => tag.name), Unused: ['Typo'] })
  })

  it('paints each owner from the coordinator list and does not fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    window.fetchTags = vi.fn()
    window.prksIcon = () => '<i data-lucide="arrow-right"></i>'
    registerTagsBridge(window)
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    presentTags({ owner: main, host: mainHost, tags: [ALPHA, BETA], generation: 3, shell: true })
    presentTags({
      owner: secondary,
      host: secondaryHost,
      tags: [{ id: 'side', name: 'Side', work_count: 1, folder_count: 1 }],
      generation: 1,
      shell: false,
    })
    expect(mainHost.querySelector('.prks-page-title')?.textContent).toBe('Tags')
    expect(mainHost.querySelector('[data-tag-alias-edit="t1"]')).not.toBeNull()
    expect(mainHost.querySelector('[data-prks-route="#/search?tag=Alpha"]')).not.toBeNull()
    expect(mainHost.querySelector('[data-tag-alias-edit="side"]')).toBeNull()
    expect(secondaryHost.querySelector('[data-tag-alias-edit="side"]')).not.toBeNull()
    expect(secondaryHost.querySelector('[data-tag-alias-edit="t1"]')).toBeNull()
    const beta = mainHost.querySelector<HTMLElement>('[data-tag-merge="t2"]')?.parentElement
    expect(beta?.getAttribute('style') || '').not.toContain('url(')
    expect(beta?.getAttribute('style') || '').toContain('#6d6cf7')
    expect(readRouteSurface(main)).toMatchObject({
      name: 'tags',
      canonicalHash: '#/tags',
      ownsMainShell: true,
    })
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(window.fetchTags).not.toHaveBeenCalled()

    mainHost.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await nextTick()
    expect(mainHost.querySelector<HTMLInputElement>('#tags-page-name-input')?.value).toBe('Alpha')
    expect(mainHost.querySelector('[data-alias-remove="Latin"]')).not.toBeNull()
    expect(secondaryHost.querySelector('#tags-page-alias-modal')).toBeNull()
    window.prksVueCloseTagsAliasModal?.()
    await nextTick()
    expect(mainHost.querySelector('#tags-page-alias-modal')).toBeNull()
  })

  it('ranks frequent tags once and keeps alias search flat', async () => {
    const el = host()
    const extra = Array.from({ length: 4 }, (_, n) => ({
      ...ALPHA, aliases: [], id: 'other' + n, name: 'Other ' + n,
    }))
    const tags = [{ ...ALPHA, folder_count: 1 }, BETA, ...extra]
    presentTags({ owner: owner(), host: el, tags, generation: 1 })
    await nextTick()
    expect(el.querySelectorAll('.tags-group')).toHaveLength(2)
    expect(el.querySelectorAll('[data-tag-nav]')).toHaveLength(6)
    expect(el.querySelector('[data-tag-nav]')?.textContent).toContain('Beta')
    filterBy(el, 'latin')
    await nextTick()
    expect(el.querySelector('.tags-group')).toBeNull()
    expect(el.querySelector('[data-tag-nav]')?.textContent).toContain('Alpha')
  })

  it('finds a single alias locally and opens its canonical name in the right pane', async () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const pane = { ...owner(), tabId: 'second' }
    const el = host()
    const other = host()
    const tags = [{ ...ALPHA, aliases: ['Straße'], folder_count: 2 }, BETA]
    presentTags({ owner: owner(), host: other, tags, generation: 1 })
    presentTags({ owner: pane, host: el, tags, generation: 1, shell: false })
    const input = filterBy(el, 'strasse')
    await nextTick()
    expect(el.querySelectorAll('[data-tag-nav]')).toHaveLength(1)
    expect(other.querySelectorAll('[data-tag-nav]')).toHaveLength(2)
    expect(el.querySelector('[data-tag-nav]')?.textContent).toContain('Straße')
    expect(el.querySelector('[data-tag-nav]')?.textContent).toContain('1 file · 2 folders')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
    expect(navigate).not.toHaveBeenCalled()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(navigate).toHaveBeenCalledWith('#/search?tag=Alpha', { tabId: 'second' })
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(el.querySelectorAll('[data-tag-nav]')).toHaveLength(2)
  })

  it('prioritizes whole aliases, leaving ambiguous prefixes and exact ties to the user', async () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const el = host()
    const partial = { ...BETA, id: 't3', name: 'Annual Latin notes', aliases: [] }
    const prefix = { ...BETA, id: 't4', name: 'Latin texts', aliases: [] }
    const tags = [partial, prefix, ALPHA]
    presentTags({ owner: owner(), host: el, tags, generation: 1 })
    const input = filterBy(el, 'lat')
    const enter = () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await nextTick()
    expect(el.querySelector('[data-tag-nav]')?.textContent).toContain('Latin texts')
    expect(el.querySelector('[data-name-target]')).toBeNull()
    enter()
    expect(navigate).not.toHaveBeenCalled()
    filterBy(el, 'LATIN')
    await nextTick()
    expect(el.querySelector('[data-tag-nav]')?.textContent).toContain('Alpha')
    expect(el.querySelector('[data-name-target]')?.textContent).toContain('Latin')
    enter()
    expect(navigate).toHaveBeenCalledTimes(1)

    const other = host()
    presentTags({ owner: owner(), host: other, tags: [...tags, { ...BETA, name: 'Latin' }], generation: 2 })
    const tied = filterBy(other, 'latin')
    await nextTick()
    expect(other.querySelector('[data-name-target]')).toBeNull()
    tied.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('requires an explicit merge choice until the alias matches exactly', async () => {
    const el = host()
    const merge = vi.fn()
    window.prksTagsMerge = merge
    const partial = { ...BETA, id: 't3', name: 'Annual Latin notes', aliases: [] }
    presentTags({ owner: owner(), host: el, tags: [partial, ALPHA, BETA], generation: 1 })
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t2"]')!.click()
    await nextTick()
    const input = filterBy(el, 'lat', '#tags-page-merge-filter')
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await nextTick()
    expect(el.querySelectorAll('[data-tag-merge-pick]')).toHaveLength(2)
    expect(el.querySelector('#tags-page-merge-confirm-text')).toBeNull()
    filterBy(el, 'latin', '#tags-page-merge-filter')
    await nextTick()
    expect(el.querySelector('[data-tag-merge-pick]')?.getAttribute('data-tag-merge-pick')).toBe('t1')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await nextTick()
    expect(document.activeElement).toBe(el.querySelector('#tags-page-merge-confirm-text'))
    expect(merge).not.toHaveBeenCalled()
  })

  it('shows aliases in just this pane and keeps all merge targets available', async () => {
    const pane = owner()
    const el = host()
    const other = host()
    const tags = [{ ...ALPHA, aliases: ['Latin', '<em>Alpha</em>'] }, BETA]
    presentTags({ owner: pane, host: el, tags, generation: 4 })
    presentTags({ owner: owner(), host: other, tags, generation: 4 })
    const toggle = el.querySelector<HTMLButtonElement>('[data-directory-aliases]')!
    toggle.click()
    await nextTick()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(el.querySelectorAll('[data-tag-nav]')).toHaveLength(1)
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('1 of 2 matching')
    expect(other.querySelectorAll('[data-tag-nav]')).toHaveLength(2)
    expect(el.querySelector('.alias-names')?.textContent).toContain('<em>Alpha</em>')
    expect(el.querySelector('.alias-names em')).toBeNull()
    filterBy(el, 'latin')
    await nextTick()
    expect(el.querySelector('.alias-names .matched')?.textContent).toBe('Latin')
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t1"]')!.click()
    await nextTick()
    expect(el.querySelector('[data-tag-merge-pick="t2"]')).not.toBeNull()
  })

  it('preserves the aliases view through a refresh even if the last alias disappears', async () => {
    const pane = owner()
    const el = host()
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 4 })
    el.querySelector<HTMLButtonElement>('[data-directory-aliases]')!.click()
    await nextTick()
    presentTags({ owner: pane, host: el, tags: [BETA], generation: 4 })
    await nextTick()
    const toggle = el.querySelector<HTMLButtonElement>('[data-directory-aliases]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(el.querySelector('[data-tag-nav]')).toBeNull()
    expect(el.textContent).toContain('No matches with aliases')
    toggle.focus()
    toggle.click()
    await nextTick()
    expect(document.activeElement).toBe(el.querySelector('#tags-page-filter'))
    expect(el.querySelector('[data-tag-nav="Beta"]')).not.toBeNull()
    const fresh = host()
    presentTags({ owner: pane, host: fresh, tags: [ALPHA, BETA], generation: 5 })
    expect(fresh.querySelectorAll('[data-tag-nav]')).toHaveLength(2)
  })

  it('preserves a filter through alias refresh and resets it on a new route generation', async () => {
    const pane = owner()
    const el = host()
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 4 })
    filterBy(el, 'latin')
    await nextTick()
    presentTags({
      owner: pane, host: el, tags: [{ ...ALPHA, aliases: [] }, BETA],
      generation: 4,
    })
    await nextTick()
    const search = el.querySelector<HTMLInputElement>('#tags-page-filter')!
    expect(search.value).toBe('latin')
    expect(el.querySelector('.tags-page__empty')?.textContent).toContain('No matching tags')
    const fresh = host()
    presentTags({ owner: pane, host: fresh, tags: [ALPHA, BETA], generation: 5 })
    expect(fresh.querySelector<HTMLInputElement>('#tags-page-filter')?.value).toBe('')
  })

  it('finds merge targets by alias without offering the source or merging on selection', async () => {
    const el = host()
    const merge = vi.fn()
    window.prksTagsMerge = merge
    presentTags({ owner: owner(), host: el, tags: [{ ...ALPHA, folder_count: 2 }, BETA], generation: 1 })
    filterBy(el, 'beta')
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t2"]')!.click()
    await nextTick()
    expect(el.querySelector('[data-tag-merge-pick="t2"]')).toBeNull()
    const input = filterBy(el, 'LATIN', '#tags-page-merge-filter')
    await nextTick()
    const target = el.querySelector<HTMLButtonElement>('[data-tag-merge-pick="t1"]')!
    expect(target.textContent).toContain('Latin')
    expect(target.textContent).toContain('1 file · 2 folders')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await nextTick()
    expect(document.activeElement).toBe(el.querySelector('#tags-page-merge-confirm-text'))
    const [source, kept] = el.querySelectorAll('#tags-page-merge-confirm-text dl > div')
    expect(source.querySelector('dt')?.textContent).toBe('Becomes an alias')
    expect(source.querySelector('strong')?.textContent).toBe('Beta')
    expect(source.textContent).toContain('4 files')
    expect(kept.querySelector('dt')?.textContent).toBe('Tag to keep')
    expect(kept.querySelector('strong')?.textContent).toBe('Alpha')
    expect(kept.textContent).toContain('1 file · 2 folders')
    el.querySelector<HTMLButtonElement>('#tags-page-merge-back-btn')!.click()
    await nextTick()
    expect(el.querySelector<HTMLInputElement>('#tags-page-merge-filter')?.value).toBe('LATIN')
    expect(el.querySelector<HTMLInputElement>('#tags-page-filter')?.value).toBe('beta')
    expect(merge).not.toHaveBeenCalled()
  })

  it.each([
    { aliases: [], close: false, newer: '', expected: 'Beta' },
    { aliases: ['Alpha', 'Latin'], close: false, newer: '', expected: 'latin' },
    { aliases: [], close: true, newer: '', expected: 'Beta' },
    { aliases: [], close: true, newer: 'new search', expected: 'new search' },
  ])('handles a queued merge with close=$close and filter $expected', async ({ aliases, close, newer, expected }) => {
    const pane = owner()
    const el = host()
    let finish!: (outcome: { ok: boolean }) => void
    window.prksTagsMerge = () => new Promise(resolve => { finish = resolve })
    window.prksReloadTagsVocabulary = async (_, generation) => {
      presentTags({ owner: pane, host: el, tags: [{ ...BETA, aliases }], generation })
      return true
    }
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 1 })
    filterBy(el, 'latin')
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t1"]')!.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge-pick="t2"]')!.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-merge-confirm-btn')!.click()
    await flush()
    if (close) {
      el.querySelector<HTMLButtonElement>('#tags-page-merge-modal-close')!.click()
      await nextTick()
      expect(el.querySelector('#tags-page-merge-modal')).toBeNull()
    }
    if (newer) filterBy(el, newer)
    finish({ ok: true })
    await flush()
    expect(el.querySelector<HTMLInputElement>('#tags-page-filter')?.value).toBe(expected)
    expect(!!el.querySelector('[data-tag-nav="Beta"]')).toBe(!newer)
  })

  it('offers a new tag on the empty page and creates the typed name', async () => {
    const pane = owner()
    const el = host()
    const create = vi.fn(async () => ({ ok: true }))
    window.prksTagsCreate = create
    window.prksReloadTagsVocabulary = async () => true
    presentTags({ owner: pane, host: el, tags: [], generation: 2 })
    expect(el.querySelector('.prks-state--empty')?.textContent).toContain('No tags yet')
    el.querySelector<HTMLButtonElement>('#tags-page-empty-new')!.click()
    await nextTick()
    const input = el.querySelector<HTMLInputElement>('#tags-page-new-name')!
    expect(document.activeElement).toBe(input)
    type(input, '  Etics ')
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    expect(create).toHaveBeenCalledWith('Etics', [])
    expect(input.value).toBe('')
    expect(el.querySelector('#tags-page-new')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('does not create a name that another tag has, also as an other name', async () => {
    const el = host()
    const create = vi.fn(async () => ({ ok: true }))
    window.prksTagsCreate = create
    presentTags({ owner: owner(), host: el, tags: [ALPHA, BETA], generation: 2 })
    el.querySelector<HTMLButtonElement>('#tags-page-new')!.click()
    await nextTick()
    type(el.querySelector<HTMLInputElement>('#tags-page-new-name')!, 'LATIN')
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-add-btn')!.click()
    await flush()
    expect(create).not.toHaveBeenCalled()
    expect(el.querySelector('#tags-page-create-error')?.textContent).toContain('The tag “Alpha” already has this name.')
  })

  it('renames in one step and keeps the window open under the new name', async () => {
    const pane = owner()
    const el = host()
    const setField = vi.fn(async () => ({ ok: true }))
    window.prksTagsSetField = setField
    window.prksReloadTagsVocabulary = async (ownerArg, generation) => {
      presentTags({
        owner: ownerArg as ReturnType<typeof owner>, host: el, tags: [{ ...ALPHA, name: 'Ethics' }, BETA], generation,
      })
      return true
    }
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 2 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')!.click()
    await nextTick()
    const name = el.querySelector<HTMLInputElement>('#tags-page-name-input')!
    const rename = el.querySelector<HTMLButtonElement>('#tags-page-rename-btn')!
    expect(name.value).toBe('Alpha')
    expect(rename.disabled).toBe(true)
    type(name, 'Ethics')
    await nextTick()
    rename.click()
    await flush()
    expect(setField).toHaveBeenCalledWith('t1', 'name', 'Ethics', { value: 'Alpha', revision: 0 }, expect.any(Map))
    expect(el.querySelector('#tags-page-alias-modal')).not.toBeNull()
    expect(name.value).toBe('Ethics')
    expect(el.querySelector('[data-tag-nav="Ethics"]')).not.toBeNull()
  })

  it('follows a rename from elsewhere only while the user did not type a name', async () => {
    const pane = owner()
    const el = host()
    const show = async (name: string) => {
      presentTags({ owner: pane, host: el, tags: [{ ...ALPHA, name }, BETA], generation: 2 })
      await nextTick()
    }
    await show('Alpha')
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')!.click()
    await nextTick()
    await show('Elsewhere')
    const name = el.querySelector<HTMLInputElement>('#tags-page-name-input')!
    expect(name.value).toBe('Elsewhere')
    type(name, 'Mine')
    await show('Again')
    expect(name.value).toBe('Mine')
  })

  it('offers to merge when the new name belongs to another tag', async () => {
    const el = host()
    const setField = vi.fn(async () => ({ ok: true }))
    window.prksTagsSetField = setField
    presentTags({ owner: owner(), host: el, tags: [ALPHA, BETA], generation: 2 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t2"]')!.click()
    await nextTick()
    type(el.querySelector<HTMLInputElement>('#tags-page-name-input')!, 'latin')
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-rename-btn')!.click()
    await nextTick()
    expect(setField).not.toHaveBeenCalled()
    expect(el.querySelector('#tags-page-alias-modal')?.textContent).toContain('The tag “Alpha” already has this name.')
    el.querySelector<HTMLButtonElement>('#tags-page-merge-taken')!.click()
    await nextTick()
    expect(el.querySelector('#tags-page-alias-modal')).toBeNull()
    expect(el.querySelector('#tags-page-merge-confirm')?.textContent).toContain('Beta')
    expect(el.querySelector('#tags-page-merge-confirm')?.textContent).toContain('Alpha')
  })

  it('offers the merge after a refusal only while the field has the refused name', async () => {
    const el = host()
    const refused = { ...BETA, name_taken: { name: 'Gamma', tag_id: 't1' } }
    presentTags({ owner: owner(), host: el, tags: [ALPHA, refused], generation: 2 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t2"]')!.click()
    await nextTick()
    expect(el.querySelector('#tags-page-merge-taken')).toBeNull()
    const name = el.querySelector<HTMLInputElement>('#tags-page-name-input')!
    type(name, 'Gamma')
    await nextTick()
    expect(el.querySelector('#tags-page-merge-taken')?.textContent).toContain('Alpha')
    type(name, 'Delta')
    await nextTick()
    expect(el.querySelector('#tags-page-merge-taken')).toBeNull()
  })

  it('measures a rename against the name the user saw, not a newer one from elsewhere', async () => {
    const pane = owner()
    const el = host()
    const setField = vi.fn(async () => ({ ok: true }))
    setField.mockRejectedValueOnce(new Error('pending elsewhere'))
    window.prksTagsSetField = setField
    window.prksReloadTagsVocabulary = async () => true
    const show = async (name: string, revision: number) => {
      const base = { name: { value: name, revision }, color: { value: '#abc', revision: 0 } }
      presentTags({ owner: pane, host: el, tags: [{ ...ALPHA, name, base }, BETA], generation: 2 })
      await nextTick()
    }
    await show('Alpha', 3)
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')!.click()
    await nextTick()
    type(el.querySelector<HTMLInputElement>('#tags-page-name-input')!, 'Mine')
    await show('Elsewhere', 4)
    el.querySelector<HTMLButtonElement>('#tags-page-rename-btn')!.click()
    await flush()
    expect(setField).toHaveBeenLastCalledWith('t1', 'name', 'Mine', { value: 'Alpha', revision: 3 }, expect.any(Map))
    // Not saved, so the next try has the same base.
    el.querySelector<HTMLButtonElement>('#tags-page-rename-btn')!.click()
    await flush()
    expect(setField).toHaveBeenLastCalledWith('t1', 'name', 'Mine', { value: 'Alpha', revision: 3 }, expect.any(Map))
    el.querySelector<HTMLButtonElement>('#tags-page-rename-btn')!.click()
    await flush()
    expect(setField).toHaveBeenLastCalledWith('t1', 'name', 'Mine', { value: 'Elsewhere', revision: 4 }, expect.any(Map))
  })

  it('saves a picked color at once and keeps a color outside the fixed set as a choice', async () => {
    const el = host()
    const setField = vi.fn(async () => ({ ok: true }))
    window.prksTagsSetField = setField
    window.prksReloadTagsVocabulary = async () => true
    presentTags({ owner: owner(), host: el, tags: [{ ...ALPHA, color: '#123456' }, BETA], generation: 2 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')!.click()
    await nextTick()
    const radios = [...el.querySelectorAll<HTMLInputElement>('.tag-colors input')]
    expect(radios).toHaveLength(9)
    expect(radios.map((radio) => radio.checked).indexOf(true)).toBe(0)
    expect(radios[0]!.getAttribute('aria-label')).toBe('Current color')
    const green = radios.find((radio) => radio.getAttribute('aria-label') === 'Green')!
    green.checked = true
    green.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(setField).toHaveBeenCalledWith('t1', 'color', '#3d8f6e', { value: '#123456', revision: 0 }, expect.any(Map))
  })

  it('saves the last of several quick picks', async () => {
    const el = host()
    const answers: (() => void)[] = []
    const setField = vi.fn((_id: string, _field: string, _color: string) => new Promise<{ ok: boolean }>((resolve) => { answers.push(() => resolve({ ok: true })) }))
    window.prksTagsSetField = setField
    window.prksReloadTagsVocabulary = async () => true
    presentTags({ owner: owner(), host: el, tags: [ALPHA], generation: 2 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')!.click()
    await nextTick()
    for (const color of ['#3d8f6e', '#c65d26', '#2f82a8']) {
      el.querySelector<HTMLInputElement>(`.tag-colors input[value="${color}"]`)!.dispatchEvent(new Event('change', { bubbles: true }))
      await nextTick()
    }
    expect(el.querySelector<HTMLInputElement>('.tag-colors input:checked')?.value).toBe('#2f82a8')
    answers.shift()!()
    await flush()
    answers.shift()!()
    await flush()
    expect(setField.mock.calls.map(([, , color]) => color)).toEqual(['#3d8f6e', '#2f82a8'])
  })

  it('closes the window of a tag that is gone', async () => {
    const pane = owner()
    const el = host()
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 2 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')!.click()
    await nextTick()
    presentTags({ owner: pane, host: el, tags: [BETA], generation: 2 })
    await nextTick()
    expect(el.querySelector('#tags-page-alias-modal')).toBeNull()
  })

  it('registers the bridge and paints the host that stored the request', () => {
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner()
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'tags',
      owner: pane,
      host: decoy,
      tags: [ALPHA],
      generation: 1,
      shell: true,
    }
    registerTagsBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect(window.prksVueDismissRoute).toBeTypeOf('function')
    expect((el as HTMLElement & { __prksVueRouteRequest?: unknown }).__prksVueRouteRequest).toBeUndefined()
    expect(el.querySelector('[data-tag-alias-edit="t1"]')).not.toBeNull()
    expect(decoy.querySelector('[data-prks-tags-page]')).toBeNull()
  })

  it('dismisses one owner and leaves the other mounted', async () => {
    registerTagsBridge(window)
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    window.prksVuePresentRoute?.({
      feature: 'tags',
      owner: main,
      host: mainHost,
      tags: [ALPHA],
      generation: 2,
      shell: true,
    })
    window.prksVuePresentRoute?.({
      feature: 'tags',
      owner: secondary,
      host: secondaryHost,
      tags: [BETA],
      generation: 1,
      shell: false,
    })
    secondaryHost.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t2"]')?.click()
    await nextTick()
    expect(secondaryHost.querySelector<HTMLInputElement>('#tags-page-name-input')?.value).toBe('Beta')
    window.prksVueDismissRoute?.(main)
    expect(mainHost.querySelector('[data-prks-tags-page]')).toBeNull()
    expect(secondaryHost.querySelector('[data-tag-merge="t2"]')).not.toBeNull()
    expect(secondaryHost.querySelector<HTMLInputElement>('#tags-page-name-input')?.value).toBe('Beta')
  })

  it('closes only the alias dialog Escape dismissed and can still close every pane', async () => {
    registerTagsBridge(window)
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    presentTags({ owner: main, host: mainHost, tags: [ALPHA], generation: 2, shell: true })
    presentTags({
      owner: secondary,
      host: secondaryHost,
      tags: [{ id: 'side', name: 'Side', work_count: 1, folder_count: 0 }],
      generation: 1,
      shell: false,
    })
    mainHost.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    secondaryHost.querySelector<HTMLButtonElement>('[data-tag-alias-edit="side"]')?.click()
    await nextTick()
    const secondaryModal = secondaryHost.querySelector('#tags-page-alias-modal')
    expect(secondaryModal).not.toBeNull()
    window.prksVueCloseTagsAliasModal?.(secondaryModal)
    await nextTick()
    expect(secondaryHost.querySelector('#tags-page-alias-modal')).toBeNull()
    expect(mainHost.querySelector<HTMLInputElement>('#tags-page-name-input')?.value).toBe('Alpha')
    window.prksVueCloseTagsAliasModal?.()
    await nextTick()
    expect(mainHost.querySelector('#tags-page-alias-modal')).toBeNull()
  })

  it('returns focus to the alias button after the dialog closes', async () => {
    const el = host()
    presentTags({
      owner: owner(),
      host: el,
      tags: [ALPHA],
      generation: 3,
    })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-alias-modal-close')?.click()
    await nextTick()
    expect(document.activeElement).toBe(el.querySelector('[data-tag-alias-edit="t1"]'))
  })

  it('closes a merged source dialog after one accepted click, without allowing duplicate confirmation', async () => {
    let releaseMerge: (value: { ok: boolean }) => void = () => {}
    window.prksTagsMerge = () => new Promise((resolve) => {
      releaseMerge = resolve
    })
    const pane = owner()
    let el = host()
    window.prksReloadTagsVocabulary = async (ownerArg, generation) => {
      const next = host()
      el.replaceWith(next)
      el = next
      presentTags({
        owner: ownerArg as ReturnType<typeof owner>,
        host: el,
        tags: [ALPHA, BETA],
        generation,
      })
      return true
    }
    presentTags({
      owner: pane,
      host: el,
      tags: [ALPHA, BETA],
      generation: 13,
    })
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t1"]')?.click()
    await flush()
    expect(document.activeElement).toBe(el.querySelector('#tags-page-merge-filter'))

    el.querySelector<HTMLButtonElement>('[data-tag-merge-pick="t2"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-merge-confirm-btn')?.click()
    await flush()
    releaseMerge({ ok: true })
    await flush()

    expect(el.querySelector('#tags-page-merge-modal')).toBeNull()
    expect(el.querySelector('#tags-page-merge-confirm-btn')).toBeNull()
    expect(el.querySelector('[data-tag-merge="t1"]')).not.toBeNull()
  })

  it('keeps the tag list when a refresh fails and shows that failure', async () => {
    const pane = owner()
    const el = host()
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 4 })
    reportTagsRefreshFailure(pane, 'Could not refresh tags.')
    await nextTick()
    expect(el.querySelector('[data-tag-alias-edit="t1"]')).not.toBeNull()
    expect(el.querySelector('.tags-page__empty')).toBeNull()
    expect(el.querySelector('[data-tags-refresh-error]')?.textContent).toContain('Could not refresh tags.')
  })

  it('adds a tag alias with Enter, clears the input and keeps keyboard focus (#608)', async () => {
    let finish: ((value: { ok: boolean }) => void) | undefined
    const add = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { finish = resolve }))
    window.prksTagsAddAlias = add
    window.prksReloadTagsVocabulary = vi.fn(async () => true)
    const el = host()
    presentTags({ owner: owner(), host: el, tags: [ALPHA, BETA], generation: 5 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const input = el.querySelector<HTMLInputElement>('#tags-page-alias-input')
    expect(input).not.toBeNull()
    input!.focus()
    input!.value = 'Keyboard alias'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    input!.dispatchEvent(enter)
    expect(add).toHaveBeenCalledTimes(1)
    finish?.({ ok: true })
    await flush()
    expect(enter.defaultPrevented).toBe(true)
    expect(add).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledWith('t1', 'Keyboard alias')
    expect(input?.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(el.querySelector('#tags-page-alias-modal')).not.toBeNull()
  })

  it('keeps the alias input and its focus when a successful add repaints the list (#608)', async () => {
    const add = vi.fn(async () => ({ ok: true }))
    window.prksTagsAddAlias = add
    const pane = owner()
    const el = host()
    window.prksReloadTagsVocabulary = vi.fn(async (ownerArg, generation) => {
      presentTags({
        owner: ownerArg as ReturnType<typeof owner>,
        host: el,
        tags: [{ ...ALPHA, aliases: ['Latin', 'Keyboard alias'] }, BETA],
        generation,
      })
      return true
    })
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 6 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const originalInput = el.querySelector<HTMLInputElement>('#tags-page-alias-input')!
    originalInput.focus()
    originalInput.value = 'Keyboard alias'
    originalInput.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    originalInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()

    const liveInput = el.querySelector<HTMLInputElement>('#tags-page-alias-input')
    expect(window.prksReloadTagsVocabulary).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledWith('t1', 'Keyboard alias')
    expect(liveInput).toBe(originalInput)
    expect(liveInput?.value).toBe('')
    expect(document.activeElement).toBe(liveInput)
    expect(el.querySelector('[data-alias-remove="Keyboard alias"]')).not.toBeNull()
  })

  it('ignores empty/composing Enter and prevents duplicate in-flight alias writes (#608)', async () => {
    let finish: ((value: { ok: boolean }) => void) | undefined
    const add = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { finish = resolve }))
    window.prksTagsAddAlias = add
    window.prksReloadTagsVocabulary = vi.fn(async () => true)
    const el = host()
    presentTags({ owner: owner(), host: el, tags: [ALPHA], generation: 5 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const input = el.querySelector<HTMLInputElement>('#tags-page-alias-input')!
    input.focus()
    const empty = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    input.dispatchEvent(empty)
    expect(empty.defaultPrevented).toBe(true)
    expect(add).not.toHaveBeenCalled()

    input.value = 'Composed'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    expect(add).not.toHaveBeenCalled()

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(add).toHaveBeenCalledTimes(1)
    finish?.({ ok: true })
    await flush()
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)

    // Focus deliberately moved while an async Enter write was in flight.
    // Its completion must not pull focus back to the old input.
    input.value = 'Second alias'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(add).toHaveBeenCalledTimes(2)
    const close = el.querySelector<HTMLButtonElement>('#tags-page-alias-modal-close')!
    close.focus()
    expect(document.activeElement).toBe(close)
    finish?.({ ok: true })
    await flush()
    expect(document.activeElement).toBe(close)
  })

  it('shows alias and merge failures in the open dialog and stays quiet for a no-op', async () => {
    const alert = vi.fn()
    window.prksAlertMessage = alert
    window.prksTagsAddAlias = async () => {
      throw new Error('Duplicate alias')
    }
    window.prksTagsRemoveAlias = async () => {
      throw new Error('Alias is in use')
    }
    window.prksConfirmDestructive = async () => true
    window.prksTagsDelete = async () => {
      throw new Error('Could not delete tag.')
    }
    window.prksTagsMerge = async () => {
      throw new Error('Could not merge tags.')
    }
    const el = host()
    presentTags({ owner: owner(), host: el, tags: [ALPHA, BETA], generation: 5 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const input = el.querySelector<HTMLInputElement>('#tags-page-alias-input')
    expect(input).not.toBeNull()
    input!.value = 'Latin'
    input!.dispatchEvent(new Event('input'))
    el.querySelector<HTMLButtonElement>('#tags-page-alias-add-btn')?.click()
    await flush()
    expect(el.querySelector('[data-tags-alias-add-error]')?.textContent).toContain('Duplicate alias')
    expect(alert).not.toHaveBeenCalled()

    el.querySelector<HTMLButtonElement>('[data-alias-remove="Latin"]')?.click()
    await flush()
    expect(el.querySelector('[data-tags-alias-remove-error]')?.textContent).toContain('Alias is in use')

    const deleteBtn = el.querySelector<HTMLButtonElement>('#tags-page-alias-delete-btn')
    expect(deleteBtn?.classList.contains('prks-btn--quiet-danger')).toBe(true)
    deleteBtn?.click()
    await flush()
    expect(el.querySelector('[data-tags-alias-delete-error]')?.textContent).toContain('Could not delete tag.')
    expect(el.querySelector('#tags-page-alias-modal')).not.toBeNull()
    expect(alert).not.toHaveBeenCalled()

    el.querySelector<HTMLButtonElement>('#tags-page-alias-modal-close')?.click()
    await nextTick()
    expect(el.querySelector('[data-tags-alias-add-error]')).toBeNull()

    el.querySelector<HTMLButtonElement>('[data-tag-merge="t1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge-pick="t2"]')?.click()
    await nextTick()
    const mergeBtn = el.querySelector<HTMLButtonElement>('#tags-page-merge-confirm-btn')
    expect(mergeBtn?.classList.contains('prks-btn--primary')).toBe(true)
    mergeBtn?.click()
    await flush()
    expect(el.querySelector('[data-tags-merge-error]')?.textContent).toContain('Could not merge tags.')
    expect(el.querySelector('#tags-page-merge-confirm')).not.toBeNull()
    expect(alert).not.toHaveBeenCalled()

    window.prksTagsAddAlias = async () => ({ ok: false, reason: 'offline' })
    el.querySelector<HTMLButtonElement>('#tags-page-merge-modal-close')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const again = el.querySelector<HTMLInputElement>('#tags-page-alias-input')
    again!.value = 'Quiet'
    again!.dispatchEvent(new Event('input'))
    el.querySelector<HTMLButtonElement>('#tags-page-alias-add-btn')?.click()
    await flush()
    expect(el.querySelector('[data-tags-alias-add-error]')).toBeNull()
    expect(alert).not.toHaveBeenCalled()
  })

  it('marks delete and merge busy while the write is in flight', async () => {
    let releaseDelete: () => void = () => {}
    let releaseMerge: () => void = () => {}
    window.prksConfirmDestructive = async () => true
    window.prksTagsDelete = () => new Promise((resolve) => {
      releaseDelete = () => resolve({ ok: true })
    })
    window.prksTagsMerge = () => new Promise((resolve) => {
      releaseMerge = () => resolve({ ok: true })
    })
    window.prksReloadTagsVocabulary = async () => false
    const el = host()
    presentTags({ owner: owner(), host: el, tags: [ALPHA, BETA], generation: 6 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-alias-delete-btn')?.click()
    await flush()
    const deleteBtn = el.querySelector<HTMLButtonElement>('#tags-page-alias-delete-btn')
    expect(deleteBtn?.getAttribute('aria-busy')).toBe('true')
    expect(deleteBtn?.disabled).toBe(true)
    expect(deleteBtn?.textContent).toContain('Deleting…')
    releaseDelete()
    await flush()
    expect(deleteBtn?.getAttribute('aria-busy')).toBeNull()

    el.querySelector<HTMLButtonElement>('#tags-page-alias-modal-close')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge-pick="t2"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-merge-confirm-btn')?.click()
    await flush()
    const mergeBtn = el.querySelector<HTMLButtonElement>('#tags-page-merge-confirm-btn')
    expect(mergeBtn?.getAttribute('aria-busy')).toBe('true')
    expect(mergeBtn?.disabled).toBe(true)
    expect(mergeBtn?.textContent).toContain('Merging…')
    releaseMerge()
    await flush()
  })

  it('does not reopen a closed alias dialog when the write finishes', async () => {
    let releaseAdd: (value: { ok: boolean }) => void = () => {}
    window.prksTagsAddAlias = () => new Promise((resolve) => {
      releaseAdd = resolve
    })
    const pane = owner()
    const el = host()
    window.prksReloadTagsVocabulary = async (ownerArg, generation) => {
      presentTags({
        owner: ownerArg as ReturnType<typeof owner>,
        host: el,
        tags: [ALPHA, BETA],
        generation,
      })
      return true
    }
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 8 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const input = el.querySelector<HTMLInputElement>('#tags-page-alias-input')
    input!.value = 'Latin'
    input!.dispatchEvent(new Event('input'))
    el.querySelector<HTMLButtonElement>('#tags-page-alias-add-btn')?.click()
    await flush()
    el.querySelector<HTMLButtonElement>('#tags-page-alias-modal-close')?.click()
    await nextTick()
    releaseAdd({ ok: true })
    await flush()
    expect(el.querySelector('#tags-page-alias-modal')).toBeNull()
    expect(el.querySelector('[data-tag-alias-edit="t1"]')).not.toBeNull()
  })

  it('keeps a newer merge dialog when an alias write finishes', async () => {
    let releaseAdd: (value: { ok: boolean }) => void = () => {}
    window.prksTagsAddAlias = () => new Promise((resolve) => {
      releaseAdd = resolve
    })
    const pane = owner()
    const el = host()
    window.prksReloadTagsVocabulary = async (ownerArg, generation) => {
      presentTags({
        owner: ownerArg as ReturnType<typeof owner>,
        host: el,
        tags: [ALPHA, BETA],
        generation,
      })
      return true
    }
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 10 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await flush()
    const input = el.querySelector<HTMLInputElement>('#tags-page-alias-input')
    input!.value = 'Latin'
    input!.dispatchEvent(new Event('input'))
    el.querySelector<HTMLButtonElement>('#tags-page-alias-add-btn')?.click()
    await flush()
    el.querySelector<HTMLButtonElement>('#tags-page-alias-modal-close')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t2"]')?.click()
    await nextTick()
    expect(el.querySelector('#tags-page-merge-source-label')?.textContent).toContain('Beta')
    releaseAdd({ ok: true })
    await flush()
    expect(el.querySelector('#tags-page-merge-source-label')?.textContent).toContain('Beta')
    expect(el.querySelector('#tags-page-alias-modal')).toBeNull()
  })

  it('keeps a newer alias dialog when a merge finishes', async () => {
    let releaseMerge: (value: { ok: boolean }) => void = () => {}
    window.prksTagsMerge = () => new Promise((resolve) => {
      releaseMerge = resolve
    })
    const pane = owner()
    const el = host()
    window.prksReloadTagsVocabulary = async (ownerArg, generation) => {
      presentTags({
        owner: ownerArg as ReturnType<typeof owner>,
        host: el,
        tags: [ALPHA, BETA],
        generation,
      })
      return true
    }
    presentTags({ owner: pane, host: el, tags: [ALPHA, BETA], generation: 11 })
    el.querySelector<HTMLButtonElement>('[data-tag-merge="t1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-merge-pick="t2"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#tags-page-merge-confirm-btn')?.click()
    await flush()
    el.querySelector<HTMLButtonElement>('#tags-page-merge-modal-close')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t2"]')?.click()
    await nextTick()
    expect(el.querySelector<HTMLInputElement>('#tags-page-name-input')?.value).toBe('Beta')
    releaseMerge({ ok: true })
    await flush()
    expect(el.querySelector<HTMLInputElement>('#tags-page-name-input')?.value).toBe('Beta')
    expect(el.querySelector('#tags-page-merge-modal')).toBeNull()
  })

  it('shows Removing… while an alias remove is in flight and restores the icon', async () => {
    window.prksIcon = (name) => `<i data-lucide="${name}"></i>`
    let releaseRemove: (value: { ok: boolean }) => void = () => {}
    window.prksTagsRemoveAlias = () => new Promise((resolve) => {
      releaseRemove = resolve
    })
    window.prksReloadTagsVocabulary = async () => false
    const el = host()
    presentTags({ owner: owner(), host: el, tags: [ALPHA], generation: 12 })
    el.querySelector<HTMLButtonElement>('[data-tag-alias-edit="t1"]')?.click()
    await nextTick()
    const button = el.querySelector<HTMLButtonElement>('[data-alias-remove="Latin"]')
    expect(button).not.toBeNull()
    expect(button?.textContent).not.toContain('Removing')
    expect(button?.querySelector('[data-lucide="x"]')).not.toBeNull()
    button?.click()
    await flush()
    expect(button?.getAttribute('aria-busy')).toBe('true')
    expect(button?.disabled).toBe(true)
    expect(button?.textContent).toContain('Removing…')
    expect(button?.querySelector('[data-lucide]')).toBeNull()
    releaseRemove({ ok: true })
    await flush()
    const restored = el.querySelector<HTMLButtonElement>('[data-alias-remove="Latin"]')
    expect(restored?.getAttribute('aria-busy')).toBeNull()
    expect(restored?.disabled).toBe(false)
    expect(restored?.textContent).not.toContain('Removing')
    expect(restored?.getAttribute('aria-label')).toBe('Remove alias Latin')
    expect(restored?.querySelector('[data-lucide="x"]')).not.toBeNull()
  })
})
