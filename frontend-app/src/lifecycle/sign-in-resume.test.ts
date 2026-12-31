import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18nSource from '../../../frontend/js/i18n-english.js?raw'
import signInSource from '../../../frontend/js/sign-in.js?raw'

type ScopeEvent = { type: string; reason?: string }

interface SignInWindow {
  prksWatchSession: (scope: unknown, doc: Document, reload: () => void) => { open: () => void }
  prksStartSignIn: (scope: unknown, doc: Document, reload: (choice: unknown) => void) => Promise<boolean>
  prksUnsentText?: () => Promise<string>
  prksCopyTextToClipboard?: (text: string) => Promise<void>
}

const page = window as unknown as SignInWindow
const dialog = () => document.getElementById('prks-sign-in')
const field = (name: string) => document.getElementById(`prks-sign-in-${name}`) as HTMLInputElement

function account() {
  let listener: (event: ScopeEvent) => void = () => undefined
  let answer: unknown = { ok: true, body: { signed_in: true } }
  const scope = {
    retired: false,
    subscribe: (fn: typeof listener) => { listener = fn },
    trustedDevice: async () => true,
    login: () => 'ana',
    isRetired: () => scope.retired,
    signIn: vi.fn(async () => answer),
    confirmSession: vi.fn(async () => true),
    verify: vi.fn(async () => 'same'),
    resolve: async () => null,
    needsSignIn: () => true,
  }
  return {
    scope,
    emit: (event: ScopeEvent) => listener(event),
    answers: (next: unknown) => { answer = next },
  }
}

describe('the sign-in dialog over a page whose session ended', () => {
  beforeAll(() => {
    window.eval(i18nSource)
    window.eval(signInSource)
  })

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 })
    document.body.innerHTML = '<main><textarea id="note"></textarea></main><aside inert></aside>'
    document.getElementById('note')!.focus()
  })

  afterEach(() => {
    document.body.replaceChildren()
    vi.useRealTimers()
  })

  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  it('gives the page back as it was once the same account is signed in', async () => {
    const { scope, emit } = account()
    const reload = vi.fn()
    page.prksWatchSession(scope, document, reload)
    emit({ type: 'signed-out' })
    await wait(0)
    expect(field('login').value).toBe('ana')
    expect(field('trusted').checked).toBe(true)
    expect(document.activeElement).toBe(field('password'))
    expect(document.querySelector('main')!.hasAttribute('inert')).toBe(true)

    field('password').value = 'right'
    dialog()!.querySelector<HTMLButtonElement>('button[type=submit]')!.click()
    await wait(0)
    expect(scope.confirmSession).toHaveBeenCalledWith({ trusted: true, signedIn: { signed_in: true } })
    expect(dialog()).toBeNull()
    expect(document.querySelector('main')!.hasAttribute('inert')).toBe(false)
    expect(document.querySelector('aside')!.hasAttribute('inert')).toBe(true)
    expect(document.activeElement!.id).toBe('note')
    expect(reload).not.toHaveBeenCalled()
  })

  it('waits for a pause in the typing, but not for ever', async () => {
    const { scope, emit } = account()
    page.prksWatchSession(scope, document, vi.fn())
    const type = () => document.getElementById('note')!.dispatchEvent(new Event('input', { bubbles: true }))
    type()
    emit({ type: 'signed-out' })
    for (let i = 0; i < 14; i += 1) {
      await wait(500)
      type()
      expect(dialog()).toBeNull()
    }
    await wait(1000)
    expect(dialog()).not.toBeNull()
    expect(document.activeElement!.id, 'the next keys do not go into the password').toBe('prks-sign-in-title')
  })

  it('keeps the trusted device for the login it was chosen for', async () => {
    const { scope, emit } = account()
    page.prksWatchSession(scope, document, vi.fn())
    emit({ type: 'signed-out' })
    await wait(0)
    const type = (name: string) => {
      field('login').value = name
      field('login').dispatchEvent(new Event('input', { bubbles: true }))
    }
    type('ben')
    expect(field('trusted').checked).toBe(false)
    type('ana')
    expect(field('trusted').checked).toBe(true)
    type('ben')
    field('trusted').checked = true
    field('password').value = 'right'
    dialog()!.querySelector<HTMLButtonElement>('button[type=submit]')!.click()
    await wait(0)
    expect(scope.confirmSession).toHaveBeenCalledWith(expect.objectContaining({ trusted: true }))
  })

  it('does not give the page to another account when the session cannot be read', async () => {
    const { scope, emit } = account()
    const reload = vi.fn()
    page.prksWatchSession(scope, document, reload)
    emit({ type: 'signed-out' })
    await wait(0)
    scope.confirmSession.mockResolvedValueOnce(false)
    scope.verify.mockResolvedValueOnce('unreachable')
    field('login').value = 'ben'
    field('password').value = 'right'
    dialog()!.querySelector<HTMLButtonElement>('button[type=submit]')!.click()
    await wait(0)
    expect(reload).toHaveBeenCalledOnce()
    expect(document.querySelector('main')!.hasAttribute('inert')).toBe(true)
  })

  it('loads the page again when another account signed in', async () => {
    const { scope, emit } = account()
    const reload = vi.fn()
    page.prksWatchSession(scope, document, reload)
    emit({ type: 'retired', reason: 'changed' })
    expect(reload).not.toHaveBeenCalled()
    emit({ type: 'signed-out' })
    await wait(0)
    emit({ type: 'retired', reason: 'changed' })
    expect(reload).toHaveBeenCalledOnce()
  })

  it('stays closed after "Not now" until the page asks for it again', async () => {
    const { scope, emit } = account()
    const watch = page.prksWatchSession(scope, document, vi.fn())
    watch.open()
    await wait(0)
    expect(dialog()).toBeNull()
    emit({ type: 'signed-out' })
    await wait(0)
    document.getElementById('prks-sign-in-later')!.click()
    expect(dialog()).toBeNull()
    watch.open()
    await wait(0)
    expect(dialog()).not.toBeNull()
    emit({ type: 'signed-in' })
    expect(dialog()).toBeNull()
  })

  it('says whom to ask after a refusal, and copies the text that was not sent', async () => {
    const { scope, emit, answers } = account()
    let unsent = ''
    page.prksUnsentText = async () => unsent
    const copied: string[] = []
    page.prksCopyTextToClipboard = async (text) => { copied.push(text) }
    page.prksWatchSession(scope, document, vi.fn())
    emit({ type: 'signed-out' })
    await wait(0)
    answers({ ok: false, error: 'invalid_credentials' })
    field('password').value = 'wrong'
    dialog()!.querySelector<HTMLButtonElement>('button[type=submit]')!.click()
    await wait(0)
    expect(document.getElementById('prks-sign-in-error')!.textContent).toContain('ask your Library owner')
    const copy = document.getElementById('prks-sign-in-copy-text')!
    copy.click()
    await wait(0)
    expect(copied).toEqual([])
    unsent = 'My note'
    copy.click()
    await wait(0)
    expect(copied).toEqual(['My note'])
    expect(document.getElementById('prks-sign-in-notice')!.textContent).toBe('Your unsent text is copied.')
  })

  it('is modal over a page of PRKS, and the first sign-in is a page of its own', async () => {
    const { scope, emit } = account()
    page.prksWatchSession(scope, document, vi.fn())
    emit({ type: 'signed-out' })
    await wait(0)
    expect([dialog()!.getAttribute('role'), dialog()!.getAttribute('aria-modal')]).toEqual(['dialog', 'true'])
    document.body.replaceChildren()
    await page.prksStartSignIn(account().scope, document, vi.fn())
    expect([dialog()!.getAttribute('role'), dialog()!.getAttribute('aria-modal')]).toEqual(['main', null])
  })

  it('keeps a typed one-time code when another window signs in', async () => {
    const { scope, emit } = account()
    const reload = vi.fn()
    await page.prksStartSignIn(scope, document, reload)
    document.getElementById('prks-sign-in-use-code')!.click()
    field('code').value = 'ONE-TIME'
    emit({ type: 'signed-in' })
    expect(reload).not.toHaveBeenCalled()
    document.getElementById('prks-sign-in-back')!.click()
    expect(reload).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('goes on once the typed one-time code is deleted', async () => {
    const { scope, emit } = account()
    const reload = vi.fn()
    await page.prksStartSignIn(scope, document, reload)
    document.getElementById('prks-sign-in-use-code')!.click()
    field('code').value = 'ONE-TIME'
    emit({ type: 'signed-in' })
    field('code').value = ''
    field('code').dispatchEvent(new Event('input', { bubbles: true }))
    expect(reload).toHaveBeenCalledExactlyOnceWith(null)
  })
})
